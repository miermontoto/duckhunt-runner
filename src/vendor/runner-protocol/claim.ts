// forma del claim del cable legacy (contrato 42): lo que POST /api/runner/claim devuelve a un daemon, con
// trabajo (LegacyClaimBody) o sin él (LegacyIdleClaimBody, solo a un daemon con `logout`; al resto, 204), los
// valores del run sobre los que el daemon decide (kind, semilla, perfil, aislamiento) y el estado de la
// cabecera del 204. lo que el daemon solo enseña o loguea (tier, accepts, repoSource) viaja como string: su
// catálogo es del server. el orden de las claves del json lo fija quien lo emite (claim-kit.ts del server),
// no estos tipos: los fixtures lo comprueban byte a byte.

import type { AgentAutonomy, LegacyClaimPermissions } from './autonomy.js';
import type { RunEffort } from './effort.js';
import type { LegacyClaimRestore } from './rewind.js';
import type { LegacyClaimEndTurn } from './end-turn.js';
import type { LegacyClaimReadGit } from './read-git.js';
import type { LegacyClaimLive } from './live.js';
import type { LegacyClaimAttachments } from './attachments.js';
import type { LegacyClaimChanges } from './changes.js';
import type { GrantAccess, ToolsetV1 } from './toolset.js';

// investigate = run de reglas o manual sobre un entry; prompt = conversación libre desde /agents
// (t#378), su texto va en agent_run.prompt. en ambos los mensajes del usuario (respuestas,
// seguimientos, también sobre done/failed/canceled) re-encolan la MISMA fila: una conversación = un
// run. resume = HISTÓRICO: fila hija que abría una instrucción sobre un resultado ya entregado; ya
// no se crea, sigue en el tipo para leer las filas viejas (hilo con padre/hijos).
// el kind se lee como la SEMILLA de la conversación (t#465): prompt = el texto de la persona (de
// confianza, tier act desde el primer turno); el resto = una semilla de plantilla (la plantilla de
// investigación sobre un entry: contenido ajeno, tier investigate hasta que la persona escribe).
export const AGENT_RUN_KIND = {
  investigate: 'investigate',
  resume: 'resume',
  prompt: 'prompt',
} as const;
export type AgentRunKind = (typeof AGENT_RUN_KIND)[keyof typeof AGENT_RUN_KIND];
// semilla de una conversación (viaja informativa en el claim como run.seed): template = investigate y
// el resume histórico; prompt = kind prompt. el daemon 0.11 la leerá para el presupuesto (seed_budget).
export const AGENT_RUN_SEED = {
  template: 'template',
  prompt: 'prompt',
} as const;
export type AgentRunSeed = (typeof AGENT_RUN_SEED)[keyof typeof AGENT_RUN_SEED];

// perfil de tools de un prompt run. read = leer el repo + mcp de duckhunt (tier act); edit = además
// Bash/Edit/Write en el worktree de la conversación (git incluido: commit, push y pr SOLO si el prompt
// lo pide). lo aplica el cli (--allowedTools + --permission-mode HARNESS_PERMISSION_MODE, SIEMPRE
// explícito: omitido heredaría el bypassPermissions del usuario), no el texto del prompt.
export const AGENT_PROMPT_PROFILE = {
  read: 'read',
  edit: 'edit',
} as const;
export type AgentPromptProfile = (typeof AGENT_PROMPT_PROFILE)[keyof typeof AGENT_PROMPT_PROFILE];
// dónde trabaja un prompt run con repo, elegido al abrir la conversación y fijo en todos sus turnos:
// worktree = el conv-<id> aislado del daemon (sobre la rama elegida, lo de siempre); checkout = la
// copia de trabajo del usuario TAL CUAL (su rama actual y sus cambios sin commitear; la rama del run
// no aplica). el daemon serializa los runs que comparten checkout. una semilla de plantilla con repo
// nace worktree y NUNCA va al checkout (t#465): el claim la manda como conversación de lectura, así que
// `worktree: false` y skip-permissions de la config local del daemon ya no le aplican. null = sin repo
// (o fila de reglas anterior a t#465: el claim la trata como worktree). repair (t#784, solo a un daemon con
// RUNNER_CAPABILITY.envRepair) = la reparación del entorno que lanza duckhunt tras un fallo al preparar un run: el
// checkout tal cual como directorio adicional y el cwd en un directorio vacío (ver la capability).
export const AGENT_RUN_ISOLATION = {
  worktree: 'worktree',
  checkout: 'checkout',
  repair: 'repair',
} as const;
export type AgentRunIsolation = (typeof AGENT_RUN_ISOLATION)[keyof typeof AGENT_RUN_ISOLATION];
// las que elige quien lanza (el composer, el alta por http o mcp, la preselección de un espacio): repair solo la pone
// duckhunt (t#784).
export const AGENT_LAUNCH_ISOLATIONS = [AGENT_RUN_ISOLATION.worktree, AGENT_RUN_ISOLATION.checkout] as const;
export type AgentLaunchIsolation = (typeof AGENT_LAUNCH_ISOLATIONS)[number];

