// la spec v0 en el daemon (t#495, M4): el discovery se valida antes de mandar un token (rutas del mismo server, la
// audiencia de la credencial, la versión y los topes), las capabilities salen como features y attestations, y un
// claim v0 se APLICA (platforms/claim-v0.ts): tools del render de toolset ∩ techo (nunca las listas del claim),
// recursos de sus grants, y rechazo entero si un grant no se puede servir. los 109 claims v0 de los fixtures se
// aplican y su render solo difiere de las listas del server en lo explicado. y de punta a punta contra un server v0
// de verdad (http en 127.0.0.1): discovery → claim → lease → events → result, un result duplicado sin reintentos y
// un cancel atendido en un latido. (0.49.0) y una máquina solo de esa plataforma, sin las claves de duckhunt: el daemon
// arranca (run()) sin cable duckhunt-42, reclama, ejecuta y publica el result.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentDriver, PreparedSegment, SegmentOutcome, SegmentSpec } from '../src/backends/agent-driver.js';
import { ClaudeDriver } from '../src/backends/claude/claude-driver.js';
import { platformBackends } from '../src/backends/platform-backends.js';
import { detectClaude, type ClaudeInfo } from '../src/claude.js';
import { loadConfig, loadDaemonConfig } from '../src/config.js';
import { RunnerDaemon, type DaemonOptions } from '../src/daemon.js';
import { allRunConfigDirs, attachmentsPath, scratchPath } from '../src/paths.js';
import { CLAIM_REJECT, claimOfV0, ClaimRejectedError, type V0Enforcement } from '../src/platforms/claim-v0.js';
import { parseDiscovery } from '../src/platforms/discovery.js';
import { LEGACY_CEILING, LEGACY_EXPOSE, type ToolsetCeiling } from '../src/platforms/types.js';
import { v0Announce } from '../src/platforms/v0.js';
import { runConfigDeny } from '../src/run-mcp-config.js';
import { secretPathsDeny } from '../src/secret-paths.js';
import { shadowOf } from '../src/toolset/shadow.js';
import { ATTESTATION_EVIDENCE, BACKEND_ATTESTATION, DUCKHUNT_EXT_ENDPOINT, RUNNER_CAPABILITY, V0_BACKEND, type BackendAnnounce, type BackendAttestationClaim, V0_ATTACHMENTS_DIR_TOKEN, V0_ENDPOINT, V0_FEATURE, V0_OPTIONAL_ENDPOINT } from '../src/vendor/runner-protocol/index.js';
import { internals, setClaudeInfo, setSecretDeny, type DaemonInternals, type SupervisorInternals } from './daemon-harness.js';
import { writeFakeClaude } from './fakes/fake-claude.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
const BASE = 'https://plataforma.test';
const REPO = 'org/api';
const TYPES = ['repo', 'aws'];
// el server de los fixtures (el de los tests de duckhunt) habla http con un host de pruebas: sus servidores mcp se
// leen como el https que serían en producción, porque una plataforma remota solo puede tenerlos en su origen https.
const FIXTURE_HOST = 'http://duckhunt.test';
const PLATFORM = 'https://duckhunt.test';
const TRUSTED: V0Enforcement = { ceiling: LEGACY_CEILING, expose: LEGACY_EXPOSE, resourceTypes: TYPES, awsCli: true, backends: [], platformBaseUrl: PLATFORM };
const PROTOCOL_HEADER = 'agent-runner-protocol';
const HOLD_POLL_MS = 20;
const WAIT_TIMEOUT_MS = 20_000;
// el latido mínimo del daemon (MIN_HEARTBEAT_MS) más holgura: lo que puede tardar en atender un cancel.
const CANCEL_WITHIN_MS = 5_000 + 3_000;

type Obj = Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const v0Cases = (): string[] => fs.readdirSync(new URL('v0/', FIXTURES)).filter((f) => f.endsWith('.json')).sort();
const v0Run = (file: string): Obj => {
  const { run } = JSON.parse(fs.readFileSync(new URL(`v0/${file}`, FIXTURES), 'utf8')) as { run: Obj };
  return { ...run, mcpServers: (run.mcpServers as Obj[]).map((s) => ({ ...s, url: String(s.url).replace(FIXTURE_HOST, PLATFORM) })) };
};
const capsOf = (file: string): string[] => (JSON.parse(fs.readFileSync(new URL(`toolset-v1/${file}`, FIXTURES), 'utf8')) as { capabilities: string[] }).capabilities;
const toolsetOf = (run: Obj): Obj => (run.policy as Obj).toolset as Obj;

function rejected(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof ClaimRejectedError && err.code === code, `esperaba ${code}`);
}

const discovery = (base: string, patch: Obj = {}): Obj => ({
  protocol: 'agent-runner',
  protocol_versions: ['0'],
  issuer: base,
  authorization_server_metadata: `${base}/.well-known/oauth-authorization-server`,
  resource: `${base}/api/runner`,
  oob_redirect_uri: `${base}/oauth/authorized`,
  endpoints: { ...V0_ENDPOINT },
  features: Object.values(V0_FEATURE),
  backends: ['claude_code'],
  extensions: [{ ns: 'x-duckhunt', version: '1', endpoints: { ...DUCKHUNT_EXT_ENDPOINT } }],
  limits: { announceMax: 64, eventBatchMax: 50, eventBodyMaxChars: 4000, eventToolMaxChars: 120, resultMaxChars: 20000, errorMaxChars: 2000, stderrTailMaxChars: 8000, requestBytesMax: 1048576 },
  ...patch,
});

