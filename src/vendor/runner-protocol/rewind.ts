// volver atrás en una conversación (t#564): «editar y reenviar» un mensaje de la persona = la conversación sigue desde
// justo antes de él, como si lo de después no hubiera pasado, y opcionalmente con los ficheros del worktree como
// estaban entonces.
// decisiones:
// - la conversación la vuelve atrás el cli: `--resume <sesión> --resume-session-at <uuid> --fork-session` abre una
//   sesión NUEVA que solo conoce hasta el mensaje assistant con ese uuid; la original queda entera (verificado con
//   2.1.311). para saber dónde acabó cada turno, el daemon con RUNNER_CAPABILITY.rewind devuelve en el status de cada
//   segmento el uuid de su último mensaje assistant (`lastMessageUuid`) y acepta `run.resumeAt` en el claim.
// - el coste no cambia de fórmula: el fork reporta el total acumulado de la sesión madre más lo suyo y el daemon
//   marca el segmento como resumed, así que base + reportado sigue contando bien (verificado).
// - los ficheros NO los vuelve atrás el cli: `--rewind-files` en headless graba snapshots vacíos. con
//   RUNNER_CAPABILITY.rewindFiles el daemon devuelve en el status de un segmento de edición con repo el árbol git que
//   fotografió al empezar (`startTree`, el de turn-changes) y el HEAD de entonces (`startHead`), y restaura ese árbol
//   en el worktree ANTES del turno cuando el claim trae `restore`. nunca en el checkout de la persona, nunca si HEAD
//   cambió desde entonces (habría commits del agente por medio) ni si el árbol ya no está: el segmento falla con su
//   motivo sin lanzar el cli.
// - repos adicionales (t#597, RUNNER_CAPABILITY.extraRepoChanges): el status trae además la foto y el HEAD de cada uno
//   (`extraStarts`) y el claim los pide en `restore.extras`; el daemon restaura cada worktree con las mismas
//   comprobaciones y, si uno no puede, el segmento falla igual (todo o nada).
// - otros backends (t#440 P4b): donde claude da un uuid, el suyo da un `checkpoint`: una marca opaca de dónde acabó el turno
//   en SU sesión (codex: el id del turno). el server la guarda por segmento y la devuelve en `run.checkpoint` del claim
//   (nunca junto a `resumeAt`) solo a un backend que anuncia `rewind`; cómo se retoma ahí es cosa de su driver.
// non-goals: deshacer lo que el agente hizo FUERA del worktree (duckhunt, jira, un push) y volver atrás en el cable v0.

/** cli mínimo con --resume-session-at y --fork-session (flag oculto del --help: el daemon lo decide por versión). */
export const REWIND_CLI_MIN_VERSION = '2.1.311';

/** uuid de un mensaje del cli (el `uuid` de los eventos assistant del stream-json). */
export const RUN_MESSAGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** marca opaca de dónde acabó un turno en la sesión de un backend que no es claude. */
export const RUN_CHECKPOINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
/** id de un objeto git (sha-1 o sha-256). */
export const GIT_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** lo que el claim pide restaurar antes del turno: el árbol que el daemon fotografió y el HEAD que tenía entonces. */
export interface LegacyClaimRestore {
  tree: string;
  head: string;
  // t#597: los de los repos adicionales (la clave del claim de cada uno); ausente = solo el principal.
  extras?: RewindRepoSnapshot[];
}

/** la foto con la que empezó un segmento en un repo adicional (t#597). */
export interface RewindRepoSnapshot {
  repo: string;
  tree: string;
  head: string;
}

/** lo que añade al status de un segmento un daemon con rewind (todo opcional: sin él, el status de siempre). */
export interface RewindStatusFields {
  // uuid del último mensaje assistant del segmento (dónde se puede volver).
  lastMessageUuid?: string;
  // lo mismo en un backend que no es claude (RUN_CHECKPOINT_RE).
  checkpoint?: string;
  // con rewind_files y en un segmento de edición con repo: el árbol y el HEAD al empezarlo.
  startTree?: string;
  startHead?: string;
  // t#597, con extra_repo_changes: la foto de cada repo adicional al empezarlo.
  extraStarts?: RewindRepoSnapshot[];
}

/** motivo de un segmento que no pudo restaurar los ficheros (va en el error del status). */
export const REWIND_RESTORE_ERROR = 'restore_failed';
