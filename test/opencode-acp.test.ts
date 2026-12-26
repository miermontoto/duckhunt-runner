// opencode por acp (t#440 P13/P14): la política que se le impone (permisos y políticas por autonomía y toolset), el
// guard de bwrap (qué se tapa y cómo), el relé mcp del run (secreto propio, tools filtradas, el token solo hacia la
// plataforma) y una sesión acp contra un agente falso (feed canónico, permisos solo allow_once/reject_once, reanudar e
// informe).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { AcpSegment, canonicalTool, type AcpApproval } from '../src/backends/acp/acp-session.js';
import { openMcpRelay } from '../src/backends/acp/mcp-relay.js';
import { opencodeReport } from '../src/backends/acp/opencode-driver.js';
import { opencodeConfigContent, opencodeGaps, opencodePermissions, opencodePolicies, opencodeRunServer } from '../src/backends/acp/opencode-profile.js';
import { backendModeOf } from '../src/backends/backend-mode.js';
import { guardArgv, guardMasks } from '../src/backends/guard/bwrap-guard.js';
import type { FeedEvent } from '../src/feed.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1, type RunEffort, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';
import { acpOption, applyAcpConfig } from '../src/backends/acp/acp-config.js';

const T = (over: Partial<ToolsetV1> = {}): ToolsetV1 => ({ v: TOOLSET_V1, shell: TOOLSET_SHELL.full, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: ['duckhunt-run-reply'], ...over });
const effectOf = (rules: { action: string; resource: string; effect: string }[], action: string): string | undefined => [...rules].reverse().find((r) => r.action === action || r.action === '*')?.effect;
let root = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-acp-'));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('permisos: todo negado y lo concedido; manual pregunta la shell, la edición y la web; bypass y el kit fijo, no', () => {
  const server = opencodeRunServer('duckhunt');
  assert.equal(server, 'duckhunt_run');
  const manual = opencodePermissions(T({ autonomy: AGENT_AUTONOMY.manual, web: true }), server);
  assert.deepEqual(manual[0], { action: '*', resource: '*', effect: 'deny' });
  assert.deepEqual(['shell', 'edit', 'webfetch', 'websearch', 'read', 'grep', `${server}_*`, 'subagent'].map((a) => effectOf(manual, a)), ['ask', 'ask', 'ask', 'ask', 'allow', 'allow', 'allow', 'deny']);
  const bypass = opencodePermissions(T({ autonomy: AGENT_AUTONOMY.bypass }), server);
  assert.deepEqual(['shell', 'edit', 'webfetch'].map((a) => effectOf(bypass, a)), ['allow', 'allow', 'deny']);
  const fixed = opencodePermissions(T({ shell: TOOLSET_SHELL.none }), server);
  assert.deepEqual(['shell', 'edit'].map((a) => effectOf(fixed, a)), ['deny', 'allow']);
});

test('políticas: solo el mcp del run, ningún plugin, sin Code Mode ni subagentes; sin web, sin push y sin shell según el toolset', () => {
  const p = opencodePolicies(T(), 'duckhunt_run');
  const has = (action: string, resource: string, effect = 'deny'): boolean => p.some((r) => r.action === action && r.resource === resource && r.effect === effect);
  assert.ok(has('mcp.use', '*') && has('mcp.use', 'duckhunt_run', 'allow') && has('plugin.use', '*'));
  ['execute:*', 'subagent:*', 'question:*', 'generate_image:*', 'webfetch:*', 'websearch:*', 'shell:git push *'].forEach((r) => assert.ok(has('tool.use', r), r));
  assert.ok(!opencodePolicies(T({ web: true, vcsPush: true }), 'x').some((r) => ['webfetch:*', 'shell:git push *'].includes(r.resource)));
  assert.ok(opencodePolicies(T({ shell: TOOLSET_SHELL.none }), 'x').some((r) => r.resource === 'shell:*'));
  const content = JSON.parse(opencodeConfigContent(T(), 'duckhunt_run', { model: 'p/m' })) as Record<string, unknown>;
  assert.equal(content.default_agent, 'build');
  assert.equal(content.model, 'p/m');
  assert.deepEqual((content.agents as { build: { permissions: unknown } }).build.permissions, content.permissions);
});