test('discovery: se acepta el de la plataforma de esta credencial; nunca rutas a otro host, otra audiencia, otra versión o topes rotos', () => {
  const doc = parseDiscovery(discovery(BASE), BASE);
  assert.equal(doc.endpoints.claim, '/api/runner/v0/claim');
  assert.equal(doc.extensions.get('x-duckhunt')?.conversations, '/api/runner/ext/x-duckhunt/conversations');
  const bad = (patch: Obj): void => assert.throws(() => parseDiscovery(discovery(BASE, patch), BASE), /discovery v0 inválido/);
  bad({ endpoints: { ...V0_ENDPOINT, claim: '//otro.test/claim' } });
  bad({ endpoints: { ...V0_ENDPOINT, claim: 'https://otro.test/api/runner/v0/claim' } });
  bad({ endpoints: { ...V0_ENDPOINT, lease: '/api/runner/v0/runs/lease' } });
  bad({ resource: 'https://otro.test/api/runner' });
  bad({ protocol_versions: ['1'] });
  bad({ protocol: 'otra-cosa' });
  bad({ limits: { announceMax: 64 } });
  const odd = parseDiscovery(discovery(BASE, { extensions: [{ ns: 'sin-x', endpoints: {} }, { ns: 'x-mal', endpoints: { a: '//otro.test/a' } }] }), BASE);
  assert.deepEqual([...odd.extensions.keys()], ['x-mal'], 'una extensión mal formada se ignora');
  assert.deepEqual(odd.extensions.get('x-mal'), {}, 'y sus rutas a otro host, también');
});

test('discovery (0.39): la ruta de adjuntos solo si es de este server y lleva sus marcadores; las features, sus textos', () => {
  const doc = parseDiscovery(discovery(BASE, { endpoints: { ...V0_ENDPOINT, ...V0_OPTIONAL_ENDPOINT } }), BASE);
  assert.deepEqual(doc.optional, { attachment: '/api/runner/v0/runs/{id}/attachments/{n}' });
  assert.ok(doc.features.has(V0_FEATURE.backendInfo));
  // una ruta opcional que no vale es como si no la sirviera: el discovery sigue valiendo.
  ['//otro.test/runs/{id}/attachments/{n}', 'https://otro.test/runs/{id}/attachments/{n}', '/api/runner/v0/runs/{id}/attachments', '/api/runner/v0/attachments/{n}', 7].forEach((attachment) =>
    assert.deepEqual(parseDiscovery(discovery(BASE, { endpoints: { ...V0_ENDPOINT, attachment } }), BASE).optional, {}, String(attachment)),
  );
  assert.deepEqual([...parseDiscovery(discovery(BASE, { features: ['effort', 7, null] }), BASE).features], ['effort']);
  assert.equal(parseDiscovery(discovery(BASE, { features: 'backend_info' }), BASE).features.size, 0);
});

test('las capabilities como features y attestations de v0; las implícitas no viajan', () => {
  assert.deepEqual(v0Announce(['events', 'checkout', 'read_shell', 'aws', 'native_memory', 'repo_edit', 'secret_paths', 'seed_budget', 'aws_strict', 'worktree_report', 'logout', 'model', 'toolset_v1']), {
    features: ['toolset_v1', 'resources.repo', 'checkout', 'backend.claude_code.read_shell', 'resources.cloud.aws', 'backend.claude_code.native_memory', 'x-duckhunt.repo_edit', 'x-duckhunt.seed_budget', 'x-duckhunt.worktree_report', 'model'],
    attestations: ['secret_paths', 'aws_strict'],
  });
});

test('los 109 claims v0 de los fixtures se aplican: id público, recursos de sus grants y un render que solo difiere en lo explicado', () => {
  const cases = v0Cases();
  assert.equal(cases.length, 109);
  cases.forEach((file) => {
    const raw = v0Run(file);
    const awsCli = capsOf(file).includes('aws');
    const { claim, narrowed } = claimOfV0(raw, { ...TRUSTED, awsCli });
    assert.deepEqual(narrowed, [], `${file}: el techo de confianza no recorta`);
    assert.equal(claim.run.id, 'r_fixture', file);
    assert.deepEqual(claim.toolset, { v: 1 }, `${file}: manda con toolset_v1 (la aws sin grant se aísla)`);
    const grants = (toolsetOf(raw).grants as { type: string; key: string }[]).map((g) => `${g.type}:${g.key}`);
    assert.deepEqual(claim.resources?.map((r) => `${r.type}:${r.key}`), grants, `${file}: un recurso por grant`);
    assert.ok(claim.toolsetShadow, `${file}: las listas del server solo para la sombra`);
    const { shadow } = shadowOf(claim.toolsetShadow, LEGACY_CEILING, { mcpServerName: claim.mcp.serverName, awsCli });
    assert.ok(shadow.explained, `${file}: el render difiere de las listas del server en algo no explicado`);
  });
});

// un adjunto de v0 (0.39) con su forma.
const v0File = (n: number, name: string, extra: Obj = {}): Obj => ({ n, name, size: 3, sha256: 'a'.repeat(64), mimeType: 'image/jpeg', ...extra });
// el run sin repo con adjuntos y lo que diga `toolset` (fsRead false: la lectura acotada).
const withFiles = (files: Obj[], toolset: Obj = { shell: 'none', fsRead: false }, file = 'prompt-read-no-repo.json'): Obj => {
  const raw = clone(v0Run(file));
  return { ...raw, attachments: { files }, policy: { ...(raw.policy as Obj), toolset: { ...toolsetOf(raw), ...toolset } } };
};

test('claim v0 (0.39): effort y adjuntos a los campos del legacy (id = n); la lectura acotada, solo sin leer ficheros, sin repo y con adjuntos', () => {
  const { claim } = claimOfV0({ ...withFiles([v0File(1, 'meal.jpg'), v0File(2, '../fuera')]), effort: 'high' }, TRUSTED);
  assert.equal(claim.run.effort, 'high');
  assert.deepEqual(claim.attachments, { files: [{ id: 1, name: 'meal.jpg', size: 3, sha256: 'a'.repeat(64) }] }, 'el ordinal hace de id; mimeType no hace falta');
  assert.match(claim.warnings.join('\n'), /adjunto 2: nombre/);
  assert.equal(claim.scopedRead, true);
  assert.ok(['Read', 'Grep', 'Glob'].every((t) => claim.tools.disallowed.includes(t)), 'el render niega las tres: Read solo la levanta el driver con su cwd');
  // sin esfuerzo, o uno raro (aviso): el de la máquina.
  assert.equal(claimOfV0(withFiles([v0File(1, 'a.jpg')]), TRUSTED).claim.run.effort, null);
  const odd = claimOfV0({ ...withFiles([v0File(1, 'a.jpg')]), effort: 'turbo' }, TRUSTED).claim;
  assert.deepEqual([odd.run.effort, /esfuerzo .*turbo.* ignorado/.test(odd.warnings.join('\n'))], [null, true]);
  // nada acotado: leyendo ficheros, sin adjuntos que valgan, con repo o sin bloque.
  const plain = (raw: Obj): boolean => claimOfV0(raw, TRUSTED).claim.scopedRead === undefined;
  assert.ok(plain(withFiles([v0File(1, 'a.jpg')], { shell: 'none' })), 'fsRead sin false');
  assert.ok(plain(withFiles([v0File(1, '../a')])), 'ningún adjunto que valga');
  assert.ok(plain(withFiles([v0File(1, 'a.jpg')], { fsRead: false }, 'prompt-read-full.json')), 'con repo');
  assert.ok(plain(clone(v0Run('prompt-read-no-repo.json'))), 'sin bloque');
  assert.equal(clone(v0Run('prompt-read-no-repo.json')).attachments, undefined);
});

