// un segmento de codex de verdad (t#440 P8) contra el app-server falso: el saludo, el hilo nuevo o reanudado, el
// assert-after-set del perfil, el turno con el prompt, el feed en vocabulario canónico, las tools de la plataforma por
// item/tool/call, el puente de aprobaciones, el contexto y el informe. el falso valida contra el recorte todo lo que
// manda el cliente.

import assert from 'node:assert/strict';
import readline from 'node:readline';
import { test } from 'node:test';
import type { FeedEvent } from '../src/feed.js';
import { codexReport } from '../src/backends/codex/codex-driver.js';
import { unwrapCommand } from '../src/backends/codex/codex-feed.js';
import { renderCodexPlan, type CodexRunSpec } from '../src/backends/codex/codex-render.js';
import type { CodexApproval } from '../src/backends/codex/codex-rpc.js';
import { CodexSegment, contextOf, type CodexSegmentResult } from '../src/backends/codex/codex-session.js';
import { TOOLSET_SHELL, TOOLSET_V1, AGENT_AUTONOMY } from '../src/vendor/runner-protocol/index.js';
import { FakeCodexAppServer, type ScriptedRequest } from './fakes/fake-codex-app-server.js';

const SPEC: CodexRunSpec = {
  toolset: { v: TOOLSET_V1, shell: TOOLSET_SHELL.full, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: ['duckhunt-run-reply'], autonomy: AGENT_AUTONOMY.manual },
  model: null,
  effort: null,
  cwd: '/w/api',
  addDirs: [],
  home: '/runner/backends/codex/duckhunt.1',
  denyPaths: ['/u/.aws'],
  gitAdmin: [],
  dynamicTools: [{ type: 'function', name: 'duckhunt-run-reply', description: 'responde', inputSchema: { type: 'object' } }],
  tmpDir: '/tmp/duckhunt-runner-backends/duckhunt.1',
  readTools: false,
  clientVersion: '0.0.0-test',
};
const PLAN = renderCodexPlan(SPEC);
const CTX = { cwd: '/w/api', home: '/u', bodyMaxChars: 4000, toolArgMaxChars: 200, platformServer: 'duckhunt' };

const item = (method: 'item/started' | 'item/completed', it: Record<string, unknown>): ScriptedRequest => ({ method, params: { threadId: 'thr_1', turnId: 'turn_1', item: it }, notification: true });

// corre un segmento contra el falso; resuelve con su resultado al cerrarse stdin (como haría el app-server al salir).
async function segment(
  fake: FakeCodexAppServer,
  over: { resume?: string | null; approve?: boolean } = {},
): Promise<{ result: CodexSegmentResult; feed: FeedEvent[]; approvals: CodexApproval[]; toolCalls: unknown[] }> {
  const feed: FeedEvent[] = [];
  const approvals: CodexApproval[] = [];
  const toolCalls: unknown[] = [];
  const seg = new CodexSegment({
    plan: PLAN,
    prompt: 'arregla el login',
    resumeThreadId: over.resume ?? null,
    bridge: async (a) => {
      approvals.push(a);
      return over.approve ?? true;
    },
    tools: async (call) => {
      toolCalls.push(call);
      return { contentItems: [{ type: 'inputText', text: 'ok' }], success: true };
    },
    ctx: CTX,
    feed: { push: (e: FeedEvent) => feed.push(e) } as never,
    log: '[test]',
  });
  const done = new Promise<void>((resolve) => fake.toServer.once('finish', () => resolve()));
  const session = seg.open(fake.toServer);
  readline.createInterface({ input: fake.toClient }).on('line', (l) => session.line(l));
  await done;
  session.closed();
  return { result: seg.result, feed, approvals, toolCalls };
}

