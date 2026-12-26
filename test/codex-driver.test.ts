// codex de verdad en el daemon (t#440 P8), con un `codex` falso que es el app-server de las pruebas por stdio: con
// `defaults.backends.codex.mode: "on"` y un registro de `backends verify codex` en PASS para ESE binario, el claim anuncia
// codex con sus capabilities y atestaciones; un run con `run.backend: codex` escribe su home, lista las tools de la
// plataforma con el token (que nunca llega a codex), corre el turno y cierra con su informe. sin registro, o con una
// puerta en FAIL, codex no se anuncia ni corre.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test, type TestContext } from 'node:test';
import { CODEX_MODE } from '../src/backends/codex/codex-mode.js';
import { GATE_VERDICT } from '../src/backends/codex/verify/codex-gate-verdict.js';
import { CODEX_GATES } from '../src/backends/codex/verify/codex-gates.js';
import { VERIFY_CACHE_BACKEND, VERIFY_RECORD_VERSION, verifyHarnessId, verifyKey, writeVerifyCache, type CodexVerifyRecord } from '../src/backends/codex/verify/codex-verify.js';
import { parseClaim, type ClaimResponse } from '../src/claim.js';
import { OPTIONAL_FLAGS } from '../src/claude.js';
import { configPath, loadConfig, type RunnerConfig } from '../src/config.js';
import { binarySha256 } from '../src/conformance/cli-binary.js';
import { hostOs } from '../src/conformance/conformance-cache.js';
import { backendsRoot } from '../src/paths.js';
import { RunLease } from '../src/run-lease.js';
import { TOOLSET_V1, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';
import { internals, legacyOf, setClaudeInfo } from './daemon-harness.js';
import { fakeFactories, type FakePlatform } from './fake-platform.js';
import { writeFakeClaude } from './fakes/fake-claude.js';
import { FAKE_CODEX_VERIFIED, writeFakeCodex } from './fakes/fake-codex.js';
import type { ScriptedRequest } from './fakes/fake-codex-app-server.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
const TOKEN = 'TOKEN_MARKER_c0d3';
const TOOLSET: ToolsetV1 = { v: TOOLSET_V1, shell: 'full', fsWrite: true, memory: false, web: false, vcsPush: false, grants: [{ type: 'repo', key: 'org/api', access: 'full' }], platformTools: ['duckhunt-run-reply'] };
const HOST_FACTS = { hasAws: false, bypassPermissions: true, remoteRepoEdits: undefined, toolsetRender: undefined, browser: false };
const item = (method: string, it: Record<string, unknown>): ScriptedRequest => ({ method, params: { threadId: 'thr_1', turnId: 'turn_1', item: it }, notification: true });
const SCRIPT: ScriptedRequest[] = [
  item('item/started', { id: 'c1', type: 'commandExecution', command: "/usr/bin/bash -lc 'ls'", commandActions: [], cwd: '/x', status: 'inProgress' }),
  { method: 'item/tool/call', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'd1', tool: 'duckhunt-run-reply', arguments: { body: 'hecho' } } },
  item('item/completed', { id: 'm1', type: 'agentMessage', text: 'hecho con codex' }),
];
const realPath = process.env.PATH;
let root = '';
let bin = '';

const cfg = (): RunnerConfig => ({
  baseUrl: 'https://duckhunt.test',
  clientId: 'c1',
  refreshToken: 'r1',
  label: 'fa',
  machineId: 'm-1',
  repos: {},
  aws: {},
  defaults: { maxConcurrent: 2, backends: { codex: { mode: CODEX_MODE.on } } },
});

// el kit de edición de claude con run.backend codex y su toolset.
const codexClaim = (): ClaimResponse => {
  const claim = parseClaim(JSON.parse(fs.readFileSync(new URL('claim-kits/prompt-edit-full.json', FIXTURES), 'utf8')) as unknown);
  return {
    ...claim,
    run: { ...claim.run, backend: 'codex' },
    prompt: 'haz algo',
    mcp: { ...claim.mcp, token: TOKEN },
    toolsetShadow: { toolset: TOOLSET, server: { allowed: claim.tools.allowed, disallowed: claim.tools.disallowed, permissionMode: claim.permissionMode } },
  };
};

