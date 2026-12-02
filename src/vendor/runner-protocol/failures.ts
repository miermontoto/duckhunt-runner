// de qué tipo es el fallo con el que el daemon cierra un segmento (t#784): lo que decide si el server lanza una reparación
// del entorno en esa máquina (workdir) o solo avisa con lo que hay que hacer (auth, backend). se lee del texto del error
// del status, el de siempre en todo daemon, así que también clasifica los de máquinas viejas.
// decisiones: el prefijo de workdir es del propio daemon (legacy.ts del runner, igual en todas sus versiones); los de auth,
// los del cli de claude vistos en runs reales (no traducidos). un fallo de la tarea (el agente no pudo, timeout, el tope de
// gasto) no es del entorno y no se clasifica: null.
import { RUN_BACKEND_UNAVAILABLE_ERROR } from './errors.js';

// el prefijo del error de un run cuyo directorio de trabajo (su repo) no se pudo preparar.
export const RUN_WORKDIR_FAILED_PREFIX = 'no se pudo preparar el directorio del run';
// dónde aparta el daemon (y la reparación) un worktree que git ya no reconoce, dentro del directorio de worktrees del
// checkout: <worktrees>/.orphaned/<nombre>-<fecha>, tal cual y sin borrar nada (runner >= 0.46.0).
export const RUN_ORPHANED_WORKTREES_DIR = '.orphaned';

export const RUN_FAILURE_KIND = {
  // el repo del run en esa máquina: worktree, checkout o disco. lo puede arreglar un agente allí.
  workdir: 'workdir',
  // el backend de la máquina no tiene sesión (login caducado o sin api key). solo la persona.
  auth: 'auth',
  // el backend del run no corre en esa máquina (RUN_BACKEND_UNAVAILABLE_ERROR).
  backend: 'backend',
} as const;
export type RunFailureKind = (typeof RUN_FAILURE_KIND)[keyof typeof RUN_FAILURE_KIND];

// textos del cli de claude cuando la máquina no tiene sesión.
const AUTH_FAILURE_RE = /failed to authenticate|oauth session expired|invalid api key|please run \/login|not logged in/i;
// un disco lleno, en el texto de node (ENOSPC) o en el de git en inglés y en español.
const DISK_FULL_RE = /enospc|no space left on device|no queda espacio/i;

/** de qué tipo es el fallo de un segmento según su error (null = no es del entorno de la máquina). */
export function classifyRunFailure(error: string | null | undefined): RunFailureKind | null {
  if (!error) return null;
  if (error.startsWith(RUN_WORKDIR_FAILED_PREFIX)) return RUN_FAILURE_KIND.workdir;
  if (error === RUN_BACKEND_UNAVAILABLE_ERROR) return RUN_FAILURE_KIND.backend;
  return AUTH_FAILURE_RE.test(error) ? RUN_FAILURE_KIND.auth : null;
}

/** ¿el fallo de preparar el directorio dice que el disco está lleno? (lo dice el prompt de la reparación). */
export const isDiskFullFailure = (error: string | null | undefined): boolean => !!error && DISK_FULL_RE.test(error);
