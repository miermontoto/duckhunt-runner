// recursos de un run (t#495, M2): lo que la máquina del usuario pone a disposición de un run (un repo, una cuenta
// aws y, más adelante, una sesión de navegador o un cluster) detrás de un mismo contrato. cada tipo lo sirve un
// proveedor que sabe materializarlo para un run (su cwd, su env…) y soltarlo al cerrar; el ciclo de vida
// (lifecycle.ts) los encadena todo o nada y el registro (registry.ts) resuelve el proveedor de cada tipo.
// decisiones:
// - fases en orden env → cwd → mcp: lo que pone una fase lo hereda la siguiente. el git del repo (fetch con un
//   credential helper de codecommit, p. ej.) corre con la aws del run, como antes de los recursos, y lo que el
//   run cuenta en el feed empieza por dónde corre (los avisos van en orden cwd → env → mcp).
// - el lock de un recurso compartido (un checkout sin worktree, el scratch en edición) solo se sabe tras
//   materializarlo (el checkout puede no existir y caer al scratch): lo devuelve el proveedor y el ciclo de vida
//   los toma ordenados antes de lanzar claude.
// - una petición legacy puede no llevar clave (key null): la aws de un claim que solo trae región.
// - el error de un recurso que no se pudo materializar viaja sin paths: tipo, clave y motivo (el detalle, al
//   log local por `cause`).
// - fase mcp (t#495, M7): un recurso puede poner en el run un servidor mcp propio (res_<tipo>_<clave>, el prefijo
//   `res_` lo reserva el daemon) con sus tools. ese servidor se prepara DESPUÉS de tomar los turnos del run
//   (Materialized.mcp): la copia de una sesión de navegador exclusiva solo cuando el turno es suyo, o un run que
//   esperaba copiaría el vault antes de que el anterior devolviera lo suyo y lo pisaría al soltar.

import type { KeyedMutex } from '../keyed-mutex.js';

// tipos de recurso que sirve este daemon (su proveedor, en resources/<tipo>). aquí, sin dependencias: también los
// usa la config (config-legacy.ts).
export const RESOURCE_TYPE = {
  repo: 'repo',
  aws: 'aws',
  // sesión guardada de un navegador (odysea, t#495 M7): resources/browser.
  browser: 'browser',
} as const;

export const ACCESS = {
  read: 'read',
  interact: 'interact',
  full: 'full',
} as const;
export type Access = (typeof ACCESS)[keyof typeof ACCESS];

export const PHASE = {
  env: 'env',
  cwd: 'cwd',
  mcp: 'mcp',
} as const;
export type Phase = (typeof PHASE)[keyof typeof PHASE];

/** orden de materialización (y, al revés, el de soltarlos). */
export const PHASE_ORDER: readonly Phase[] = [PHASE.env, PHASE.cwd, PHASE.mcp];
/** orden en el que los avisos de cada fase salen al feed. */
export const PHASE_NOTE_ORDER: readonly Phase[] = [PHASE.cwd, PHASE.env, PHASE.mcp];

/** lo que un run pide de un tipo de recurso: la clave expuesta (null = petición legacy sin clave), el acceso y
 *  los parámetros del run (rama, aislamiento, región…). */
export interface ResourceRequest {
  type: string;
  key: string | null;
  access: Access;
  params: Readonly<Record<string, string | null>>;
}

/** lo que un proveedor sabe del run al materializar. */
export interface RunContext {
  platform: string;
  runId: string;
  // env del run hasta esta fase: el base saneado más lo que pusieron las fases anteriores.
  env: NodeJS.ProcessEnv;
  // git sobre un mismo checkout, serializado entre los runs en paralelo de este daemon.
  gitLocks: KeyedMutex;
  // el claim manda con toolset_v1 (render del daemon, v0 o la plataforma local): un recurso puede poner tools propias
  // en el run (la lectura s3 de la aws). ausente o false = las listas del server, que no las nombran.
  toolset?: boolean;
  // los otros runs en vuelo de esta plataforma en el daemon (t#784): la reparación del entorno nombra sus worktrees para
  // no tocarlos. ausente = ninguno.
  inFlight?: ReadonlySet<string>;
}

/** cómo acabó el run: lo que el proveedor hace al soltar (borrar el worktree de un run de reglas solo si done).
 *  aborted = no llegó a lanzarse porque otro recurso falló. */
export const RELEASE = {
  done: 'done',
  failed: 'failed',
  canceled: 'canceled',
  aborted: 'aborted',
} as const;
export type ReleaseOutcome = (typeof RELEASE)[keyof typeof RELEASE];