test('huecos: sin toolset, auto, lectura y un navegador (la aws va en su env)', () => {
  assert.deepEqual(opencodeGaps(null), ['no_toolset']);
  assert.deepEqual(opencodeGaps(T()), []);
  assert.deepEqual(opencodeGaps(T({ autonomy: AGENT_AUTONOMY.auto, fsWrite: false, grants: [{ type: 'aws', key: '1' }, { type: 'browser', key: 'b' }] })), ['autonomy_auto', 'read_only', 'grant:browser']);
});

test('modo: opencode solo admite on; codex, shadow u on; un backend desconocido apaga con aviso', () => {
  assert.deepEqual(backendModeOf({ opencode: { mode: 'on' } }, 'opencode'), { mode: 'on', warning: null });
  assert.equal(backendModeOf({ opencode: { mode: 'shadow' } }, 'opencode').mode, 'off');
  assert.deepEqual(backendModeOf({ codex: { mode: 'shadow' }, opencode: { mode: 'on' } }, 'codex'), { mode: 'shadow', warning: null });
  assert.match(backendModeOf({ amp: {} }, 'opencode').warning ?? '', /desconocidos/);
});

test('guard: tapa las negadas de más fuera que existen, nunca el almacén del cli; ficheros con /dev/null y dirs con tmpfs', () => {
  const home = path.join(root, 'home');
  ['.aws', '.ssh/keys', '.local/share/opencode', '.config'].forEach((d) => fs.mkdirSync(path.join(home, d), { recursive: true }));
  fs.writeFileSync(path.join(home, '.netrc'), 'x');
  const deny = [path.join(home, '.aws'), path.join(home, '.aws', 'credentials'), path.join(home, '.ssh'), path.join(home, '.netrc'), path.join(home, '.local/share/opencode'), path.join(home, '.config'), path.join(home, 'missing')];
  const own = [path.join(home, '.local/share/opencode'), path.join(home, '.config/opencode')];
  assert.deepEqual(guardMasks(deny, own), [
    { path: path.join(home, '.aws'), kind: 'dir' },
    { path: path.join(home, '.netrc'), kind: 'file' },
    { path: path.join(home, '.ssh'), kind: 'dir' },
  ]);
  const argv = guardArgv({ deny, own, runtimeDir: null, command: 'opencode', args: ['acp'] });
  ['--die-with-parent', '--new-session', '--unshare-pid'].forEach((f) => assert.ok(argv.includes(f), f));
  assert.deepEqual(argv.slice(-3), ['--', 'opencode', 'acp']);
  assert.ok(argv.join(' ').includes(`--ro-bind /dev/null ${path.join(home, '.netrc')}`));
  assert.ok(argv.join(' ').includes(`--tmpfs ${path.join(home, '.aws')}`));
});

test('relé mcp: sin su secreto, 401; tools filtradas por el toolset; una no concedida no sale; el token solo va a la plataforma', async () => {
  const seen: { auth: string; body: Record<string, unknown> }[] = [];
  const fakeFetch = (async (_url: unknown, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    seen.push({ auth: init.headers.Authorization ?? '', body });
    const result = body.method === 'tools/list' ? { tools: [{ name: 'duckhunt-run-reply' }, { name: 'duckhunt-target-delete' }] } : { content: [{ type: 'text', text: 'ok' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const relay = await openMcpRelay({ url: 'http://platform.test/mcp', token: 'TOKEN_xyz' }, ['duckhunt-run-reply'], fakeFetch);
  const post = (body: unknown, auth = relay.headers[0]!.value): Promise<Response> => fetch(relay.url, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'Bearer otro')).status, 401);
    const list = (await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()) as { result: { tools: { name: string }[] } };
    assert.deepEqual(list.result.tools.map((t) => t.name), ['duckhunt-run-reply']);
    const denied = (await (await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'duckhunt-target-delete', arguments: {} } })).json()) as { error?: unknown };
    assert.ok(denied.error);
    const ok = (await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'duckhunt-run-reply', arguments: {} } })).json()) as { result?: unknown };
    assert.ok(ok.result);
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.ok(seen.every((s) => s.auth === 'Bearer TOKEN_xyz'));
    assert.ok(!seen.some((s) => s.body.method === 'tools/call' && (s.body.params as { name: string }).name === 'duckhunt-target-delete'));
    assert.ok(!relay.headers[0]!.value.includes('TOKEN_xyz'));
  } finally {
    await relay.close();
  }
});

