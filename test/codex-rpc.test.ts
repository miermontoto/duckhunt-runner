// el cliente json-rpc de codex contra el app-server falso guiado por el recorte (t#440 P7a): el saludo y un turno con los
// params del plan (que el falso valida contra el esquema), cada petición server→client con su respuesta fija (también
// validada), y lo que aborta la sesión: una petición fuera de la tabla, una línea sin fin, json roto o una respuesta a nada.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CODEX_PROMPT_SLOT, CODEX_THREAD_SLOT, renderCodexPlan } from '../src/backends/codex/codex-render.js';
import { CodexRpc, readThreadStart, readTurnStart, type CodexApproval, type CodexApprovalBridge } from '../src/backends/codex/codex-rpc.js';
import { TOOLSET_SHELL, TOOLSET_V1 } from '../src/vendor/runner-protocol/index.js';
import { FakeCodexAppServer, type ScriptedRequest } from './fakes/fake-codex-app-server.js';

const IDS = { threadId: 'thr_1', turnId: 'turn_1' };

const PLAN = renderCodexPlan({
  toolset: { v: TOOLSET_V1, shell: TOOLSET_SHELL.none, fsRead: false, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: [] },
  model: null,
  effort: null,
  cwd: '/w/api',
  addDirs: [],
  home: '/runner/backends/codex/duckhunt.1',
  clientVersion: '0.0.0-test',
});

// una sesión contra el falso; `aborted` resuelve con el motivo si se aborta.
function session(script: ScriptedRequest[] = [], bridge?: CodexApprovalBridge) {
  const server = new FakeCodexAppServer(script);
  const notifications: string[] = [];
  let onAbort: (reason: string) => void = () => {};
  const aborted = new Promise<string>((resolve) => (onAbort = resolve));
  const rpc = new CodexRpc(server.toClient, server.toServer, { onNotification: (m) => notifications.push(m), onAbort: (r) => onAbort(r), ...(bridge ? { bridge } : {}) });
  return { server, rpc, notifications, aborted };
}

// arranca un turno con el plan (los huecos llenos) y espera a que el falso tenga `n` respuestas.
async function runTurn(s: ReturnType<typeof session>, answers: number): Promise<void> {
  await s.rpc.initialize(PLAN.initialize);
  const thread = readThreadStart(await s.rpc.request('thread/start', PLAN.threadStart));
  const turn = { ...PLAN.turnStart, threadId: thread.threadId, input: [{ type: 'text', text: 'hola' }] };
  readTurnStart(await s.rpc.request('turn/start', turn));
  for (let i = 0; i < 200 && s.server.answers.size < answers; i += 1) await new Promise((r) => setImmediate(r));
}

test('saludo y turno: los params del plan casan con el esquema y lo puesto vuelve', async () => {
  const s = session();
  await s.rpc.initialize(PLAN.initialize);
  const started = readThreadStart(await s.rpc.request('thread/start', PLAN.threadStart));
  assert.deepEqual(started, { threadId: 'thr_1', approvalPolicy: 'never', approvalsReviewer: 'user', sandboxType: 'workspaceWrite' });
  assert.equal(PLAN.turnStart.threadId, CODEX_THREAD_SLOT);
  assert.equal(PLAN.turnStart.input[0]!.text, CODEX_PROMPT_SLOT);
  const turn = readTurnStart(await s.rpc.request('turn/start', { ...PLAN.turnStart, threadId: started.threadId, input: [{ type: 'text', text: 'hola' }] }));
  assert.equal(turn, 'turn_1');
  await new Promise((r) => setImmediate(r));
  const fromClient = s.server.log.filter((e) => e.dir === 'in');
  assert.deepEqual(
    fromClient.map((e) => e.message.method),
    ['initialize', 'initialized', 'thread/start', 'turn/start'],
  );
  fromClient.forEach((e) => assert.deepEqual(e.schemaErrors ?? [], [], String(e.message.method)));
  assert.deepEqual(s.notifications, ['thread/started', 'turn/started', 'turn/completed']);
  assert.equal(s.rpc.aborted, null);
});

test('un param fuera del esquema: el falso lo rechaza y la petición falla', async () => {
  const s = session();
  await s.rpc.initialize(PLAN.initialize);
  await assert.rejects(s.rpc.request('thread/start', { ...PLAN.threadStart, dynamicTools: [] }), /clave fuera del recorte/);
});