test('las tools salen del render, nunca de las listas del claim', () => {
  const raw = clone(v0Run('prompt-read-full.json'));
  ((raw.backend as Obj).claude_code as Obj).allowed = ['Bash', 'Edit', 'mcp__duckhunt__lo-que-sea'];
  const { claim } = claimOfV0(raw, TRUSTED);
  assert.ok(!claim.tools.allowed.includes('Bash') && !claim.tools.allowed.includes('Edit'));
  assert.ok(!claim.tools.allowed.includes('mcp__duckhunt__lo-que-sea'));
  assert.ok(claim.tools.allowed.includes('mcp__duckhunt__duckhunt-run-reply'));
});

test('rechazos: tipo que no se sirve, clave no expuesta, techo sin acceso, recurso sin grant, campo de policy desconocido, mcp reservado', () => {
  const base = v0Run('prompt-read-full.json');
  const withGrant = (grant: Obj): Obj => {
    const raw = clone(base);
    (toolsetOf(raw).grants as Obj[]).push(grant);
    return raw;
  };
  rejected(() => claimOfV0(withGrant({ type: 'browser', key: 'jira', access: 'read' }), TRUSTED), CLAIM_REJECT.unknownType);
  rejected(() => claimOfV0(base, { ...TRUSTED, expose: { repo: ['otro/repo'] } }), CLAIM_REJECT.notExposed);
  rejected(() => claimOfV0(base, { ...TRUSTED, ceiling: { ...LEGACY_CEILING, access: {} } }), CLAIM_REJECT.notAllowed);
  const orphan = clone(base);
  (orphan.resources as Obj[]).push({ type: 'aws', key: '123456789012', params: { region: 'eu-west-1' } });
  rejected(() => claimOfV0(orphan, TRUSTED), CLAIM_REJECT.withoutGrant);
  const policyField = clone(base);
  (policyField.policy as Obj).sandbox = 'none';
  rejected(() => claimOfV0(policyField, TRUSTED), CLAIM_REJECT.unknownPolicy);
  const limitsField = clone(base);
  ((limitsField.policy as Obj).limits as Obj).turns = 3;
  rejected(() => claimOfV0(limitsField, TRUSTED), CLAIM_REJECT.unknownPolicy);
  const toolsetField = clone(base);
  toolsetOf(toolsetField).root = true;
  rejected(() => claimOfV0(toolsetField, TRUSTED), CLAIM_REJECT.invalid);
  const reserved = clone(base);
  (reserved.mcpServers as Obj[])[0]!.name = 'res_browser_jira';
  rejected(() => claimOfV0(reserved, TRUSTED), CLAIM_REJECT.invalid);
  rejected(() => claimOfV0(withGrant({ type: 'repo', key: 'org/web', access: 'read' }), TRUSTED), CLAIM_REJECT.invalid);
  rejected(() => claimOfV0({ ...clone(base), id: 'no vale' }, TRUSTED), CLAIM_REJECT.invalid);
});

test('servidores mcp solo en el origen de la plataforma: ni otro host, ni un servicio de localhost, ni http fuera de loopback (t#495, M6.4)', () => {
  const base = v0Run('prompt-read-full.json');
  const withUrl = (url: string, index = 0): Obj => {
    const raw = clone(base);
    const servers = raw.mcpServers as Obj[];
    if (index >= servers.length) servers.push({ name: 'extra', url, token: 'tok-extra', expiresAt: 0 });
    else servers[index]!.url = url;
    return raw;
  };
  assert.equal(claimOfV0(withUrl(`${PLATFORM}/mcp`), TRUSTED).claim.mcp.url, `${PLATFORM}/mcp`, 'su mismo origen https vale');
  ['https://otro.test/mcp', 'http://127.0.0.1:8080/mcp', 'http://localhost/mcp', `${PLATFORM}:8443/mcp`, `${FIXTURE_HOST}/mcp`].forEach((url) =>
    rejected(() => claimOfV0(withUrl(url), TRUSTED), CLAIM_REJECT.mcpOrigin),
  );
  rejected(() => claimOfV0(withUrl('http://localhost:3000/mcp', 1), TRUSTED), CLAIM_REJECT.mcpOrigin);
  // una plataforma remota en http: ni su propio origen vale.
  rejected(() => claimOfV0(withUrl(`${FIXTURE_HOST}/mcp`), { ...TRUSTED, platformBaseUrl: FIXTURE_HOST }), CLAIM_REJECT.mcpOrigin);
  // en loopback (desarrollo) vale http, pero solo en su mismo puerto.
  const dev = { ...TRUSTED, platformBaseUrl: 'http://127.0.0.1:4000' };
  assert.equal(claimOfV0(withUrl('http://127.0.0.1:4000/mcp'), dev).claim.mcp.url, 'http://127.0.0.1:4000/mcp');
  rejected(() => claimOfV0(withUrl('http://127.0.0.1:5000/mcp'), dev), CLAIM_REJECT.mcpOrigin);
});

