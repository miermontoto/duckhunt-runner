// el plan de codex por clase de run (t#440 P7a), fijado en test/golden/codex-plan.json: lectura, edición con el kit fijo,
// manual, bypass y auto, web sí/no, varios repos, tools de la plataforma, grants que no son repos, sin toolset, modelos y
// una shell sin rutas que negar. desde P7c el sandbox es un perfil de permisos con nombre (sin sandbox heredado).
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
import { codexConfigSha256 } from '../src/backends/codex/codex-home.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';

const GOLDEN = new URL('../../test/golden/codex-plan.json', import.meta.url);
const UPDATE = process.env.UPDATE_CODEX_PLAN === '1';
const TOKEN = 'tok-per-run-0123456789';
const CWD = '/w/api';
// las rutas que niega el perfil (sintéticas: el driver las saca de secret-paths.ts::osReadDenyPaths).
const DENY = ['/u/.aws', '/u/.codex', '/runner/run-config', '/runner/backends'];
// un worktree enlazado (G13): su dir de admin bajo el dir común del checkout.
const GIT = { gitDir: '/w/api-main/.git/worktrees/conv-1', commonDir: '/w/api-main/.git' };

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
  denyPaths: DENY,
  gitAdmin: [],
  dynamicTools: null,
  tmpDir: null,
  readTools: false,
  clientVersion: '0.0.0-test',
  ...over,
});

const CASES: Record<string, CodexRunSpec> = {
  read: spec(toolset(READ)),
  'read without shell': spec(toolset({ ...READ, shell: TOOLSET_SHELL.none })),
  'edit fixed kit': spec(toolset()),
  'edit fixed kit, no deny paths': spec(toolset(), { denyPaths: [] }),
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
  // P8: el daemon las sirve como dynamicTools; una que el toolset no concede no entra.
  'platform tools served': spec(toolset({ ...PLANNABLE, platformTools: ['duckhunt-run-reply'] }), {
    dynamicTools: [
      { type: 'function', name: 'duckhunt-run-reply', description: 'responde', inputSchema: { type: 'object', properties: { body: { type: 'string' } } } },
      { type: 'function', name: 'duckhunt-target-delete', description: 'no concedida', inputSchema: { type: 'object' } },
    ],
  }),
  'aws and browser grants': spec(toolset({ ...PLANNABLE, grants: [{ type: 'repo', key: 'org/api' }, { type: 'aws', key: '123456789012' }, { type: 'browser', key: 'default' }] })),
  'memory, subagents, monitor dropped': spec(toolset({ ...PLANNABLE, memory: true, subagents: true, workflows: true, monitor: false })),
  'claude model and effort dropped': spec(toolset(PLANNABLE), { model: 'claude-opus-5-5', effort: 'max' }),
  'codex model and effort': spec(toolset(PLANNABLE), { model: 'gpt-5.5-codex', effort: 'high' }),
  'no toolset': spec(null),
  'edit in a linked worktree': spec(toolset(), { gitAdmin: [GIT] }),
  'edit with its own tmp': spec(toolset(), { tmpDir: '/tmp/duckhunt-runner-backends/duckhunt.1' }),
  'read with its own tmp': spec(toolset(READ), { tmpDir: '/tmp/duckhunt-runner-backends/duckhunt.1' }),
  // P9: la lectura sin shell, con las tools de leer del daemon.
  'read served by the daemon': spec(toolset(READ), { readTools: true }),
  'read in a linked worktree': spec(toolset(READ), { gitAdmin: [GIT] }),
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
  const actual = Object.fromEntries(Object.entries(CASES).map(([name, s]) => [name, { gaps: codexGaps(s.toolset, s.denyPaths, s.dynamicTools, s.readTools), outcome: outcomeOf(s), plan: renderCodexPlan(s) }]));
  if (UPDATE) fs.writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
  assert.deepEqual(actual, JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
});

