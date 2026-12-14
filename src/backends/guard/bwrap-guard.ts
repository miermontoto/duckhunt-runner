// el guard mínimo de linux (t#440 P13): un cli de agente que no trae sandbox propio (los de ACP: opencode) corre entero
// dentro de bubblewrap. no es un sandbox completo: el disco sigue como está (`--bind / /`, la edición escribe donde
// escribiría), pero lo que ningún run debe ver se tapa y el proceso queda contenido.
// - las rutas negadas (secret-paths.ts::osReadDenyPaths, las mismas que niegan claude y codex, menos el almacén del
//   propio cli: `own`) se tapan: un dir con un tmpfs vacío, un fichero con /dev/null de solo lectura. solo las más de
//   fuera (una dentro de otra ya tapada no hace falta) y solo las que existen (bwrap no monta sobre lo que no está).
// - $XDG_RUNTIME_DIR, un tmpfs propio: ni el agente de ssh, ni el de gpg, ni el bus de sesión, ni sockets de otros.
// - pid propio (`--unshare-pid`, /proc nuevo): el environ y la memoria de los procesos de fuera (otros runs, el daemon)
//   no se ven, y el run solo ve los suyos.
// - `--die-with-parent` y `--new-session`: si el daemon muere, el run muere; sin TIOCSTI hacia la terminal de fuera.
// - matar bwrap (pid 1 del espacio de pids) mata todo lo que lanzó el agente: lo que spawn-agent.ts ya hace con el grupo.
// decisiones:
// - sin red propia: el agente necesita la del host (el modelo, los paquetes, los servicios locales). el canal de
//   control del cli que escucha en loopback queda protegido por su contraseña, que solo vive en un environ invisible
//   desde otros runs con guard (ver la cabecera del driver de acp).
// - argv puro: nada pasa por una shell.
// non-goals: macos (seatbelt) y el opt-in del guard para claude (otra fase).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** el ejecutable del guard. */
export const BWRAP_COMMAND = 'bwrap';
const PROBE_TIMEOUT_MS = 10_000;
// el modo de los tmpfs que tapan un dir.
const MASK_DIR_MODE = '0700';
const DEV_NULL = '/dev/null';

/** lo que el guard tapa y el comando que encierra. */
export interface GuardSpec {
  // rutas absolutas que ningún proceso del run debe leer.
  deny: readonly string[];
  // las que se exceptúan de `deny` (el almacén del propio cli): ellas y todo lo de dentro.
  own: readonly string[];
  // el $XDG_RUNTIME_DIR del run (null = sin él).
  runtimeDir: string | null;
  command: string;
  args: readonly string[];
}

// ¿está `p` en `dir` o debajo?
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

// lo que hay en una ruta sin seguir el symlink final: dir, fichero o nada.
function kindOf(p: string): 'dir' | 'file' | null {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (st === undefined) return null;
  // un symlink se tapa por su destino (osReadDenyPaths ya trae el realpath aparte): el enlace en sí no se monta.
  if (st.isSymbolicLink()) return null;
  return st.isDirectory() ? 'dir' : 'file';
}

/** las rutas que se tapan: las negadas que existen, sin las propias ni las que ya cubre otra (ver cabecera). */
export function guardMasks(deny: readonly string[], own: readonly string[]): { path: string; kind: 'dir' | 'file' }[] {
  const ownAbs = own.map((o) => path.resolve(o));
  // una negada que contiene un dir propio no se tapa entera: se taparía también el almacén del cli.
  const wanted = [...new Set(deny.map((d) => path.resolve(d)))].filter((d) => !ownAbs.some((o) => within(d, o) || within(o, d))).sort();
  const outer = wanted.filter((p) => !wanted.some((d) => d !== p && within(p, d)));
  return outer.flatMap((p) => {
    const kind = kindOf(p);
    return kind === null ? [] : [{ path: p, kind }];
  });
}

/** el argv de bwrap que encierra el comando (ver cabecera). */
export function guardArgv(spec: GuardSpec): string[] {
  const masks = guardMasks(spec.deny, spec.own).flatMap((m) => (m.kind === 'dir' ? ['--perms', MASK_DIR_MODE, '--tmpfs', m.path] : ['--ro-bind', DEV_NULL, m.path]));
  return [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    ...masks,
    ...(spec.runtimeDir !== null && kindOf(spec.runtimeDir) === 'dir' ? ['--perms', MASK_DIR_MODE, '--tmpfs', spec.runtimeDir] : []),
    '--',
    spec.command,
    ...spec.args,
  ];
}

/** ¿puede esta máquina encerrar un proceso con el guard? null = sí; si no, el motivo (corto, va a la auditoría). */
export function guardUnavailable(): string | null {
  if (process.platform !== 'linux') return 'not_linux';
  try {
    execFileSync(BWRAP_COMMAND, ['--die-with-parent', '--unshare-pid', '--bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', 'true'], { stdio: 'ignore', timeout: PROBE_TIMEOUT_MS });
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'bwrap_missing' : 'bwrap_failed';
  }
}