test('el techo acota: shell, escritura, web, push y el acceso de cada grant al mínimo; un run de lectura nunca escribe', () => {
  const ceiling: ToolsetCeiling = { shell: 'read', fsWrite: false, memory: true, web: false, vcsPush: false, access: { repo: 'read', aws: 'read' }, platformTools: '*' };
  const { claim, narrowed } = claimOfV0(v0Run('prompt-edit-full.json'), { ...TRUSTED, ceiling });
  assert.deepEqual(narrowed, ['shell', 'fsWrite', 'web', 'vcsPush', `grant:repo:${REPO}`]);
  ['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch'].forEach((t) => assert.ok(!claim.tools.allowed.includes(t), t));
  assert.equal(claim.resources?.[0]?.access, 'read');
  const greedy = clone(v0Run('prompt-read-full.json'));
  Object.assign(toolsetOf(greedy), { shell: 'full', fsWrite: true });
  const read = claimOfV0(greedy, TRUSTED);
  assert.deepEqual(read.narrowed, ['profile:read']);
  assert.ok(!read.claim.tools.allowed.includes('Bash') && !read.claim.tools.allowed.includes('Edit'));
});

test('la aws: un grant de `default` expuesto es un recurso del run; sin grant, el claim manda igual (y la aws se aísla)', () => {
  const raw = clone(v0Run('prompt-read-full.json'));
  (toolsetOf(raw).grants as Obj[]).push({ type: 'aws', key: 'default', access: 'read' });
  (raw.resources as Obj[]).push({ type: 'aws', key: 'default', params: { region: 'eu-west-1' } });
  const { claim } = claimOfV0(raw, { ...TRUSTED, expose: { repo: '*', aws: ['default'] } });
  assert.deepEqual(claim.resources?.find((r) => r.type === 'aws'), { type: 'aws', key: 'default', access: 'read', params: { region: 'eu-west-1' } });
  rejected(() => claimOfV0(raw, { ...TRUSTED, expose: { repo: '*', aws: ['123456789012'] } }), CLAIM_REJECT.notExposed);
});

// --- de punta a punta contra un server v0 de verdad ---

interface Seen {
  path: string;
  protocol: string | undefined;
  body: Obj;
}

interface FakeV0 {
  url: string;
  seen: Seen[];
  cancel: boolean;
  close(): Promise<void>;
}

// lo que cambia de un fake a otro: el discovery (sobre el de siempre) y los bytes de cada adjunto por su ordinal.
interface FakeV0Options {
  doc?: Obj;
  files?: Readonly<Record<string, Buffer>>;
}

// server v0 mínimo: discovery, token oauth, claim (un run y luego nada), lease, events, result (el segundo del mismo
// segmento, duplicate), las conversaciones de la extensión y la bajada de adjuntos.
function fakeV0(run: (url: string) => Obj, opts: FakeV0Options = {}): Promise<FakeV0> {
  const state: FakeV0 = { url: '', seen: [], cancel: false, close: async () => {} };
  let claimed = false;
  const results = new Set<string>();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', state.url);
      const reply = (data: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json', 'agent-runner-protocol': '0' });
        res.end(JSON.stringify(data));
      };
      if (url.pathname === '/.well-known/agent-runner') return reply(discovery(state.url, opts.doc));
      // el token oauth va como formulario: aquí no se lee.
      if (url.pathname === '/oauth/token') return reply({ access_token: 'tok', refresh_token: 'rb2', expires_in: 3600 });
      const body = (raw ? JSON.parse(raw) : {}) as Obj;
      state.seen.push({ path: url.pathname, protocol: req.headers[PROTOCOL_HEADER] as string | undefined, body });
      if (url.pathname === V0_ENDPOINT.claim) {
        const first = !claimed;
        claimed = true;
        return reply(first ? { run: run(state.url), runner: { id: '7', name: null, paused: false, accepts: ['all'], maxSlots: null } } : { run: null, state: 'idle' });
      }
      const file = /\/runs\/[^/]+\/attachments\/(\d+)$/.exec(url.pathname);
      if (file && opts.files?.[file[1]!]) return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(opts.files[file[1]!]);
      const m = /\/runs\/([^/]+)\/(lease|events|result)$/.exec(url.pathname);
      if (m?.[2] === 'lease') return reply(state.cancel ? { cancel: true, reason: 'canceled' } : { cancel: false });
      if (m?.[2] === 'events') return reply({ accepted: (body.events as unknown[]).length, lastSeq: 1 });
      if (m?.[2] === 'result') {
        const key = `${m[1]}/${String(body.segment)}`;
        const duplicate = results.has(key);
        results.add(key);
        return reply({ run: { id: m[1], status: body.status }, ...(duplicate ? { duplicate: true } : {}) });
      }
      if (url.pathname === DUCKHUNT_EXT_ENDPOINT.conversations) return reply({ open: body.runIds });
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      state.close = () => new Promise((done) => server.close(() => done()));
      resolve(state);
    }),
  );
}

// lo que contesta `claude auth status --json` (la forma de 2.1.346).
const FAKE_AUTH_STATUS = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'persona@example.invalid', orgName: 'org de prueba', orgId: 'org-1' };
const savedEnv = { ...process.env };
let root = '';
let claude: ClaudeInfo = { version: null, supported: new Set() };

// `claude` falso (el preámbulo de fakes/fake-claude.ts): un run anota argv, mcp-config, cwd y lo que ve en él en
// <caso>/spawns.jsonl y contesta un stream-json mínimo, o espera a un fichero (HOLD:<f>) hasta que lo maten.
// `auth status` contesta una cuenta con correo y organización (que nunca deben salir de la máquina).
function writeV0Claude(bin: string): void {
  writeFakeClaude(
    bin,
    `if (args[0] === 'auth') { out(${JSON.stringify(FAKE_AUTH_STATUS)}); process.exit(0); }
const caseDir = caseDirOf(mcpFile);
const cwd = process.cwd();
fs.appendFileSync(path.join(caseDir, 'spawns.jsonl'), JSON.stringify({ argv: args, mcp: fs.readFileSync(mcpFile, 'utf8'), cwd, listing: fs.readdirSync(cwd).sort() }) + '\\n');
const prompt = args[args.length - 1];
const finish = () => {
  out({ type: 'system', subtype: 'init', session_id: 'sess-new', model: 'claude-opus-5-5' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'miro el problema' }], usage: { input_tokens: 3, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000, output_tokens: 97 } } });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: 1794943200, status: 'allowed' } } } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'hecho', total_cost_usd: 0.5, num_turns: 2, session_id: 'sess-new', modelUsage: { 'claude-opus-5-5': { costUSD: 0.5, contextWindow: 1000000 } } });
};
const hold = /HOLD:(\\S+)/.exec(prompt);
if (!hold) finish();
else {
  fs.writeFileSync(hold[1] + '.started', '');
  const wait = () => (fs.existsSync(hold[1]) ? finish() : setTimeout(wait, ${HOLD_POLL_MS}));
  wait();
}
`,
  );
}

