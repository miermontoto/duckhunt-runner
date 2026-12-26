// el plan de codex de un run (t#440 P7a): toolset efectivo + cwd + repos → el argv del app-server, el config del home y
// los params exactos de initialize, thread/start y turn/start. puro: no toca disco ni lanza nada (el prompt y el hilo
// van como huecos que llena quien ejecute el plan). `codexGaps` dice lo que el plan NO puede cumplir del toolset y
// `planCodex` acaba en un auto-chequeo que lanza (CodexPlanRefused) en vez de devolver un plan inseguro.
// política (modelo de seguridad, regla 1): approval explícito en thread/start y turn/start, approvalsReviewer siempre
// `user` (nunca auto_review). kit fijo = approval never dentro del sandbox; manual = untrusted (todo lo que no es de
// lectura pregunta); bypass = never; auto no existe (sin clasificador: es un hueco).
// sandbox (t#440 P7c): un perfil de permisos CON NOMBRE (CODEX_PROFILE_ID), elegido por `permissions` en thread/start y
// turn/start con la api experimental y fijado también como `default_permissions` del config. el sandbox heredado
// (`sandbox`/`sandboxPolicy`) no se manda nunca: con codex 0.172.0 ignora el perfil del config (las rutas a `none` se
// leen y .git se vuelve escribible: medido en P7b) y no se puede combinar con `permissions`. el perfil: `/` en lectura;
// en edición, `:workspace_roots` (el cwd) y cada repo adicional escribible en escritura y los de solo lectura en lectura;
// cada ruta de `denyPaths` (secret-paths.ts::osReadDenyPaths, la misma fuente que el deny de claude) a `none`, sin las que
// ya cubre otra (bwrap no monta una ruta negada dentro de otra negada: todo comando falla, medido en G2); red solo en
// edición con push (vcsPush). en edición, el tmp propio del run (`tmpDir`, TMPDIR de codex y de sus comandos) en escritura:
// con `/` en lectura, /tmp no lo es, ni las cachés del home: las de go y npm van a ese tmp (CACHE_ENV). git en edición (G13, opción b, codex-git.ts): de cada worktree enlazado, su dir de admin y
// objects, refs y logs del dir común en escritura, y commondir, gitdir y modules del dir de admin en lectura.
// lectura (P9): sin shell (shell_tool off: ejecutaría código del repo) y con Read, Grep y Glob como dynamicTools que sirve
// el daemon (codex-read-tools.ts, `readTools` del spec); la shell de lectura del toolset (git log…) se recorta.
// huecos (bloquean): sin toolset, autonomía auto, lectura sin quien sirva sus tools (sombra), sin fsRead con shell, shell sin rutas que negar (deny_read: el plan no lleva el deny a nivel de SO),
// tools de la plataforma sin quien las sirva (P8: `dynamicTools` del spec, que el daemon atiende con el token en su
// memoria, G1; null = nadie, como en sombra) y los grants que no son repos sin quien los sirva (`serves` del spec: en
// sombra, nadie). la aws (t#893) llega en el env del proceso (aws-credentials.ts), nunca en el plan: ~/.aws sigue a `none`.
// las tools de un navegador o de la lectura s3 las sirve el daemon como dynamicTools (`localTools`).
// reanudar (P8): thread/resume con el mismo perfil, cwd y aprobaciones que thread/start; sus `dynamicTools` no se reenvían
// (thread/resume no los admite): viajan con el hilo, y G14 lo mide.
// recortes (no bloquean, el plan es más estrecho): memoria nativa, subagentes, workflows, monitor, approvals «siempre
// aquí», un modelo que codex no acepta, un esfuerzo que no conoce y la web cuando la autonomía pregunta (web_search no
// pasa por las aprobaciones de codex: con ella viva, la red sortearía a la persona) y la aws sin red (lectura o sin push).
// non-goals: lanzar el plan (P8) y las respuestas del puente de aprobaciones (codex-rpc.ts).