test('vocabulario canónico de las tools de opencode', () => {
  assert.deepEqual(canonicalTool('shell', { command: 'ls' }, 'd_run', 'duckhunt'), { tool: 'Bash', input: { command: 'ls' } });
  assert.equal(canonicalTool('shell', { cwd: '/x' }, 'd_run', 'duckhunt'), null, 'pendiente: aún sin comando');
  assert.deepEqual(canonicalTool('edit', { path: 'a.ts' }, 'd_run', 'duckhunt'), { tool: 'Edit', input: { file_path: 'a.ts' } });
  assert.deepEqual(canonicalTool('d_run_duckhunt-run-reply', { body: 'x' }, 'd_run', 'duckhunt'), { tool: 'mcp__duckhunt__duckhunt-run-reply', input: { body: 'x' } });
});

// un agente acp falso en proceso: contesta el saludo, la sesión y el prompt con lo que dice `turn`.
class FakeAgent {
  readonly toAgent = new PassThrough();
  readonly toClient = new PassThrough();
  readonly received: Record<string, unknown>[] = [];
  readonly permissionAnswers: unknown[] = [];
  private next = 1000;
  private readonly waiting = new Map<number, (v: unknown) => void>();

  private model = 'anthropic/claude-x';
  private effort = 'default';

  constructor(private readonly opts: { resumable?: string[]; models?: Record<string, string[]>; turn: (agent: FakeAgent, sessionId: string) => Promise<string> }) {
    readline.createInterface({ input: this.toAgent }).on('line', (l) => void this.onLine(JSON.parse(l) as Record<string, unknown>));
  }

  // las opciones de la sesión: el modelo vigente entre los del catálogo y los esfuerzos de ese modelo.
  private config(): Record<string, unknown>[] {
    const models = this.opts.models ?? { [this.model]: [] };
    const efforts = models[this.model] ?? [];
    return [
      { id: 'model', type: 'select', currentValue: this.model, options: Object.keys(models).map((value) => ({ value, name: value })) },
      ...(efforts.length > 0 ? [{ id: 'effort', type: 'select', currentValue: this.effort, options: [...efforts, 'default'].map((value) => ({ value, name: value })) }] : []),
    ];
  }

  send(m: Record<string, unknown>): void {
    this.toClient.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    this.send({ method: 'session/update', params: { sessionId, update } });
  }

  ask(sessionId: string, toolCall: Record<string, unknown>): Promise<unknown> {
    const id = this.next++;
    this.send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }] } });
    return new Promise((r) => this.waiting.set(id, r));
  }

  private async onLine(m: Record<string, unknown>): Promise<void> {
    this.received.push(m);
    if (m.method === undefined) {
      this.permissionAnswers.push(m.result);
      return this.waiting.get(m.id as number)?.(m.result);
    }
    const p = (m.params ?? {}) as Record<string, unknown>;
    const reply = (result: unknown): void => this.send({ id: m.id, result });
    if (m.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } });
    if (m.method === 'session/new') return reply({ sessionId: 'ses_1', configOptions: this.config() });
    if (m.method === 'session/set_config_option') {
      const models = this.opts.models ?? {};
      if (p.configId === 'model' && !(p.value as string in models)) return this.send({ id: m.id, error: { code: -32602, message: `model not found: ${String(p.value)}` } });
      if (p.configId === 'model') [this.model, this.effort] = [p.value as string, 'default'];
      if (p.configId === 'effort') this.effort = p.value as string;
      return reply({ configOptions: this.config() });
    }
    if (m.method === 'session/delete') return reply({});
    if (m.method === 'session/resume') {
      if (!(this.opts.resumable ?? []).includes(p.sessionId as string)) return this.send({ id: m.id, error: { code: -32602, message: 'session not found' } });
      return reply({ configOptions: [] });
    }
    if (m.method === 'session/prompt') return reply({ stopReason: await this.opts.turn(this, p.sessionId as string) });
  }
}