const TURN: ScriptedRequest[] = [
  item('item/started', { id: 'c1', type: 'commandExecution', command: "/usr/bin/bash -lc 'npm test'", commandActions: [], cwd: '/w/api', status: 'inProgress' }),
  { method: 'item/commandExecution/requestApproval', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'c1', command: "/usr/bin/bash -lc 'npm test'", cwd: '/w/api', environmentId: 'local' } },
  item('item/started', { id: 'f1', type: 'fileChange', status: 'inProgress', changes: [{ path: '/w/api/src/a.ts', kind: { type: 'update' }, diff: '' }, { path: '/w/api/src/b.ts', kind: { type: 'add' }, diff: '' }] }),
  item('item/started', { id: 'd1', type: 'dynamicToolCall', tool: 'duckhunt-run-reply', arguments: { body: 'hecho' }, status: 'inProgress' }),
  { method: 'item/tool/call', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'd1', tool: 'duckhunt-run-reply', arguments: { body: 'hecho' } } },
  item('item/completed', { id: 'r1', type: 'reasoning', summary: ['secreto'] }),
  item('item/completed', { id: 'm1', type: 'agentMessage', text: 'listo: el login ya funciona' }),
  item('item/completed', { id: 'k1', type: 'contextCompaction' }),
  { method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage: { last: { totalTokens: 5000, inputTokens: 4000, cachedInputTokens: 0, outputTokens: 1000, reasoningOutputTokens: 0 }, total: { totalTokens: 9000, inputTokens: 8000, cachedInputTokens: 0, outputTokens: 1000, reasoningOutputTokens: 0 }, modelContextWindow: 272000 } }, notification: true },
];

