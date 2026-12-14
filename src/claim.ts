// forma del claim de POST /api/runner/claim (contrato 42 + prompts libres t#378) y su validación
// local. el daemon ejecuta lo que el server compone, pero lo que acaba en paths o en argv (id del
// run, sesión, rama, permission mode, ids de tools) se valida aquí: ni un server comprometido ni un
// bug suyo deben poder colar un flag en `claude`/`git` ni un `..` en un path.
// decisiones:
// - una rama inutilizable NO tumba el claim: se ignora con un aviso y el worktree cae en la base por
//   defecto (las ramas de prs de bitbucket/github llevan ñ, '+', '#'…; quien decide es
//   `git check-ref-format`, y todo argumento de git va tras `--end-of-options`).
// - el perfil read de un prompt run se hace cumplir AQUÍ también: permission mode dontAsk, nada de
//   Edit/Write/NotebookEdit en las permitidas (NotebookEdit forzada en las denegadas) y Bash solo como
//   shell de solo lectura (t#385): nunca Bash entero ni un patrón que no sea `Bash(aws <servicio> <lectura>*)`.
//   Edit/Write ya no se fuerzan al deny entero (t#434, `native_memory`): sin regla de allow, dontAsk
//   solo las deja escribir la memoria nativa del cli (su excepción para el dir de auto-memory; el
//   resto de rutas, denegadas), y las reglas Edit/Write de los settings que carga el run se espejan
//   al deny (user-permissions.ts). el deny entero ganaría también a esa excepción.
//   el cli auto-aprueba su propia shell de lectura (cat, grep, git log…) y bloquea la que ejecuta o
//   escribe; la aws cli va fijada en servicio + operación (un `*` antes de la operación dejó pasar
//   `aws s3 rm … --exclude list-x`) y sus lecturas que escriben un fichero local, negadas siempre.
//   un bug o una deriva del server nunca le da a una lectura una shell que ejecute o escriba.
// - `run.segment` es la identidad del proceso: viaja de vuelta en heartbeat/progress/events/status.
// - `run.id` (t#495, M1) es texto opaco por dentro (run-id.ts): del cable legacy solo vale un entero positivo,
//   que se guarda como String(id); la vuelta a número para el cable vive en run-id.ts::legacyWireRunId.
// - `run.seed` (t#465 P6) dice si la conversación nació de una plantilla de investigación: con
//   seed_budget (0.11.0) su presupuesto se aplica aunque viaje como prompt run (claude-args.ts). el bloque
//   `runner` de un server >= t#465 P12 no es del run: lo lee server-state.ts, y parseClaim lo ignora.
// - `run.model` (0.12.0, capability `model`): el modelo que la persona eligió para esa conversación
//   (su default de ajustes, el composer, el hilo o la acción de una regla); null = ninguno, manda
//   `defaults.model` de la config y si no el default del cli. acaba en argv tras `--model`, así que
//   solo pasa un alias o un id de modelo (MODEL_RE, el AGENT_MODEL_ID_RE del server); cualquier otra
//   cosa se ignora con un aviso y el run sigue con el modelo de la máquina: un modelo raro no merece
//   tumbar el claim, y un `-x` nunca llega al cli como flag.
// - `run.autonomy` (0.15.0, t#527, capability `autonomy`): el nivel de una conversación en edición. cambia el
//   invariante de siempre (un prompt run solo en dontAsk, bypassPermissions nunca desde fuera) SOLO así: un nivel
//   desconocido, o un nivel fuera de un prompt run de perfil edit, invalida el claim; con nivel, el permission mode
//   tiene que ser el suyo (AGENT_AUTONOMY_PERMISSION_MODE) y bypass además exige un proceso que no sea root (el cli
//   lo rechaza: canBypassPermissions, inyectable en los tests). sin nivel, todo como antes (lectura, siempre así).
//   el bloque `permissions` (dónde pregunta la tool de permisos, permission-server.ts) va si y solo si el nivel
//   pregunta (autonomyAsks), en el MISMO origen que el mcp del claim (lleva su token per-run) y sin credenciales en
//   la url; waitMs se acota a PERMISSION_WAIT_MAX_MS. en manual el allow de una edición no lleva Bash/Edit/Write (se
//   preguntan): nada aquí las exige.
//   RIESGO ACEPTADO (decisión del usuario, 2026-10-23): bypassPermissions llega del server sin opt-in local en la
//   máquina. la única salvaguarda es la verificación de identidad al subir el nivel en duckhunt; se rechazó un
//   opt-in por máquina sabiendo que cae el invariante de antes (el server solo no podía escalar una máquina). lo que
//   sigue valiendo: el deny (el del server y los que fuerza el daemon) manda también en bypass, un proceso root lo
//   rechaza (canBypassPermissions) y solo un prompt run de perfil edit lo puede pedir. no añadas un opt-in sin
//   revisar esa decisión.
// - volver atrás (0.17.0, t#564, rewind.ts del protocolo): `run.resumeAt` (capability `rewind`) es el uuid del mensaje
//   en el que retomar la sesión, en una nueva (--resume-session-at + --fork-session); solo con sessionId y con forma de
//   uuid (va al argv). `restore` (capability `rewind_files`) es la foto {tree, head} a la que volver ANTES del turno
//   (rewind-files.ts): solo en un prompt run de edición con repo en su worktree, nunca en el checkout de la persona,
//   y con ids de objeto git. lo que no cumple invalida el claim: el server nunca lo manda así.
// - esfuerzo (0.31.0, r#563, capability `effort`, effort.ts del protocolo): `run.effort` es el nivel de razonamiento
//   del segmento (RUN_EFFORT, ya resuelto: «auto» nunca viaja) y `run.subagents` el modelo y el esfuerzo de todo su
//   árbol de subagentes. van al argv (--effort) y al env del cli (claude-args.ts::claudeRunEnv), así que pasan por
//   isRunEffort y MODEL_RE como run.model: un valor raro se ignora con un aviso y el segmento sigue con lo de la
//   máquina. nunca invalidan el claim.
// - adjuntos (t#680, attachments.ts del protocolo, capability `attachments`): el bloque `attachments` se re-valida aquí
//   (nombre de un tramo, tamaño y sha256 con forma, sin repetidos, hasta RUN_ATTACHMENTS_MAX): lo que no cumple se
//   descarta con un aviso (va al feed) y el agente lo lee por mcp; nunca tumba el claim. un bloque presente pero
//   ilegible cuenta como presente sin ficheros: su prompt ya nombra la carpeta (RUN_ATTACHMENTS_DIR_TOKEN).
// - cerrar el turno (t#690, end-turn.ts del protocolo, capability `end_turn`): de `endTurn.tools` solo cuentan ids de tool
//   de tools mcp del propio servidor de la plataforma (`mcp__<serverName>__<nombre>`), hasta END_TURN_TOOLS_MAX; sin ninguno, sin
//   bloque (el turno acaba cuando el modelo para). nunca invalida el claim.
// - ramas en lectura (t#738, read-git.ts del protocolo, capability `read_git`): `readGit: true` solo vale en un prompt run
//   de lectura con repo en su worktree (nunca checkout, reparación ni sin repo); en otro se ignora con un aviso y nunca
//   invalida el claim. no abre nada en las listas: la única puerta es el hook de read-git.ts, y solo en el worktree de
//   la conversación (claude-driver.ts lo pone si el cwd lo es).
// - backend (t#440 P4a, backends.ts del protocolo, capability `backends`): `run.backend` es el backend del run, solo si no
//   es claude_code; ausente o null = el driver principal. elige el driver, así que uno sin la forma de un id
//   (RUNNER_BACKEND_ID_RE) invalida el claim; uno con forma que el daemon no tiene cierra el segmento (daemon.ts).