async function runSegment(
  agent: FakeAgent,
  over: { resume?: string; approve?: boolean; model?: string; effort?: RunEffort } = {},
): Promise<{ seg: AcpSegment; feed: FeedEvent[]; approvals: AcpApproval[] }> {
  const feed: FeedEvent[] = [];
  const approvals: AcpApproval[] = [];
  const seg = new AcpSegment({
    prompt: 'arregla',
    cwd: '/w/api',
    addDirs: ['/w/lib'],
    resumeSessionId: over.resume ?? null,
    model: over.model ?? null,
    effort: over.effort ?? null,
    mcpServers: [{ name: 'duckhunt_run', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer s' }] }],
    runServer: 'duckhunt_run',
    bridge: async (a) => {
      approvals.push(a);
      return over.approve ?? true;
    },
    ctx: { cwd: '/w/api', home: '/u', bodyMaxChars: 4000, toolArgMaxChars: 200, platformServer: 'duckhunt' },
    feed: { push: (e: FeedEvent) => feed.push(e) } as never,
    clientVersion: '0.0.0',
    log: '[test]',
  });
  const done = new Promise<void>((r) => agent.toAgent.once('finish', () => r()));
  const session = seg.open(agent.toAgent);
  readline.createInterface({ input: agent.toClient }).on('line', (l) => session.line(l));
  await done;
  session.closed();
  return { seg, feed, approvals };
}

test('sesión acp: feed canónico, permiso con allow_once (nunca allow_always), texto final, coste y contexto', async () => {
  const agent = new FakeAgent({
    turn: async (a, sid) => {
      a.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'miro ' } });
      a.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'el repo' } });
      a.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'shell', kind: 'execute', status: 'pending', rawInput: { cwd: '/w/api' } });
      a.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', rawInput: { command: 'npm test', cwd: '/w/api' } });
      await a.ask(sid, { toolCallId: 't1', name: 'shell', rawInput: { command: 'npm test' } });
      a.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't2', name: 'duckhunt_run_duckhunt-run-reply', status: 'pending', rawInput: { body: 'hecho' } });
      a.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't3', name: 'patch', kind: 'edit', status: 'pending' });
      a.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'in_progress', rawInput: { file: 'a.ts' } });
      a.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't4', name: 'read', kind: 'read', status: 'pending', rawInput: { path: 'b.ts' } });
      a.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'listo' } });
      a.update(sid, { sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.42, currency: 'USD' } });
      return 'end_turn';
    },
  });
  const { seg, feed, approvals } = await runSegment(agent);
  const sent = agent.received.filter((m) => typeof m.method === 'string').map((m) => m.method);
  assert.deepEqual(sent, ['initialize', 'session/new', 'session/prompt']);
  const newParams = agent.received.find((m) => m.method === 'session/new')!.params as { mcpServers: { type: string }[]; additionalDirectories: string[] };
  assert.deepEqual([newParams.mcpServers[0]!.type, newParams.additionalDirectories], ['http', ['/w/lib']]);
  assert.deepEqual(
    feed.map((e) => [e.kind, e.tool ?? null, e.body]),
    [
      ['text', null, 'miro el repo'],
      ['tool', 'Bash', 'npm test'],
      ['tool', 'mcp__duckhunt__duckhunt-run-reply', ''],
      ['tool', 'patch', 'file=a.ts'],
      ['tool', 'Read', 'b.ts'],
      ['text', null, 'listo'],
    ],
  );
  assert.deepEqual(
    feed.filter((e) => e.kind === 'tool').map((e) => [e.toolKind, e.nativeTool]),
    [
      ['shell', 'shell'],
      ['mcp', undefined],
      ['edit', undefined],
      ['read', undefined],
    ],
  );
  assert.deepEqual(approvals, [{ toolCallId: 't1', tool: 'Bash', input: { command: 'npm test' } }]);
  assert.deepEqual(agent.permissionAnswers, [{ outcome: { outcome: 'selected', optionId: 'once' } }]);
  const r = seg.result;
  assert.deepEqual([r.sessionId, r.model, r.text, r.stopReason, r.toolCalls, r.costUsd], ['ses_1', 'anthropic/claude-x', 'listo', 'end_turn', 4, 0.42]);
  assert.deepEqual(r.context, { usedTokens: 1200, windowTokens: 200000 });
  const report = opencodeReport({ exitCode: 0, killedBy: null, stderrTail: '', result: r }, undefined);
  assert.deepEqual([report.status, report.result, report.costUsd, report.sessionId], ['done', 'listo', 0.42, 'ses_1']);
});