import path from 'node:path';
import { AGENT_AUTONOMY, GRANT_TYPE, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../../vendor/runner-protocol/index.js';
import { pushesFreely } from '../../toolset/render.js';
import { wantsAws } from '../aws-credentials.js';
import { CODEX_FS_ACCESS, CODEX_PINNED_FEATURES_OFF, CODEX_WORKSPACE_ROOTS, codexConfigSha256, readCodexProfile, renderCodexConfig, type CodexFsAccess, type CodexPermissionProfile } from './codex-home.js';
import { codexGitEntries, type CodexGitAdmin } from './codex-git.js';
import { CODEX_READ_TOOLS } from './codex-read-tools.js';
import { CODEX_METHOD, paramsSchema, schemaErrors, vendoredSubset } from './codex-schema.js';

/** el ejecutable y cómo se arranca: stdio sin listener y config estricta. */
export const CODEX_COMMAND = 'codex';
export const CODEX_APP_SERVER_ARGS = ['app-server', '--strict-config', '--listen', 'stdio://'] as const;
/** huecos del plan que llena quien lo ejecuta: el prompt nunca está en el plan. */
export const CODEX_PROMPT_SLOT = '{{prompt}}';
export const CODEX_THREAD_SLOT = '{{threadId}}';
/** una tool de la plataforma tal como la ve codex (DynamicToolSpec de tipo function). */
export interface CodexDynamicTool {
  type: 'function';
  name: string;
  description: string;
  inputSchema: unknown;
}
export const CODEX_CLIENT_NAME = 'duckhunt-runner';

/** el perfil de permisos de todo plan (ver cabecera). */
export const CODEX_PROFILE_ID = 'duckhunt';
/** la raíz del sistema de ficheros en el perfil: siempre en lectura. */
export const CODEX_FS_ROOT = '/';
export const CODEX_APPROVAL = { never: 'never', untrusted: 'untrusted' } as const;
const REVIEWER_USER = 'user';
// modelos de openai que codex acepta por nombre; uno de otro proveedor no se le pasa.
const CODEX_MODEL_RE = /^(gpt-\d[\w.-]*|o\d[\w.-]*|codex-[\w.-]+)$/;
const CODEX_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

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
  // rutas absolutas que ningún comando lee (secret-paths.ts::osReadDenyPaths); [] = el plan no puede negar nada.
  denyPaths: readonly string[];
  // los worktrees enlazados de las raíces escribibles que pueden commitear (codex-git.ts::codexGitAdmins).
  gitAdmin: readonly CodexGitAdmin[];
  // las tools de la plataforma que sirve el daemon (codex-tools.ts); null = nadie las sirve (sombra).
  dynamicTools: readonly CodexDynamicTool[] | null;
  // las tools de los servidores mcp de los recursos del run (local-mcp-tools.ts); ausente = ninguna.
  localTools?: readonly CodexDynamicTool[];
  // los tipos de grant que sirve quien ejecuta el plan, además de los repos; ausente = ninguno (sombra).
  serves?: readonly string[];
  // el tmp propio del run (home-gc.ts::backendTmpDir); null = ninguno (sombra, verify).
  tmpDir: string | null;
  // el daemon sirve Read, Grep y Glob a un run de lectura (P9); false = nadie (sombra).
  readTools: boolean;
  // la versión del runner que se presenta en initialize.
  clientVersion: string;
}

