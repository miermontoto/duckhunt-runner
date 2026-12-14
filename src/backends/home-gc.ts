// los homes por conversación de los backends que no son claude (t#440 P8): <runnerHome>/backends/<backend>/<plataforma>.<run>.
// guardan el estado del cli (sesiones, rollouts, la base de estado) para reanudar el hilo, así que viven con la
// conversación y se recogen con ella: el gc del daemon (daemon.ts::gcWorktrees) los pregunta al server junto a sus
// worktrees y adjuntos y borra los de las conversaciones cerradas o inactivas (gc.ts::selectForRemoval). el dir tmp de
// cada run (backendTmpDir) también: lo crea el driver por segmento y lo borra al cerrarlo; uno que quedó (un daemon que
// murió a mitad) cae aquí.
// non-goals: los homes de otra plataforma (cada supervisor recoge los suyos) y los de claude (~/.claude es de la persona).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backendsRoot } from '../paths.js';
import { RUN_ID_RE } from '../run-id.js';

/** el dir de los tmp de los runs (bajo el tmp del sistema, fuera del estado del runner). */
const TMP_ROOT_NAME = 'duckhunt-runner-backends';
const DIR_MODE = 0o700;

/** un home (o un tmp) de una conversación. */
export interface BackendHome {
  kind: 'conversation';
  runId: string;
  dir: string;
  lastUsedAt: number;
}

const listed = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

// los dirs <plataforma>.<run> bajo `root` (uno por backend o el de los tmp).
const homesIn = (root: string, platform: string): BackendHome[] =>
  listed(root)
    .filter((d) => d.isDirectory() && d.name.startsWith(`${platform}.`) && RUN_ID_RE.test(d.name.slice(platform.length + 1)))
    .map((d) => {
      const dir = path.join(root, d.name);
      return { kind: 'conversation' as const, runId: d.name.slice(platform.length + 1), dir, lastUsedAt: fs.statSync(dir).mtimeMs };
    });

/** el dir tmp de un run (TMPDIR de su backend): fuera de <runnerHome>, propio y 0700. */
export const backendTmpDir = (platform: string, runId: string): string => path.join(os.tmpdir(), TMP_ROOT_NAME, `${platform}.${runId}`);

/** crea el tmp de un run (0700); devuelve su ruta real. */
export function makeBackendTmpDir(platform: string, runId: string): string {
  const dir = backendTmpDir(platform, runId);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: DIR_MODE });
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  return fs.realpathSync(dir);
}

/** los homes y tmp de las conversaciones de `platform` en todo backend. */
export function backendHomes(platform: string): BackendHome[] {
  const root = backendsRoot();
  return [
    ...listed(root)
      .filter((d) => d.isDirectory())
      .flatMap((d) => homesIn(path.join(root, d.name), platform)),
    ...homesIn(path.join(os.tmpdir(), TMP_ROOT_NAME), platform),
  ];
}

/** borra los dados; cuántos borró. un fallo se loguea con `log` y nunca lanza. */
export function removeBackendHomes(targets: readonly BackendHome[], log: string): number {
  return targets.filter((h) => {
    try {
      fs.rmSync(h.dir, { recursive: true, force: true });
      return true;
    } catch (err) {
      console.error(`${log} gc: no se pudo borrar el home de agente del run ${h.runId}: ${(err as Error).message}`);
      return false;
    }
  }).length;
}