async function waitFor(cond: () => boolean): Promise<void> {
  const start = Date.now();
  // i/o secuencial: sondeo hasta que se cumpla.
  while (!cond()) {
    if (Date.now() - start > WAIT_TIMEOUT_MS) throw new Error('timeout esperando');
    await new Promise((r) => setTimeout(r, HOLD_POLL_MS));
  }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-v0-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  writeV0Claude(bin);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  claude = await detectClaude();
});

after(() => {
  process.env = { ...savedEnv };
  fs.rmSync(root, { recursive: true, force: true });
});

// el run v0 del caso: el de prompt-read-no-repo con sus servidores mcp en el fake (dos) y unas listas del server
// que piden más de lo que el toolset da (no deben llegar a claude).
const e2eRun = (prompt: string) => (url: string): Obj => {
  const run = clone(v0Run('prompt-read-no-repo.json'));
  run.id = 'r_e2e';
  run.prompt = prompt;
  run.lease = { heartbeatMs: 1 };
  run.mcpServers = [
    { name: 'duckhunt', url: `${url}/mcp`, token: 'tok-run', expiresAt: 0 },
    { name: 'extra', url: `${url}/mcp-extra`, token: 'tok-extra', expiresAt: 0 },
  ];
  ((run.backend as Obj).claude_code as Obj).allowed = ['Bash', 'Edit'];
  return run;
};

// la config del caso, con beta en el server; `legacy` añade la credencial de duckhunt (falsa: nunca se le habla).
function writeCase(server: FakeV0, slug: string, legacy: boolean): string {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir);
  const configFile = path.join(dir, 'runner.json');
  const ceiling = { shell: 'read', fsWrite: false, memory: false, web: true, vcsPush: false, access: { repo: 'read' } };
  const beta = { protocol: 'agent-runner/0', credential: { baseUrl: server.url, clientId: 'b1', refreshToken: 'rb' }, expose: {}, ceiling };
  const duckhunt = legacy ? { baseUrl: 'https://duckhunt.invalid', clientId: 'c1', refreshToken: 'r1' } : {};
  // canal legacy (t#652): el claude falso lee el prompt del argv; lo endurecido lo cubre el spawn-plan.
  const cfg = { ...duckhunt, label: 'fa', repos: {}, aws: {}, defaults: { claudeTokenChannel: 'legacy' as const }, version: 2, platforms: { beta } };
  fs.writeFileSync(configFile, JSON.stringify(cfg), { mode: 0o600 });
  process.env.DUCKHUNT_RUNNER_CONFIG = configFile;
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
  return dir;
}

async function daemonFor(server: FakeV0, slug: string, opts?: DaemonOptions): Promise<{ d: DaemonInternals; sup: SupervisorInternals; dir: string }> {
  const dir = writeCase(server, slug, true);
  const d = internals(loadConfig()!, opts);
  await d.reloadConfig();
  // lo que hace run() al arrancar, sin el loop ni las señales.
  setClaudeInfo(d, claude);
  allRunConfigDirs().forEach(runConfigDeny);
  setSecretDeny(d, secretPathsDeny(process.env).rules);
  const sup = d.supervisors.get('beta');
  assert.ok(sup, 'la plataforma v0 se supervisa sin `trusted`: su techo se aplica');
  return { d, sup, dir };
}