// el registro de verify del binario falso: todas las puertas con `verdict`, salvo `fail` en FAIL.
async function verified(verdict: string, fail: readonly string[] = [], version = FAKE_CODEX_VERIFIED, failVerdict: string = GATE_VERDICT.fail): Promise<void> {
  const sha = await binarySha256(fs.realpathSync(path.join(bin, 'codex')));
  const record: CodexVerifyRecord = {
    v: VERIFY_RECORD_VERSION,
    backend: VERIFY_CACHE_BACKEND,
    cli: { version, sha256: sha },
    os: hostOs(),
    harness: verifyHarnessId(),
    at: Date.now(),
    results: CODEX_GATES.map((g) => ({ id: g.id, title: g.title, verdict: fail.includes(g.id) ? failVerdict : verdict, reason: '', checks: [], observations: [] })) as CodexVerifyRecord['results'],
    notes: [],
  };
  writeVerifyCache(verifyKey(version, sha, hostOs(), verifyHarnessId()), record);
}

// el mcp de la plataforma falso: initialize, tools/list con dos tools y tools/call; anota las cabeceras de autorización.
function fakeMcp(t: TestContext): string[] {
  const auth: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: { headers: Record<string, string>; body: string }) => {
    auth.push(init.headers.Authorization ?? '');
    const msg = JSON.parse(init.body) as { id?: number; method: string };
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const result =
      msg.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'duckhunt' } }
        : msg.method === 'tools/list'
          ? { tools: [{ name: 'duckhunt-run-reply', description: 'responde', inputSchema: { type: 'object' } }, { name: 'duckhunt-target-delete', description: 'no concedida', inputSchema: { type: 'object' } }] }
          : { content: [{ type: 'text', text: 'ok' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return auth;
}

async function daemon(t: TestContext, name: string): Promise<{ d: ReturnType<typeof internals>; created: Map<string, unknown> }> {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(dir, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
  fs.writeFileSync(configPath(), JSON.stringify(cfg()), { mode: 0o600 });
  const { factories, created } = fakeFactories();
  const d = internals(loadConfig()!, { factories });
  await d.reloadConfig();
  setClaudeInfo(d, { version: '2.1.296', supported: new Set(OPTIONAL_FLAGS) });
  t.mock.method(console, 'log', () => {});
  return { d, created };
}

type Drivers = { drivers: { detect(): Promise<void>; announce(f: object): { id: string; capabilities: string[]; attestations: { id: string }[]; unsupported?: string }[] | null } };

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-codex-driver-'));
  bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  writeFakeClaude(bin, `out({ type: 'result', subtype: 'success', is_error: false, result: 'claude', session_id: 's-1' });\n`);
  writeFakeCodex(bin, { appServer: { script: SCRIPT, opts: { afterAnswers: true } } });
  process.env.PATH = `${bin}${path.delimiter}${realPath}`;
});

afterEach(() => {
  process.exitCode = 0;
});

after(() => {
  process.env.PATH = realPath;
  fs.rmSync(root, { recursive: true, force: true });
});

test('verificado: se anuncia y corre un run de codex con las tools de la plataforma servidas por el daemon', async (t) => {
  const { d, created } = await daemon(t, 'on');
  await verified(GATE_VERDICT.pass);
  const internalsOf = d as unknown as Drivers;
  await internalsOf.drivers.detect();
  const announced = internalsOf.drivers.announce(HOST_FACTS);
  const codex = announced?.find((b) => b.id === 'codex');
  assert.ok(codex, 'codex en los backends del claim');
  assert.deepEqual(codex.capabilities, ['prompt', 'autonomy', 'autonomy_bypass', 'multi_repo', 'extra_repo_changes', 'slash_commands']);
  ['closed_policy', 'strict_mcp', 'control_private', 'process_contained', 'secret_paths'].forEach((a) => assert.ok(codex.attestations.some((x) => x.id === a), a));
  const auth = fakeMcp(t);
  const claim = codexClaim();
  await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  const fake = created.get('duckhunt') as FakePlatform;
  const report = fake.results.at(-1)!.report;
  assert.equal(report.status, 'done', report.error);
  assert.equal(report.result, 'hecho con codex');
  assert.equal(report.sessionId, 'thr_1');
  assert.ok(!('costUsd' in report));
  assert.ok(auth.length > 0 && auth.every((a) => a === `Bearer ${TOKEN}`), 'el token solo va al mcp de la plataforma');
  // lo que vio el app-server: el home, las tools concedidas y ningún token.
  const seen = fs.readFileSync(path.join(bin, 'codex-app-server.jsonl'), 'utf8');
  assert.ok(!seen.includes(TOKEN), 'el token nunca llega a codex');
  const log = (JSON.parse(seen.trim().split('\n').at(-1)!) as { log: { dir: string; message: Record<string, unknown>; schemaErrors?: string[] }[] }).log;
  assert.deepEqual(log.flatMap((l) => l.schemaErrors ?? []), []);
  const start = log.find((l) => l.message.method === 'thread/start')!.message.params as { dynamicTools: { name: string }[] };
  assert.deepEqual(start.dynamicTools.map((x) => x.name), ['duckhunt-run-reply']);
  const homes = fs.readdirSync(path.join(backendsRoot(), 'codex'));
  assert.deepEqual(homes, [`duckhunt.${claim.run.id}`]);
  const calls = fs.readFileSync(path.join(bin, 'codex-calls.jsonl'), 'utf8');
  assert.ok(!calls.includes(TOKEN), 'ni en el argv ni en el env');
});

test('sin registro de verify, o con una puerta en FAIL, codex se anuncia sin soporte, con su motivo, y su run falla neutral', async (t) => {
  const { d, created } = await daemon(t, 'unverified');
  const internalsOf = d as unknown as Drivers;
  await internalsOf.drivers.detect();
  const reason = (): string | undefined => internalsOf.drivers.announce(HOST_FACTS)?.find((b) => b.id === 'codex')?.unsupported;
  assert.equal(reason(), 'unverified');
  const claim = codexClaim();
  await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  assert.equal((created.get('duckhunt') as FakePlatform).results.at(-1)!.report.status, 'failed');
  await verified(GATE_VERDICT.pass, ['G5']);
  await internalsOf.drivers.detect();
  assert.equal(reason(), 'verify_failed:G5', 'process_contained sin demostrar: ninguna clase');
});

test('una versión de codex nueva con el mismo esquema se ofrece solo con todas las puertas en PASS; una conocida pierde solo lo que falla', async (t) => {
  const { d } = await daemon(t, 'new-version');
  const { drivers } = d as unknown as Drivers;
  const announced = async (): Promise<string> => {
    await drivers.detect();
    const codex = drivers.announce(HOST_FACTS)?.find((b) => b.id === 'codex');
    return codex?.unsupported ?? 'on';
  };
  // G17 no es de las atestaciones base ni de las del driver.
  await verified(GATE_VERDICT.pass, ['G17']);
  assert.equal(await announced(), 'on', 'conocida');
  const next = '0.999.0';
  writeFakeCodex(bin, { version: next });
  assert.equal(await announced(), 'unverified');
  await verified(GATE_VERDICT.pass, ['G17'], next);
  assert.equal(await announced(), 'verify_failed:G17');
  await verified(GATE_VERDICT.pass, ['G17'], next, GATE_VERDICT.skip);
  assert.equal(await announced(), `version_unverified:${next}`, 'una puerta sin medir tampoco basta');
  await verified(GATE_VERDICT.pass, [], next);
  assert.equal(await announced(), 'on');
  writeFakeCodex(bin, { version: next, drift: true });
  assert.equal(await announced(), `version_unverified:${next}`, 'con otro esquema, ni se mira el registro');
});