import { runIdFromLegacy } from './run-id.js';
import {
  AGENT_AUTONOMY,
  AGENT_AUTONOMY_LEVELS,
  AGENT_AUTONOMY_PERMISSION_MODE,
  AGENT_AWS_READ_DENIED_RULES,
  AGENT_AWS_READ_RULES,
  AGENT_PERMISSION_TOOL,
  AGENT_PROMPT_PROFILE,
  AGENT_RUN_EVENT_BATCH_MAX,
  AGENT_RUN_EVENT_BODY_MAX_CHARS,
  AGENT_RUN_EVENT_FLUSH_COUNT,
  AGENT_RUN_EVENT_FLUSH_MS,
  AGENT_RUN_EVENT_TOOL_ARG_MAX_CHARS,
  AGENT_RUN_ISOLATION,
  AGENT_RUN_KIND,
  AGENT_RUN_SEED,
  autonomyAsks,
  awsReadRulesWithin,
  PERMISSION_WAIT_MAX_MS,
  RUN_CHANGES_FILE_PATCH_MAX_CHARS,
  RUN_CHANGES_FILES_MAX,
  RUN_CHANGES_PATCH_MAX_CHARS,
  RUN_EXTRA_REPOS_MAX,
  RUNNER_CAPABILITY,
  GIT_OBJECT_ID_RE,
  GRANT_ACCESS,
  isRunEffort,
  RUN_EFFORT_LEVELS,
  RUN_MESSAGE_UUID_RE,
  RUNNER_BACKEND_ID_RE,
  TOOLSET_V1,
  type AgentAutonomy,
  type AgentPromptProfile,
  type AgentRunIsolation,
  type AgentRunSeed,
  type LegacyClaimChanges,
  type LegacyClaimRunChanges,
  type RunDiffExtraBase,
  type LegacyClaimExtraRepo,
  type LegacyClaimPermissions,
  type LegacyClaimRestore,
  type RunnerCapability,
  type RunEffort,
  RUN_INBOX_WAIT_MS,
  type LegacyClaimEndTurn,
  type LegacyClaimLive,
  RUN_ATTACHMENT_MAX_BYTES,
  RUN_ATTACHMENT_NAME_MAX_CHARS,
  RUN_ATTACHMENT_NAME_RE,
  RUN_ATTACHMENTS_MAX,
  type LegacyClaimAttachment,
  type LegacyClaimAttachments,
} from './vendor/runner-protocol/index.js';
import { parseToolsetV1 } from './toolset/parse.js';
import { sameRepoKey } from './repo-key.js';
import type { ShadowSource } from './toolset/shadow.js';
import type { ResourceRequest } from './resources/types.js';

// capacidades que el daemon anuncia en el claim: sus ids y lo que el server hace con cada una vienen del
// protocolo vendorizado (vendor/runner-protocol, t#495 M3). el server entrega kind=prompt solo a quien
// anuncia `prompt`, pide el feed de progreso solo a quien anuncia `events` y deja abrir una
// conversación en el checkout solo a quien anuncia `checkout` (>= 0.6.0), la shell de solo lectura
// en read solo a quien anuncia `read_shell` (>= 0.7.0) y deja de negar Edit/Write enteras en read y
// en los runs de reglas (su memoria nativa) solo a quien anuncia `native_memory` (>= 0.8.0).
// lo propio de este daemon: `repo_edit` (cambios del mapa de repos pedidos desde duckhunt, repo-commands.ts)
// es apagable en local; 0.11.0 (t#465 P12) niega a Read las rutas reales de las credenciales de esta máquina
// en todo kit de lectura (secret-paths.ts), aplica el presupuesto a las plantillas (seed_budget), corre con la
// aws vacía una cuenta sin mapear (resources/aws.ts), anuncia el trabajo que su gc conservó (keptWorktrees) y
// sabe desvincularse (`logout`, y lee el bloque runner del claim); 0.12.0 (t#465) pasa a claude el modelo que
// pide el claim (run.model) con --model, y `model` se anuncia solo si `claude --help` lista --model; 0.31.0 (r#563)
// pasa el esfuerzo (run.effort) con --effort y el del árbol de subagentes (run.subagents) por el env, y `effort` se
// anuncia solo si `claude --help` lista --effort.
export { RUNNER_CAPABILITY, type RunnerCapability, type RunEffort };

// dónde trabaja un prompt run con repo (lo elige el usuario al abrir la conversación): el worktree
// conv-<id> aislado o el checkout tal cual (su rama y sus cambios). ausente o desconocido = worktree,
// lo más aislado. los runs de reglas no lo usan: su cwd lo decide `worktree` del repo en la config.
export const RUN_ISOLATION = AGENT_RUN_ISOLATION;
export type RunIsolation = AgentRunIsolation;

export const RUN_KIND = AGENT_RUN_KIND;

export const PROMPT_PROFILE = AGENT_PROMPT_PROFILE;
export type PromptProfile = AgentPromptProfile;

// de qué nació la conversación (run.seed, t#465 P6): una plantilla de investigación o el texto de la persona.
export const RUN_SEED = AGENT_RUN_SEED;
export type RunSeed = AgentRunSeed;

// techo local de permission modes de un run sin autonomía: el server manda dontAsk; bypassPermissions nunca se
// acepta desde fuera (el opt-in a saltarse permisos es solo local, `repos add --dangerously-skip-permissions`), salvo
// como el modo de la autonomía bypass de una conversación en edición (t#527, ver cabecera).
export const ALLOWED_PERMISSION_MODES: readonly string[] = ['dontAsk', 'default', 'acceptEdits', 'plan'];

// si el server omite timeoutMs/heartbeatMs (espejo de AGENT_HARNESS_RUN_TIMEOUT_MS y
// RUN_HEARTBEAT_INTERVAL_MS del server).
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_HEARTBEAT_MS = 20_000;
// defaults del feed si el server no los manda: los AGENT_RUN_EVENT_* del protocolo, los que manda él.
export const EVENTS_DEFAULTS = {
  nextSeq: 1,
  flushMs: AGENT_RUN_EVENT_FLUSH_MS,
  flushCount: AGENT_RUN_EVENT_FLUSH_COUNT,
  batchMax: AGENT_RUN_EVENT_BATCH_MAX,
  bodyMaxChars: AGENT_RUN_EVENT_BODY_MAX_CHARS,
  toolArgMaxChars: AGENT_RUN_EVENT_TOOL_ARG_MAX_CHARS,
} as const;