// estado del daemon que el claim le dice en una cabecera de su 204 (t#465). upgrade_required = no
// anuncia `prompt` y no va a recibir trabajo; paused = la persona o esta máquina están en pausa; full
// = la máquina ya corre tantos runs como su tope de slots (t#465 P9); disabled = la instancia no deja
// ejecutar (agentes desactivados, o un miembro con la puerta de máquinas cerrada: t#465 P21). un daemon
// que no la conoce la ignora (sigue en 204: 0.10.2 ni la lee, 0.11.0 la guarda tal cual para `status`).
// a uno con RUNNER_CAPABILITY.logout (>= 0.11) el claim sin trabajo le responde 200 { run: null, runner,
// state } con la misma cabecera. updating (t#670) = la persona pidió actualizar la máquina: no recibe trabajo hasta
// volver en la versión pedida o decir que no pudo (solo a un daemon con RUNNER_CAPABILITY.selfUpdate).
export const RUNNER_STATE_HEADER = 'x-duckhunt-runner-state';
export const RUNNER_STATE = { upgradeRequired: 'upgrade_required', paused: 'paused', full: 'full', disabled: 'disabled', updating: 'updating' } as const;
export type RunnerState = (typeof RUNNER_STATE)[keyof typeof RUNNER_STATE];

/** lo que un daemon con toolset_v1 anuncia en el cuerpo del claim legacy además de lo de siempre (t#495, M5):
 *  `awsDefault` = expone a esta plataforma su identidad aws por defecto (aws.ts::RUNNER_AWS_DEFAULT_KEY). un booleano,
 *  sin más tope; inválido = ausente. ausente = un daemon que no lo sabe: se queda lo último que anunció. */
export interface LegacyClaimAwsDefault {
  awsDefault?: boolean;
}

/** lo que un daemon con RUNNER_CAPABILITY.selfUpdate añade al cuerpo del claim cuando no pudo actualizarse a la versión
 *  que pedía su bloque runner (t#670): la versión y por qué, sin paths (hasta RUNNER_UPDATE_ERROR_MAX_CHARS). el server
 *  suelta la petición (la máquina vuelve a recibir trabajo) y enseña el motivo. inválido = ausente. */
export interface LegacyClaimUpdateFailed {
  updateFailed?: { version: string; error: string };
}

/** la actualización pendiente de la máquina (t#670): a qué versión del daemon. solo viaja con una petición (sin ella la
 *  clave no está: el cable de siempre) y solo a un daemon con RUNNER_CAPABILITY.selfUpdate. */
export interface LegacyClaimRunnerUpdate {
  version: string;
}
// versión a la que se puede pedir actualizar: semver plano (lo que publica npm para duckhunt-runner, sin prerelease).
export const RUNNER_UPDATE_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

/** ¿`candidate` es una versión a la que actualizar desde `current`? solo hacia delante y solo semver plano; sin versión
 *  actual legible (un daemon que no la anuncia), cualquiera válida. el server lo mira al pedirla y el daemon al recibirla. */
export function isNewerRunnerVersion(candidate: string, current: string | null): boolean {
  if (!RUNNER_UPDATE_VERSION_RE.test(candidate)) return false;
  if (current === null || !RUNNER_UPDATE_VERSION_RE.test(current)) return true;
  const parts = (v: string): number[] => v.split('.').map(Number);
  const [next, now] = [parts(candidate), parts(current)];
  const diff = next.map((n, i) => n - (now[i] ?? 0)).find((d) => d !== 0);
  return diff !== undefined && diff > 0;
}

