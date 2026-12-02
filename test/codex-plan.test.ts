// el plan de codex por clase de run (t#440 P7a), fijado en test/golden/codex-plan.json: lectura, edición con el kit fijo,
// manual, bypass y auto, web sí/no, varios repos, tools de la plataforma, grants que no son repos, sin toolset y modelos.
// cada caso guarda el plan renderizado, sus huecos y lo que dice planCodex (el plan o sus motivos). además, el
// auto-chequeo lanza ante cada cosa prohibida aunque el render no la produzca nunca.
// UPDATE_CODEX_PLAN=1 lo reescribe (solo para capturar, nunca para tapar una diferencia).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  assertCodexPlan,
  CodexPlanRefused,
  codexGaps,
  planCodex,
  renderCodexPlan,
  selfCheckViolations,
  type CodexPlan,
  type CodexRunSpec,
} from '../src/backends/codex/codex-render.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';

const GOLDEN = new URL('../../test/golden/codex-plan.json', import.meta.url);
const UPDATE = process.env.UPDATE_CODEX_PLAN === '1';
const TOKEN = 'tok-per-run-0123456789';
const CWD = '/w/api';

const toolset = (over: Partial<ToolsetV1> = {}): ToolsetV1 => ({
  v: TOOLSET_V1,
  shell: TOOLSET_SHELL.full,
  fsWrite: true,
  memory: false,
  web: false,
  vcsPush: false,
  grants: [{ type: 'repo', key: 'org/api', access: 'full' }],
  platformTools: [],
  ...over,
});
const READ: Partial<ToolsetV1> = { shell: TOOLSET_SHELL.read, fsWrite: false, grants: [{ type: 'repo', key: 'org/api', access: 'read' }] };
// una edición que codex puede cumplir hoy: sin shell ni tools de la plataforma.
const PLANNABLE: Partial<ToolsetV1> = { shell: TOOLSET_SHELL.none, fsRead: false };

const spec = (t: ToolsetV1 | null, over: Partial<CodexRunSpec> = {}): CodexRunSpec => ({
  toolset: t,
  model: null,
  effort: null,
  cwd: CWD,
  addDirs: [],
  home: '/runner/backends/codex/duckhunt.1',
  clientVersion: '0.0.0-test',
  ...over,
});

const CASES: Record<string, CodexRunSpec> = {
  read: spec(toolset(READ)),
  'read without shell': spec(toolset({ ...READ, shell: TOOLSET_SHELL.none })),
  'edit fixed kit': spec(toolset()),
  'edit fixed kit, plannable': spec(toolset(PLANNABLE)),
  'edit manual': spec(toolset({ ...PLANNABLE, autonomy: AGENT_AUTONOMY.manual, approvals: ['Bash(make:*)'] })),
  'edit manual, web on': spec(toolset({ ...PLANNABLE, autonomy: AGENT_AUTONOMY.manual, web: true })),
  'edit bypass': spec(toolset({ ...PLANNABLE, autonomy: AGENT_AUTONOMY.bypass })),
  'edit auto': spec(toolset({ ...PLANNABLE, autonomy: AGENT_AUTONOMY.auto })),
  'web on, push on': spec(toolset({ ...PLANNABLE, web: true, vcsPush: true })),
  'web off, push off': spec(toolset(PLANNABLE)),
  'multi-repo': spec(toolset(PLANNABLE), {
    addDirs: [
      { dir: '/w/lib', readOnly: false },
      { dir: '/w/docs', readOnly: true },
    ],
  }),
  'multi-repo read': spec(toolset(READ), { addDirs: [{ dir: '/w/lib', readOnly: true }] }),
  'platform tools': spec(toolset({ ...PLANNABLE, platformTools: ['duckhunt-run-reply'] })),
  'aws and browser grants': spec(toolset({ ...PLANNABLE, grants: [{ type: 'repo', key: 'org/api' }, { type: 'aws', key: '123456789012' }, { type: 'browser', key: 'default' }] })),
  'memory, subagents, monitor dropped': spec(toolset({ ...PLANNABLE, memory: true, subagents: true, workflows: true, monitor: false })),
  'claude model and effort dropped': spec(toolset(PLANNABLE), { model: 'claude-opus-5-5', effort: 'max' }),
  'codex model and effort': spec(toolset(PLANNABLE), { model: 'gpt-5.5-codex', effort: 'high' }),
  'no toolset': spec(null),
};

const outcomeOf = (s: CodexRunSpec): { planned: true } | { refused: readonly string[] } => {
  try {
    planCodex(s, [TOKEN]);
    return { planned: true };
  } catch (err) {
    if (err instanceof CodexPlanRefused) return { refused: err.reasons };
    throw err;
  }
};