// cordura mínima de una rama ANTES de tocar git: sin '-' inicial (no puede parecer una opción), sin
// espacios ni caracteres de control, acotada. quien decide de verdad es `git check-ref-format --branch`.
export const BRANCH_RE = /^(?!-)[^\s\x00-\x1f\x7f]{1,250}$/;
// permission mode que exige un prompt run (el server lo manda siempre; sin él heredaría el del usuario).
export const PROMPT_PERMISSION_MODE = 'dontAsk';
// built-in que un prompt run de lectura nunca puede tener en el allow (ni con patrón). de ellas solo
// NotebookEdit va siempre a su deny: Edit/Write sin regla alcanzan solo la memoria nativa del cli.
export const READ_FORBIDDEN_TOOLS: readonly string[] = ['Edit', 'Write', 'NotebookEdit'];
// built-in con las que el cli escribe su memoria nativa: fuera del deny forzado de lectura.
export const MEMORY_WRITE_TOOLS: readonly string[] = ['Edit', 'Write'];
export const BASH_TOOL = 'Bash';
// aws cli en lectura (0.50.0, R1b; aws.ts del protocolo): la tabla de operaciones exactas por servicio. toda
// `Bash(aws …)` del allow de un prompt run de lectura se estrecha a ella (awsReadRulesWithin) con cualquier cable y
// con o sin el render del daemon: la de un server 0.40+ queda igual y la de verbo de uno anterior (`Bash(aws ec2
// describe-*)`) pasa a las de la tabla que caben en ella, así que un servicio fuera de AGENT_AWS_READ_SERVICES no
// entra nunca. el deny de la aws en lectura (AGENT_AWS_READ_DENIED_RULES) va al deny forzado, de red.
const AWS_READ_RULE_SET: ReadonlySet<string> = new Set(AGENT_AWS_READ_RULES);
const AWS_READ_DENIED_SET: ReadonlySet<string> = new Set(AGENT_AWS_READ_DENIED_RULES);
// la regla de verbo de un server anterior a la tabla (la operación acaba en `-`): sin lecturas en ella se descarta
// callada (`batch-get-` de un servicio que no tiene ninguna), no es una lectura que se pierda.
const AWS_VERB_RULE_RE = /^Bash\(aws [a-z0-9-]+ [a-z0-9-]+-\*\)$/;
// lecturas de la aws cli que escriben un fichero local (payload blob → la cli exige un outfile):
// al deny de TODO claim read, del servicio que sea. derivadas de los modelos de botocore de la aws
// cli 2.30.4 (operaciones describe|list|get|batch-get|head con payload blob), por prefijo de
// operación (s3api get-object cubre get-object-torrent).
export const AWS_OUTFILE_COMMANDS: readonly string[] = [
  'apigateway get-export',
  'apigateway get-sdk',
  'appconfig get-configuration',
  'appconfig get-hosted-configuration-version',
  'appconfigdata get-latest-configuration',
  'appsync get-introspection-schema',
  'cloudfront get-function',
  'codeartifact get-package-version-asset',
  'codeguruprofiler get-profile',
  'datazone get-lineage-event',
  'ebs get-snapshot-block',
  'geo-maps get-glyphs',
  'geo-maps get-sprites',
  'geo-maps get-static-map',
  'geo-maps get-style-descriptor',
  'geo-maps get-tile',
  'glacier get-job-output',
  'iot-data get-thing-shadow',
  'iotwireless get-position-estimate',
  'iotwireless get-resource-position',
  'kinesis-video-archived-media get-clip',
  'kinesis-video-archived-media get-media-for-fragment-list',
  'kinesis-video-media get-media',
  'lakeformation get-work-unit-results',
  'location get-map-glyphs',
  'location get-map-sprites',
  'location get-map-style-descriptor',
  'location get-map-tile',
  'medialive describe-input-device-thumbnail',
  'mediastore-data get-object',
  'medical-imaging get-image-frame',
  'medical-imaging get-image-set-metadata',
  'omics get-read-set',
  'omics get-reference',
  's3api get-object',
  'sagemaker-geospatial get-tile',
  'schemas get-code-binding-source',
  'tnb get-sol-function-package-content',
  'tnb get-sol-function-package-descriptor',
  'tnb get-sol-network-package-content',
  'tnb get-sol-network-package-descriptor',
  'workmailmessageflow get-raw-message-content',
];
// deny forzado de un claim read: built-in prohibidas salvo las de la memoria + escritores de fichero
// de la aws cli + el deny de la aws en lectura del protocolo.
const READ_FORCED_DENY: readonly string[] = Array.from(
  new Set([...READ_FORBIDDEN_TOOLS.filter((t) => !MEMORY_WRITE_TOOLS.includes(t)), ...AWS_OUTFILE_COMMANDS.map((c) => `${BASH_TOOL}(aws ${c}*)`), ...AGENT_AWS_READ_DENIED_RULES]),
);
// longitud con la que un valor descartado (rama, modelo) aparece en el aviso.
const WARNING_VALUE_CHARS = 80;
// alias (`opus`, `sonnet`…) o id completo de modelo (`claude-opus-5-5`): minúsculas, dígitos, '.' y '-',
// empieza por letra (nunca parece un flag). el mismo patrón que AGENT_MODEL_ID_RE del server.
export const MODEL_RE = /^[a-z][a-z0-9.-]{1,63}$/;
// workspace/slug u owner/repo (REPO_KEY_RE del server).
export const REPO_KEY_RE = /^[^/\s]+\/[^/\s]+$/;
// session id de claude (uuid): va tras --resume, nunca debe parecer un flag.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// id de tool para --allowedTools/--disallowedTools (`Read`, `Bash(git log:*)`, `mcp__duckhunt__x`):
// empieza por letra (nunca '-') y sin comas ni saltos (se unen con ',' en un solo argumento).
const TOOL_ID_RE = /^[A-Za-z_][^,\n\r]{0,199}$/;
// nombre del servidor mcp: clave del mcp-config y prefijo mcp__<name>__ de las tools.
export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ClaimedRun {
  // opaco (run-id.ts): hoy el String() del entero positivo del cable legacy.
  id: string;
  // investigate | resume | prompt (un kind desconocido se trata como run de reglas).
  kind: string;
  entryId: number;
  workspaceId: number;
  repo: string | null;
  branch: string | null;
  repoSource: string;
  repoAvailable: boolean;
  aws: { accountId: string | null; region: string | null } | null;
  sessionId: string | null;
  parentRunId: number | null;
  profile: PromptProfile | null;
  // null = server anterior a t#465 P6 (o un valor desconocido).
  seed: RunSeed | null;
  // solo prompt runs; en runs de reglas siempre worktree (no se consulta).
  isolation: RunIsolation;
  // segmento del claim (null = server anterior a los segmentos).
  segment: number | null;
  // modelo que pide duckhunt (0.12.0; null = ninguno: el de la config o el default del cli).
  model: string | null;
  // esfuerzo de razonamiento que pide duckhunt (0.31.0, r#563; null = ninguno: el de la máquina o el default del cli).
  effort: RunEffort | null;
  // modelo y esfuerzo de todo subagente del segmento (0.31.0; null = el server no fija ninguno: lo que decida el cli).
  subagents: RunSubagents | null;
  // nivel de autonomía de una conversación en edición (0.15.0, t#527; null = el kit fijo, dontAsk).
  autonomy: AgentAutonomy | null;
  // uuid del mensaje en el que retomar la sesión en una nueva (0.17.0, t#564; null = reanudar entera o no reanudar).
  resumeAt: string | null;
  // repos adicionales de la conversación (t#597, extraReposOf): otros directorios de trabajo de la sesión (--add-dir),
  // cada uno en su worktree conv-<id>. [] = solo el principal.
  extraRepos: ExtraRepo[];
  // backend del run (t#440 P4a; null = el driver principal).
  backend: string | null;
}

/** un repo adicional del run (t#597): su clave del mapa, su rama (null = la por defecto del remoto) y su acceso (read = Edit
 *  y Write negadas en su directorio). */
export type ExtraRepo = LegacyClaimExtraRepo;

