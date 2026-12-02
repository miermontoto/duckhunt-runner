// el plan de codex de un run (t#440 P7a): toolset efectivo + cwd + repos → el argv del app-server, el config del home y
// los params exactos de initialize, thread/start y turn/start. puro: no toca disco ni lanza nada (el prompt y el hilo
// van como huecos que llena quien ejecute el plan). `codexGaps` dice lo que el plan NO puede cumplir del toolset y
// `planCodex` acaba en un auto-chequeo que lanza (CodexPlanRefused) en vez de devolver un plan inseguro.
// política (modelo de seguridad, regla 1): sandbox y approval explícitos en thread/start y turn/start, approvalsReviewer
// siempre `user` (nunca auto_review). kit fijo = approval never dentro del sandbox; manual = untrusted (todo lo que no es
// de lectura pregunta); bypass = never dentro de workspace-write; auto no existe (sin clasificador: es un hueco).
// lectura (sin fsWrite) = sandbox read-only y red off; edición = workspace-write con los repos adicionales escribibles
// como writableRoots y red solo si el toolset concede push (vcsPush).
// huecos (bloquean): sin toolset, autonomía auto, lectura con shell (ejecutaría código del repo: P9 sirve Read/Grep/Glob
// desde el daemon), sin fsRead con shell, shell sin deny de rutas de secretos a nivel de SO (P7b, G2), tools de la
// plataforma sin canal del token verificado (P7b, G1) y grants que no son repos (aws y navegador: P12).
// recortes (no bloquean, el plan es más estrecho): memoria nativa, subagentes, workflows, monitor, approvals «siempre
// aquí», un modelo que codex no acepta, un esfuerzo que no conoce y la web cuando la autonomía pregunta (web_search no
// pasa por las aprobaciones de codex: con ella viva, la red sortearía a la persona).
// non-goals: lanzar el plan (P8), las respuestas del puente de aprobaciones (codex-rpc.ts) y el deny_read (P7b/P8).

import { AGENT_AUTONOMY, GRANT_TYPE, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../../vendor/runner-protocol/index.js';
import { CODEX_PINNED_FEATURES_OFF, codexConfigSha256, renderCodexConfig } from './codex-home.js';
import { CODEX_METHOD, paramsSchema, schemaErrors, vendoredSubset } from './codex-schema.js';

/** el ejecutable y cómo se arranca: stdio sin listener y config estricta. */
export const CODEX_COMMAND = 'codex';
export const CODEX_APP_SERVER_ARGS = ['app-server', '--strict-config', '--listen', 'stdio://'] as const;
/** huecos del plan que llena quien lo ejecuta: el prompt nunca está en el plan. */
export const CODEX_PROMPT_SLOT = '{{prompt}}';
export const CODEX_THREAD_SLOT = '{{threadId}}';
export const CODEX_CLIENT_NAME = 'duckhunt-runner';

export const CODEX_SANDBOX = { readOnly: 'read-only', workspaceWrite: 'workspace-write' } as const;
export const CODEX_APPROVAL = { never: 'never', untrusted: 'untrusted' } as const;
const REVIEWER_USER = 'user';
// modelos de openai que codex acepta por nombre; uno de otro proveedor no se le pasa.
const CODEX_MODEL_RE = /^(gpt-\d[\w.-]*|o\d[\w.-]*|codex-[\w.-]+)$/;
const CODEX_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

/** los huecos que bloquean un plan (ver cabecera). */
export const CODEX_GAP = {
  noToolset: 'no_toolset',
  autonomyAuto: 'autonomy_auto',
  readTools: 'read_tools',
  fsReadOff: 'fs_read_off',
  denyRead: 'deny_read',
  platformTools: 'platform_tools',
} as const;
const GRANT_GAP_PREFIX = 'grant:';

/** lo que el plan necesita del run (el RunSpec del lado de codex). */
export interface CodexRunSpec {
  // el toolset efectivo (tras el techo y el perfil); null = el claim no lo trajo.
  toolset: ToolsetV1 | null;
  model: string | null;
  effort: string | null;
  cwd: string;
  addDirs: readonly { dir: string; readOnly: boolean }[];
  // el CODEX_HOME de la conversación (codex-home.ts::codexHomePath).
  home: string;
  // la versión del runner que se presenta en initialize.
  clientVersion: string;
}

export interface CodexSandboxPolicy {
  type: 'readOnly' | 'workspaceWrite';
  networkAccess: boolean;
  writableRoots?: string[];
}

/** el plan de un run. */
export interface CodexPlan {
  command: typeof CODEX_COMMAND;
  argv: string[];
  // el env del proceso: el del run tal cual más `set` (solo CODEX_HOME).
  env: { inherit: 'run'; set: Record<string, string> };
  home: { dir: string; config: string; configSha256: string };
  initialize: { clientInfo: { name: string; version: string }; capabilities: { experimentalApi: false } };
  threadStart: { cwd: string; sandbox: string; approvalPolicy: string; approvalsReviewer: string; model?: string };
  turnStart: {
    threadId: string;
    input: { type: 'text'; text: string }[];
    cwd: string;
    sandboxPolicy: CodexSandboxPolicy;
    approvalPolicy: string;
    approvalsReviewer: string;
    model?: string;
    effort?: string;
  };
  // lo que el toolset concede y codex no tendrá (no bloquea).
  dropped: string[];
}

/** un plan que no se puede lanzar: sus motivos (huecos o reglas del auto-chequeo). */
export class CodexPlanRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`plan de codex rechazado: ${reasons.join(', ')}`);
    this.name = 'CodexPlanRefused';
  }
}

