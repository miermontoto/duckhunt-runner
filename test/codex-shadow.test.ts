// codex en sombra en el daemon (t#440 P7a): con `defaults.backends.codex.mode: "shadow"`, un run de claude corre igual
// byte a byte (argv, env, cwd, mcp-config, informe y registros claimed/closed) que sin el modo, y la auditoría gana UNA
// línea `shadow` por segmento, sin paths, prompt ni token. codex solo se llama para la guarda (--version y el esquema),
// una vez por binario, nunca como app-server; no se escribe ningún home. sin el modo (o con uno inválido) ni se busca el
// binario. y la validación de `defaults.backends`.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test, type TestContext } from 'node:test';
import { AUDIT_EVENT, readAudit, type AuditRecord, type ShadowRecord } from '../src/audit.js';
import { CODEX_MODE, codexModeOf } from '../src/backends/codex/codex-mode.js';
import { parseClaim, type ClaimResponse } from '../src/claim.js';
import { OPTIONAL_FLAGS } from '../src/claude.js';
import { TOOLSET_V1, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';
import { configPath, loadConfig, type RunnerConfig, type RunnerDefaults } from '../src/config.js';
import { backendsRoot } from '../src/paths.js';
import { RunLease } from '../src/run-lease.js';
import { internals, legacyOf, setClaudeInfo } from './daemon-harness.js';
import { fakeFactories, type FakePlatform } from './fake-platform.js';
import { writeFakeClaude } from './fakes/fake-claude.js';
import { FAKE_CODEX_VERIFIED, writeFakeCodex } from './fakes/fake-codex.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
// cada kit con el toolset que trae en sombra (defaults.toolsetRender: false: las listas del claim mandan, el toolset solo
// alimenta las sombras): una lectura, una edición con shell y una que codex ya puede cumplir (sin shell ni tools).
const READ_TOOLSET: ToolsetV1 = { v: TOOLSET_V1, shell: 'read', fsWrite: false, memory: false, web: false, vcsPush: false, grants: [{ type: 'repo', key: 'org/api' }], platformTools: ['duckhunt-run-reply'] };
const EDIT_TOOLSET: ToolsetV1 = { ...READ_TOOLSET, shell: 'full', fsWrite: true, grants: [{ type: 'repo', key: 'org/api', access: 'full' }] };
const PLANNABLE_TOOLSET: ToolsetV1 = { ...EDIT_TOOLSET, shell: 'none', fsRead: false, platformTools: [] };
const KITS: readonly [string, ToolsetV1 | null][] = [
  ['prompt-read-full.json', READ_TOOLSET],
  ['prompt-edit-full.json', EDIT_TOOLSET],
  ['prompt-edit-full.json', PLANNABLE_TOOLSET],
  ['prompt-edit-full.json', null],
];
const TOKEN = 'TOKEN_MARKER_c0d3';
const PROMPT = 'PROMPT_MARKER_5ad';
const SHADOW_WAIT_MS = 10_000;
const POLL_MS = 20;
const realPath = process.env.PATH;
let root = '';
let bin = '';
let noCodexBin = '';
let dir = '';

const cfg = (defaults: RunnerDefaults): RunnerConfig => ({
  baseUrl: 'https://duckhunt.test',
  clientId: 'c1',
  refreshToken: 'r1',
  label: 'fa',
  machineId: 'm-1',
  repos: {},
  aws: {},
  defaults: { maxConcurrent: 2, toolsetRender: false, ...defaults },
});

const claimOf = (kit: string, toolset: ToolsetV1 | null): ClaimResponse => {
  const claim = parseClaim(JSON.parse(fs.readFileSync(new URL(`claim-kits/${kit}`, FIXTURES), 'utf8')) as unknown);
  const shadow = toolset === null ? null : { toolset, server: { allowed: claim.tools.allowed, disallowed: claim.tools.disallowed, permissionMode: claim.permissionMode } };
  return { ...claim, prompt: PROMPT, mcp: { ...claim.mcp, token: TOKEN }, toolsetShadow: shadow };
};

// lo que ve claude y lo que ve el server de un caso, con las rutas del caso normalizadas.
interface Observed {
  spawns: unknown[];
  results: unknown[];
  audit: AuditRecord[];
}

// rutas del caso y el sufijo aleatorio de cada mcp-config.
const normalize = (v: unknown): unknown =>
  JSON.parse(
    JSON.stringify(v)
      .split(dir)
      .join('<case>')
      .replace(/(mcp-\d+-)[0-9a-f]+(\.json)/g, '$1<rand>$2'),
  );
// un registro sin sus tiempos (la espera de turno también es un tiempo).
const timeless = (r: AuditRecord): unknown => {
  const { at: _a, ...rest } = r;
  return { ...rest, ...(r.event === AUDIT_EVENT.closed ? { startedAt: 0, endedAt: 0, durationMs: 0, lockWaitMs: 0 } : {}) };
};

async function waitFor<T>(probe: () => T | null): Promise<T | null> {
  const until = Date.now() + SHADOW_WAIT_MS;
  for (;;) {
    const got = probe();
    if (got !== null || Date.now() > until) return got;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const shadowLines = (): ShadowRecord[] => readAudit(0, 'duckhunt').filter((r): r is ShadowRecord => r.event === AUDIT_EVENT.shadow);
const codexCalls = (where = bin): { args: string[] }[] => {
  const file = path.join(where, 'codex-calls.jsonl');
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[] })
    : [];
};

// un caso: un daemon con esos defaults ejecuta los kits uno tras otro.
async function runCase(t: TestContext, name: string, defaults: RunnerDefaults, expectShadow: number): Promise<Observed> {
  dir = path.join(root, name);
  fs.mkdirSync(dir);
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(dir, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
  fs.writeFileSync(configPath(), JSON.stringify(cfg(defaults)), { mode: 0o600 });
  const { factories, created } = fakeFactories();
  const d = internals(loadConfig()!, { factories });
  await d.reloadConfig();
  setClaudeInfo(d, { version: '2.1.296', supported: new Set(OPTIONAL_FLAGS) });
  for (const [kit, toolset] of KITS) {
    const claim = claimOf(kit, toolset);
    await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  }
  if (expectShadow > 0) assert.ok(await waitFor(() => (shadowLines().length >= expectShadow ? true : null)), `${name}: sin línea shadow`);
  // un respiro por si una sombra que no debía estar llegara tarde.
  await new Promise((r) => setTimeout(r, POLL_MS * 5));
  const spawns = fs.existsSync(path.join(dir, 'spawns.jsonl'))
    ? fs
        .readFileSync(path.join(dir, 'spawns.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as unknown)
    : [];
  const fake = created.get('duckhunt') as FakePlatform;
  t.diagnostic(`${name}: ${spawns.length} lanzamientos`);
  return { spawns: normalize(spawns) as unknown[], results: normalize(fake.results) as unknown[], audit: readAudit(0, 'duckhunt') };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-codex-shadow-'));
  bin = path.join(root, 'bin');
  noCodexBin = path.join(root, 'bin-sin-codex');
  [bin, noCodexBin].forEach((b) => fs.mkdirSync(b));
  // claude falso: anota argv, env, cwd y su mcp-config, y contesta un turno mínimo.
  const body = `const caseDir = caseDirOf(mcpFile);
fs.appendFileSync(path.join(caseDir, 'spawns.jsonl'), JSON.stringify({ argv: args, cwd: process.cwd(), env: process.env, mcp: fs.readFileSync(mcpFile, 'utf8') }) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-test', tools: [] });
out({ type: 'result', subtype: 'success', is_error: false, result: 'hecho', total_cost_usd: 0.1, num_turns: 1, session_id: 's-1' });
`;
  [bin, noCodexBin].forEach((b) => writeFakeClaude(b, body));
  writeFakeCodex(bin);
});

beforeEach((t) => {
  process.env.PATH = `${bin}${path.delimiter}${realPath}`;
  (t as TestContext).mock.method(console, 'log', () => {});
});

afterEach(() => {
  process.env.PATH = realPath;
  process.exitCode = 0;
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('en sombra, el run de claude es el mismo byte a byte y la auditoría gana una línea shadow por segmento', async (t) => {
  const off = await runCase(t, 'off', {}, 0);
  assert.equal(codexCalls().length, 0, 'sin el modo, codex ni se busca');
  const shadow = await runCase(t, 'shadow', { backends: { codex: { mode: CODEX_MODE.shadow } } }, KITS.length);
  assert.equal(off.spawns.length, KITS.length);
  assert.deepEqual(shadow.spawns, off.spawns, 'argv, env, cwd y mcp-config de claude');
  assert.deepEqual(shadow.results, off.results, 'lo que ve el server');
  assert.deepEqual(
    shadow.audit.filter((r) => r.event !== AUDIT_EVENT.shadow).map(timeless),
    off.audit.map(timeless),
    'claimed y closed',
  );
  const lines = shadowLines();
  assert.equal(lines.length, KITS.length);
  lines.forEach((l) => {
    assert.equal(l.backend, 'codex');
    assert.equal(l.version, FAKE_CODEX_VERIFIED);
    assert.match(l.outcome, /^(planned|gap:[a-z_:,]+|unsupported:[a-z_:.0-9]+)$/);
    const text = JSON.stringify(l);
    [TOKEN, PROMPT, dir, os.homedir()].forEach((m) => assert.ok(!text.includes(m), `la línea no lleva ${m}`));
  });
  // por segmento: la lectura y la edición con tools de la plataforma no las cumple codex hoy (lectura con shell, canal
  // del token); la shell ya no es un hueco: el plan lleva sus rutas negadas a nivel de SO (P7c). la que no tiene shell ni
  // tools, sí; sin toolset, tampoco.
  assert.deepEqual(
    lines.map((l) => [l.outcome, l.planSha256 !== null]),
    [
      ['gap:read_tools,platform_tools', false],
      ['gap:platform_tools', false],
      ['planned', true],
      ['gap:no_toolset', false],
    ],
  );
  // la guarda una sola vez para el binario, y nunca el app-server.
  assert.deepEqual(
    codexCalls().map((c) => c.args.slice(0, 2).join(' ')),
    ['--version', 'app-server generate-json-schema'],
  );
  assert.equal(fs.existsSync(path.join(backendsRoot(), 'codex')), false, 'en sombra no se escribe ningún home');
});

test('sin codex en el PATH: unsupported:not_installed, el run sigue', async (t) => {
  process.env.PATH = `${noCodexBin}${path.delimiter}/nonexistent`;
  const o = await runCase(t, 'absent', { backends: { codex: { mode: CODEX_MODE.shadow } } }, KITS.length);
  assert.ok(o.results.every((r) => (r as { report: { status: string } }).report.status === 'done'));
  assert.deepEqual(
    shadowLines().map((l) => l.outcome),
    KITS.map(() => 'unsupported:not_installed'),
  );
});

test('un modo inválido: apagado con un aviso, sin línea shadow y sin llamar a codex', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const before = codexCalls().length;
  await runCase(t, 'invalid', { backends: { codex: { mode: 'yolo' } } } as unknown as RunnerDefaults, 0);
  assert.equal(shadowLines().length, 0);
  assert.equal(codexCalls().length, before);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('defaults.backends')));
});

test('codexModeOf: solo { codex: { mode: "shadow" | "on" } } lo enciende', () => {
  assert.deepEqual(codexModeOf(undefined), { mode: 'off', warning: null });
  assert.deepEqual(codexModeOf({}), { mode: 'off', warning: null });
  assert.deepEqual(codexModeOf({ codex: {} }), { mode: 'off', warning: null });
  assert.deepEqual(codexModeOf({ codex: { mode: 'shadow' } }), { mode: 'shadow', warning: null });
  assert.deepEqual(codexModeOf({ codex: { mode: 'on' } }), { mode: 'on', warning: null });
  for (const bad of [{ codex: { mode: 'yolo' } }, { codex: { mode: 'shadow', auth: 'x' } }, { codex: 'shadow' }, { opencode: {} }, 'shadow', []]) {
    const got = codexModeOf(bad);
    assert.equal(got.mode, 'off', JSON.stringify(bad));
    assert.match(got.warning ?? '', /defaults\.backends/);
  }
});

test('codex nunca es un backend reclamable: ni se anuncia ni se encuentra para un run', async (t) => {
  await runCase(t, 'claimable', { backends: { codex: { mode: CODEX_MODE.shadow } } }, KITS.length);
  const { factories } = fakeFactories();
  const d = internals(loadConfig()!, { factories }) as unknown as { drivers: { announce(f: object): unknown; find(id: string): unknown } };
  assert.equal(d.drivers.announce({ hasAws: false, bypassPermissions: true, remoteRepoEdits: undefined, toolsetRender: undefined, browser: false }), null);
  assert.equal(d.drivers.find('codex'), null);
});