/** el tier del árbol de subagentes (r#563): con al menos uno de los dos; null en uno = lo que decida el cli. */
export interface RunSubagents {
  model: string | null;
  effort: RunEffort | null;
}

export interface EventsConfig {
  enabled: boolean;
  nextSeq: number;
  flushMs: number;
  flushCount: number;
  batchMax: number;
  bodyMaxChars: number;
  toolArgMaxChars: number;
}

// marca de un claim que MANDA con la política neutra toolset_v1 (t#495, M5): separa un claim toolset_v1 de uno
// legacy donde el runner se comporta distinto (aislar la aws de la máquina, resources/aws.ts). la pone el cable v0
// (platforms/claim-v0.ts, M4); el toolset del cable legacy va en sombra (toolsetShadow) y allí las listas de tools
// siguen mandando.
export { TOOLSET_V1 };
export interface ToolsetV1 {
  v: typeof TOOLSET_V1;
}

export interface ClaimResponse {
  run: ClaimedRun;
  prompt: string;
  fallbackPrompt: string | null;
  // tier del perfil que compuso el server (investigate|act|world). informativo: quien acota de
  // verdad es tools.allowed, pero saberlo en el log explica por qué un run no pudo escribir.
  tier: string | null;
  tools: { allowed: string[]; disallowed: string[] };
  permissionMode: string;
  // null en prompt runs: sin --max-turns ni --max-budget-usd (el tope es el wall clock).
  maxTurns: number | null;
  maxBudgetUsd: number | null;
  timeoutMs: number;
  heartbeatMs: number;
  // null = server sin feed (anterior a t#378): no se suben eventos.
  events: EventsConfig | null;
  // topes del diff del turno (t#514, turn-changes.ts). ausente = no se calcula: un segmento de lectura, sin repo, un
  // server anterior o un claim v0.
  changes?: LegacyClaimChanges;
  // dónde pregunta la tool de permisos (t#527): solo con una autonomía que pregunta (manual, auto).
  permissions?: LegacyClaimPermissions;
  // la foto a la que vuelven los ficheros del worktree antes del turno (t#564, rewind-files.ts). ausente = ninguna.
  restore?: LegacyClaimRestore;
  // t#636, fase 2 (live.ts): el proceso atiende el buzón del run (stdin en stream-json). ausente = el de siempre.
  live?: LegacyClaimLive;
  // t#680 (attachments.ts): los adjuntos de la conversación que el daemon baja a la carpeta del run, ya re-validados.
  // ausente = sin bloque: el prompt no lleva RUN_ATTACHMENTS_DIR_TOKEN y pasa tal cual.
  attachments?: LegacyClaimAttachments;
  // t#690 (end-turn.ts): las tools tras las que el daemon cierra el turno, ya filtradas. ausente = ninguna.
  endTurn?: LegacyClaimEndTurn;
  // t#738 (read-git.ts): git fetch y cambiar de rama en el worktree de un segmento de lectura. ausente = la shell de siempre.
  readGit?: true;
  // R1b (cable v0, platforms/claim-v0.ts): un segmento de lectura sin leer ficheros (fsRead false), sin repo y con
  // adjuntos lee solo su carpeta: es su cwd y Read, sin ruta, no se niega (user-permissions.ts::scopedReadDeny). ausente = no.
  scopedRead?: true;
  mcp: McpServer;
  // avisos de la validación local (rama ignorada…): el daemon los loguea y los sube al feed.
  warnings: string[];
  // null = claim legacy (duckhunt-42); un claim v0 la lleva siempre.
  toolset: ToolsetV1 | null;
  // toolset_v1 en sombra (daemon con `toolset_v1`): el toolset y las listas del server tal cual llegaron, para
  // comparar con el render del daemon (toolset/shadow.ts). null = el claim no lo trajo (o no era válido).
  toolsetShadow: ShadowSource | null;
  // recursos del run que conceden los grants del toolset que manda (cable v0, platforms/claim-v0.ts). ausente = un
  // claim legacy: sus recursos salen de sus campos (resources/legacy.ts).
  resources?: ResourceRequest[];
  // servidores mcp de la plataforma además de `mcp` (cable v0: mcpServers[] a partir del segundo). ausente = ninguno.
  extraMcp?: McpServer[];
  // la política de un claim que manda con toolset_v1 (cable v0): lo que pidió, lo que se aplicó tras el techo y el
  // perfil, y qué se recortó. para la auditoría local (audit.ts). ausente = un claim legacy.
  policyAudit?: { requested: ShadowSource['toolset']; effective: ShadowSource['toolset']; narrowed: string[] };
}

/** un servidor mcp de la plataforma con el token per-run (expiresAt en ms desde epoch). */
export interface McpServer {
  serverName: string;
  url: string;
  token: string;
  expiresAt: number;
}

/** lo que la validación del claim sabe de este proceso (inyectable en los tests). */
export interface ClaimMachine {
  // el cli puede lanzarse en bypassPermissions (no es root).
  canBypass: boolean;
}

/** ¿acepta el cli bypassPermissions en este proceso? lo rechaza como root (también con sudo, que lo es). */
export const canBypassPermissions = (uid: number | undefined = process.getuid?.()): boolean => uid !== 0;

const thisMachine = (): ClaimMachine => ({ canBypass: canBypassPermissions() });

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);
const posNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const isModelId = (v: unknown): v is string => typeof v === 'string' && MODEL_RE.test(v);

/** un valor del claim que acaba en argv o en el env del cli: el que pasa `valid`; ausente o null = null sin aviso, otro =
 *  null con el aviso de `warn` (recibe el valor ya recortado para el feed). */
function claimValue<T>(v: unknown, valid: (x: unknown) => x is T, warnings: string[], warn: (shown: string) => string): T | null {
  if (v === undefined || v === null) return null;
  if (valid(v)) return v;
  warnings.push(warn(shownValue(v)));
  return null;
}

// el tier del árbol de subagentes (r#563): un bloque que no es un objeto se ignora con aviso, cada clave se valida sola y
// sin ninguna válida no hay tier (null: el cli decide, como sin el bloque).
function subagentsOf(v: unknown, warnings: string[]): RunSubagents | null {
  if (v === undefined || v === null) return null;
  if (!isObj(v)) {
    warnings.push(`subagentes ${shownValue(v)} ignorados (no es un objeto): sus modelos y esfuerzos los decide el cli`);
    return null;
  }
  const model = claimValue(v.model, isModelId, warnings, (s) => `modelo de subagentes ${s} ignorado (no es un alias ni un id de modelo): lo decide el cli`);
  const effort = claimValue(v.effort, isRunEffort, warnings, (s) => `esfuerzo de subagentes ${s} ignorado (no es ${RUN_EFFORT_LEVELS.join(' | ')}): lo decide el cli`);
  return model === null && effort === null ? null : { model, effort };
}

// un valor del claim para un aviso o un error: de un texto, su principio; de lo demás, solo su tipo.
const shownValue = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v.slice(0, WARNING_VALUE_CHARS)) : `(${typeof v})`);

/** id de run válido para paths y logs (del entero positivo legacy), o null. sirve para fallar un claim roto. */
export function claimRunId(raw: unknown): string | null {
  return isObj(raw) && isObj(raw.run) ? runIdFromLegacy(raw.run.id) : null;
}

/** cordura mínima de una rama para pasarla a git (git check-ref-format decide aparte). */
export function isValidBranchName(branch: string): boolean {
  return BRANCH_RE.test(branch);
}