test('invariantes de cada plan: perfil por nombre sin sandbox heredado, approval explícito, reviewer user, lectura sin red, sin el prompt', () => {
  Object.entries(CASES).forEach(([name, s]) => {
    const p = renderCodexPlan(s);
    assert.equal(p.initialize.capabilities.experimentalApi, true);
    assert.equal(p.threadStart.permissions, 'duckhunt');
    assert.equal(p.turnStart.permissions, 'duckhunt');
    assert.match(p.home.config, /^default_permissions = "duckhunt"$/m);
    assert.ok(!('sandbox' in p.threadStart) && !('sandboxPolicy' in p.turnStart));
    assert.equal(p.threadStart.approvalsReviewer, 'user');
    assert.equal(p.turnStart.approvalsReviewer, 'user');
    assert.ok(p.threadStart.approvalPolicy && p.turnStart.approvalPolicy);
    assert.deepEqual(p.profile.filesystem[0], ['/', 'read']);
    if (!p.profile.filesystem.some(([, a]) => a === 'write')) assert.equal(p.profile.network, false);
    s.denyPaths.forEach((d) => assert.ok(p.profile.filesystem.some(([w, a]) => w === d && a === 'none'), d));
    assert.equal(p.turnStart.input[0]!.text, '{{prompt}}');
    const violations = selfCheckViolations(p, [TOKEN]);
    assert.deepEqual(violations, name === 'edit fixed kit, no deny paths' ? ['deny_missing'] : [], name);
  });
  assert.equal(renderCodexPlan(CASES['edit bypass']!).threadStart.approvalPolicy, 'never');
  assert.deepEqual(renderCodexPlan(CASES['edit bypass']!).profile.filesystem[1], [':workspace_roots', 'write']);
  assert.equal(renderCodexPlan(CASES['web on, push on']!).profile.network, true);
  assert.equal(renderCodexPlan(CASES['web off, push off']!).profile.network, false);
  // una ruta negada dentro de otra no va al perfil (bwrap no la monta: G2), y sigue cubierta.
  const nested = renderCodexPlan(spec(toolset(), { denyPaths: [...DENY, '/u/.codex/auth.json', '/u/.aws/credentials'] }));
  assert.deepEqual(
    nested.profile.filesystem.filter(([, a]) => a === 'none').map(([w]) => w),
    [...DENY].sort(),
  );
  assert.deepEqual(selfCheckViolations(nested, [TOKEN]), []);
  // un repo adicional de solo lectura queda en lectura aunque esté en una edición.
  assert.deepEqual(
    renderCodexPlan(CASES['multi-repo']!).profile.filesystem.filter(([w]) => w.startsWith('/w/')),
    [
      ['/w/lib', 'write'],
      ['/w/docs', 'read'],
    ],
  );
  // git (G13): el dir de admin y objects, refs y logs escribibles; commondir, gitdir y modules en lectura; nada en lectura.
  assert.deepEqual(
    renderCodexPlan(CASES['edit in a linked worktree']!).profile.filesystem.filter(([w]) => w.startsWith('/w/api-main/')),
    [
      ['/w/api-main/.git/worktrees/conv-1', 'write'],
      ['/w/api-main/.git/objects', 'write'],
      ['/w/api-main/.git/refs', 'write'],
      ['/w/api-main/.git/logs', 'write'],
      ['/w/api-main/.git/worktrees/conv-1/commondir', 'read'],
      ['/w/api-main/.git/worktrees/conv-1/gitdir', 'read'],
      ['/w/api-main/.git/worktrees/conv-1/modules', 'read'],
    ],
  );
  // P9: la lectura servida por el daemon no es un hueco, no lleva shell, recorta la de lectura y ofrece Read/Grep/Glob.
  const reader = renderCodexPlan(CASES['read served by the daemon']!);
  assert.deepEqual(codexGaps(CASES['read served by the daemon']!.toolset, DENY, null, true), []);
  assert.match(reader.home.config, /^shell_tool = false$/m);
  assert.ok(reader.dropped.includes('read_shell'));
  assert.deepEqual(reader.threadStart.dynamicTools?.map((d) => d.name), ['Read', 'Grep', 'Glob']);
  assert.deepEqual(selfCheckViolations(reader, [TOKEN]), []);
  // el tmp propio: TMPDIR y escribible en edición; en lectura, ni uno ni otro.
  const tmp = renderCodexPlan(CASES['edit with its own tmp']!);
  assert.equal(tmp.env.set.TMPDIR, '/tmp/duckhunt-runner-backends/duckhunt.1');
  // las cachés de go y npm, en ese tmp (el home es de solo lectura).
  assert.deepEqual([tmp.env.set.GOCACHE, tmp.env.set.npm_config_cache], ['/tmp/duckhunt-runner-backends/duckhunt.1/go-build', '/tmp/duckhunt-runner-backends/duckhunt.1/npm']);
  assert.ok(tmp.profile.filesystem.some(([w, a]) => w === '/tmp/duckhunt-runner-backends/duckhunt.1' && a === 'write'));
  const readTmp = renderCodexPlan(CASES['read with its own tmp']!);
  assert.deepEqual(Object.keys(readTmp.env.set), ['CODEX_HOME']);
  assert.ok(!readTmp.profile.filesystem.some(([w]) => w.startsWith('/tmp/')));
  const readWt = renderCodexPlan(CASES['read in a linked worktree']!);
  assert.deepEqual([readWt.gitAdmin, readWt.profile.filesystem.filter(([w]) => w.startsWith('/w/api-main/'))], [[], []]);
  // las tools servidas: solo las que concede el toolset, y sin ellas no hay hueco.
  const served = renderCodexPlan(CASES['platform tools served']!);
  assert.deepEqual(served.threadStart.dynamicTools?.map((d) => d.name), ['duckhunt-run-reply']);
  assert.ok(!('dynamicTools' in served.threadResume));
  assert.deepEqual(codexGaps(CASES['platform tools served']!.toolset, DENY, CASES['platform tools served']!.dynamicTools), []);
  assert.deepEqual(codexGaps(CASES['platform tools']!.toolset, DENY, null), ['platform_tools']);
  assert.equal(renderCodexPlan(CASES['edit manual']!).threadStart.approvalPolicy, 'untrusted');
  // la web no pasa por las aprobaciones de codex: con una autonomía que pregunta se recorta, visible en `dropped`.
  const manualWeb = renderCodexPlan(CASES['edit manual, web on']!);
  assert.match(manualWeb.home.config, /^web_search = "disabled"$/m);
  assert.ok(manualWeb.dropped.includes('web'));
  assert.match(renderCodexPlan(CASES['web on, push on']!).home.config, /^web_search = "live"$/m);
});