/** cwd del run según el proveedor de la fase cwd. */
export interface RunCwd {
  dir: string;
  // es un checkout git: sus symlinks commiteados se revisan antes de dar shell de lectura (read-shell-guard.ts).
  checkout: boolean;
  // opt-in local deprecado del repo (solo los kinds de reglas heredados, claude-args.ts).
  skipPermissions: boolean;
  // es el worktree conv-<id> de la conversación (t#738): el único sitio donde el hook de read-git.ts deja cambiar de rama.
  conversationWorktree?: true;
}

/** un directorio de trabajo adicional del run (t#597, un repo adicional): el cli lo recibe con --add-dir. readOnly =
 *  el run no lo edita (Edit/Write negadas en él; de mejor esfuerzo: Bash no se acota por ruta). checkout = es un
 *  checkout git (la guarda de la shell de lectura revisa sus symlinks como los del cwd). */
export interface RunAddDir {
  key: string;
  dir: string;
  readOnly: boolean;
  checkout: boolean;
}

/** turno exclusivo que pide un recurso compartido y la nota del feed si toca esperarlo. */
export interface ResourceLock {
  key: string;
  waitNote: string;
}

/** un servidor mcp que un recurso pone en el run (la forma stdio del mcp-config de claude). */
export interface McpServerEntry {
  type: 'stdio';
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** lo que pone un recurso de la fase mcp con los turnos del run ya tomados: su servidor (el ciclo de vida lo nombra
 *  res_<tipo>_<clave>) y sus tools sin prefijo, las que el run puede llamar y las que se le niegan. */
export interface ResourceMcp {
  server: McpServerEntry;
  tools: readonly string[];
  denied: readonly string[];
}

/** un recurso ya preparado para el run. */
export interface Materialized {
  cwd?: RunCwd;
  // otro directorio de trabajo del run, además del cwd (t#597): el de un repo adicional.
  addDir?: RunAddDir;
  // variables que pone (null = la quita del env base).
  env?: Readonly<Record<string, string | null>>;
  // nota corta del cwd para agent_run.workdir y el feed (sin paths absolutos).
  note?: string;
  // avisos para el log y el feed (rama ignorada, cuenta sin mapear…).
  warnings: readonly string[];
  // lo que el agente del run tiene que saber de este recurso para seguir (un worktree apartado, t#784): va a su prompt.
  agentNotes?: readonly string[];
  locks?: readonly ResourceLock[];
  // su servidor mcp, preparado con los turnos del run tomados (ver cabecera). lanza si no se puede: el run no se lanza.
  mcp?: () => Promise<ResourceMcp>;
  // al cerrar el run (o al deshacer si otro recurso falló). no debe lanzar, pero si lanza no frena a los demás.
  release(outcome: ReleaseOutcome): Promise<void>;
}

/** proveedor de un tipo de recurso. `Ref` es su entrada en la config local (checkout, perfil aws…). */
export interface ResourceProvider<Ref = unknown> {
  readonly type: string;
  readonly phase: Phase;
  // ref null = la clave no está mapeada en esta máquina: el proveedor decide si degrada (con aviso) o falla.
  materialize(req: ResourceRequest, ref: Ref | null, ctx: RunContext): Promise<Materialized>;
  // sin petición de este tipo, en un claim que lo pide (toolset_v1): aislar al run de lo de la máquina.
  isolate?(ctx: RunContext): Promise<Materialized>;
  // al arrancar, con el lock del daemon: borra lo que dejó un daemon muerto. devuelve cuántos.
  sweep?(platform: string): number;
}

export const RESOURCE_UNAVAILABLE = 'resource_unavailable';
export const UNAVAILABLE_KIND = {
  // tipo de recurso que ningún proveedor sirve en este daemon.
  unknownType: 'unknown_type',
  // el proveedor lanzó al materializar.
  failed: 'materialize_failed',
  // dos recursos ponen la misma variable con valores distintos.
  envConflict: 'env_conflict',
  // dos recursos dan cwd al mismo run.
  cwdConflict: 'cwd_conflict',
} as const;

/** un recurso del run no se pudo preparar: el run no se lanza (nunca con solo parte de sus recursos). */
export class ResourceUnavailableError extends Error {
  readonly code = RESOURCE_UNAVAILABLE;

  constructor(
    readonly type: string,
    readonly key: string | null,
    readonly kind: string,
    cause?: unknown,
  ) {
    super(`recurso ${type}${key ? ` ${key}` : ''} no disponible (${kind})`, { cause });
  }
}
