// el cliente json-rpc de codex contra el app-server falso guiado por el recorte (t#440 P7a): el saludo y un turno con los
// params del plan (que el falso valida contra el esquema), cada petición server→client con su respuesta fija (también
// validada), las aprobaciones que fallan cerradas sin preguntar (claves de más, campos que amplían, sin cwd, un cambio de
// ficheros que no se vio empezar) y lo que aborta la sesión: una petición fuera de la tabla, una línea sin fin, json roto
// o una respuesta a nada. desde P7c, la aprobación rutinaria de codex 0.172.0 (con enmienda de execpolicy propuesta y
// sus decisiones disponibles) llega al puente y se contesta solo accept o decline.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CODEX_PROMPT_SLOT, CODEX_THREAD_SLOT, renderCodexPlan } from '../src/backends/codex/codex-render.js';
import { CODEX_APPROVAL_DECISION, CodexRpc, readThreadStart, readTurnStart, type CodexApproval, type CodexApprovalBridge } from '../src/backends/codex/codex-rpc.js';
import { TOOLSET_SHELL, TOOLSET_V1 } from '../src/vendor/runner-protocol/index.js';
import { FakeCodexAppServer, type ScriptedRequest } from './fakes/fake-codex-app-server.js';

const IDS = { threadId: 'thr_1', turnId: 'turn_1' };
// lo que codex 0.172.0 añade a toda aprobación rutinaria (medido en P7b): la enmienda propuesta, las decisiones y el entorno.
const ROUTINE_EXTRAS = {
  proposedExecpolicyAmendment: ['git', 'status'],
  availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } }, 'cancel'],
  environmentId: 'local',
};
const CMD = { ...IDS, itemId: 'i1', command: 'git status', cwd: '/w/api', startedAtMs: 1 };
const FILE = { ...IDS, itemId: 'f1', startedAtMs: 1 };
// el item/started de un fileChange (el que da las rutas al puente).
const fileItem = (itemId: string, changes: unknown[], turnId = IDS.turnId): ScriptedRequest => ({
  method: 'item/started',
  notification: true,
  params: { threadId: IDS.threadId, turnId, startedAtMs: 1, item: { type: 'fileChange', id: itemId, status: 'inProgress', changes } },
});
const CHANGES = [
  { path: '/w/api/a.ts', kind: { type: 'update', move_path: null }, diff: '@@' },
  { path: '/w/api/b.ts', kind: { type: 'add' }, diff: '+' },
  { path: '/w/api/c.ts', kind: { type: 'update', move_path: '/w/api/d.ts' }, diff: '' },
];

const PLAN = renderCodexPlan({
  toolset: { v: TOOLSET_V1, shell: TOOLSET_SHELL.none, fsRead: false, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: [] },
  model: null,
  effort: null,
  cwd: '/w/api',
  addDirs: [],
  home: '/runner/backends/codex/duckhunt.1',
  denyPaths: [],
  gitAdmin: [],
  dynamicTools: null,
  tmpDir: null,
  readTools: false,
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
  assert.deepEqual(started, { threadId: 'thr_1', approvalPolicy: 'never', approvalsReviewer: 'user', sandboxType: 'workspaceWrite', permissionProfile: 'duckhunt' });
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
  await assert.rejects(s.rpc.request('thread/start', { ...PLAN.threadStart, baseInstructions: 'x' }), /clave fuera del recorte/);
});

test('cada petición server→client recibe su respuesta fija, válida contra el esquema', async () => {
  const asked: CodexApproval[] = [];
  const bridge: CodexApprovalBridge = async (a) => {
    asked.push(a);
    return a.command === 'git status';
  };
  const script: ScriptedRequest[] = [
    { method: 'item/commandExecution/requestApproval', params: CMD },
    fileItem('i2', CHANGES),
    { method: 'item/fileChange/requestApproval', params: { ...IDS, itemId: 'i2', startedAtMs: 1 } },
    { method: 'item/permissions/requestApproval', params: { ...IDS, itemId: 'i3', cwd: '/w/api', permissions: {}, startedAtMs: 1 } },
    { method: 'mcpServer/elicitation/request', params: { threadId: 'thr_1', serverName: 'x' } },
    { method: 'item/tool/requestUserInput', params: { ...IDS, itemId: 'i4', isBlocking: true, questions: [] } },
  ];
  const s = session(script, bridge);
  await runTurn(s, script.filter((r) => !r.notification).length);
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
  assert.deepEqual(asked[0], { kind: 'command', ...IDS, itemId: 'i1', command: 'git status', cwd: '/w/api' });
  assert.equal(s.rpc.aborted, null);
});