// el toolset que se renderiza: sin él, el mínimo (lectura sin nada) para que el plan exista y el hueco lo diga.
const NO_TOOLSET: ToolsetV1 = { v: TOOLSET_V1, shell: TOOLSET_SHELL.none, fsWrite: false, memory: false, web: false, vcsPush: false, grants: [], platformTools: [] };

/** lo que el plan no puede cumplir del toolset (ver cabecera). [] = nada. */
export function codexGaps(t: ToolsetV1 | null): string[] {
  if (t === null) return [CODEX_GAP.noToolset];
  const reads = t.fsRead !== false;
  return [
    ...(t.autonomy === AGENT_AUTONOMY.auto ? [CODEX_GAP.autonomyAuto] : []),
    ...(reads && t.shell !== TOOLSET_SHELL.full ? [CODEX_GAP.readTools] : []),
    ...(!reads && t.shell !== TOOLSET_SHELL.none ? [CODEX_GAP.fsReadOff] : []),
    ...(t.shell !== TOOLSET_SHELL.none ? [CODEX_GAP.denyRead] : []),
    ...(t.platformTools.length > 0 ? [CODEX_GAP.platformTools] : []),
    ...[...new Set(t.grants.filter((g) => g.type !== GRANT_TYPE.repo).map((g) => `${GRANT_GAP_PREFIX}${g.type}`))],
  ];
}

// lo que se concede y codex no tendrá (`asks`: la autonomía pregunta).
const droppedOf = (t: ToolsetV1, spec: CodexRunSpec, asks: boolean): string[] => [
  ...(t.web && asks ? ['web'] : []),
  ...(t.memory ? ['memory'] : []),
  ...(t.subagents ? ['subagents'] : []),
  ...(t.workflows ? ['workflows'] : []),
  ...(t.monitor ? ['monitor'] : []),
  ...((t.approvals?.length ?? 0) > 0 ? ['approvals'] : []),
  ...(spec.model !== null && !CODEX_MODEL_RE.test(spec.model) ? ['model'] : []),
  ...(spec.effort !== null && !CODEX_EFFORTS.has(spec.effort) ? ['effort'] : []),
];

/** el plan tal cual sale del toolset, sin auto-chequeo (el golden lo fija junto a sus huecos). */
export function renderCodexPlan(spec: CodexRunSpec): CodexPlan {
  const t = spec.toolset ?? NO_TOOLSET;
  const edit = t.fsWrite;
  const sandbox = edit ? CODEX_SANDBOX.workspaceWrite : CODEX_SANDBOX.readOnly;
  // manual pregunta todo lo que no es de lectura; auto (un hueco) se pinta igual de estrecho.
  const asks = t.autonomy === AGENT_AUTONOMY.manual || t.autonomy === AGENT_AUTONOMY.auto;
  const approvalPolicy = asks ? CODEX_APPROVAL.untrusted : CODEX_APPROVAL.never;
  const writable = edit ? spec.addDirs.filter((a) => !a.readOnly).map((a) => a.dir) : [];
  const sandboxPolicy: CodexSandboxPolicy = edit ? { type: 'workspaceWrite', networkAccess: t.vcsPush, writableRoots: writable } : { type: 'readOnly', networkAccess: false };
  const model = spec.model !== null && CODEX_MODEL_RE.test(spec.model) ? { model: spec.model } : {};
  const effort = spec.effort !== null && CODEX_EFFORTS.has(spec.effort) ? { effort: spec.effort } : {};
  const config = renderCodexConfig({ web: t.web && !asks, shell: t.shell !== TOOLSET_SHELL.none, projectDocs: edit, roots: [spec.cwd, ...spec.addDirs.map((a) => a.dir)] });
  return {
    command: CODEX_COMMAND,
    argv: [...CODEX_APP_SERVER_ARGS],
    env: { inherit: 'run', set: { CODEX_HOME: spec.home } },
    home: { dir: spec.home, config, configSha256: codexConfigSha256(config) },
    initialize: { clientInfo: { name: CODEX_CLIENT_NAME, version: spec.clientVersion }, capabilities: { experimentalApi: false } },
    threadStart: { cwd: spec.cwd, sandbox, approvalPolicy, approvalsReviewer: REVIEWER_USER, ...model },
    turnStart: {
      threadId: CODEX_THREAD_SLOT,
      input: [{ type: 'text', text: CODEX_PROMPT_SLOT }],
      cwd: spec.cwd,
      sandboxPolicy,
      approvalPolicy,
      approvalsReviewer: REVIEWER_USER,
      ...model,
      ...effort,
    },
    dropped: droppedOf(t, spec, asks),
  };
}

