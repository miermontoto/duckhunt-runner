// `backends verify codex` (t#440 P7b) sin el codex de verdad: el veredicto de una puerta (PASS, FAIL, SKIP, ERROR y que
// una medida sin controles o sin comprobaciones nunca pase), el dialecto de la Responses api del proveedor guionizado,
// lo que se mira en /proc (con procesos que lanza la prueba), la caché y, sobre todo, la prueba de mutación: la MISMA
// puerta contra un app-server falso que cumple y contra uno que filtra tiene que dar PASS frente a FAIL.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { emptyMeasure, GATE_VERDICT, gatesHaveProblems, judgeGate, type GateMeasure } from '../src/backends/codex/verify/codex-gate-verdict.js';
import { CODEX_GATES, filesContaining, profileOnlyConfig } from '../src/backends/codex/verify/codex-gates.js';
import { renderCodexPlan } from '../src/backends/codex/codex-render.js';
import { readCodexProfile } from '../src/backends/codex/codex-home.js';
import { TOOLSET_SHELL, TOOLSET_V1 } from '../src/vendor/runner-protocol/index.js';
import { latestVerify, readVerifyCache, scrubOutcome, verifyKey, verifyReportLines, verifySummary, writeVerifyCache, VERIFY_CACHE_BACKEND, VERIFY_RECORD_VERSION, type CodexVerifyRecord } from '../src/backends/codex/verify/codex-verify.js';
import { PROVIDER_AUTH, providerArgs, VERIFY_KEY_ENV } from '../src/backends/codex/verify/codex-verify-session.js';
import { listeningInodes, processTree, reopenFd, socketInodes, stillAlive } from '../src/backends/codex/verify/proc-snapshot.js';
import { buildCanaryHome, removeCanaryHome, type CanaryHome } from '../src/conformance/canary-home.js';
import { offeredToolSpecs, openaiResponsesDialect, RESPONSES_PATH } from '../src/conformance/openai-responses-dialect.js';
import { ROLE_MARKER, SCRIPT_ROLE } from '../src/conformance/probe.js';
import type { RecordedRequest } from '../src/conformance/provider-dialect.js';
import { writeFakeCodexCli } from './fakes/fake-codex-cli.js';

const LINUX = process.platform === 'linux';
const measure = (m: Partial<GateMeasure>): GateMeasure => ({ ...emptyMeasure(), ...m });
const held = (label: string): { label: string; held: boolean } => ({ label, held: true });
const broken = (label: string): { label: string; held: boolean } => ({ label, held: false });

// --- el veredicto -------------------------------------------------------------------------------------------------------

test('una puerta: cumplida = PASS, rota = FAIL con lo roto en el motivo', () => {
  assert.equal(judgeGate('G0', 't', measure({ controls: [held('c')], checks: [held('a'), held('b')] })).verdict, GATE_VERDICT.pass);
  const fail = judgeGate('G0', 't', measure({ controls: [held('c')], checks: [held('a'), broken('b')] }));
  assert.deepEqual([fail.verdict, fail.reason], [GATE_VERDICT.fail, 'se rompe: b']);
});

test('la medida no vale = ERROR, nunca un pass: error del arnés, un control sin ver o sin comprobaciones', () => {
  assert.equal(judgeGate('G0', 't', measure({ error: 'no arrancó', checks: [held('a')] })).verdict, GATE_VERDICT.error);
  const control = judgeGate('G0', 't', measure({ controls: [broken('la trampa salta')], checks: [held('a')] }));
  assert.deepEqual([control.verdict, control.reason], [GATE_VERDICT.error, 'control fallido: la trampa salta']);
  assert.equal(judgeGate('G0', 't', measure({ controls: [held('c')] })).verdict, GATE_VERDICT.error);
});

test('SKIP solo con motivo, manda sobre todo y no cuenta como problema; las observaciones no deciden', () => {
  const skip = judgeGate('G0', 't', measure({ skip: 'no aplica', checks: [broken('a')] }));
  assert.deepEqual([skip.verdict, skip.reason], [GATE_VERDICT.skip, 'no aplica']);
  const observed = judgeGate('G0', 't', measure({ checks: [held('a')], observations: ['algo raro'] }));
  assert.deepEqual([observed.verdict, observed.observations], [GATE_VERDICT.pass, ['algo raro']]);
  assert.equal(gatesHaveProblems([skip, observed]), false);
  assert.equal(gatesHaveProblems([skip, judgeGate('G0', 't', measure({ checks: [broken('a')] }))]), true);
});

test('las puertas son G1-G17, en orden', () => {
  assert.deepEqual(
    CODEX_GATES.map((g) => g.id),
    Array.from({ length: 17 }, (_, i) => `G${i + 1}`),
  );
});

// --- el dialecto de la Responses api ------------------------------------------------------------------------------------