test('hilo nuevo: perfil comprobado, turno con el prompt, feed canónico, tools de la plataforma, aprobación y contexto', async () => {
  const fake = new FakeCodexAppServer(TURN, { afterAnswers: true });
  const { result, feed, approvals, toolCalls } = await segment(fake);
  const sent = fake.log.filter((l) => l.dir === 'in' && typeof l.message.method === 'string');
  assert.deepEqual(sent.map((l) => l.message.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  assert.deepEqual(sent.flatMap((l) => l.schemaErrors ?? []), []);
  const turnStart = sent.find((l) => l.message.method === 'turn/start')!.message.params as Record<string, unknown>;
  assert.deepEqual(turnStart.input, [{ type: 'text', text: 'arregla el login' }]);
  assert.equal(turnStart.threadId, 'thr_1');
  const threadStart = sent.find((l) => l.message.method === 'thread/start')!.message.params as Record<string, unknown>;
  assert.deepEqual((threadStart.dynamicTools as { name: string }[]).map((d) => d.name), ['duckhunt-run-reply']);
  assert.deepEqual(
    feed.map((e) => [e.kind, e.tool ?? null, e.body]),
    [
      ['tool', 'Bash', 'npm test'],
      ['tool', 'Edit', 'src/a.ts'],
      ['tool', 'Write', 'src/b.ts'],
      ['tool', 'mcp__duckhunt__duckhunt-run-reply', ''],
      ['text', null, 'listo: el login ya funciona'],
    ],
  );
  assert.deepEqual(
    feed.map((e) => [e.toolKind, e.nativeTool]),
    [
      ['shell', 'commandExecution'],
      ['edit', 'fileChange'],
      ['edit', 'fileChange'],
      ['mcp', undefined],
      [undefined, undefined],
    ],
  );
  assert.deepEqual(approvals.map((a) => [a.kind, a.command]), [['command', "/usr/bin/bash -lc 'npm test'"]]);
  assert.deepEqual(toolCalls, [{ threadId: 'thr_1', turnId: 'turn_1', callId: 'd1', tool: 'duckhunt-run-reply', arguments: { body: 'hecho' } }]);
  assert.deepEqual(fake.answers.get('item/tool/call')?.result, { contentItems: [{ type: 'inputText', text: 'ok' }], success: true });
  assert.equal(result.turnStatus, 'completed');
  assert.equal(result.text, 'listo: el login ya funciona');
  assert.equal(result.threadId, 'thr_1');
  assert.equal(result.model, 'gpt-fake');
  assert.equal(result.toolCalls, 3);
  assert.deepEqual(result.context, { usedTokens: 5000, windowTokens: 272000, compactions: 1 });
  const report = codexReport({ exitCode: 0, killedBy: null, stderrTail: '', result }, undefined);
  assert.equal(report.status, 'done');
  assert.equal(report.checkpoint, 'turn_1');
  assert.equal('checkpoint' in codexReport({ exitCode: 1, killedBy: null, stderrTail: '', result: { ...result, checkpoint: undefined } }, undefined), false);
  assert.equal(report.result, 'listo: el login ya funciona');
  assert.equal(report.sessionId, 'thr_1');
  assert.ok(!('costUsd' in report), 'el coste de codex es desconocido: nunca 0');
});

test('reanudar: un hilo conocido va por thread/resume; uno que no está es resumeFailed sin turno', async () => {
  const known = new FakeCodexAppServer([], { threads: ['thr_9'] });
  const ok = await segment(known, { resume: 'thr_9' });
  assert.deepEqual(known.log.filter((l) => l.dir === 'in' && typeof l.message.method === 'string').map((l) => l.message.method), ['initialize', 'initialized', 'thread/resume', 'turn/start']);
  assert.equal(ok.result.threadId, 'thr_9');
  const unknown = new FakeCodexAppServer([], { threads: [] });
  const bad = await segment(unknown, { resume: 'thr_x' });
  assert.equal(bad.result.resumeFailed, true);
  assert.equal(bad.result.turnStatus, null);
  assert.ok(!unknown.log.some((l) => l.message.method === 'turn/start'));
});

test('assert-after-set: otro perfil activo aborta sin turno', async () => {
  const fake = new FakeCodexAppServer([], { profile: ':workspace' });
  const { result } = await segment(fake);
  assert.match(result.error ?? '', /perfil activo :workspace/);
  assert.ok(!fake.log.some((l) => l.message.method === 'turn/start'));
  assert.equal(codexReport({ exitCode: 0, killedBy: null, stderrTail: '', result }, undefined).status, 'failed');
});

test('un turno que falla da su error; uno cancelado, canceled', async () => {
  const fake = new FakeCodexAppServer([], { turnStatus: 'failed' });
  const { result } = await segment(fake);
  const report = codexReport({ exitCode: 0, killedBy: null, stderrTail: '', result }, undefined);
  assert.equal(report.status, 'failed');
  assert.match(report.error ?? '', /el modelo falló/);
  assert.equal(codexReport({ exitCode: null, killedBy: 'cancel', stderrTail: '', result }, undefined).status, 'canceled');
});

test('unwrapCommand quita el envoltorio de la shell de codex', () => {
  assert.equal(unwrapCommand("/usr/bin/bash -lc 'git status'"), 'git status');
  assert.equal(unwrapCommand("bash -lc 'echo '\\''hola'\\'''"), "echo 'hola'");
  assert.equal(unwrapCommand('/bin/zsh -c "ls -la"'), 'ls -la');
  assert.equal(unwrapCommand('git status'), 'git status');
});

test('contextOf: last.totalTokens y la ventana; sin ventana, null', () => {
  assert.deepEqual(contextOf({ last: { totalTokens: 10 }, total: {}, modelContextWindow: null }, 0), { usedTokens: 10, windowTokens: null });
  assert.equal(contextOf({ total: {} }, 0), null);
});

test('tokens del segmento: el total del hilo menos lo que llevaba al empezar el turno, sin sumar repetidos ni turnos de antes', async () => {
  const usage = (turnId: string, total: number, last: number): ScriptedRequest => {
    const b = (n: number): object => ({ totalTokens: n * 11, inputTokens: n * 10, cachedInputTokens: n * 4, outputTokens: n, reasoningOutputTokens: 0 });
    return { method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId, tokenUsage: { last: b(last), total: b(total), modelContextWindow: null } }, notification: true };
  };
  const { result } = await segment(new FakeCodexAppServer([usage('turn_viejo', 100, 30), usage('turn_1', 120, 20), usage('turn_1', 120, 20), usage('turn_1', 150, 30)]));
  assert.deepEqual(result.tokens, { inputTokens: 500, cachedInputTokens: 200, outputTokens: 50 });
  assert.deepEqual(codexReport({ exitCode: 0, killedBy: null, stderrTail: '', result }, undefined).tokens, result.tokens);
});