type Spawn = { argv: string[]; mcp: string; cwd: string; listing: string[] };
const spawnsOf = (dir: string): Spawn[] => fs.readFileSync(path.join(dir, 'spawns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Spawn);
const flagOf = (argv: readonly string[], flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const MEAL = Buffer.from('los bytes de la foto de la comida');
// el run del caso con adjuntos (0.39): el primero casa con sus bytes, el segundo anuncia otro sha256; `toolset` encima.
const attachmentsRun = (toolset: Obj) => (url: string): Obj => {
  const run = e2eRun(`estima ${V0_ATTACHMENTS_DIR_TOKEN}/1-meal.jpg`)(url);
  const files = [v0File(1, 'meal.jpg', { size: MEAL.length, sha256: sha256(MEAL) }), v0File(2, 'otra.jpg', { size: MEAL.length, sha256: 'b'.repeat(64) })];
  return { ...run, effort: 'high', attachments: { files }, policy: { ...(run.policy as Obj), toolset: { ...toolsetOf(run), ...toolset } } };
};
const WITH_ATTACHMENT_ROUTE = { endpoints: { ...V0_ENDPOINT, ...V0_OPTIONAL_ENDPOINT } };

test('de punta a punta: discovery → claim → lease → events → result, con las tools del render y un result duplicado sin reintentos', async (t) => {
  t.mock.method(console, 'log', () => {});
  const server = await fakeV0(e2eRun('mira qué falla'));
  try {
    const { d, sup, dir } = await daemonFor(server, 'e2e');
    assert.equal(await d.pollOnce(sup), true, 'reclamó el run');
    await waitFor(() => server.seen.some((s) => s.path.endsWith('/result')));
    assert.ok(server.seen.every((s) => s.protocol === '0'), 'la cabecera de versión en toda petición de v0');
    const claim = server.seen.find((s) => s.path === V0_ENDPOINT.claim)!.body;
    assert.deepEqual((claim.backend as Obj).id, 'claude_code');
    assert.ok((claim.features as string[]).includes('toolset_v1'));
    assert.deepEqual(claim.resources, [
      { type: 'repo', keys: [] },
      { type: 'aws', keys: [] },
    ]);
    assert.ok(server.seen.some((s) => s.path === '/api/runner/v0/runs/r_e2e/events'), 'el feed por el id público');
    const result = server.seen.find((s) => s.path.endsWith('/result'))!.body;
    assert.deepEqual([result.segment, result.status, result.result], [1, 'done', 'hecho']);
    assert.deepEqual(result.session, { handle: 'sess-new', resumed: false });
    assert.equal((result.usage as Obj).costUsd, 0.5);
    // los límites de la cuenta (usage-limits.ts) viajan en la raíz del result, nunca dentro de usage.
    const limits = result.limits as Obj;
    assert.deepEqual([limits.backend, (limits.windows as Obj[])[0]!.id, (limits.windows as Obj[])[0]!.resetsAt, (limits.windows as Obj[])[0]!.windowMins], ['claude_code', 'five_hour', 1_794_943_200_000, 300]);
    assert.equal('limits' in (result.usage as Obj), false);
    // el contexto del segmento (t#682) viaja dentro de usage.
    assert.deepEqual((result.usage as Obj).context, { usedTokens: 42_100, windowTokens: 1_000_000 });
    const [spawn] = spawnsOf(dir);
    const allowed = spawn!.argv[spawn!.argv.indexOf('--allowedTools') + 1]!.split(',');
    assert.ok(!allowed.includes('Bash') && !allowed.includes('Edit'), 'las listas del claim nunca llegan a claude');
    assert.ok(allowed.includes('mcp__duckhunt__duckhunt-run-reply') && allowed.includes('mcp__extra__duckhunt-run-reply'), 'las tools de la plataforma en sus dos servidores');
    assert.deepEqual(Object.keys((JSON.parse(spawn!.mcp) as { mcpServers: Obj }).mcpServers), ['duckhunt', 'extra']);
    // el mismo result otra vez: la plataforma responde duplicate y el daemon no reintenta.
    const before = server.seen.length;
    await sup.platform.result('r_e2e', { status: 'done', segment: 1 });
    assert.equal(server.seen.length, before + 1);
    // el progreso sale en el lease, con el contexto de lo que va de segmento (t#682).
    await sup.platform.progress('r_e2e', 3, { segment: 1 }, { context: { usedTokens: 9_000, windowTokens: null, compactions: 1 } });
    assert.deepEqual(server.seen.at(-1), { path: '/api/runner/v0/runs/r_e2e/lease', protocol: '0', body: { segment: 1, toolCalls: 3, context: { usedTokens: 9_000, windowTokens: null, compactions: 1 } } });
    // los límites de la cuenta también salen en el lease, en la raíz.
    const seen = { backend: 'claude_code', observedAt: 1, windows: [{ id: 'five_hour', usedRatio: 0.5, resetsAt: null, windowMins: 300 }] };
    await sup.platform.progress('r_e2e', 4, { segment: 1 }, { limits: seen });
    assert.deepEqual(server.seen.at(-1)!.body, { segment: 1, toolCalls: 4, limits: seen });
  } finally {
    await server.close();
  }
});

test('de punta a punta: un cancel de la plataforma mata el run en un latido y el result sale como canceled', async (t) => {
  t.mock.method(console, 'log', () => {});
  const hold = path.join(root, 'cancel-hold');
  const server = await fakeV0(e2eRun(`espera HOLD:${hold}`));
  try {
    const { d, sup } = await daemonFor(server, 'cancel');
    await d.pollOnce(sup);
    await waitFor(() => fs.existsSync(`${hold}.started`));
    const start = Date.now();
    server.cancel = true;
    await waitFor(() => server.seen.some((s) => s.path.endsWith('/result')));
    assert.ok(Date.now() - start < CANCEL_WITHIN_MS, 'atendido en un latido');
    const result = server.seen.find((s) => s.path.endsWith('/result'))!.body;
    assert.equal(result.status, 'canceled');
  } finally {
    await server.close();
  }
});

test('una máquina solo de esta plataforma (0.49.0): sin las claves de duckhunt, el daemon arranca, reclama, ejecuta y publica el result', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: unknown) => void logs.push(String(line)));
  t.mock.method(console, 'warn', () => {});
  const server = await fakeV0(e2eRun('mira qué falla'));
  const dir = writeCase(server, 'v0-only', false);
  const daemon = new RunnerDaemon(loadDaemonConfig()!);
  const d = daemon as unknown as DaemonInternals;
  assert.equal(d.supervisors.size, 0, 'sin credencial de duckhunt no hay cable duckhunt-42');
  const running = daemon.run();
  try {
    await waitFor(() => server.seen.some((s) => s.path.endsWith('/result')));
    assert.ok(d.supervisors.has('beta') && !d.supervisors.has('duckhunt'));
    assert.ok(logs.some((l) => l.includes(`· fa → beta ${server.url} (`)), 'el arranque dice adónde reclama');
    const result = server.seen.find((s) => s.path.endsWith('/result'))!.body;
    assert.deepEqual([result.segment, result.status, result.result], [1, 'done', 'hecho']);
    assert.equal(spawnsOf(dir).length, 1, 'un claude para el run');
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'runner.json'), 'utf8')) as Obj;
    assert.ok(!('baseUrl' in stored) && !('clientId' in stored) && !('machineId' in stored), 'ni una credencial ni un machine id de duckhunt');
    assert.equal((stored.platforms as Record<string, Obj>).beta!.protocol, 'agent-runner/0');
  } finally {
    daemon.stop();
    assert.equal(await running, 0);
    await server.close();
  }
});