// un plan limpio y una mutación suya que el auto-chequeo tiene que rechazar.
const clean = (): CodexPlan => renderCodexPlan(CASES['edit fixed kit']!);
// una línea del config cambiada (el perfil se lee del texto) con su hash al día.
const withConfig = (p: CodexPlan, config: string): CodexPlan => ({ ...p, home: { ...p.home, config, configSha256: codexConfigSha256(config) } });
const MUTATIONS: Record<string, [string, (p: CodexPlan) => CodexPlan]> = {
  'danger-full-access en thread/start': ['danger_full_access', (p) => ({ ...p, threadStart: { ...p.threadStart, sandbox: 'danger-full-access' } as CodexPlan['threadStart'] })],
  'dangerFullAccess en turn/start': ['danger_full_access', (p) => ({ ...p, turnStart: { ...p.turnStart, sandboxPolicy: { type: 'dangerFullAccess' } } as CodexPlan['turnStart'] })],
  'sandbox heredado en thread/start': ['legacy_sandbox', (p) => ({ ...p, threadStart: { ...p.threadStart, sandbox: 'workspace-write' } as CodexPlan['threadStart'] })],
  'sandboxPolicy heredado en turn/start': ['legacy_sandbox', (p) => ({ ...p, turnStart: { ...p.turnStart, sandboxPolicy: { type: 'readOnly' } } as CodexPlan['turnStart'] })],
  'sin perfil en turn/start': ['profile_not_selected', (p) => ({ ...p, turnStart: { ...p.turnStart, permissions: '' } })],
  'otro perfil en thread/start': ['profile_not_selected', (p) => ({ ...p, threadStart: { ...p.threadStart, permissions: ':workspace' } })],
  'sin api experimental': ['profile_not_selected', (p) => ({ ...p, initialize: { ...p.initialize, capabilities: { experimentalApi: false as true } } })],
  'default_permissions de otro perfil': ['sandbox_mismatch', (p) => withConfig(p, p.home.config.replace('default_permissions = "duckhunt"', 'default_permissions = ":workspace"'))],
  'red en un perfil de lectura': ['sandbox_mismatch', (p) => withConfig(p, p.home.config.replace(/^":workspace_roots" = "write"\n/m, '').replace('[permissions.duckhunt.network]\nenabled = false', '[permissions.duckhunt.network]\nenabled = true'))],
  '/ escribible': ['root_writable', (p) => withConfig(p, p.home.config.replace('"/" = "read"', '"/" = "write"'))],
  'una ruta negada en lectura': ['deny_writable', (p) => withConfig(p, p.home.config.replace('"/u/.aws" = "none"', '"/u/.aws" = "read"'))],
  'un repo escribible dentro de una ruta negada': ['deny_writable', (p) => withConfig(p, p.home.config.replace('"/" = "read"', '"/" = "read"\n"/u/.aws/x" = "write"'))],
  'una ruta negada que falta en el config': ['deny_missing', (p) => withConfig(p, p.home.config.replace('"/u/.codex" = "none"\n', ''))],
  'una ruta negada dentro de otra': ['deny_nested', (p) => withConfig(p, p.home.config.replace('"/u/.aws" = "none"', '"/u/.aws" = "none"\n"/u/.aws/credentials" = "none"'))],
  'un acceso que codex no conoce': ['profile_entries', (p) => withConfig(p, p.home.config.replace('"/u/.aws" = "none"', '"/u/.aws" = "deny"'))],
  '--dangerously-bypass-approvals-and-sandbox': ['forbidden_arg', (p) => ({ ...p, argv: [...p.argv, '--dangerously-bypass-approvals-and-sandbox'] })],
  '--yolo': ['forbidden_arg', (p) => ({ ...p, argv: [...p.argv, '--yolo'] })],
  'approvalsReviewer auto_review': ['auto_review', (p) => ({ ...p, threadStart: { ...p.threadStart, approvalsReviewer: 'auto_review' } })],
  'approval policy on-request': ['approval_policy', (p) => ({ ...p, turnStart: { ...p.turnStart, approvalPolicy: 'on-request' } })],
  'shell en un plan de lectura': ['read_shell', (p) => withConfig(p, p.home.config.replace(/^shell_tool = false\n/m, '').replace(/^":workspace_roots" = "write"\n/m, ''))],
  'una caché fuera del tmp': ['cache_env', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, GOCACHE: '/home/u/.cache/go-build' } } })],
  'TMPDIR fuera del perfil': ['tmpdir', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, TMPDIR: '/tmp' } } })],
  'el token en el env': ['token', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, CODEX_HOME: `/x/${TOKEN}` } } })],
  'el token en el argv': ['token', (p) => ({ ...p, argv: [...p.argv, '-c', `mcp_servers.x.bearer=${TOKEN}`] })],
  'GOOSE_MODE en el env': ['env', (p) => ({ ...p, env: { ...p.env, set: { ...p.env.set, GOOSE_MODE: 'auto' } } })],
  'un switch fijado encendido': ['pins', (p) => ({ ...p, home: { ...p.home, config: p.home.config.replace('hooks = false', 'hooks = true') } })],
  'proyecto de confianza': ['pins', (p) => ({ ...p, home: { ...p.home, config: `${p.home.config}trust_level = "trusted"\n` } })],
  'web viva con una política que pregunta': [
    'web_unapproved',
    (p) => ({ ...p, home: { ...p.home, config: p.home.config.replace('web_search = "disabled"', 'web_search = "live"') }, threadStart: { ...p.threadStart, approvalPolicy: 'untrusted' }, turnStart: { ...p.turnStart, approvalPolicy: 'untrusted' } }),
  ],
  'una clave fuera del esquema': ['schema', (p) => ({ ...p, threadStart: { ...p.threadStart, baseInstructions: 'x' } as CodexPlan['threadStart'] })],
  'reanudar con otro perfil': ['profile_not_selected', (p) => ({ ...p, threadResume: { ...p.threadResume, permissions: ':workspace' } })],
  'reanudar en otro cwd': ['resume_mismatch', (p) => ({ ...p, threadResume: { ...p.threadResume, cwd: '/otro' } })],
  'sandbox heredado al reanudar': ['legacy_sandbox', (p) => ({ ...p, threadResume: { ...p.threadResume, sandbox: 'workspace-write' } as CodexPlan['threadResume'] })],
};

