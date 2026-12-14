// git en una edición de codex (t#440 P7c, G13 opción b): el sandbox de codex deja de solo lectura el `.git` de cada raíz
// escribible y el gitdir al que apunta un worktree enlazado, así que sin más un commit falla (`index.lock: Read-only file
// system`). el perfil abre lo justo para commit y rama desde un worktree enlazado: su dir de admin
// (<común>/worktrees/<wt>: HEAD, index, logs) y objects, refs y logs del dir común. hooks, config, info y packed-refs
// siguen en lectura (fuera de toda raíz escribible), y dentro del dir de admin quedan en lectura `commondir` y `gitdir`
// (reapuntarlos llevaría el git del daemon a un config ajeno) y `modules` (los repos de los submódulos del worktree, con
// su config y sus hooks).
// decisiones:
// - solo un worktree enlazado: en un checkout normal el `.git` es la raíz de todo (hooks y config dentro) y abrirlo no se
//   puede acotar; ahí codex edita sin commits.
// - un repo con `extensions.worktreeConfig` tampoco: git leería `config.worktree` del dir de admin, que es escribible.
// - leer es puro (git rev-parse y git config, sin config de usuario ni de sistema); crear `modules` y `logs` para poder
//   fijarlos en lectura/escritura es aparte (ensureCodexGitAdmin) y solo lo hace quien lanza de verdad.
// non-goals: un repo anidado que el agente registre como submódulo dentro del árbol de trabajo (git lo recorre en un
// status del padre): mismo alcance que una edición de claude, que escribe `.git` entero.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** el git de un worktree enlazado: su dir de admin y el dir común del repo. */
export interface CodexGitAdmin {
  gitDir: string;
  commonDir: string;
}

/** lo que el perfil abre del dir común. */
export const CODEX_GIT_COMMON_WRITABLE = ['objects', 'refs', 'logs'] as const;
/** lo que queda en lectura dentro del dir de admin. */
export const CODEX_GIT_ADMIN_READ_ONLY = ['commondir', 'gitdir', 'modules'] as const;
// lo que hay que crear para poder fijarlo en el perfil (bwrap no monta una ruta que no existe).
const ENSURED = { admin: ['modules'], common: ['logs'] } as const;
const GIT_TIMEOUT_MS = 10_000;
const NO_USER_CONFIG = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

// git en `dir` sin config de usuario ni de sistema; null si falla.
const gitOut = (dir: string, args: readonly string[]): string | null => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '', ...NO_USER_CONFIG } }).trim();
  } catch {
    return null;
  }
};

/** el git de `dir` si es un worktree enlazado que codex puede commitear (ver cabecera); null si no. */
export function codexGitAdmin(dir: string): CodexGitAdmin | null {
  const [gitDir, commonDir] = (gitOut(dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']) ?? '').split('\n');
  if (!gitDir || !commonDir || path.resolve(gitDir) === path.resolve(commonDir)) return null;
  // `--local` lee el config del dir común; `--includes` también lo que incluye.
  if (gitOut(dir, ['config', '--local', '--includes', '--type=bool', '--get', 'extensions.worktreeConfig']) === 'true') return null;
  return { gitDir: path.resolve(gitDir), commonDir: path.resolve(commonDir) };
}

/** los worktrees enlazados de esas raíces que codex puede commitear, sin repetir dir de admin. */
export const codexGitAdmins = (dirs: readonly string[]): CodexGitAdmin[] =>
  [...new Map(dirs.map(codexGitAdmin).filter((a): a is CodexGitAdmin => a !== null).map((a) => [a.gitDir, a])).values()];

/** crea lo que el perfil fija de un worktree enlazado y aún no existe (ver cabecera). */
export function ensureCodexGitAdmin(a: CodexGitAdmin): void {
  [...ENSURED.admin.map((d) => path.join(a.gitDir, d)), ...ENSURED.common.map((d) => path.join(a.commonDir, d))].forEach((d) => fs.mkdirSync(d, { recursive: true }));
}

/** las entradas del perfil de un worktree enlazado: [ruta, escritura?]. */
export const codexGitEntries = (a: CodexGitAdmin): [string, boolean][] => [
  [a.gitDir, true],
  ...CODEX_GIT_COMMON_WRITABLE.map((d): [string, boolean] => [path.join(a.commonDir, d), true]),
  ...CODEX_GIT_ADMIN_READ_ONLY.map((f): [string, boolean] => [path.join(a.gitDir, f), false]),
];