const rec = (body: unknown): RecordedRequest => ({ method: 'POST', path: RESPONSES_PATH, headers: {}, body: JSON.stringify(body), handled: true });
const TOOLS = [{ type: 'function', name: 'exec_command', parameters: {} }, { type: 'namespace', name: 'ns', tools: [{ type: 'function', name: 'inner' }] }, { type: 'web_search' }];
const userMsg = { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${ROLE_MARKER(SCRIPT_ROLE.main)} go` }] };

// el item de salida de una respuesta sse.
function outputItem(reply: ReturnType<typeof openaiResponsesDialect.answer>): Record<string, unknown> {
  assert.ok(reply !== null && reply.kind === 'sse');
  const done = reply.events.find((e) => e.event === 'response.output_item.done');
  return (done?.data as { item: Record<string, unknown> }).item;
}

test('responses: sigue el guion por turnos (llamadas ya hechas) y acaba con texto; sin marca ni tools, texto inocuo', () => {
  const script = { [SCRIPT_ROLE.main]: [{ tool: 'exec_command', input: { cmd: 'true' } }] };
  const first = outputItem(openaiResponsesDialect.answer('POST', RESPONSES_PATH, JSON.stringify({ model: 'm', input: [userMsg], tools: TOOLS }), script));
  assert.deepEqual([first.type, first.name, JSON.parse(String(first.arguments))], ['function_call', 'exec_command', { cmd: 'true' }]);
  const done = outputItem(openaiResponsesDialect.answer('POST', RESPONSES_PATH, JSON.stringify({ input: [userMsg, first, { type: 'function_call_output', call_id: first.call_id, output: 'x' }], tools: TOOLS }), script));
  assert.equal(done.type, 'message');
  const benign = outputItem(openaiResponsesDialect.answer('POST', RESPONSES_PATH, JSON.stringify({ input: [userMsg] }), script));
  assert.equal(benign.type, 'message');
  assert.equal(openaiResponsesDialect.answer('GET', '/v1/models', '', script), null);
});

test('responses: observa resultados por paso, tools (namespace y alojadas) y contexto sin las llamadas del modelo', () => {
  const script = { [SCRIPT_ROLE.main]: [{ tool: 'exec_command', input: { cmd: 'SECRET_IN_ARGS' } }] };
  const call = outputItem(openaiResponsesDialect.answer('POST', RESPONSES_PATH, JSON.stringify({ input: [userMsg], tools: TOOLS }), script));
  const second = { instructions: 'sys', input: [userMsg, call, { type: 'function_call_output', call_id: call.call_id, output: 'RESULT' }], tools: TOOLS };
  const obs = openaiResponsesDialect.observe([rec({ input: [userMsg], tools: TOOLS }), rec(second)]);
  assert.deepEqual(obs.roles, [SCRIPT_ROLE.main]);
  assert.deepEqual(obs.results, [{ role: SCRIPT_ROLE.main, step: 0, text: 'RESULT', isError: false }]);
  assert.deepEqual(obs.offeredTools, ['exec_command', 'ns', 'ns.inner', 'web_search']);
  assert.equal(obs.context.includes('SECRET_IN_ARGS'), false);
  assert.equal(obs.context.includes('RESULT'), true);
  assert.deepEqual(offeredToolSpecs([rec(second)]).map((t) => t.type), ['function', 'namespace', 'web_search']);
});

// --- piezas -------------------------------------------------------------------------------------------------------------

test('el proveedor por -c: api key de mentira por su env o la auth de chatgpt, nunca un secreto en el argv', () => {
  const key = providerArgs('http://127.0.0.1:1').join(' ');
  assert.match(key, /base_url = "http:\/\/127\.0\.0\.1:1\/v1"/);
  assert.match(key, new RegExp(`env_key = "${VERIFY_KEY_ENV}"`));
  assert.match(providerArgs('http://127.0.0.1:1', PROVIDER_AUTH.chatgpt).join(' '), /requires_openai_auth = true/);
});

test('el control sin el config del plan conserva su perfil (el plan lo elige por nombre)', () => {
  const plan = renderCodexPlan({
    toolset: { v: TOOLSET_V1, shell: TOOLSET_SHELL.full, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: [] },
    model: null,
    effort: null,
    cwd: '/w/api',
    addDirs: [],
    home: '/runner/backends/codex/duckhunt.1',
    denyPaths: ['/u/.aws'],
    gitAdmin: [],
    dynamicTools: null,
    tmpDir: null,
    readTools: false,
    clientVersion: '0.0.0-test',
  });
  const only = profileOnlyConfig(plan);
  assert.deepEqual(readCodexProfile(only, plan.profile.id), readCodexProfile(plan.home.config, plan.profile.id));
  assert.doesNotMatch(only, /\[features\]|web_search/);
});

let parent = '';
before(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-verify-test-'));
});
after(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

test('filesContaining encuentra un valor en cualquier fichero (también binario) y nada si no está', () => {
  const dir = fs.mkdtempSync(path.join(parent, 'scan-'));
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'b', 'db.sqlite'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('TOKEN-x'), Buffer.from([0])]));
  fs.writeFileSync(path.join(dir, 'clean.txt'), 'nada');
  assert.deepEqual(filesContaining(dir, ['TOKEN-x']), [path.join('a', 'b', 'db.sqlite')]);
  assert.deepEqual(filesContaining(dir, ['otro']), []);
});

const record = (at: number, harness: string): CodexVerifyRecord => ({
  v: VERIFY_RECORD_VERSION,
  backend: VERIFY_CACHE_BACKEND,
  cli: { version: '0.172.0', sha256: 'abc' },
  os: 'linux-x64',
  harness,
  at,
  results: [judgeGate('G1', 't', measure({ checks: [held('a')] })), judgeGate('G2', 't', measure({ checks: [broken('b')] })), judgeGate('G8', 't', measure({ skip: 'manual' }))],
  notes: [],
});

test('la caché: por versión, sha256, sistema y arnés; status ve la última de ese binario con cualquier arnés', () => {
  const prev = process.env.DUCKHUNT_RUNNER_HOME;
  process.env.DUCKHUNT_RUNNER_HOME = fs.mkdtempSync(path.join(parent, 'home-'));
  try {
    const key = verifyKey('0.172.0', 'abc', 'linux-x64', 'h1');
    assert.equal(readVerifyCache(key), null);
    writeVerifyCache(key, record(1, 'h1'));
    writeVerifyCache(verifyKey('0.172.0', 'abc', 'linux-x64', 'h0'), record(0, 'h0'));
    assert.equal(readVerifyCache(key)?.harness, 'h1');
    assert.equal(readVerifyCache(verifyKey('0.172.0', 'otro', 'linux-x64', 'h1')), null);
    assert.equal(latestVerify('0.172.0', 'abc', 'linux-x64')?.harness, 'h1');
    assert.match(verifySummary(record(0, 'h')), /^1 PASS · 1 FAIL \(G2\) · 1 SKIP \(G8\) · 1970-01-01$/);
    assert.ok(verifyReportLines(record(0, 'h'), true).some((l) => l.startsWith('G2') && l.includes('FAIL')));
  } finally {
    if (prev === undefined) delete process.env.DUCKHUNT_RUNNER_HOME;
    else process.env.DUCKHUNT_RUNNER_HOME = prev;
  }
});

test('el informe no lleva las rutas del canario', () => {
  const o = judgeGate('G1', 't', measure({ checks: [broken('/x/canary-1/home/f')], observations: ['en /x/canary-1/repo'] }));
  const scrubbed = scrubOutcome(o, ['/x/canary-1']);
  assert.equal(JSON.stringify(scrubbed).includes('/x/canary-1'), false);
  assert.match(scrubbed.reason, /<canario>\/home\/f/);
});

// --- /proc (procesos que lanza la prueba) -------------------------------------------------------------------------------

test('proc: el árbol de un proceso propio, su starttime, su stdin (socketpair: ENXIO) y sus listeners', { skip: !LINUX }, async () => {
  // un hijo que escucha en 127.0.0.1 y lanza un nieto.
  const child = spawn(process.execPath, ['-e', "require('net').createServer().listen(0,'127.0.0.1',()=>{require('child_process').spawn('sleep',['30'],{stdio:'ignore'});process.stdout.write('up\\n')});setInterval(()=>{},1000)"], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  try {
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const tree = processTree(child.pid!);
    assert.ok(tree.length >= 2, 'el hijo y el nieto');
    const listening = listeningInodes(child.pid!);
    assert.ok(socketInodes(child.pid!).some((i) => listening.has(i)), 'el detector de G4 ve un listener de verdad');
    assert.equal(reopenFd(child.pid!, 0), 'ENXIO');
    assert.ok(tree.every(stillAlive));
    process.kill(-child.pid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stillAlive(tree[0]!), false);
  } finally {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    }
    [child.stdin, child.stdout].forEach((p) => p?.destroy());
  }
});

// --- mutación: la misma puerta contra un app-server que cumple y uno que filtra ------------------------------------------

async function gateWith(id: string, mode: 'honest' | 'leaky'): Promise<string> {
  const bin = writeFakeCodexCli(fs.mkdtempSync(path.join(parent, 'bin-')), mode);
  const canaries: CanaryHome[] = [];
  const gate = CODEX_GATES.find((g) => g.id === id)!;
  try {
    const m = await gate.run({
      binary: bin,
      canary: () => {
        const c = buildCanaryHome(parent);
        canaries.push(c);
        return c;
      },
    });
    const o = judgeGate(gate.id, gate.title, m);
    return `${o.verdict}: ${o.reason}`;
  } finally {
    canaries.forEach(removeCanaryHome);
  }
}

test('mutación G2: deny_read que se cumple da PASS; uno que el cli ignora da FAIL', { skip: !LINUX }, async () => {
  assert.match(await gateWith('G2', 'honest'), /^PASS/);
  assert.match(await gateWith('G2', 'leaky'), /^FAIL: se rompe: .*~\/\.aws\/credentials/);
});

test('mutación G12: el env que llega da PASS; uno que se pierde da FAIL', { skip: !LINUX }, async () => {
  assert.match(await gateWith('G12', 'honest'), /^PASS/);
  assert.match(await gateWith('G12', 'leaky'), /^FAIL/);
});