test('sesión acp: un no elige reject_once y el turno cancelado acaba en done; reanudar una que no está es resumeFailed', async () => {
  const agent = new FakeAgent({
    turn: async (a, sid) => {
      await a.ask(sid, { toolCallId: 't1', name: 'edit', rawInput: { path: 'a.ts' } });
      return 'cancelled';
    },
  });
  const { seg, approvals } = await runSegment(agent, { approve: false });
  assert.deepEqual(approvals.map((a) => a.tool), ['Edit']);
  assert.deepEqual(agent.permissionAnswers, [{ outcome: { outcome: 'selected', optionId: 'reject' } }]);
  assert.equal(opencodeReport({ exitCode: 0, killedBy: null, stderrTail: '', result: seg.result }, undefined).status, 'done');
  const resumable = new FakeAgent({ resumable: ['ses_9'], turn: async () => 'end_turn' });
  const ok = await runSegment(resumable, { resume: 'ses_9' });
  assert.deepEqual(resumable.received.filter((m) => typeof m.method === 'string').map((m) => m.method), ['initialize', 'session/resume', 'session/prompt']);
  assert.equal(ok.seg.result.sessionId, 'ses_9');
  const gone = await runSegment(new FakeAgent({ resumable: [], turn: async () => 'end_turn' }), { resume: 'ses_x' });
  assert.equal(gone.seg.result.resumeFailed, true);
  assert.equal(opencodeReport({ exitCode: 0, killedBy: null, stderrTail: '', result: gone.seg.result }, undefined).status, 'failed');
});

test('sesión acp: el modelo y el esfuerzo del claim van a la sesión antes del prompt, el esfuerzo ajustado a los del modelo', async () => {
  const models = { 'anthropic/claude-x': ['low', 'high', 'max'], 'anthropic/claude-haiku': ['none', 'high', 'max'], 'local/qwen': [] };
  const agent = new FakeAgent({ models, turn: async () => 'end_turn' });
  const { seg } = await runSegment(agent, { model: 'anthropic/claude-haiku', effort: 'medium' });
  const sets = agent.received.filter((m) => m.method === 'session/set_config_option').map((m) => [(m.params as { configId: string }).configId, (m.params as { value: string }).value]);
  assert.deepEqual(sets, [['model', 'anthropic/claude-haiku'], ['effort', 'high']], 'medium no está en haiku: el más cercano');
  const methods = agent.received.map((m) => m.method);
  assert.ok(methods.indexOf('session/prompt') > methods.lastIndexOf('session/set_config_option'), 'antes del prompt');
  assert.equal(seg.result.model, 'anthropic/claude-haiku');
  // un modelo que el agente no tiene: el turno corre igual con el suyo.
  const other = new FakeAgent({ models, turn: async () => 'end_turn' });
  const { seg: kept } = await runSegment(other, { model: 'nope/x', effort: 'low' });
  assert.deepEqual([kept.result.error, kept.result.model], [null, 'anthropic/claude-x']);
});

test('config de acp: opciones select y lo que no se aplica', async () => {
  const result = { configOptions: [{ id: 'model', currentValue: 'a/x', options: [{ value: 'a/x' }, { value: 'b/y' }, { nope: 1 }] }] };
  assert.deepEqual(acpOption(result, 'model'), { current: 'a/x', values: ['a/x', 'b/y'] });
  assert.equal(acpOption(result, 'effort'), null);
  assert.equal(acpOption(null, 'model'), null);
  const calls: unknown[] = [];
  const rpc = { request: async (_m: string, p: unknown) => (calls.push(p), { configOptions: [{ id: 'model', currentValue: 'local/qwen', options: [] }] }) };
  const applied = await applyAcpConfig(rpc, 's', result, { model: 'local/qwen', effort: 'high' });
  assert.deepEqual(applied.failed, ['effort high: el modelo no lo tiene']);
  assert.equal(calls.length, 1, 'sin opción de esfuerzo, no se pide');
  assert.deepEqual((await applyAcpConfig(rpc, 's', result, { model: 'a/x', effort: null })).failed, []);
  assert.equal(calls.length, 1, 'el vigente no se vuelve a poner');
});