/** aws del run: la cuenta (null si el entry solo trae región) y la región. */
export interface LegacyClaimAws {
  accountId: string | null;
  region: string | null;
}

/** un repo adicional de una conversación (t#597): otro directorio de trabajo de la sesión además del cwd (el repo
 *  principal), en su propio worktree conv-<id> sobre `branch` (null = la rama por defecto del remoto), nunca en el
 *  checkout. llega solo a un daemon con RUNNER_CAPABILITY.multiRepo y solo con repos que la máquina mapea (el enrutado
 *  no le entrega el run si no). el daemon lo pasa al cli con --add-dir; con `access` read le niega Edit/Write a ese
 *  directorio (un candado del repo en una conversación en edición: de mejor esfuerzo, Bash no se acota por ruta). el
 *  diff de cada turno y volver atrás con los ficheros siguen siendo solo del repo principal. */
export interface LegacyClaimExtraRepo {
  // clave del repo en la grafía del mapa de ESTA máquina.
  repo: string;
  branch: string | null;
  access: Extract<GrantAccess, 'read' | 'full'>;
}

/** el run reclamado y su segmento. */
export interface LegacyClaimRun {
  id: number;
  kind: AgentRunKind;
  seed: AgentRunSeed;
  entryId: number;
  workspaceId: number;
  // clave del repo en la grafía del mapa de ESTA máquina (null = sin repo).
  repo: string | null;
  branch: string | null;
  repoSource: string;
  repoAvailable: boolean;
  aws: LegacyClaimAws | null;
  // solo cuando hay sesión que retomar en esta máquina: el daemon pasa `--resume` si y solo si viene.
  sessionId: string | null;
  parentRunId: number | null;
  profile: AgentPromptProfile;
  // null = sin repo.
  isolation: AgentRunIsolation | null;
  // null = un server anterior a los segmentos.
  segment: number | null;
  // solo a un daemon con RUNNER_CAPABILITY.model: alias o id del modelo, null = el de la máquina.
  model?: string | null;
  // solo a un daemon con RUNNER_CAPABILITY.effort (r#563, effort.ts), tras model: el esfuerzo de razonamiento del
  // segmento (RUN_EFFORT), null = el de la máquina. un valor que no conoce se ignora con un aviso, como un modelo raro.
  effort?: RunEffort | null;
  // con la misma capability, tras effort y solo si el server fija algo para el árbol de subagentes del segmento: su
  // modelo y su esfuerzo POR DEFECTO (el daemon los pone en el entorno del cli: CLAUDE_CODE_SUBAGENT_MODEL y
  // CLAUDE_CODE_SUBAGENT_EFFORT). es un valor por defecto, no un tope (leído en el cli 2.1.326): el `model` o el
  // `effort` de la llamada a Agent y los del frontmatter de la definición del agente ganan, y en un workflow manda
  // CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL. una clave ausente o null = lo que decida el cli.
  subagents?: { model?: string | null; effort?: RunEffort | null };
  // solo a un daemon con RUNNER_CAPABILITY.autonomy (t#527, autonomy.ts), tras model: el nivel de la conversación en
  // edición (null = el kit fijo, dontAsk). el permission mode que viaja es el suyo.
  autonomy?: AgentAutonomy | null;
  // solo a un daemon con RUNNER_CAPABILITY.rewind (t#564, rewind.ts), tras autonomy y con sessionId: el uuid del
  // mensaje assistant en el que retomar la sesión, en una sesión nueva (--resume-session-at + --fork-session).
  resumeAt?: string;
  // solo a un daemon con RUNNER_CAPABILITY.multiRepo y solo si la conversación los tiene (t#597), tras resumeAt: sus
  // repos adicionales, como mucho RUN_EXTRA_REPOS_MAX. sin ellos no viaja la clave (el cable de siempre).
  extraRepos?: LegacyClaimExtraRepo[];
  // t#440 P4a (backends.ts), tras extraRepos: el backend en el que corre el run, solo si no es claude_code y a un daemon
  // con RUNNER_CAPABILITY.backends. ausente = claude_code. si no puede correrlo, falla con RUN_BACKEND_UNAVAILABLE_ERROR.
  backend?: string;
  // t#440 P4b (rewind.ts), tras backend y con sessionId: dónde retomar la sesión de un backend que no es claude, en vez de
  // resumeAt. solo si ese backend anuncia `rewind`.
  checkpoint?: string;
}