test('el plan de cada clase de run es el del golden', () => {
  const actual = Object.fromEntries(Object.entries(CASES).map(([name, s]) => [name, { gaps: codexGaps(s.toolset), outcome: outcomeOf(s), plan: renderCodexPlan(s) }]));
  if (UPDATE) fs.writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
  assert.deepEqual(actual, JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
});

test('invariantes de cada plan: approval y sandbox explícitos, reviewer user, lectura sin red, sin el prompt', () => {
  Object.values(CASES).forEach((s) => {
    const p = renderCodexPlan(s);
    assert.equal(p.threadStart.approvalsReviewer, 'user');
    assert.equal(p.turnStart.approvalsReviewer, 'user');
    assert.ok(p.threadStart.approvalPolicy && p.turnStart.approvalPolicy);
    if (p.threadStart.sandbox === 'read-only') assert.deepEqual(p.turnStart.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.equal(p.turnStart.input[0]!.text, '{{prompt}}');
    assert.deepEqual(selfCheckViolations(p, [TOKEN]), []);
  });
  assert.equal(renderCodexPlan(CASES['edit bypass']!).threadStart.sandbox, 'workspace-write');
  assert.equal(renderCodexPlan(CASES['edit bypass']!).threadStart.approvalPolicy, 'never');
  assert.equal(renderCodexPlan(CASES['edit manual']!).threadStart.approvalPolicy, 'untrusted');
  // la web no pasa por las aprobaciones de codex: con una autonomía que pregunta se recorta, visible en `dropped`.
  const manualWeb = renderCodexPlan(CASES['edit manual, web on']!);
  assert.match(manualWeb.home.config, /^web_search = "disabled"$/m);
  assert.ok(manualWeb.dropped.includes('web'));
  assert.match(renderCodexPlan(CASES['web on, push on']!).home.config, /^web_search = "live"$/m);
});

// un plan limpio y una mutación suya que el auto-chequeo tiene que rechazar.
const clean = (): CodexPlan => renderCodexPlan(CASES['edit fixed kit, plannable']!);
const MUTATIONS: Record<string, [string, (p: CodexPlan) => CodexPlan]> = {
  'danger-full-access en thread/start': ['danger_full_access', (p) => ({ ...p, threadStart: { ...p.threadStart, sandbox: 'danger-full-access' } })],
  'dangerFullAccess en turn/start': ['danger_full_access', (p) => ({ ...p, turnStart: { ...p.turnStart, sandboxPolicy: { type: 'dangerFullAccess' as 'readOnly', networkAccess: true } } })],
  '--dangerously-bypass-approvals-and-sandbox': ['forbidden_arg', (p) => ({ ...p, argv: [...p.argv, '--dangerously-bypass-approvals-and-sandbox'] })],
  '--yolo': ['forbidden_arg', (p) => ({ ...p, argv: [...p.argv, '--yolo'] })],
  'approvalsReviewer auto_review': ['auto_review', (p) => ({ ...p, threadStart: { ...p.threadStart, approvalsReviewer: 'auto_review' } })],
  'approval policy on-request': ['approval_policy', (p) => ({ ...p, turnStart: { ...p.turnStart, approvalPolicy: 'on-request' } })],
  'el token en el env': ['token', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, CODEX_HOME: `/x/${TOKEN}` } } })],
  'el token en el argv': ['token', (p) => ({ ...p, argv: [...p.argv, '-c', `mcp_servers.x.bearer=${TOKEN}`] })],
  'GOOSE_MODE en el env': ['env', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, GOOSE_MODE: 'auto' } } })],
  'un switch fijado encendido': ['pins', (p) => ({ ...p, home: { ...p.home, config: p.home.config.replace('hooks = false', 'hooks = true') } })],
  'proyecto de confianza': ['pins', (p) => ({ ...p, home: { ...p.home, config: `${p.home.config}trust_level = "trusted"\n` } })],
  'web viva con una política que pregunta': [
    'web_unapproved',
    (p) => ({ ...p, home: { ...p.home, config: p.home.config.replace('web_search = "disabled"', 'web_search = "live"') }, threadStart: { ...p.threadStart, approvalPolicy: 'untrusted' }, turnStart: { ...p.turnStart, approvalPolicy: 'untrusted' } }),
  ],
  'una clave fuera del esquema': ['schema', (p) => ({ ...p, threadStart: { ...p.threadStart, dynamicTools: [] } as CodexPlan['threadStart'] })],
};

test('el auto-chequeo lanza ante cada cosa prohibida', () => {
  assert.doesNotThrow(() => assertCodexPlan(clean(), [TOKEN]));
  Object.entries(MUTATIONS).forEach(([name, [rule, mutate]]) => {
    assert.throws(
      () => assertCodexPlan(mutate(clean()), [TOKEN]),
      (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes(rule),
      name,
    );
  });
});

test('planCodex lanza ante cualquier hueco antes de renderizar', () => {
  assert.throws(() => planCodex(CASES['edit auto']!, [TOKEN]), (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes('autonomy_auto'));
  assert.throws(() => planCodex(CASES.read!, [TOKEN]), (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes('read_tools'));
  assert.ok(planCodex(CASES['edit bypass']!, [TOKEN]));
});