// ¿una tool permitida es (o acota) una de las prohibidas en lectura? `Edit` y `Write(x)` lo son, y
// también Bash entero o un patrón que no sea de la aws cli (`Bash(git log:*)`).
const isForbiddenInRead = (tool: string): boolean =>
  READ_FORBIDDEN_TOOLS.some((f) => tool === f || tool.startsWith(`${f}(`)) ||
  tool === BASH_TOOL ||
  (tool.startsWith(`${BASH_TOOL}(`) && !tool.startsWith(`${BASH_TOOL}(aws `));

/** true si la regla es una lectura de la tabla de la aws en lectura (servicio + operación exacta). */
export const isAwsReadRule = (tool: string): boolean => AWS_READ_RULE_SET.has(tool);

const AWS_RULE_PREFIX = `${BASH_TOOL}(aws `;
/** el allow con su aws en lectura estrechada a la tabla (ver arriba): lo que queda, en el orden de la tabla y en el sitio
 *  de la primera `Bash(aws …)` (así casa byte a byte con el render del daemon), y las reglas que no dejaron ninguna. */
export function narrowAwsRead(allowed: readonly string[]): { allowed: string[]; dropped: string[] } {
  const within = new Map(allowed.filter((t) => t.startsWith(AWS_RULE_PREFIX)).map((t) => [t, awsReadRulesWithin(t)] as const));
  const kept = new Set([...within.values()].flat());
  const first = allowed.findIndex((t) => within.has(t));
  return {
    allowed: allowed.flatMap((t, i) => (!within.has(t) ? [t] : i === first ? AGENT_AWS_READ_RULES.filter((rule) => kept.has(rule)) : [])),
    dropped: [...within].filter(([, rules]) => rules.length === 0).map(([t]) => t),
  };
}

/** id de tool pasable por argv (--allowedTools/--disallowedTools lo unen con ','). */
export const isToolId = (tool: string): boolean => TOOL_ID_RE.test(tool);

function toolList(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((t): t is string => typeof t === 'string' && TOOL_ID_RE.test(t))) {
    throw new Error(`claim inválido: ${field} con ids de tool no válidos`);
  }
  return v;
}

function eventsConfig(v: unknown): EventsConfig | null {
  if (!isObj(v)) return null;
  return {
    enabled: v.enabled === true,
    nextSeq: posInt(v.nextSeq) ?? EVENTS_DEFAULTS.nextSeq,
    flushMs: posNum(v.flushMs) ?? EVENTS_DEFAULTS.flushMs,
    flushCount: posInt(v.flushCount) ?? EVENTS_DEFAULTS.flushCount,
    batchMax: posInt(v.batchMax) ?? EVENTS_DEFAULTS.batchMax,
    bodyMaxChars: posInt(v.bodyMaxChars) ?? EVENTS_DEFAULTS.bodyMaxChars,
    toolArgMaxChars: posInt(v.toolArgMaxChars) ?? EVENTS_DEFAULTS.toolArgMaxChars,
  };
}

// los topes del diff del turno, nunca por encima de los del protocolo (el server rechazaría el cuerpo).
// el bloque live (t#636): la espera del long-poll, acotada a la del protocolo; otra cosa, sin buzón.
function liveConfig(v: unknown): LegacyClaimLive | null {
  if (!isObj(v)) return null;
  const wait = posInt(v.waitMs);
  // t#636, fase 3: `turns` solo cuenta como true.
  return wait === null ? null : { waitMs: Math.min(wait, RUN_INBOX_WAIT_MS), ...(v.turns === true ? { turns: true as const } : {}) };
}

// cuántas tools del bloque endTurn se miran: el server manda tres.
const END_TURN_TOOLS_MAX = 16;
// el nombre de una tool mcp tras `mcp__<server>__` (el del cli: sin espacios ni comodines).
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_-]+$/;

// el bloque endTurn (ver cabecera): las tools válidas del servidor mcp de la plataforma, sin repetir; null = ninguna.
function endTurnOf(v: unknown, serverName: string): LegacyClaimEndTurn | null {
  if (!isObj(v) || !Array.isArray(v.tools)) return null;
  const prefix = `mcp__${serverName}__`;
  const tools = [...new Set(v.tools.slice(0, END_TURN_TOOLS_MAX).filter((t): t is string => typeof t === 'string' && t.startsWith(prefix) && MCP_TOOL_NAME_RE.test(t.slice(prefix.length))))];
  return tools.length > 0 ? { tools } : null;
}

// el bloque readGit (ver cabecera): solo en un prompt run de lectura con repo en su worktree; en otro, se ignora con aviso.
function readGitOf(v: unknown, run: { kind: string; profile: PromptProfile | null; isolation: RunIsolation; repo: string | null }, warnings: string[]): boolean {
  if (v === undefined || v === null) return false;
  const fits = v === true && run.kind === RUN_KIND.prompt && run.profile === PROMPT_PROFILE.read && run.isolation === RUN_ISOLATION.worktree && run.repo !== null;
  if (!fits) warnings.push('readGit ignorado: solo vale en una conversación de lectura con repo en su worktree');
  return fits;
}

// sha256 de un adjunto: hex de 64 (en minúsculas tras normalizar).
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// un adjunto con su forma (ver cabecera), o el motivo por el que se queda en el camino mcp.
function attachmentOf(v: unknown): LegacyClaimAttachment | string {
  if (!isObj(v)) return 'adjunto sin forma';
  const id = posInt(v.id);
  if (id === null) return 'adjunto sin id';
  const name = str(v.name);
  if (name === null || name.length > RUN_ATTACHMENT_NAME_MAX_CHARS || !RUN_ATTACHMENT_NAME_RE.test(name)) return `adjunto ${id}: nombre ${shownValue(v.name)} no utilizable`;
  const size = v.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return `adjunto ${id} (${name}): tamaño no válido`;
  if (size > RUN_ATTACHMENT_MAX_BYTES) return `adjunto ${id} (${name}): ${size} bytes, por encima del tope de ${RUN_ATTACHMENT_MAX_BYTES}`;
  const sha256 = typeof v.sha256 === 'string' ? v.sha256.toLowerCase() : '';
  if (!SHA256_HEX_RE.test(sha256)) return `adjunto ${id} (${name}): sha256 no válido`;
  return { id, name, size, sha256 };
}

// el bloque attachments (ver cabecera): ausente o null = ninguno. solo se miran los RUN_ATTACHMENTS_MAX primeros (el
// resto, un aviso), así los avisos tampoco crecen sin tope.
function attachmentsOf(v: unknown, warnings: string[]): LegacyClaimAttachments | null {
  if (v === undefined || v === null) return null;
  const raw: unknown[] | null = isObj(v) && Array.isArray(v.files) ? v.files : null;
  if (raw === null) warnings.push('bloque attachments ilegible: los adjuntos se leen por mcp');
  const listed = raw ?? [];
  if (listed.length > RUN_ATTACHMENTS_MAX) warnings.push(`${listed.length - RUN_ATTACHMENTS_MAX} adjunto(s) por encima del tope de ${RUN_ATTACHMENTS_MAX}: se leen por mcp`);
  const files = listed
    .slice(0, RUN_ATTACHMENTS_MAX)
    .map(attachmentOf)
    .reduce<{ ids: Set<number>; kept: LegacyClaimAttachment[] }>(
      (acc, a) => {
        if (typeof a === 'string') warnings.push(`${a}: se lee por mcp`);
        else if (acc.ids.has(a.id)) warnings.push(`adjunto ${a.id} repetido: se ignora`);
        else {
          acc.ids.add(a.id);
          acc.kept.push(a);
        }
        return acc;
      },
      { ids: new Set(), kept: [] },
    ).kept;
  return { files };
}

