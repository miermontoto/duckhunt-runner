// si el cambio de un run entró en el tronco de un repo cuyas fusiones no llegan al server (se fusiona en local, o su fuente no
// está conectada): el daemon pregunta qué runs mirar (GET /api/runner/local-trunk: LocalTrunkQuestions, o 204), los busca en su
// checkout del repo y contesta (POST a la misma ruta: LocalTrunkAnswers). juzga y guarda el server.
// decisiones:
// - nunca va a la red: ni fetch ni objetos perezosos. lo que no está en ese clon es «no se sabe», no «no entró».
// - viajan hashes, fechas, el nombre del tronco y cómo casó. ni código, ni mensajes, ni rutas, ni el nombre de otra rama.
// - lo que se busca es el commit en el que el run dejó su directorio: el que sabe el server o, sin él, el HEAD de su worktree si
//   sigue en la máquina. ha de ser un commit suyo (sin fusionar y hecho dentro de uno de sus turnos): tras fusionar, el worktree
//   suele quedar en una fusión que también trae lo de otros, y esa no dice cuál era el suyo.
// - sin memoria en la máquina: la misma pregunta vuelve mientras el server vigile si se revierte.
// - todo commit viaja entero (GIT_OBJECT_ID_RE) menos el de partida, que el server puede saber corto.
// - la capability LOCAL_TRUNK dice que la máquina contesta; sin ella el server no le da nada.
// non-goals: el cable v0, lo que nunca se commiteó.

/** ruta de las preguntas y sus respuestas bajo /api/runner (cable legacy). */
export const RUNNER_LOCAL_TRUNK_PATH = '/local-trunk';
export const LOCAL_TRUNK_BATCH_MAX = 25;
export const LOCAL_TRUNK_TURNS_MAX = 200;
export const LOCAL_TRUNK_BRANCH_MAX_CHARS = 80;
export const LOCAL_TRUNK_BODY_MAX_BYTES = 64 * 1024;

export const TRUNK_BRANCH_NAMES: ReadonlySet<string> = new Set(['main', 'master', 'trunk', 'develop', 'dev', 'staging', 'production']);
// un tronco con apellido de versión («staging-v2», «dev_v3») sigue siendo el tronco; «dev-login» es una rama.
const TRUNK_VERSION_RE = /[-_][a-z]?\d+(?:\.\d+)*$/;

/** ¿es la rama un tronco (o el de una versión)? */
export const isTrunkBranch = (branch: string | null): boolean =>
  branch !== null && (TRUNK_BRANCH_NAMES.has(branch.toLowerCase()) || TRUNK_BRANCH_NAMES.has(branch.toLowerCase().replace(TRUNK_VERSION_RE, '')));

/** un run que mirar en uno de sus repos. */
export interface LocalTrunkQuestion {
  runId: number;
  // en la grafía del mapa de la máquina (ws/slug).
  repo: string;
  // su último cambio de código (ms), devuelto tal cual: si el run volvió a cambiar algo, la respuesta ya no vale.
  changedAt: number;
  // el commit del que partió (entero o corto) y en el que quedó; null = el server no lo sabe.
  start: string | null;
  head: string | null;
  // sus turnos (ms): un commit hecho fuera de ellos no es suyo.
  turns: Array<{ from: number; to: number }>;
}

export interface LocalTrunkQuestions {
  runs: LocalTrunkQuestion[];
}

/** cómo casó: el propio commit, los suyos rebasados o cogidos uno a uno, o su rama aplastada en uno. */
export const LOCAL_TRUNK_MATCH = { ancestor: 'ancestor', rebased: 'rebased', squashed: 'squashed' } as const;
export type LocalTrunkMatch = (typeof LOCAL_TRUNK_MATCH)[keyof typeof LOCAL_TRUNK_MATCH];

export const LOCAL_TRUNK_RESULT = {
  landed: 'landed',
  // su commit está en la máquina y no en un tronco.
  notLanded: 'not_landed',
  // su directorio sigue en el commit del que partió: no commiteó nada.
  uncommitted: 'uncommitted',
  // el commit en el que quedó no es suyo: una fusión, o uno hecho fuera de sus turnos.
  foreign: 'foreign',
  // no hay en la máquina con qué mirarlo: ni commit que buscar ni worktree, o falta el commit, el clon o su tronco.
  missing: 'missing',
  // git falló o tardó de más.
  failed: 'failed',
} as const;
export type LocalTrunkResult = (typeof LOCAL_TRUNK_RESULT)[keyof typeof LOCAL_TRUNK_RESULT];

export interface LocalTrunkAnswer {
  runId: number;
  repo: string;
  changedAt: number;
  result: LocalTrunkResult;
  // solo con landed: el commit del run y cuándo se hizo (ms).
  head?: string;
  madeAt?: number;
  // el commit con el que llegó al tronco (el suyo, la fusión, el rebasado o el aplastado), cuándo y a cuál.
  landing?: { match: LocalTrunkMatch; commit: string; branch: string; at: number };
  // el primer commit posterior de ese tronco que dice revertir uno de los suyos.
  reverted?: { commit: string; at: number };
}

export interface LocalTrunkAnswers {
  runs: LocalTrunkAnswer[];
}