test('de punta a punta (0.39): adjuntos por su ruta (el que no casa, fuera), esfuerzo al argv, lectura acotada en su carpeta, borrada tras el result sin extensión de conversaciones, y backend.info sin correo', async (t) => {
  t.mock.method(console, 'log', () => {});
  const server = await fakeV0(attachmentsRun({ shell: 'none', fsRead: false }), { doc: { ...WITH_ATTACHMENT_ROUTE, extensions: [] }, files: { '1': MEAL, '2': MEAL } });
  try {
    const { d, sup, dir } = await daemonFor(server, 'attachments');
    // los settings de usuario del caso, no los de la máquina: sin fichero, nada que espejar.
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude-config');
    const folder = attachmentsPath('beta', 'r_e2e');
    await d.pollOnce(sup);
    await waitFor(() => sup.leases.size === 0 && server.seen.some((s) => s.path.endsWith('/result')));
    // la cuenta de claude: solo método y proveedor, porque el discovery lista backend_info.
    const claim = server.seen.find((s) => s.path === V0_ENDPOINT.claim)!.body;
    assert.deepEqual((claim.backend as Obj).info, { auth_method: 'claude.ai', api_provider: 'firstParty' });
    assert.ok(!JSON.stringify(claim).includes('persona@example.invalid') && !JSON.stringify(claim).includes('org de prueba'));
    // cada adjunto por su ordinal, con el token del run.
    assert.deepEqual(server.seen.filter((s) => s.path.includes('/attachments/')).map((s) => s.path), ['/api/runner/v0/runs/r_e2e/attachments/1', '/api/runner/v0/runs/r_e2e/attachments/2']);
    const [spawn] = spawnsOf(dir);
    // la carpeta es el cwd, con el adjunto que casa y sin el otro (ni su bajada a medias).
    assert.equal(spawn!.cwd, folder);
    assert.deepEqual(spawn!.listing, ['1-meal.jpg']);
    assert.equal(spawn!.argv.at(-1), `estima ${folder}/1-meal.jpg`, 'el token del cable v0, sustituido');
    assert.equal(flagOf(spawn!.argv, '--effort'), 'high');
    const denied = flagOf(spawn!.argv, '--disallowedTools')!.split(',');
    assert.ok(!denied.includes('Read') && denied.includes('Grep') && denied.includes('Glob'), 'Read sin ruta, fuera del deny; Grep y Glob, negadas');
    assert.ok(!flagOf(spawn!.argv, '--allowedTools')!.split(',').includes('Read'), 'y nunca al allow: su alcance es el cwd');
    const feed = JSON.stringify(server.seen.filter((s) => s.path.endsWith('/events')).map((s) => s.body));
    assert.match(feed, /adjunto 2 \(otra\.jpg\) sin bajar: el sha256 no casa/);
    assert.match(feed, /adjuntos: 1 de 2 en la carpeta del run/);
    // sin la extensión de conversaciones, la carpeta no espera al barrido.
    assert.equal(fs.existsSync(folder), false);
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
    await server.close();
  }
});

test('de punta a punta (0.39): unos settings de usuario con Read entera no se pueden acotar: Read sigue negada y se avisa; los directorios adicionales, al deny', async (t) => {
  t.mock.method(console, 'log', () => {});
  const run = attachmentsRun({ shell: 'none', fsRead: false });
  const cases: [string, Obj, (denied: string[]) => boolean][] = [
    ['scoped-bare', { permissions: { allow: ['Read'] } }, (denied) => denied.includes('Read')],
    ['scoped-dirs', { permissions: { allow: ['Read(~/notas/**)'], additionalDirectories: ['/srv/datos'] } }, (denied) => !denied.includes('Read') && denied.includes('Read(~/notas/**)') && denied.includes('Read(//srv/datos/**)')],
  ];
  // i/o secuencial: un caso tras otro (el env es del proceso).
  for (const [slug, settings, holds] of cases) {
    const server = await fakeV0(run, { doc: WITH_ATTACHMENT_ROUTE, files: { '1': MEAL } });
    try {
      const { d, sup, dir } = await daemonFor(server, slug);
      process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude-config');
      fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
      fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify(settings));
      await d.pollOnce(sup);
      await waitFor(() => sup.leases.size === 0 && server.seen.some((s) => s.path.endsWith('/result')));
      const [spawn] = spawnsOf(dir);
      assert.equal(spawn!.cwd, attachmentsPath('beta', 'r_e2e'), `${slug}: el cwd, la carpeta igual`);
      assert.ok(holds(flagOf(spawn!.argv, '--disallowedTools')!.split(',')), slug);
      const feed = JSON.stringify(server.seen.filter((s) => s.path.endsWith('/events')).map((s) => s.body));
      assert.equal(/no se leen de su carpeta/.test(feed), slug === 'scoped-bare', `${slug}: el aviso solo sin acotar`);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      await server.close();
    }
  }
});

test('de punta a punta (0.39): con la extensión de conversaciones los adjuntos esperan al barrido, un run que lee ficheros trabaja en el scratch y sin backend_info en el discovery el claim no lleva la cuenta', async (t) => {
  t.mock.method(console, 'log', () => {});
  const features = Object.values(V0_FEATURE).filter((f) => f !== V0_FEATURE.backendInfo);
  const server = await fakeV0(attachmentsRun({}), { doc: { ...WITH_ATTACHMENT_ROUTE, features }, files: { '1': MEAL } });
  try {
    const { d, sup, dir } = await daemonFor(server, 'attachments-kept');
    await d.pollOnce(sup);
    await waitFor(() => sup.leases.size === 0 && server.seen.some((s) => s.path.endsWith('/result')));
    const claim = server.seen.find((s) => s.path === V0_ENDPOINT.claim)!.body;
    assert.equal('info' in (claim.backend as Obj), false);
    const [spawn] = spawnsOf(dir);
    assert.equal(spawn!.cwd, scratchPath('beta'));
    assert.ok(['Read', 'Grep', 'Glob'].every((tool) => flagOf(spawn!.argv, '--allowedTools')!.split(',').includes(tool)));
    assert.deepEqual(fs.readdirSync(attachmentsPath('beta', 'r_e2e')), ['1-meal.jpg']);
  } finally {
    await server.close();
  }
});

// --- varios backends (0.46, t#440 P15) ---

const ALL_ATTESTED: readonly BackendAttestationClaim[] = Object.values(BACKEND_ATTESTATION).map((id) => ({ id, by: ATTESTATION_EVIDENCE.conformance }));
const announced = (id: string, attestations = ALL_ATTESTED): BackendAnnounce => ({ id, version: '1.0.0', capabilities: [], attestations });