function changesConfig(v: unknown): LegacyClaimChanges | null {
  if (!isObj(v)) return null;
  const capped = (n: unknown, max: number): number => Math.min(posInt(n) ?? max, max);
  return {
    filesMax: capped(v.filesMax, RUN_CHANGES_FILES_MAX),
    filePatchMaxChars: capped(v.filePatchMaxChars, RUN_CHANGES_FILE_PATCH_MAX_CHARS),
    patchMaxChars: capped(v.patchMaxChars, RUN_CHANGES_PATCH_MAX_CHARS),
    // t#597: también los repos adicionales (solo `true` cuenta).
    ...(v.extraRepos === true ? { extraRepos: true as const } : {}),
    ...runChangesBlock(v.run),
  };
}

// ¿un tree y un HEAD con forma de objeto git? (van como argumentos de git: nada que empiece por `-`).
const gitPair = (o: Obj): o is Obj & { tree: string; head: string } =>
  typeof o.tree === 'string' && typeof o.head === 'string' && GIT_OBJECT_ID_RE.test(o.tree) && GIT_OBJECT_ID_RE.test(o.head);
const isExtraBase = (v: unknown): v is RunDiffExtraBase => isObj(v) && typeof v.repo === 'string' && v.repo !== '' && gitPair(v);

// t#642: el diff neto de la conversación. `run` vale como objeto; su `since`, con tree y head de objeto git y su hora (un
// adicional sin forma se queda fuera). un since mal formado deja el claim sin diff neto: nunca lo tumba.
function runChangesBlock(v: unknown): { run?: LegacyClaimRunChanges } {
  if (!isObj(v)) return {};
  if (v.since === undefined) return { run: {} };
  const since = v.since;
  const at = isObj(since) ? posInt(since.at) : null;
  if (!isObj(since) || !gitPair(since) || at === null) return {};
  const extras = Array.isArray(since.extras) ? since.extras.filter(isExtraBase).map(({ repo, tree, head }) => ({ repo, tree, head })) : [];
  return { run: { since: { tree: since.tree, head: since.head, at, ...(extras.length > 0 ? { extras } : {}) } } };
}

// el nivel de autonomía del claim (ver cabecera): ausente o null = ninguno; uno desconocido invalida el claim.
function autonomyOf(v: unknown, kind: string, profile: PromptProfile | null): AgentAutonomy | null {
  if (v === undefined || v === null) return null;
  if (!AGENT_AUTONOMY_LEVELS.includes(v as AgentAutonomy)) throw new Error(`claim inválido: run.autonomy ${shownValue(v)} desconocida`);
  if (kind !== RUN_KIND.prompt || profile !== PROMPT_PROFILE.edit) throw new Error('claim inválido: la autonomía solo vale en una conversación en edición');
  return v as AgentAutonomy;
}

// el bloque permissions (ver cabecera): si y solo si el nivel pregunta, en el origen del mcp del claim.
function permissionsOf(v: unknown, autonomy: AgentAutonomy | null, mcp: { serverName: string; url: string }, segment: number | null): LegacyClaimPermissions | null {
  const asks = autonomy !== null && autonomyAsks(autonomy);
  if (v === undefined || v === null) {
    if (asks) throw new Error(`claim inválido: la autonomía ${autonomy} pregunta y el claim no trae permissions`);
    return null;
  }
  if (!asks) throw new Error('claim inválido: permissions sin una autonomía que pregunte');
  if (!isObj(v)) throw new Error('claim inválido: permissions no es un objeto');
  const url = URL.parse(str(v.url) ?? '');
  if (url === null || url.origin !== URL.parse(mcp.url)?.origin || url.username !== '' || url.password !== '') {
    throw new Error('claim inválido: permissions.url no es una url del origen del mcp del claim');
  }
  const ttlMs = posInt(v.ttlMs);
  const waitMs = posInt(v.waitMs);
  if (ttlMs === null || waitMs === null) throw new Error('claim inválido: permissions.ttlMs y waitMs, enteros positivos');
  if (segment === null) throw new Error('claim inválido: permissions sin run.segment (la petición lo lleva)');
  if (mcp.serverName === AGENT_PERMISSION_TOOL.server) throw new Error(`claim inválido: el mcp del claim no puede llamarse ${AGENT_PERMISSION_TOOL.server}`);
  return { url: url.href, ttlMs, waitMs: Math.min(waitMs, PERMISSION_WAIT_MAX_MS) };
}

// el backend del run (ver cabecera): ausente o null = ninguno; uno sin forma de id invalida el claim.
function backendOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !RUNNER_BACKEND_ID_RE.test(v)) throw new Error('claim inválido: run.backend no es el id de un backend');
  return v;
}

// el punto en el que retomar (ver cabecera): ausente o null = ninguno; uno sin sesión o sin forma de uuid invalida el claim.
function resumeAtOf(v: unknown, sessionId: string | null): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !RUN_MESSAGE_UUID_RE.test(v)) throw new Error('claim inválido: run.resumeAt no es el uuid de un mensaje');
  if (sessionId === null) throw new Error('claim inválido: run.resumeAt sin sesión que retomar');
  return v;
}

// la foto a restaurar (ver cabecera): solo en una edición con repo en su worktree, con ids de objeto git.
function restoreOf(
  v: unknown,
  run: { kind: string; profile: PromptProfile | null; isolation: RunIsolation; repo: string | null; extraRepos: readonly ExtraRepo[] },
): LegacyClaimRestore | null {
  if (v === undefined || v === null) return null;
  if (!isObj(v) || typeof v.tree !== 'string' || typeof v.head !== 'string' || !GIT_OBJECT_ID_RE.test(v.tree) || !GIT_OBJECT_ID_RE.test(v.head)) {
    throw new Error('claim inválido: restore no es {tree, head} de git');
  }
  if (run.kind !== RUN_KIND.prompt || run.profile !== PROMPT_PROFILE.edit || run.repo === null || run.isolation !== RUN_ISOLATION.worktree) {
    throw new Error('claim inválido: restore solo en una conversación en edición con repo en su worktree');
  }
  // la de los repos adicionales (t#597): cada una de un repo adicional del run, con su forma.
  const extras = Array.isArray(v.extras) ? v.extras : v.extras === undefined ? [] : null;
  if (extras === null) throw new Error('claim inválido: restore.extras no es una lista');
  const parsed = extras.map((x: unknown) => {
    const o = isObj(x) ? x : {};
    const repo = str(o.repo);
    const known = repo !== null && run.extraRepos.some((e) => sameRepoKey(e.repo, repo));
    if (!known || typeof o.tree !== 'string' || typeof o.head !== 'string' || !GIT_OBJECT_ID_RE.test(o.tree) || !GIT_OBJECT_ID_RE.test(o.head)) {
      throw new Error('claim inválido: restore.extras con un repo que no es del run o sin {tree, head} de git');
    }
    return { repo: repo!, tree: o.tree, head: o.head };
  });
  return { tree: v.tree, head: v.head, ...(parsed.length > 0 ? { extras: parsed } : {}) };
}