test('cada petición server→client recibe su respuesta fija, válida contra el esquema', async () => {
  const asked: CodexApproval[] = [];
  const bridge: CodexApprovalBridge = async (a) => {
    asked.push(a);
    return a.command === 'git status';
  };
  const script: ScriptedRequest[] = [
    { method: 'item/commandExecution/requestApproval', params: { ...IDS, itemId: 'i1', command: 'git status', cwd: '/w/api', startedAtMs: 1 } },
    { method: 'item/fileChange/requestApproval', params: { ...IDS, itemId: 'i2', startedAtMs: 1 } },
    { method: 'item/permissions/requestApproval', params: { ...IDS, itemId: 'i3', cwd: '/w/api', permissions: {}, startedAtMs: 1 } },
    { method: 'mcpServer/elicitation/request', params: { threadId: 'thr_1', serverName: 'x' } },
    { method: 'item/tool/requestUserInput', params: { ...IDS, itemId: 'i4', isBlocking: true, questions: [] } },
  ];
  const s = session(script, bridge);
  await runTurn(s, script.length);
  const result = (m: string): unknown => s.server.answers.get(m)?.result;
  assert.deepEqual(result('item/commandExecution/requestApproval'), { decision: 'accept' });
  assert.deepEqual(result('item/fileChange/requestApproval'), { decision: 'decline' });
  assert.deepEqual(result('item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
  assert.deepEqual(result('mcpServer/elicitation/request'), { action: 'decline' });
  assert.deepEqual(result('item/tool/requestUserInput'), { answers: {} });
  s.server.log.filter((e) => e.dir === 'in' && e.message.method === undefined).forEach((e) => assert.deepEqual(e.schemaErrors, []));
  assert.deepEqual(
    asked.map((a) => a.kind),
    ['command', 'fileChange'],
  );
  assert.equal(s.rpc.aborted, null);
});

test('una aprobación de comando sin comando se declina sin preguntar; un puente que falla, decline', async () => {
  let calls = 0;
  const bridge: CodexApprovalBridge = async () => {
    calls += 1;
    throw new Error('puente caído');
  };
  const s = session(
    [
      { method: 'item/commandExecution/requestApproval', params: { ...IDS, itemId: 'i1', startedAtMs: 1 } },
      { method: 'item/fileChange/requestApproval', params: { ...IDS, itemId: 'i2', startedAtMs: 1 } },
    ],
    bridge,
  );
  await runTurn(s, 2);
  assert.deepEqual(s.server.answers.get('item/commandExecution/requestApproval')?.result, { decision: 'decline' });
  assert.deepEqual(s.server.answers.get('item/fileChange/requestApproval')?.result, { decision: 'decline' });
  assert.equal(calls, 1, 'solo el cambio de ficheros llega al puente');
});

test('una petición fuera de la tabla: error y la sesión se aborta (también las que el esquema conoce)', async () => {
  for (const method of ['account/chatgptAuthTokens/refresh', 'item/tool/call', 'x/desconocido']) {
    const s = session([{ method, params: {} }]);
    await runTurn(s, 1);
    assert.equal(await s.aborted, `unknown_request:${method}`, method);
    assert.equal((s.server.answers.get(method)?.error as { code: number }).code, -32601);
    await assert.rejects(s.rpc.request('turn/interrupt', { threadId: 'thr_1', turnId: 'turn_1' }), /abortada/);
  }
});

test('lo que no se entiende aborta: línea sin fin, json roto, respuesta a nada, mensaje que no es objeto', async () => {
  const cases: [string, string, number?][] = [
    ['x'.repeat(64), 'line_too_long', 32],
    ['{"id": 1, "result": \n', 'invalid_json'],
    ['{"id": 99, "result": {}}\n', 'unknown_response'],
    ['[1,2]\n', 'invalid_message'],
    ['{"id": 1, "method": 7}\n', 'invalid_message'],
  ];
  for (const [text, reason, maxLineBytes] of cases) {
    const server = new FakeCodexAppServer();
    let got = '';
    const rpc = new CodexRpc(server.toClient, server.toServer, { onNotification: () => {}, onAbort: (r) => (got = r), ...(maxLineBytes ? { maxLineBytes } : {}) });
    const pending = rpc.request('turn/interrupt', { threadId: 't', turnId: 'u' }).catch((e: Error) => e.message);
    server.raw(text);
    await new Promise((r) => setImmediate(r));
    assert.equal(got, reason, JSON.stringify(text.slice(0, 20)));
    // lo pendiente se rechaza con el aborto (la respuesta del falso a turn/interrupt pudo llegar antes).
    assert.ok(typeof (await pending) === 'string' || rpc.aborted !== null);
  }
});