test('a una plataforma v0 solo se le ofrece un backend que atesta lectura y edición sin nadie delante, y ninguno con tope diario en usd', () => {
  const claude = announced(V0_BACKEND.claudeCode, []);
  const codex = announced(V0_BACKEND.codex);
  assert.deepEqual(platformBackends([claude, codex], {}), [V0_BACKEND.codex]);
  assert.deepEqual(platformBackends([claude, codex], undefined), [V0_BACKEND.codex]);
  assert.deepEqual(platformBackends([claude, codex], { budgetUsdPerDay: 5 }), []);
  assert.deepEqual(platformBackends([claude, { ...codex, unsupported: 'versión sin verificar' }], {}), []);
  [BACKEND_ATTESTATION.noRepoExec, BACKEND_ATTESTATION.vcsPushDeny].forEach((id) =>
    assert.deepEqual(platformBackends([claude, announced(V0_BACKEND.opencode, ALL_ATTESTED.filter((a) => a.id !== id))], {}), [], id),
  );
  assert.deepEqual(platformBackends(null, {}), []);
});

test('claim v0 (0.46): el backend del run solo si se ofrece y sin tope en usd; la sesión, solo si es de ese backend', () => {
  const e = { ...TRUSTED, backends: [V0_BACKEND.codex] };
  const run = (patch: Obj): Obj => ({ ...v0Run('prompt-edit-checkout-read-only.json'), ...patch });
  const codexSession = { backend: V0_BACKEND.codex, handle: 'th-1' };
  const { claim } = claimOfV0(run({ backendId: V0_BACKEND.codex, session: codexSession }), e);
  assert.deepEqual([claim.run.backend, claim.run.sessionId, claim.toolsetShadow], [V0_BACKEND.codex, 'th-1', null]);
  assert.equal(claimOfV0(run({ backendId: V0_BACKEND.codex, session: { backend: V0_BACKEND.claudeCode, handle: 's-1' } }), e).claim.run.sessionId, null);
  const plain = claimOfV0(run({ session: codexSession }), e).claim.run;
  assert.deepEqual([plain.backend, plain.sessionId], [null, null], 'sin backendId, claude: la sesión de codex no es suya');
  assert.equal(claimOfV0(run({ backendId: V0_BACKEND.claudeCode }), e).claim.run.backend, null);
  rejected(() => claimOfV0(run({ backendId: V0_BACKEND.opencode }), e), CLAIM_REJECT.backend);
  rejected(() => claimOfV0(run({ backendId: 7 }), e), CLAIM_REJECT.backend);
  rejected(() => claimOfV0(run({ backendId: V0_BACKEND.codex }), TRUSTED), CLAIM_REJECT.backend);
  const policy = run({}).policy as Obj;
  rejected(() => claimOfV0(run({ backendId: V0_BACKEND.codex, policy: { ...policy, limits: { ...(policy.limits as Obj), budgetUsd: 1 } } }), e), CLAIM_REJECT.backend);
});

// un codex falso que lo atesta todo y apunta lo que le llega.
class FakeCodex implements AgentDriver {
  readonly id = V0_BACKEND.codex;
  readonly command = 'fake-codex';
  readonly version = '0.177.4';
  readonly runs: (string | null)[] = [];
  async detect(): Promise<void> {}
  start(): void {}
  enabled(): boolean {
    return true;
  }
  capabilities(): string[] {
    return [RUNNER_CAPABILITY.prompt, RUNNER_CAPABILITY.model, RUNNER_CAPABILITY.readShell];
  }
  attestations(): readonly BackendAttestationClaim[] {
    return ALL_ATTESTED;
  }
  prepare(): PreparedSegment {
    return { dispose: () => {} };
  }
  async run(spec: SegmentSpec): Promise<SegmentOutcome> {
    this.runs.push(spec.claim.run.backend);
    return { report: { status: 'done', result: 'hecho por codex', sessionId: 'th-new' }, facts: { killedBy: null, exitCode: 0, isError: false, subtype: null }, toolsByName: {}, commands: () => null };
  }
}

test('de punta a punta (0.46): con codex en el discovery se anuncia con sus features y su run corre en codex; sin él, el claim de siempre', async (t) => {
  t.mock.method(console, 'log', () => {});
  const withCodex = await fakeV0((url) => ({ ...e2eRun('mira qué falla')(url), backendId: V0_BACKEND.codex }), { doc: { backends: [V0_BACKEND.claudeCode, V0_BACKEND.codex] } });
  const claudeOnly = await fakeV0(e2eRun('mira qué falla'));
  try {
    const codex = new FakeCodex();
    const { d, sup } = await daemonFor(withCodex, 'e2e-codex', { drivers: [new ClaudeDriver(), codex] });
    assert.equal(await d.pollOnce(sup), true);
    await waitFor(() => withCodex.seen.some((s) => s.path.endsWith('/result')));
    const backends = withCodex.seen.find((s) => s.path === V0_ENDPOINT.claim)!.body.backends as Obj[];
    assert.deepEqual(backends.map((b) => b.id), [V0_BACKEND.claudeCode, V0_BACKEND.codex], 'el principal delante');
    assert.deepEqual(backends[1], { id: V0_BACKEND.codex, version: '0.177.4', features: ['model', 'backend.codex.read_shell'], attestations: ALL_ATTESTED });
    assert.deepEqual(codex.runs, [V0_BACKEND.codex]);
    const result = withCodex.seen.find((s) => s.path.endsWith('/result'))!.body;
    assert.deepEqual([result.status, result.result, result.session], ['done', 'hecho por codex', { handle: 'th-new', resumed: false }]);

    const plain = await daemonFor(claudeOnly, 'e2e-claude-only', { drivers: [new ClaudeDriver(), new FakeCodex()] });
    await plain.d.pollOnce(plain.sup);
    assert.equal('backends' in claudeOnly.seen.find((s) => s.path === V0_ENDPOINT.claim)!.body, false);
    await waitFor(() => claudeOnly.seen.some((s) => s.path.endsWith('/result')));
  } finally {
    await withCodex.close();
    await claudeOnly.close();
  }
});