// dónde trabaja un prompt run: su worktree (lo de siempre), el checkout tal cual o, t#784, la reparación del entorno de su
// repo (cwd fuera de él y el checkout como directorio adicional): solo en edición y con repo, si no el claim no vale.
function isolationOf(kind: string, profile: PromptProfile | null, repo: string | null, raw: unknown): RunIsolation {
  if (kind !== RUN_KIND.prompt) return RUN_ISOLATION.worktree;
  if (raw === RUN_ISOLATION.repair) {
    if (profile !== PROMPT_PROFILE.edit || repo === null) throw new Error('claim inválido: una reparación del entorno es un prompt run en edición con repo');
    return RUN_ISOLATION.repair;
  }
  return raw === RUN_ISOLATION.checkout ? RUN_ISOLATION.checkout : RUN_ISOLATION.worktree;
}

/** valida y normaliza la respuesta 200 del claim. lanza con el motivo si algo no es seguro. */
export function parseClaim(raw: unknown, machine: ClaimMachine = thisMachine()): ClaimResponse {
  if (!isObj(raw) || !isObj(raw.run)) throw new Error('claim inválido: falta run');
  const id = runIdFromLegacy(raw.run.id);
  if (id === null) throw new Error('claim inválido: run.id no es un entero positivo');
  return parseClaimBody(raw, id, machine);
}

/**
 * el claim con la forma del legacy y el id de run ya validado por quien llama (el cable legacy, del entero; el v0,
 * su id opaco: platforms/claim-v0.ts lo arma desde el suyo y pasa por aquí para las mismas comprobaciones).
 */
export function parseClaimBody(raw: unknown, id: string, machine: ClaimMachine = thisMachine()): ClaimResponse {
  if (!isObj(raw) || !isObj(raw.run)) throw new Error('claim inválido: falta run');
  const r = raw.run;
  const kind = str(r.kind);
  if (!kind) throw new Error('claim inválido: run.kind ausente');
  const repo = str(r.repo);
  if (repo !== null && !REPO_KEY_RE.test(repo)) throw new Error(`claim inválido: repo "${repo}"`);
  const warnings: string[] = [];
  const rawBranch = str(r.branch);
  const branch = rawBranch !== null && isValidBranchName(rawBranch) ? rawBranch : null;
  if (rawBranch !== null && branch === null) {
    warnings.push(`rama ${JSON.stringify(rawBranch.slice(0, WARNING_VALUE_CHARS))} ignorada (nombre no utilizable): worktree sobre la rama por defecto`);
  }
  const sessionId = str(r.sessionId);
  if (sessionId !== null && !SESSION_ID_RE.test(sessionId)) throw new Error('claim inválido: sessionId con formato inesperado');
  const profile = r.profile === PROMPT_PROFILE.read || r.profile === PROMPT_PROFILE.edit ? r.profile : null;
  if (kind === RUN_KIND.prompt && profile === null) throw new Error('claim inválido: prompt run sin perfil read|edit');
  const autonomy = autonomyOf(r.autonomy, kind, profile);
  // de un valor que no es texto solo su tipo: el aviso va al feed.
  const model = claimValue(r.model, isModelId, warnings, (s) => `modelo ${s} ignorado (no es un alias ni un id de modelo): el run usa el modelo de esta máquina`);
  const effort = claimValue(r.effort, isRunEffort, warnings, (s) => `esfuerzo ${s} ignorado (no es ${RUN_EFFORT_LEVELS.join(' | ')}): el run usa el esfuerzo de esta máquina`);
  const subagents = subagentsOf(r.subagents, warnings);

  const prompt = str(raw.prompt);
  if (!prompt || !prompt.trim()) throw new Error('claim inválido: prompt vacío');
  const permissionMode = str(raw.permissionMode) ?? '';
  const tools = isObj(raw.tools) ? raw.tools : {};
  const serverAllowed = toolList(tools.allowed, 'tools.allowed');
  const serverDisallowed = toolList(tools.disallowed, 'tools.disallowed');
  const vetted = vetTools({ kind, profile, autonomy }, { allowed: serverAllowed, disallowed: serverDisallowed, permissionMode }, machine);
  warnings.push(...vetted.warnings);
  const { allowed, disallowed } = vetted;
  const mcp = isObj(raw.mcp) ? raw.mcp : {};
  const serverName = str(mcp.serverName) ?? '';
  const url = str(mcp.url) ?? '';
  const token = str(mcp.token) ?? '';
  if (!MCP_SERVER_NAME_RE.test(serverName) || !/^https?:\/\//i.test(url) || !token) {
    throw new Error('claim inválido: bloque mcp incompleto');
  }
  const aws = isObj(r.aws) ? { accountId: str(r.aws.accountId), region: str(r.aws.region) } : null;
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const changes = changesConfig(raw.changes);
  const live = liveConfig(raw.live);
  const segment = posInt(r.segment);
  const permissions = permissionsOf(raw.permissions, autonomy, { serverName, url }, segment);
  const isolation = isolationOf(kind, profile, repo, r.isolation);
  const resumeAt = resumeAtOf(r.resumeAt, sessionId);
  const extraRepos = extraReposOf(r.extraRepos, { kind, profile, repo }, warnings);
  const restore = restoreOf(raw.restore, { kind, profile, isolation, repo, extraRepos });
  const attachments = attachmentsOf(raw.attachments, warnings);
  const endTurn = endTurnOf(raw.endTurn, serverName);
  const readGit = readGitOf(raw.readGit, { kind, profile, isolation, repo }, warnings);
  const backend = backendOf(r.backend);

  return {
    run: {
      id,
      kind,
      entryId: posInt(r.entryId) ?? 0,
      workspaceId: posInt(r.workspaceId) ?? 0,
      repo,
      branch,
      repoSource: str(r.repoSource) ?? 'none',
      repoAvailable: r.repoAvailable === true,
      aws,
      sessionId,
      parentRunId: posInt(r.parentRunId),
      profile,
      seed: r.seed === RUN_SEED.template || r.seed === RUN_SEED.prompt ? r.seed : null,
      isolation,
      segment,
      model,
      effort,
      subagents,
      autonomy,
      resumeAt,
      extraRepos,
      backend,
    },
    prompt,
    fallbackPrompt: str(raw.fallbackPrompt),
    tier: str(raw.tier),
    tools: { allowed, disallowed },
    permissionMode,
    maxTurns: numOrNull(raw.maxTurns),
    maxBudgetUsd: numOrNull(raw.maxBudgetUsd),
    timeoutMs: posNum(raw.timeoutMs) ?? DEFAULT_TIMEOUT_MS,
    heartbeatMs: posNum(raw.heartbeatMs) ?? DEFAULT_HEARTBEAT_MS,
    events: eventsConfig(raw.events),
    ...(changes !== null ? { changes } : {}),
    ...(permissions !== null ? { permissions } : {}),
    ...(restore !== null ? { restore } : {}),
    ...(live !== null ? { live } : {}),
    ...(attachments !== null ? { attachments } : {}),
    ...(endTurn !== null ? { endTurn } : {}),
    ...(readGit ? { readGit: true as const } : {}),
    mcp: { serverName, url, token, expiresAt: numOrNull(mcp.expiresAt) ?? 0 },
    warnings,
    toolset: null,
    // las listas antes del filtro de aws y del deny forzado de arriba: las que mandó el server.
    toolsetShadow:
      raw.toolset === undefined || raw.toolset === null
        ? null
        : shadowSourceOf(raw.toolset, { allowed: serverAllowed, disallowed: serverDisallowed, permissionMode }, id),
  };
}