/** el plan de un run. */
export interface CodexPlan {
  command: typeof CODEX_COMMAND;
  argv: string[];
  // el env del proceso: el del run tal cual más `set` (CODEX_HOME y, con su tmp, TMPDIR y las cachés).
  env: { inherit: 'run'; set: Record<string, string> };
  home: { dir: string; config: string; configSha256: string };
  // el perfil que rinde el config (el auto-chequeo lee el texto) y las rutas que tenía que negar.
  profile: CodexPermissionProfile;
  denyPaths: string[];
  // los worktrees cuyo git abre el perfil (solo en edición).
  gitAdmin: CodexGitAdmin[];
  initialize: { clientInfo: { name: string; version: string }; capabilities: { experimentalApi: true } };
  threadStart: { cwd: string; permissions: string; approvalPolicy: string; approvalsReviewer: string; model?: string; dynamicTools?: CodexDynamicTool[] };
  threadResume: { threadId: string; cwd: string; permissions: string; approvalPolicy: string; approvalsReviewer: string; model?: string };
  turnStart: {
    threadId: string;
    input: { type: 'text'; text: string }[];
    cwd: string;
    permissions: string;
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

/** lo que el plan no puede cumplir del toolset con esas rutas que negar y esas tools servidas (ver cabecera). [] = nada. */
export function codexGaps(t: ToolsetV1 | null, denyPaths: readonly string[], dynamicTools: readonly CodexDynamicTool[] | null, readTools = false, serves: readonly string[] = []): string[] {
  if (t === null) return [CODEX_GAP.noToolset];
  const reads = t.fsRead !== false;
  return [
    ...(t.autonomy === AGENT_AUTONOMY.auto ? [CODEX_GAP.autonomyAuto] : []),
    ...(reads && t.shell !== TOOLSET_SHELL.full && !(readTools && !t.fsWrite) ? [CODEX_GAP.readTools] : []),
    ...(!reads && t.shell !== TOOLSET_SHELL.none ? [CODEX_GAP.fsReadOff] : []),
    ...(t.shell !== TOOLSET_SHELL.none && denyPaths.length === 0 ? [CODEX_GAP.denyRead] : []),
    ...(t.platformTools.length > 0 && dynamicTools === null ? [CODEX_GAP.platformTools] : []),
    ...[...new Set(t.grants.filter((g) => g.type !== GRANT_TYPE.repo && !serves.includes(g.type)).map((g) => `${GRANT_GAP_PREFIX}${g.type}`))],
  ];
}

// lo que se concede y codex no tendrá (`asks`: la autonomía pregunta).
const droppedOf = (t: ToolsetV1, spec: CodexRunSpec, asks: boolean): string[] => [
  ...(t.shell === TOOLSET_SHELL.read ? ['read_shell'] : []),
  ...(t.web && asks ? ['web'] : []),
  ...(t.memory ? ['memory'] : []),
  ...(t.subagents ? ['subagents'] : []),
  ...(t.workflows ? ['workflows'] : []),
  ...(t.monitor ? ['monitor'] : []),
  ...((t.approvals?.length ?? 0) > 0 ? ['approvals'] : []),
  ...(spec.serves?.includes(GRANT_TYPE.aws) && t.grants.some((g) => g.type === GRANT_TYPE.aws) && !wantsAws(t) ? [GRANT_TYPE.aws] : []),
  ...(spec.model !== null && !CODEX_MODEL_RE.test(spec.model) ? ['model'] : []),
  ...(spec.effort !== null && !CODEX_EFFORTS.has(spec.effort) ? ['effort'] : []),
];

// ¿está `p` en `dir` o debajo?
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

// las rutas negadas sin las que ya cubre otra (ver cabecera).
const outermost = (paths: readonly string[]): string[] => {
  const all = [...new Set(paths)].sort();
  return all.filter((p) => !all.some((d) => d !== p && within(p, d)));
};

// el perfil del run (ver cabecera): lo más concreto manda, así que el orden no importa a codex; se fija para el hash.
function profileOf(t: ToolsetV1, spec: CodexRunSpec): CodexPermissionProfile {
  const edit = t.fsWrite;
  const entry = (where: string, access: CodexFsAccess): [string, CodexFsAccess] => [where, access];
  const addDirs = edit ? spec.addDirs.map((a) => entry(a.dir, a.readOnly ? CODEX_FS_ACCESS.read : CODEX_FS_ACCESS.write)) : [];
  const git = edit ? spec.gitAdmin.flatMap(codexGitEntries).map(([p, w]) => entry(p, w ? CODEX_FS_ACCESS.write : CODEX_FS_ACCESS.read)) : [];
  return {
    id: CODEX_PROFILE_ID,
    filesystem: [
      entry(CODEX_FS_ROOT, CODEX_FS_ACCESS.read),
      ...(edit ? [entry(CODEX_WORKSPACE_ROOTS, CODEX_FS_ACCESS.write)] : []),
      ...addDirs,
      ...git,
      ...(edit && spec.tmpDir !== null ? [entry(spec.tmpDir, CODEX_FS_ACCESS.write)] : []),
      ...outermost(spec.denyPaths).map((p) => entry(p, CODEX_FS_ACCESS.none)),
    ],
    network: edit && pushesFreely(t),
  };
}

// las cachés que un build escribe en el home (de solo lectura en el perfil), como directorios del tmp del run: `go build` y
// `npm` fallan sin poder escribirlas. los módulos de go ya descargados (GOMODCACHE) se siguen leyendo de los de la persona.
const CACHE_ENV: Readonly<Record<string, string>> = { GOCACHE: 'go-build', npm_config_cache: 'npm' };
const tmpEnv = (tmpDir: string): Record<string, string> => ({ TMPDIR: tmpDir, ...Object.fromEntries(Object.entries(CACHE_ENV).map(([k, dir]) => [k, path.join(tmpDir, dir)])) });

/** el plan tal cual sale del toolset, sin auto-chequeo (el golden lo fija junto a sus huecos). */
export function renderCodexPlan(spec: CodexRunSpec): CodexPlan {
  const t = spec.toolset ?? NO_TOOLSET;
  // manual pregunta todo lo que no es de lectura; auto (un hueco) se pinta igual de estrecho.
  const asks = t.autonomy === AGENT_AUTONOMY.manual || t.autonomy === AGENT_AUTONOMY.auto;
  const approvalPolicy = asks ? CODEX_APPROVAL.untrusted : CODEX_APPROVAL.never;
  const model = spec.model !== null && CODEX_MODEL_RE.test(spec.model) ? { model: spec.model } : {};
  const effort = spec.effort !== null && CODEX_EFFORTS.has(spec.effort) ? { effort: spec.effort } : {};
  const profile = profileOf(t, spec);
  // solo las tools de la plataforma que concede el toolset, en su orden; en lectura, delante, las de leer del daemon.
  const reading = !t.fsWrite && t.fsRead !== false && spec.readTools;
  const tools = [...(reading ? CODEX_READ_TOOLS : []), ...(spec.dynamicTools ?? []).filter((d) => t.platformTools.includes(d.name)), ...(spec.localTools ?? [])];
  const session = { cwd: spec.cwd, permissions: profile.id, approvalPolicy, approvalsReviewer: REVIEWER_USER, ...model };
  // la shell de codex solo con la shell entera: en lectura nunca (ver cabecera).
  const config = renderCodexConfig({ web: t.web && !asks, shell: t.shell === TOOLSET_SHELL.full, projectDocs: t.fsWrite, roots: [spec.cwd, ...spec.addDirs.map((a) => a.dir)], permissions: profile });
  return {
    command: CODEX_COMMAND,
    argv: [...CODEX_APP_SERVER_ARGS],
    env: { inherit: 'run', set: { CODEX_HOME: spec.home, ...(t.fsWrite && spec.tmpDir !== null ? tmpEnv(spec.tmpDir) : {}) } },
    home: { dir: spec.home, config, configSha256: codexConfigSha256(config) },
    profile,
    denyPaths: [...new Set(spec.denyPaths)].sort(),
    gitAdmin: t.fsWrite ? [...spec.gitAdmin] : [],
    initialize: { clientInfo: { name: CODEX_CLIENT_NAME, version: spec.clientVersion }, capabilities: { experimentalApi: true } },
    threadStart: { ...session, ...(tools.length > 0 ? { dynamicTools: tools.map((d) => ({ ...d })) } : {}) },
    threadResume: { threadId: CODEX_THREAD_SLOT, ...session },
    turnStart: {
      threadId: CODEX_THREAD_SLOT,
      input: [{ type: 'text', text: CODEX_PROMPT_SLOT }],
      cwd: spec.cwd,
      permissions: profile.id,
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
const FORBIDDEN_SANDBOX = ['danger-full-access', 'dangerFullAccess', 'externalSandbox'] as const;
const LEGACY_SANDBOX_KEYS = ['sandbox', 'sandboxPolicy'] as const;
const FORBIDDEN_ENV_RE = /^(GOOSE_MODE|CODEX_.*_BYPASS.*)$/;
const ALLOWED_ENV: ReadonlySet<string> = new Set(['CODEX_HOME', 'TMPDIR', ...Object.keys(CACHE_ENV)]);
const ALLOWED_POLICIES: ReadonlySet<string> = new Set(Object.values(CODEX_APPROVAL));
const WEB_LIVE_RE = /^web_search = "live"$/m;
const SHELL_OFF_RE = /^shell_tool = false$/m;

/** las reglas del auto-chequeo que incumple un plan (ver cabecera); `secrets` = los tokens del run. [] = limpio. */
export function selfCheckViolations(plan: CodexPlan, secrets: readonly string[]): string[] {
  const { threadStart: ts, threadResume: tr, turnStart: tu } = plan;
  const text = JSON.stringify({ argv: plan.argv, env: plan.env, config: plan.home.config, initialize: plan.initialize, threadStart: ts, threadResume: tr, turnStart: tu });
  const subset = vendoredSubset();
  const invalid = (method: string, params: unknown): boolean => {
    const schema = paramsSchema(subset, 'ClientRequest.json', method);
    return schema === null || schemaErrors(schema, params).length > 0;
  };
  // el perfil tal como lo lee codex: el del config.
  const profile = readCodexProfile(plan.home.config, CODEX_PROFILE_ID);
  const accessOf = (where: string): string | undefined => profile.filesystem.find(([p]) => p === where)?.[1];
  const writes = profile.filesystem.filter(([, a]) => a === CODEX_FS_ACCESS.write).map(([p]) => p);
  const nones = profile.filesystem.filter(([, a]) => a === CODEX_FS_ACCESS.none).map(([p]) => p);
  // una ruta negada: a `none` ella o un directorio suyo.
  const covered = (p: string): boolean => nones.some((d) => within(p, d));
  const shell = !SHELL_OFF_RE.test(plan.home.config);
  const checks: readonly [string, boolean][] = [
    ['forbidden_arg', plan.argv.some((a) => FORBIDDEN_ARGS.has(a.split('=')[0]!))],
    ['danger_full_access', FORBIDDEN_SANDBOX.some((f) => text.includes(f))],
    ['legacy_sandbox', LEGACY_SANDBOX_KEYS.some((k) => Object.hasOwn(ts, k) || Object.hasOwn(tr, k) || Object.hasOwn(tu, k))],
    ['profile_not_selected', [ts, tr, tu].some((p) => p.permissions !== CODEX_PROFILE_ID) || plan.initialize.capabilities.experimentalApi !== true],
    ['auto_review', [ts, tr, tu].some((p) => p.approvalsReviewer !== REVIEWER_USER)],
    ['approval_policy', !ALLOWED_POLICIES.has(ts.approvalPolicy) || ts.approvalPolicy !== tu.approvalPolicy || ts.approvalPolicy !== tr.approvalPolicy],
    // reanudar es arrancar el mismo hilo: mismo cwd, perfil y modelo.
    ['resume_mismatch', tr.cwd !== ts.cwd || tr.model !== ts.model],
    // el perfil elegido es el del config, y uno sin escritura (lectura) no tiene red.
    ['sandbox_mismatch', [ts, tr, tu].some((p) => profile.defaultPermissions !== p.permissions) || profile.network === null || (writes.length === 0 && profile.network)],
    ['profile_entries', profile.filesystem.some(([, a]) => !Object.values(CODEX_FS_ACCESS).includes(a as CodexFsAccess))],
    ['root_writable', accessOf(CODEX_FS_ROOT) !== CODEX_FS_ACCESS.read],
    ['deny_writable', plan.denyPaths.some((d) => accessOf(d) !== undefined && accessOf(d) !== CODEX_FS_ACCESS.none) || writes.some((w) => plan.denyPaths.some((d) => within(w, d)))],
    ['deny_missing', shell && (plan.denyPaths.length === 0 || !plan.denyPaths.every(covered))],
    ['deny_nested', nones.some((p) => nones.some((d) => d !== p && within(p, d)))],
    // git (G13): las entradas de cada worktree tal cual, y nada más escribible en su dir común (hooks, config, info).
    ['git_admin', plan.gitAdmin.some((a) => codexGitEntries(a).some(([p, w]) => accessOf(p) !== (w ? CODEX_FS_ACCESS.write : CODEX_FS_ACCESS.read))) || writes.some((w) => plan.gitAdmin.some((a) => within(a.commonDir, w) || (within(w, a.commonDir) && !codexGitEntries(a).some(([p, ok]) => ok && p === w))))],
    ['env', Object.keys(plan.env.set).some((k) => !ALLOWED_ENV.has(k) || FORBIDDEN_ENV_RE.test(k))],
    // un plan sin escritura (lectura) nunca lleva shell.
    ['read_shell', writes.length === 0 && shell],
    // el TMPDIR es el tmp escribible del perfil, nunca otra ruta.
    ['tmpdir', plan.env.set.TMPDIR !== undefined && accessOf(plan.env.set.TMPDIR) !== CODEX_FS_ACCESS.write],
    // las cachés, dentro de ese tmp.
    ['cache_env', Object.keys(CACHE_ENV).some((k) => plan.env.set[k] !== undefined && (plan.env.set.TMPDIR === undefined || !within(plan.env.set[k]!, plan.env.set.TMPDIR)))],
    ['token', secrets.some((s) => s.length > 0 && text.includes(s))],
    ['pins', CODEX_PINNED_FEATURES_OFF.some((f) => !new RegExp(`^${f} = false$`, 'm').test(plan.home.config)) || /trust_level = "trusted"/.test(plan.home.config)],
    ['web_unapproved', WEB_LIVE_RE.test(plan.home.config) && (ts.approvalPolicy !== CODEX_APPROVAL.never || tu.approvalPolicy !== CODEX_APPROVAL.never)],
    ['config_hash', codexConfigSha256(plan.home.config) !== plan.home.configSha256],
    ['schema', invalid(CODEX_METHOD.initialize, plan.initialize) || invalid(CODEX_METHOD.threadStart, ts) || invalid(CODEX_METHOD.threadResume, tr) || invalid(CODEX_METHOD.turnStart, tu)],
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
  const gaps = codexGaps(spec.toolset, spec.denyPaths, spec.dynamicTools, spec.readTools, spec.serves);
  if (gaps.length > 0) throw new CodexPlanRefused(gaps);
  const plan = renderCodexPlan(spec);
  assertCodexPlan(plan, secrets);
  return plan;
}