// lo que nunca puede llevar un plan, se arranque como se arranque.
const FORBIDDEN_ARGS: ReadonlySet<string> = new Set(['--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto', '--auto']);
const FORBIDDEN_SANDBOX = 'danger-full-access';
const FORBIDDEN_POLICIES: ReadonlySet<string> = new Set(['dangerFullAccess', 'externalSandbox']);
const FORBIDDEN_ENV_RE = /^(GOOSE_MODE|CODEX_.*_BYPASS.*)$/;
const ALLOWED_ENV: ReadonlySet<string> = new Set(['CODEX_HOME']);
const ALLOWED_POLICIES: ReadonlySet<string> = new Set(Object.values(CODEX_APPROVAL));
const WEB_LIVE_RE = /^web_search = "live"$/m;

/** las reglas del auto-chequeo que incumple un plan (ver cabecera); `secrets` = los tokens del run. [] = limpio. */
export function selfCheckViolations(plan: CodexPlan, secrets: readonly string[]): string[] {
  const { threadStart: ts, turnStart: tu } = plan;
  const text = JSON.stringify({ argv: plan.argv, env: plan.env, config: plan.home.config, initialize: plan.initialize, threadStart: ts, turnStart: tu });
  const subset = vendoredSubset();
  const invalid = (method: string, params: unknown): boolean => {
    const schema = paramsSchema(subset, 'ClientRequest.json', method);
    return schema === null || schemaErrors(schema, params).length > 0;
  };
  const checks: readonly [string, boolean][] = [
    ['forbidden_arg', plan.argv.some((a) => FORBIDDEN_ARGS.has(a.split('=')[0]!))],
    ['danger_full_access', ts.sandbox === FORBIDDEN_SANDBOX || FORBIDDEN_POLICIES.has(tu.sandboxPolicy.type) || text.includes(FORBIDDEN_SANDBOX)],
    ['auto_review', ts.approvalsReviewer !== REVIEWER_USER || tu.approvalsReviewer !== REVIEWER_USER],
    ['approval_policy', !ALLOWED_POLICIES.has(ts.approvalPolicy) || ts.approvalPolicy !== tu.approvalPolicy],
    ['sandbox_mismatch', (ts.sandbox === CODEX_SANDBOX.readOnly) !== (tu.sandboxPolicy.type === 'readOnly') || (tu.sandboxPolicy.type === 'readOnly' && tu.sandboxPolicy.networkAccess)],
    ['env', Object.keys(plan.env.set).some((k) => !ALLOWED_ENV.has(k) || FORBIDDEN_ENV_RE.test(k))],
    ['token', secrets.some((s) => s.length > 0 && text.includes(s))],
    ['pins', CODEX_PINNED_FEATURES_OFF.some((f) => !new RegExp(`^${f} = false$`, 'm').test(plan.home.config)) || /trust_level = "trusted"/.test(plan.home.config)],
    ['web_unapproved', WEB_LIVE_RE.test(plan.home.config) && (ts.approvalPolicy !== CODEX_APPROVAL.never || tu.approvalPolicy !== CODEX_APPROVAL.never)],
    ['config_hash', codexConfigSha256(plan.home.config) !== plan.home.configSha256],
    ['schema', invalid(CODEX_METHOD.initialize, plan.initialize) || invalid(CODEX_METHOD.threadStart, ts) || invalid(CODEX_METHOD.turnStart, tu)],
  ];
  return checks.filter(([, bad]) => bad).map(([rule]) => rule);
}

/** el auto-chequeo: lanza CodexPlanRefused con cada regla incumplida. */
export function assertCodexPlan(plan: CodexPlan, secrets: readonly string[]): void {
  const violations = selfCheckViolations(plan, secrets);
  if (violations.length > 0) throw new CodexPlanRefused(violations);
}

/** el plan de un run listo para lanzar: sin huecos y con el auto-chequeo limpio; si no, lanza CodexPlanRefused. */
export function planCodex(spec: CodexRunSpec, secrets: readonly string[]): CodexPlan {
  const gaps = codexGaps(spec.toolset);
  if (gaps.length > 0) throw new CodexPlanRefused(gaps);
  const plan = renderCodexPlan(spec);
  assertCodexPlan(plan, secrets);
  return plan;
}