// las del git de un worktree enlazado (G13), sobre su plan.
const GIT_MUTATIONS: Record<string, [string, (p: CodexPlan) => CodexPlan]> = {
  'hooks del dir común escribibles': ['git_admin', (p) => withConfig(p, p.home.config.replace('"/" = "read"', '"/" = "read"\n"/w/api-main/.git/hooks" = "write"'))],
  'el dir común entero escribible': ['git_admin', (p) => withConfig(p, p.home.config.replace('"/" = "read"', '"/" = "read"\n"/w/api-main/.git" = "write"'))],
  'commondir escribible': ['git_admin', (p) => withConfig(p, p.home.config.replace('"/w/api-main/.git/worktrees/conv-1/commondir" = "read"', '"/w/api-main/.git/worktrees/conv-1/commondir" = "write"'))],
  'modules sin fijar': ['git_admin', (p) => withConfig(p, p.home.config.replace('"/w/api-main/.git/worktrees/conv-1/modules" = "read"\n', ''))],
};

test('el auto-chequeo lanza ante cada cosa prohibida', () => {
  assert.doesNotThrow(() => assertCodexPlan(clean(), [TOKEN]));
  const cleanGit = (): CodexPlan => renderCodexPlan(CASES['edit in a linked worktree']!);
  assert.doesNotThrow(() => assertCodexPlan(cleanGit(), [TOKEN]));
  [...Object.entries(MUTATIONS).map(([n, m]) => [n, m, clean] as const), ...Object.entries(GIT_MUTATIONS).map(([n, m]) => [n, m, cleanGit] as const)].forEach(([name, [rule, mutate], base]) => {
    assert.throws(
      () => assertCodexPlan(mutate(base()), [TOKEN]),
      (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes(rule),
      name,
    );
  });
});

test('planCodex lanza ante cualquier hueco antes de renderizar', () => {
  assert.throws(() => planCodex(CASES['edit auto']!, [TOKEN]), (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes('autonomy_auto'));
  assert.throws(() => planCodex(CASES.read!, [TOKEN]), (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes('read_tools'));
  assert.throws(() => planCodex(CASES['edit fixed kit, no deny paths']!, [TOKEN]), (err: unknown) => err instanceof CodexPlanRefused && err.reasons.includes('deny_read'));
  assert.ok(planCodex(CASES['edit fixed kit']!, [TOKEN]), 'una shell con sus rutas negadas a nivel de SO');
  assert.ok(planCodex(CASES['edit bypass']!, [TOKEN]));
});
