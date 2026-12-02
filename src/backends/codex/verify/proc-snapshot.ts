// lo que `backends verify codex` mira en /proc (t#440 P7b, solo linux): el árbol de procesos que cuelga de un pid que
// lanzó el propio arnés, cada uno con su starttime (un pid reciclado no se confunde), sus sockets, los que escuchan en
// su espacio de red y si un fd suyo se puede reabrir por /proc.
// decisiones:
// - solo se mira lo que cuelga del pid que lanzó el arnés: nunca el environ, la memoria ni el cmdline de otro proceso.
// - un proceso que desaparece mientras se lee no es un error: simplemente ya no está.

import fs from 'node:fs';
import path from 'node:path';

const PROC = '/proc';
// fallos de /proc que significan «ese proceso ya no está» (o no se deja ver).
const GONE: ReadonlySet<string> = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);
// el campo starttime de /proc/<pid>/stat, contado tras el `)` del comm (campo 22 → índice 19).
const STARTTIME_AFTER_COMM = 19;
const SOCKET_RE = /^socket:\[(\d+)\]$/;
// tcp: estado LISTEN; unix: flag __SO_ACCEPTCON.
const TCP_LISTEN = '0A';
const UNIX_ACCEPTCON = 0x00010000;
const UNCONNECTED_RE = /^0+:0000$/;
const NET_TABLES = ['tcp', 'tcp6', 'udp', 'udp6', 'unix'] as const;
const HEX = 16;

/** un proceso del árbol: su pid y su starttime (identidad). */
export interface TrackedProc {
  pid: number;
  start: string;
}

// lee un fichero de /proc; null si el proceso ya no está.
function readProc(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (GONE.has((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
}

function listProc(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (GONE.has((err as NodeJS.ErrnoException).code ?? '')) return [];
    throw err;
  }
}

/** el starttime de un pid, o null si ya no está. */
export function startTimeOf(pid: number): string | null {
  const stat = readProc(path.join(PROC, String(pid), 'stat'));
  if (stat === null) return null;
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[STARTTIME_AFTER_COMM] ?? null;
}

// los hijos directos de un pid (de todos sus hilos).
const childrenOf = (pid: number): number[] =>
  listProc(path.join(PROC, String(pid), 'task')).flatMap((tid) =>
    (readProc(path.join(PROC, String(pid), 'task', tid, 'children')) ?? '')
      .split(' ')
      .filter((s) => s.trim() !== '')
      .map(Number),
  );

/** el árbol que cuelga de `root` (incluido), cada uno con su starttime. */
export function processTree(root: number): TrackedProc[] {
  const seen = new Map<number, TrackedProc>();
  const queue = [root];
  // recorrido en anchura: el árbol cambia mientras se lee y un bucle con cola es lo más claro.
  while (queue.length > 0) {
    const pid = queue.shift()!;
    const start = seen.has(pid) ? null : startTimeOf(pid);
    if (start === null) continue;
    seen.set(pid, { pid, start });
    queue.push(...childrenOf(pid));
  }
  return [...seen.values()];
}

/** ¿sigue vivo ese mismo proceso (mismo pid y mismo starttime)? */
export const stillAlive = (p: TrackedProc): boolean => startTimeOf(p.pid) === p.start;

/** un fichero de un proceso del árbol (environ, cmdline), o null si ya no está. */
export const procFile = (pid: number, file: 'environ' | 'cmdline'): string | null => readProc(path.join(PROC, String(pid), file));

/** los inodos de los sockets abiertos por un proceso. */
export const socketInodes = (pid: number): string[] =>
  listProc(path.join(PROC, String(pid), 'fd')).flatMap((fd) => {
    try {
      const m = SOCKET_RE.exec(fs.readlinkSync(path.join(PROC, String(pid), 'fd', fd)));
      return m ? [m[1]!] : [];
    } catch (err) {
      if (GONE.has((err as NodeJS.ErrnoException).code ?? '')) return [];
      throw err;
    }
  });

// los inodos que escuchan en una tabla de /proc/<pid>/net (la vista de su espacio de red).
function listeningIn(table: (typeof NET_TABLES)[number], text: string): string[] {
  const rows = text.split('\n').slice(1).filter((l) => l.trim() !== '').map((l) => l.trim().split(/\s+/));
  if (table === 'unix') return rows.filter((r) => (parseInt(r[3] ?? '0', HEX) & UNIX_ACCEPTCON) !== 0).map((r) => r[6] ?? '');
  // udp no tiene LISTEN: uno sin destino (sin connect) recibe de cualquiera, así que cuenta como listener.
  if (table.startsWith('udp')) return rows.filter((r) => UNCONNECTED_RE.test(r[2] ?? '')).map((r) => r[9] ?? '');
  return rows.filter((r) => r[3] === TCP_LISTEN).map((r) => r[9] ?? '');
}

/** los inodos de listeners que ve un proceso en su espacio de red (tcp, udp y unix). */
export const listeningInodes = (pid: number): Set<string> =>
  new Set(NET_TABLES.flatMap((t) => listeningIn(t, readProc(path.join(PROC, String(pid), 'net', t)) ?? '')).filter((i) => i !== '' && i !== '0'));

/** reabre un fd de un proceso por /proc: el código del error (ENXIO en un socket) o null si se pudo abrir. */
export function reopenFd(pid: number, fd: number): string | null {
  try {
    fs.closeSync(fs.openSync(path.join(PROC, String(pid), 'fd', String(fd)), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'unknown';
  }
}