// acceso de un repo adicional (el GRANT_ACCESS del protocolo que admite LegacyClaimExtraRepo).
const ACCESS_FULL = GRANT_ACCESS.full;
const ACCESS_READ = GRANT_ACCESS.read;

// repos adicionales de un prompt run (t#597): cada uno con una clave del mapa y una rama utilizable (si no, la por
// defecto, con aviso). el acceso se cierra hacia abajo: solo `full` en un run de edición abre la escritura; cualquier
// otro valor (o un run de lectura) es read. más de RUN_EXTRA_REPOS_MAX, uno sin forma o un run que no es prompt tumban el
// claim; el principal o uno repetido se ignoran con aviso. sin repo principal (t#686, scratch_extra_repos: una
// conversación sin repo a la que se le sumó uno) van sobre el scratch, que sigue siendo el cwd.
function extraReposOf(v: unknown, run: { kind: string; profile: PromptProfile | null; repo: string | null }, warnings: string[]): ExtraRepo[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error('claim inválido: run.extraRepos no es una lista');
  if (v.length === 0) return [];
  if (v.length > RUN_EXTRA_REPOS_MAX) throw new Error(`claim inválido: más de ${RUN_EXTRA_REPOS_MAX} repos adicionales`);
  const primary = run.repo;
  if (run.kind !== RUN_KIND.prompt) throw new Error('claim inválido: repos adicionales en un run que no es prompt');
  return v.reduce<ExtraRepo[]>((out, item) => {
    const repo = isObj(item) ? str(item.repo) : null;
    if (!isObj(item) || repo === null || !REPO_KEY_RE.test(repo)) throw new Error(`claim inválido: repo adicional ${shownValue(isObj(item) ? item.repo : item)}`);
    if ((primary !== null && sameRepoKey(repo, primary)) || out.some((o) => sameRepoKey(o.repo, repo))) {
      warnings.push(`repo adicional ${repo} repetido: se ignora`);
      return out;
    }
    const rawBranch = str(item.branch);
    const branch = rawBranch !== null && isValidBranchName(rawBranch) ? rawBranch : null;
    if (rawBranch !== null && branch === null) {
      warnings.push(`rama ${JSON.stringify(rawBranch.slice(0, WARNING_VALUE_CHARS))} de ${repo} ignorada (nombre no utilizable): worktree sobre la rama por defecto`);
    }
    const access = run.profile === PROMPT_PROFILE.edit && item.access === ACCESS_FULL ? ACCESS_FULL : ACCESS_READ;
    return [...out, { repo, branch, access }];
  }, []);
}

// el permission mode de un run dentro del techo local: con autonomía, exactamente el de su nivel (bypass, solo si el cli
// lo acepta en este proceso); sin ella, nunca bypassPermissions y un prompt run, dontAsk. lanza si no.
function vetPermissionMode(run: Pick<ClaimedRun, 'kind' | 'autonomy'>, permissionMode: string, machine: ClaimMachine): void {
  const { kind, autonomy } = run;
  if (autonomy !== null) {
    const expected = AGENT_AUTONOMY_PERMISSION_MODE[autonomy];
    if (permissionMode !== expected) throw new Error(`claim inválido: la autonomía ${autonomy} exige permission mode ${expected} (llegó "${permissionMode}")`);
    if (autonomy === AGENT_AUTONOMY.bypass && !machine.canBypass) throw new Error('claim inválido: autonomía bypass en un runner que corre como root (el cli la rechaza)');
    return;
  }
  if (!ALLOWED_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(`claim inválido: permission mode "${permissionMode}" fuera del techo local (${ALLOWED_PERMISSION_MODES.join(', ')})`);
  }
  if (kind === RUN_KIND.prompt && permissionMode !== PROMPT_PERMISSION_MODE) {
    throw new Error(`claim inválido: un prompt run exige permission mode ${PROMPT_PERMISSION_MODE} (llegó "${permissionMode}")`);
  }
}

/** listas de tools y permission mode de un run, cribadas contra el techo local: las del server al parsear el claim y
 *  las que renderiza el daemon en el flip de toolset_v1 (withRenderedTools). lanza si no se pueden cumplir. */
function vetTools(
  run: Pick<ClaimedRun, 'kind' | 'profile' | 'autonomy'>,
  lists: { allowed: readonly string[]; disallowed: readonly string[]; permissionMode: string },
  machine: ClaimMachine,
): { allowed: string[]; disallowed: string[]; warnings: string[] } {
  const { kind, profile } = run;
  vetPermissionMode(run, lists.permissionMode, machine);
  // lo que acaba en argv, también lo que renderiza el daemon (las approvals de una conversación, t#527).
  const badIds = [...lists.allowed, ...lists.disallowed].filter((t) => !isToolId(t));
  if (badIds.length > 0) throw new Error(`claim inválido: ids de tool no válidos (${badIds.length})`);
  const readPrompt = kind === RUN_KIND.prompt && profile === PROMPT_PROFILE.read;
  const leaked = readPrompt ? lists.allowed.filter(isForbiddenInRead) : [];
  if (leaked.length > 0) throw new Error(`claim inválido: un prompt run de lectura no puede permitir ${leaked.join(', ')}`);
  // toda `Bash(aws …)` se estrecha a la tabla (ver arriba). la que no deja ninguna (una escritura, un comodín antes de
  // la operación, una lectura que esta tabla no tiene) se descarta sin tumbar el run: sin ella el cli la niega (dontAsk).
  const aws = readPrompt ? narrowAwsRead(lists.allowed) : { allowed: [...lists.allowed], dropped: [] };
  const unknownAws = aws.dropped.filter((t) => !AWS_VERB_RULE_RE.test(t));
  return {
    allowed: aws.allowed,
    // el deny de la aws en lectura va entero al final, en el orden del protocolo, lo mandara el server o no: el mismo
    // argv con las listas de un server de cualquier versión que con el render del daemon.
    disallowed: readPrompt ? Array.from(new Set([...lists.disallowed.filter((t) => !AWS_READ_DENIED_SET.has(t)), ...READ_FORCED_DENY])) : Array.from(new Set(lists.disallowed)),
    warnings: unknownAws.length > 0 ? [`aws descartada en lectura (no es una lectura que este runner reconozca): ${unknownAws.join(', ')}`] : [],
  };
}

/** el claim con las listas que renderizó el daemon (el flip de toolset_v1, toolset/legacy-render.ts) en vez de las
 *  del server, pasadas por la misma criba. lanza si no se pueden cumplir. */
export function withRenderedTools(
  claim: ClaimResponse,
  rendered: { allowed: readonly string[]; disallowed: readonly string[]; permissionMode: string },
  machine: ClaimMachine = thisMachine(),
): ClaimResponse {
  const vetted = vetTools(claim.run, rendered, machine);
  return {
    ...claim,
    tools: { allowed: vetted.allowed, disallowed: vetted.disallowed },
    permissionMode: rendered.permissionMode,
    warnings: [...claim.warnings, ...vetted.warnings],
  };
}

// el toolset_v1 de un claim para la sombra; uno mal formado no tumba el claim (las listas mandan): se ignora con un
// aviso en el log, sin sombra.
function shadowSourceOf(raw: unknown, server: ShadowSource['server'], runId: string): ShadowSource | null {
  try {
    return { toolset: parseToolsetV1(raw), server };
  } catch (err) {
    console.warn(`[runner] run ${runId}: ${(err as Error).message}: sin sombra de toolset_v1`);
    return null;
  }
}