// una aprobación sola contra el falso: su respuesta y si llegó al puente (que aceptaría todo).
async function approval(script: ScriptedRequest[]): Promise<{ result: unknown; asked: CodexApproval[] }> {
  const asked: CodexApproval[] = [];
  const s = session(script, async (a) => (asked.push(a), true));
  await runTurn(s, script.filter((r) => !r.notification).length);
  const method = script.find((r) => !r.notification)!.method;
  assert.deepEqual(s.server.log.find((e) => e.dir === 'in' && e.message.id !== undefined && e.message.method === undefined)?.schemaErrors, [], method);
  assert.equal(s.rpc.aborted, null);
  return { result: s.server.answers.get(method)?.result, asked };
}

test('aprobación de comando: falla cerrada sin preguntar ante claves de más, campos que amplían, otro entorno, sin cwd u otro kind', async () => {
  const cmd = 'item/commandExecution/requestApproval';
  const declined: Record<string, unknown> = {
    'clave desconocida': { ...CMD, sandboxPermissions: 'requireEscalated' },
    additionalPermissions: { ...CMD, additionalPermissions: { network: { enabled: true } } },
    networkApprovalContext: { ...CMD, networkApprovalContext: { host: 'example.com', protocol: 'https' } },
    proposedNetworkPolicyAmendments: { ...CMD, proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.com' }] },
    'environmentId remoto': { ...CMD, environmentId: 'remote-1' },
    'environmentId vacío': { ...CMD, environmentId: '' },
    'environmentId que no es texto': { ...CMD, environmentId: 1 },
    'enmienda con un entorno remoto': { ...CMD, ...ROUTINE_EXTRAS, environmentId: 'remote-1' },
    'sin cwd': { ...CMD, cwd: undefined },
    'cwd null': { ...CMD, cwd: null },
    'kind writeStdin': { ...CMD, kind: 'writeStdin' },
    'kind humanCommand': { ...CMD, kind: 'humanCommand' },
  };
  for (const [name, params] of Object.entries(declined)) {
    const { result, asked } = await approval([{ method: cmd, params }]);
    assert.deepEqual(result, { decision: 'decline' }, name);
    assert.equal(asked.length, 0, `${name}: no llega al puente`);
  }
  // lo conocido y las que amplían a null pasan al puente.
  const vetted = { ...CMD, approvalId: null, commandActions: [{ type: 'unknown', command: 'git status' }], kind: 'command', reason: null, environmentId: null, networkApprovalContext: null, proposedExecpolicyAmendment: null, proposedNetworkPolicyAmendments: null, additionalPermissions: null };
  const ok = await approval([{ method: cmd, params: vetted }]);
  assert.deepEqual(ok.result, { decision: 'accept' });
  assert.deepEqual(ok.asked, [{ kind: 'command', ...IDS, itemId: 'i1', command: 'git status', cwd: '/w/api' }]);
});

test('aprobación rutinaria de codex 0.172.0 (enmienda de execpolicy, decisiones disponibles, entorno local): llega al puente y se contesta solo accept o decline', async () => {
  const cmd = 'item/commandExecution/requestApproval';
  const routine = { ...CMD, ...ROUTINE_EXTRAS };
  for (const [answer, expected] of [
    [true, 'accept'],
    [false, 'decline'],
  ] as const) {
    const asked: CodexApproval[] = [];
    const s = session([{ method: cmd, params: routine }], async (a) => (asked.push(a), answer));
    await runTurn(s, 1);
    assert.deepEqual(s.server.answers.get(cmd)?.result, { decision: expected }, `puente ${answer}`);
    assert.deepEqual(asked, [{ kind: 'command', ...IDS, itemId: 'i1', command: 'git status', cwd: '/w/api' }], 'el puente ve el comando, nunca la enmienda');
    assert.equal(s.rpc.aborted, null);
  }
  // sin entorno o con null, igual.
  for (const environmentId of [undefined, null]) {
    const { result } = await approval([{ method: cmd, params: { ...routine, environmentId } }]);
    assert.deepEqual(result, { decision: 'accept' }, String(environmentId));
  }
});

test('ninguna respuesta a una aprobación lleva enmiendas: solo accept o decline, diga lo que diga el puente', async () => {
  const cmd = 'item/commandExecution/requestApproval';
  // un puente que devuelve cualquier cosa (o lanza): el valor nunca pasa tal cual a la respuesta.
  const weird: unknown[] = [true, false, { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git'] } }, 'acceptForSession', 1, null];
  for (const value of weird) {
    const s = session([{ method: cmd, params: { ...CMD, ...ROUTINE_EXTRAS } }], async () => value as boolean);
    await runTurn(s, 1);
    const result = s.server.answers.get(cmd)?.result as Record<string, unknown>;
    assert.deepEqual(Object.keys(result), ['decision'], JSON.stringify(value));
    assert.ok(['accept', 'decline'].includes(result.decision as string), JSON.stringify(value));
    assert.equal(result.decision, value === true ? 'accept' : 'decline', JSON.stringify(value));
  }
  assert.deepEqual(Object.values(CODEX_APPROVAL_DECISION).sort(), ['accept', 'decline']);
});

test('aprobación de cambio de ficheros: el puente ve rutas y tipos; sin item visto, con claves de más o grantRoot, decline', async () => {
  const fc = 'item/fileChange/requestApproval';
  const ok = await approval([fileItem('f1', CHANGES), { method: fc, params: { ...FILE, reason: null, grantRoot: null } }]);
  assert.deepEqual(ok.result, { decision: 'accept' });
  assert.deepEqual(ok.asked, [
    {
      kind: 'fileChange',
      ...IDS,
      itemId: 'f1',
      paths: ['/w/api/a.ts', '/w/api/b.ts', '/w/api/c.ts', '/w/api/d.ts'],
      changes: [
        { path: '/w/api/a.ts', kind: 'update' },
        { path: '/w/api/b.ts', kind: 'add' },
        { path: '/w/api/c.ts', kind: 'update', movePath: '/w/api/d.ts' },
      ],
    },
  ]);
  const declined: Record<string, ScriptedRequest[]> = {
    'item que no se vio empezar': [{ method: fc, params: FILE }],
    'item de otro id': [fileItem('f2', CHANGES), { method: fc, params: FILE }],
    'item de otro turno': [fileItem('f1', CHANGES, 'turn_0'), { method: fc, params: FILE }],
    'item ya completado': [fileItem('f1', CHANGES), { method: 'item/completed', notification: true, params: { ...IDS, item: { type: 'fileChange', id: 'f1' } } }, { method: fc, params: FILE }],
    'item sin cambios': [fileItem('f1', []), { method: fc, params: FILE }],
    'cambio que no se entiende': [fileItem('f1', [...CHANGES, { path: '/w/api/e.ts', kind: { type: 'chmod' } }]), { method: fc, params: FILE }],
    grantRoot: [fileItem('f1', CHANGES), { method: fc, params: { ...FILE, grantRoot: '/' } }],
    additionalPermissions: [fileItem('f1', CHANGES), { method: fc, params: { ...FILE, additionalPermissions: { fileSystem: { write: ['/'] } } } }],
    'clave desconocida': [fileItem('f1', CHANGES), { method: fc, params: { ...FILE, writableRoots: ['/'] } }],
  };
  for (const [name, script] of Object.entries(declined)) {
    const { result, asked } = await approval(script);
    assert.deepEqual(result, { decision: 'decline' }, name);
    assert.equal(asked.length, 0, `${name}: no llega al puente`);
  }
});

test('una aprobación de comando sin comando se declina sin preguntar; un puente que falla, decline', async () => {
  let calls = 0;
  const bridge: CodexApprovalBridge = async () => {
    calls += 1;
    throw new Error('puente caído');
  };
  const s = session(
    [
      { method: 'item/commandExecution/requestApproval', params: { ...IDS, itemId: 'i1', cwd: '/w/api', startedAtMs: 1 } },
      fileItem('i2', CHANGES),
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