/** cadencia y topes del feed de progreso (events.ts) para este run. */
export interface LegacyClaimEvents {
  enabled: boolean;
  nextSeq: number;
  flushMs: number;
  flushCount: number;
  batchMax: number;
  bodyMaxChars: number;
  toolArgMaxChars: number;
}

/** el mcp de la plataforma con el token per-run (expiresAt en ms desde epoch). */
export interface LegacyClaimMcp {
  serverName: string;
  url: string;
  token: string;
  expiresAt: number;
}

/** la máquina tal como la fijó la persona (solo a un daemon con RUNNER_CAPABILITY.logout). */
export interface LegacyClaimRunner {
  id: number;
  // el que le puso la persona (null = el daemon enseña su etiqueta).
  name: string | null;
  paused: boolean;
  accepts: string;
  maxSlots: number | null;
  // solo con una actualización pedida (t#670).
  update?: LegacyClaimRunnerUpdate;
}

/** el claim con trabajo. */
export interface LegacyClaimBody {
  run: LegacyClaimRun;
  prompt: string;
  // el prompt con el que arrancar de cero si la sesión no se puede reanudar.
  fallbackPrompt: string | null;
  // informativo: quien manda es `tools`.
  tier: string;
  tools: { allowed: string[]; disallowed: string[] };
  permissionMode: string;
  // solo a un daemon con RUNNER_CAPABILITY.toolsetV1, justo tras permissionMode: la misma política en vocabulario
  // neutro (toolset.ts), en sombra. sin la capability no viaja la clave.
  toolset?: ToolsetV1;
  // solo a un daemon con RUNNER_CAPABILITY.autonomy y en un segmento cuyo nivel pregunta (manual, auto), tras toolset:
  // dónde pide permiso la tool que sirve el daemon (autonomy.ts).
  permissions?: LegacyClaimPermissions;
  // null desde t#465 P15 (un server anterior mandaba el tope de turnos); null = no pasar el flag.
  maxTurns: number | null;
  maxBudgetUsd: number | null;
  timeoutMs: number;
  heartbeatMs: number;
  events: LegacyClaimEvents;
  // solo a un daemon con RUNNER_CAPABILITY.turnChanges y en un segmento de perfil edit con repo (changes.ts): los
  // topes del diff del turno. sin la clave, el daemon no lo calcula.
  changes?: LegacyClaimChanges;
  // solo a un daemon con RUNNER_CAPABILITY.rewindFiles (t#564, rewind.ts), tras changes: el árbol que restaurar en el
  // worktree antes del turno y el HEAD que tiene que seguir teniendo.
  restore?: LegacyClaimRestore;
  // solo a un daemon con RUNNER_CAPABILITY.liveInput (t#636, live.ts), tras restore: el proceso atiende el buzón del run.
  live?: LegacyClaimLive;
  // solo a un daemon con RUNNER_CAPABILITY.attachments (t#680, attachments.ts), tras live y solo si la conversación
  // cita alguno: los ficheros que deja en la carpeta del run.
  attachments?: LegacyClaimAttachments;
  // solo a un daemon con RUNNER_CAPABILITY.endTurn (t#690, end-turn.ts), tras attachments: las tools que cierran el turno.
  endTurn?: LegacyClaimEndTurn;
  // solo a un daemon con RUNNER_CAPABILITY.readGit (t#738, read-git.ts), tras endTurn y solo en un segmento de lectura con
  // shell de lectura en el worktree de su conversación: puede hacer git fetch y cambiar de rama ahí.
  readGit?: LegacyClaimReadGit;
  mcp: LegacyClaimMcp;
  runner?: LegacyClaimRunner;
}

/** el claim sin trabajo a un daemon con RUNNER_CAPABILITY.logout: 200 con su fila y el estado (null = nada en cola que acepte). */
export interface LegacyIdleClaimBody {
  run: null;
  runner: LegacyClaimRunner;
  state: RunnerState | null;
}
