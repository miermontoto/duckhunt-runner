// worktrees git donde corre `claude`, bajo el espacio de su plataforma en el checkout (paths.ts::worktreesDir:
// <checkout>/.duckhunt/worktrees/ la legacy, <checkout>/.runner/worktrees/<id>/ el resto, t#495 M1):
// - run-<id>: runs de reglas (investigar). detached sobre la rama del run (local u origin) o HEAD,
//   sin fetch; el daemon lo borra en done y lo conserva en failed para autopsia.
// - conv-<id>: prompt runs (t#378), uno POR CONVERSACIÓN. detached sobre origin/<rama> tras un
//   `git fetch` (o la rama local si va por delante: commits sin empujar); si la rama no existe aún, sobre la rama por defecto del remoto (origin/HEAD) y el
//   agente la crea si el prompt lo pide. se CONSERVA entre segmentos (waiting/done/failed): lo que
//   edite el perfil edit sobrevive a una pregunta o a un seguimiento. lo recoge gc.ts.
// - un prompt run con isolation=checkout no tiene worktree: corre en el checkout tal cual y aquí solo
//   se describe (prepareCheckout) su rama, commit y cambios para la nota.
// el directorio del daemon (.duckhunt/, o .runner/ para otras plataformas) va a .git/info/exclude del
// checkout (local, nunca se commitea):
// en un repo que no lo ignora, sus worktrees salían como cambios sin commitear del usuario y un agente
// en el checkout los arrastraría con `git add -A`.
// toda rama que viene del server se valida (cordura del claim + `git check-ref-format --branch`, que
// es quien decide) y ningún argumento de git va sin `--end-of-options`: un nombre que empiece por
// '-' no es un flag. una rama que git no acepta NO falla el run: worktree sobre la base por defecto
// con un aviso (como hacía 0.3.1 con HEAD). un conv-<id> borrado a mano sin `git worktree remove`
// sigue registrado y el `worktree add` fallaría para siempre: se crea con `worktree add --force`, que
// reemplaza solo el registro de su path. nunca `git worktree prune`: borra todo registro cuyo directorio
// no exista EN ESTA máquina, y con el .git compartido entre máquinas (sincronizado) se llevaba los
// worktrees vivos de las otras.
// un worktree con contenido que git ya no reconoce (perdió su .git, o su registro en .git/worktrees por el
// prune de otra máquina o un borrado a mano) no para el run (t#784; antes: «revísalo y bórralo a mano»).
// `git worktree repair` lo re-enlaza si el registro sigue (sale con 1 aunque arregle: manda volver a
// mirar, no su código) y repair nunca toca registros sin directorio aquí; si no, se APARTA tal cual a
// <worktrees>/.orphaned/<nombre>-<fecha> (un rename, nada se borra) y se crea uno nuevo. el agente del
// run recibe en su prompt dónde quedó la copia (provider.ts) para traer lo sin commitear; el gc no recorre
// los apartados y la salud los cuenta como huérfanos hasta que alguien los borra.
// al server solo viaja una nota corta con la base git (`origin/main@a1b2c3d`): ni paths absolutos ni el
// nombre del directorio (conv-88 se leía en la ui como id del run, que es r#88).
// submódulos (t#617): el repo de un submódulo de un worktree vive bajo SU directorio de admin
// (.git/worktrees/<wt>/modules/) y se va con él. git se niega a borrar sin --force un worktree que los tiene
// (los da siempre por sucios, aunque estén limpios), así que su trabajo lo cuenta worktreeWork: lo sin commitear
// de cada submódulo poblado y los commits que solo guardan sus repos (los de una rama local, un tag local o el stash
// del submódulo, que el status del padre no ve, y los de uno de-inicializado, cuyo repo sigue ahí) cuentan como
// trabajo del worktree, y
// solo uno limpio por esa cuenta se borra forzado (removeCleanWorktree). sin submódulos, sin --force: git hace de red.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isValidBranchName } from '../../claim.js';
import { checkoutExcludePattern, worktreesDir } from '../../paths.js';
import { RUN_ORPHANED_WORKTREES_DIR } from '../../vendor/runner-protocol/index.js';

const execFileP = promisify(execFile);

export const CONVERSATION_WORKTREE_PREFIX = 'conv-';
export const RUN_WORKTREE_PREFIX = 'run-';
// git local (rev-parse, worktree add, status) y de red (fetch, que puede colgarse en un prompt de ssh).
const GIT_TIMEOUT_MS = 30_000;
const GIT_FETCH_TIMEOUT_MS = 60_000;
const SHORT_SHA_CHARS = 7;
const REMOTE = 'origin';
const REMOTE_PREFIX = `${REMOTE}/`;
// lo sin commitear de un repo: un submódulo solo si cambió su commit (lo de dentro se cuenta en el suyo) y sin depender
// de la config del usuario (showUntrackedFiles, el `ignore` de .gitmodules).
const WORK_STATUS = ['status', '--porcelain', '--ignore-submodules=dirty', '--untracked-files=normal'];
// commits alcanzables solo desde el HEAD detached de un worktree: al borrarlo se perderían (sus ramas locales son del
// checkout y sobreviven).
const WORKTREE_ONLY_COMMITS = ['rev-list', '--count', 'HEAD', '--not', '--branches', '--remotes', '--tags'];
// commits de un repo de submódulo que ningún remoto contiene, desde cualquiera de sus refs (HEAD, ramas, tags, stash):
// el repo entero se va con el worktree, sus tags y su stash también. un tag del remoto sobre un commit que ninguna rama
// remota contiene cuenta igual: sin red no se distingue de uno local y conservar es el lado seguro.
const SUBMODULE_ONLY_COMMITS = ['rev-list', '--count', '--all', '--not', '--remotes'];
// cada submódulo poblado (anidados también): su ruta desde la raíz del worktree, separada por NUL.
const POPULATED_SUBMODULES = ['submodule', 'foreach', '--quiet', '--recursive', 'printf "%s\\0" "$displaypath"'];
// el fichero que distingue un git dir de un directorio intermedio (el de un submódulo con barras en su nombre).
const GIT_DIR_MARKER = 'HEAD';
const MODULES_DIR = 'modules';

// donde se aparta lo que git ya no reconoce como worktree (ver cabecera): el del protocolo, que también lo dice la reparación.
export const ORPHANED_WORKTREES_DIR = RUN_ORPHANED_WORKTREES_DIR;

export interface PreparedWorktree {
  workdir: string;
  // nota para agent_run.workdir (sin paths absolutos).
  note: string;
  // avisos para el log y el feed (fetch fallido, rama que no existe…).
  warnings: string[];
  // la copia apartada del directorio anterior (path absoluto: solo para el prompt local del agente). ausente = no hubo.
  parked?: string;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd, env, timeout, encoding: 'utf-8' });
  return stdout.trim();
}

/** variante que devuelve null en vez de lanzar: para sondas cuyo fallo es una respuesta (la ref no existe). */
export const gitMaybe = (cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> =>
  git(cwd, args, env).then(
    (out) => out || null,
    () => null,
  );

/** sha del commit al que apunta una ref, o null si no existe. */
export function resolveCommit(repoPath: string, ref: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return gitMaybe(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], env);
}

// sha del HEAD del checkout. el null de resolveCommit no distingue "sin commits" de "no es un repo git"
// (un .git a medias tras mover el checkout se leía como HEAD vacío): se le pregunta a git por el repo
// y el error lleva su motivo, con el path del checkout fuera (viaja al server).
async function checkoutHead(repoPath: string, env: NodeJS.ProcessEnv): Promise<string> {
  const sha = await resolveCommit(repoPath, 'HEAD', env);
  if (sha) return sha;
  await git(repoPath, ['rev-parse', '--git-dir'], env).catch((err: Error & { stderr?: string }) => {
    const reason = (err.stderr?.trim().split('\n')[0] ?? err.message).replace(/^fatal: /, '').replaceAll(repoPath, '<checkout>');
    throw new Error(`el checkout no es un repositorio git usable (${reason}): revisa su path en la config del runner`);
  });
  throw new Error('el checkout no tiene ningún commit (HEAD vacío)');
}

/** cordura del claim + `git check-ref-format --branch` (que ya rechaza un nombre que empiece por '-'). */
export async function isUsableBranch(repoPath: string, branch: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!isValidBranchName(branch)) return false;
  return git(repoPath, ['check-ref-format', '--branch', branch], env).then(
    () => true,
    () => false,
  );
}

// ¿`ancestor` está en la historia de `descendant`? (merge-base --is-ancestor: código de salida, sin salida).
const isAncestor = (repoPath: string, ancestor: string, descendant: string, env: NodeJS.ProcessEnv): Promise<boolean> =>
  git(repoPath, ['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant], env).then(
    () => true,
    () => false,
  );

async function fetchRef(repoPath: string, ref: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return git(repoPath, ['fetch', '--quiet', REMOTE, '--end-of-options', ref], env, GIT_FETCH_TIMEOUT_MS).then(
    () => true,
    () => false,
  );
}

/** true si `dir` es la raíz de un worktree git registrado y usable. */
export async function isWorktreeRoot(dir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const top = await gitMaybe(dir, ['rev-parse', '--show-toplevel'], env);
  return top !== null && fs.realpathSync(top) === fs.realpathSync(dir);
}

// descripción corta del HEAD de un worktree existente: `feat/x@a1b2c3d` o `HEAD@a1b2c3d` (+ cambios).
async function describeHead(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const [branch, sha, status] = await Promise.all([
    gitMaybe(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env),
    gitMaybe(dir, ['rev-parse', '--short', 'HEAD'], env),
    gitMaybe(dir, ['status', '--porcelain'], env),
  ]);
  const changes = status ? status.split('\n').length : 0;
  return `${branch ?? 'HEAD'}@${sha ?? '?'}${changes > 0 ? ` (${changes} cambios sin commitear)` : ''}`;
}

/** marca el worktree como usado ahora (el gc mide la inactividad por el mtime del directorio). */
export function touchWorktree(dir: string): void {
  const now = new Date();
  try {
    fs.utimesSync(dir, now, now);
  } catch (err) {
    console.error(`[runner] no se pudo marcar el uso del worktree ${path.basename(dir)}: ${(err as Error).message}`);
  }
}

// lo que queda de un directorio previo: su nota si se reutiliza (null = hay que crearlo) y lo apartado si lo hubo.
interface Reuse {
  note: string | null;
  warnings: string[];
  parked?: string;
}
const FRESH: Reuse = { note: null, warnings: [] };

// aparta tal cual un directorio que git ya no reconoce: un rename junto a los worktrees (mismo sistema de ficheros).
// el error sale sin paths (viaja al server): solo su código.
function parkWorktree(dir: string, name: string): string {
  const to = path.join(path.dirname(dir), ORPHANED_WORKTREES_DIR, `${path.basename(dir)}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(dir, to);
  } catch (err) {
    throw new Error(`${name} existe pero git ya no lo reconoce como worktree y no se pudo apartar (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  return to;
}

// reutiliza el worktree si ya existe (segmento siguiente de la misma fila); uno que git no reconoce se re-enlaza o se
// aparta (ver cabecera). addDetached reemplaza el registro que dejó un directorio borrado o apartado.
async function reuseWorktree(repoPath: string, dir: string, env: NodeJS.ProcessEnv): Promise<Reuse> {
  if (!fs.existsSync(dir)) return FRESH;
  const reused = async (warnings: string[]): Promise<Reuse> => {
    touchWorktree(dir);
    return { note: await describeHead(dir, env), warnings };
  };
  if (await isWorktreeRoot(dir, env)) return reused([]);
  const name = path.relative(repoPath, dir);
  // vacío: nada que salvar, se recrea.
  if (fs.readdirSync(dir).length === 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    return FRESH;
  }
  await gitMaybe(repoPath, ['worktree', 'repair', '--end-of-options', dir], env);
  if (await isWorktreeRoot(dir, env)) return reused([`${name}: git había perdido el enlace con este worktree; re-enlazado con git worktree repair`]);
  const parked = parkWorktree(dir, name);
  return {
    note: null,
    warnings: [`${name} existía pero git ya no lo reconocía como worktree: apartado tal cual en ${path.relative(repoPath, parked)} y creado de nuevo`],
    parked,
  };
}

// añade el directorio del daemon de la plataforma a info/exclude del checkout si falta. sin git (checkout
// raro) no hace nada.
async function excludeDaemonDir(repoPath: string, env: NodeJS.ProcessEnv, platform: string): Promise<void> {
  const common = await gitMaybe(repoPath, ['rev-parse', '--git-common-dir'], env);
  if (common === null) return;
  const file = path.join(path.resolve(repoPath, common), 'info', 'exclude');
  const pattern = checkoutExcludePattern(platform);
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  if (current.split('\n').includes(pattern)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

// --force: solo reemplaza el registro de ESTE path si su directorio falta ("missing but already registered");
// un directorio con contenido lo sigue rechazando git, y con --detach no hay rama que pisar.
async function addDetached(repoPath: string, dir: string, sha: string, env: NodeJS.ProcessEnv, platform: string): Promise<void> {
  await excludeDaemonDir(repoPath, env, platform);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repoPath, ['worktree', 'add', '--quiet', '--force', '--detach', '--end-of-options', dir, sha], env);
}

interface Base {
  sha: string;
  label: string;
  warnings: string[];
}

// base por defecto: la rama a la que apunta origin/HEAD (fetch de esa rama antes) o el HEAD del checkout.
async function defaultBase(repoPath: string, env: NodeJS.ProcessEnv): Promise<Base> {
  const remoteHead = await gitMaybe(repoPath, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${REMOTE}/HEAD`], env);
  if (remoteHead?.startsWith(REMOTE_PREFIX)) {
    const fetched = await fetchRef(repoPath, remoteHead.slice(REMOTE_PREFIX.length), env);
    const sha = await resolveCommit(repoPath, `refs/remotes/${remoteHead}`, env);
    if (sha) return { sha, label: remoteHead, warnings: fetched ? [] : [`git fetch de ${remoteHead} falló: base con la copia local`] };
  }
  const sha = await checkoutHead(repoPath, env);
  return { sha, label: 'HEAD', warnings: [`sin ${REMOTE}/HEAD: worktree sobre el HEAD del checkout`] };
}

/**
 * worktree de una conversación (prompt run): reutiliza conv-<id> si ya existe; si no, lo crea
 * detached sobre origin/<rama> (fetch antes), la rama local si va por delante de origin o no está en él, o la base por
 * defecto si la rama es nueva.
 */
export async function prepareConversationWorktree(
  repoPath: string,
  runId: string,
  branch: string | null,
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<PreparedWorktree> {
  const name = `${CONVERSATION_WORKTREE_PREFIX}${runId}`;
  const dir = path.join(worktreesDir(repoPath, platform), name);
  const reuse = await reuseWorktree(repoPath, dir, env);
  if (reuse.note !== null) return { workdir: dir, note: reuse.note, warnings: reuse.warnings };

  const usable = branch !== null && (await isUsableBranch(repoPath, branch, env));
  const rejected = branch !== null && !usable ? [`rama ${JSON.stringify(branch)} no válida para git: worktree sobre la rama por defecto`] : [];
  const base = await (async (): Promise<Base & { newBranch: string | null }> => {
    if (branch === null || !usable) return { ...(await defaultBase(repoPath, env)), newBranch: null };
    const fetched = await fetchRef(repoPath, branch, env);
    const remote = await resolveCommit(repoPath, `refs/remotes/${REMOTE}/${branch}`, env);
    const local = await resolveCommit(repoPath, `refs/heads/${branch}`, env);
    // la rama local por delante de origin (commits sin empujar de otra conversación o de la persona en esa rama): base la
    // local, o el worktree nacería sin ellos (t#738: el agente de edición que lanza otro sobre su misma rama).
    if (remote && local && local !== remote && (await isAncestor(repoPath, remote, local, env))) {
      return { sha: local, label: branch, warnings: [`${branch} local va por delante de ${REMOTE_PREFIX}${branch}: worktree sobre la rama local`], newBranch: null };
    }
    if (remote) {
      return { sha: remote, label: `${REMOTE_PREFIX}${branch}`, warnings: fetched ? [] : [`git fetch de ${branch} falló: base con la copia local de ${REMOTE_PREFIX}${branch}`], newBranch: null };
    }
    if (local) return { sha: local, label: branch, warnings: [`${branch} no existe en ${REMOTE}: worktree sobre la rama local`], newBranch: null };
    return { ...(await defaultBase(repoPath, env)), newBranch: branch };
  })();
  await addDetached(repoPath, dir, base.sha, env, platform);
  const at = `${base.label}@${base.sha.slice(0, SHORT_SHA_CHARS)}`;
  return {
    workdir: dir,
    note: base.newBranch ? `${base.newBranch} (rama nueva) sobre ${at}` : at,
    warnings: [...reuse.warnings, ...rejected, ...base.warnings],
    ...(reuse.parked ? { parked: reuse.parked } : {}),
  };
}

/**
 * cwd de un prompt run en el checkout tal cual: sin worktree ni fetch. esconde el directorio del daemon
 * y describe la nota `checkout · <rama>@<sha> (n cambios sin commitear)`.
 */
export async function prepareCheckout(repoPath: string, env: NodeJS.ProcessEnv, platform: string): Promise<PreparedWorktree> {
  await excludeDaemonDir(repoPath, env, platform);
  return { workdir: repoPath, note: `checkout · ${await describeHead(repoPath, env)}`, warnings: [] };
}

/** worktree efímero de un run de reglas: detached sobre la rama (local u origin) o HEAD, sin fetch. */
export async function prepareRunWorktree(
  repoPath: string,
  runId: string,
  branch: string | null,
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<PreparedWorktree> {
  const name = `${RUN_WORKTREE_PREFIX}${runId}`;
  const dir = path.join(worktreesDir(repoPath, platform), name);
  // el mismo run re-encolado (respuesta a su pregunta) tras un segmento fallido: su worktree sigue ahí.
  const reuse = await reuseWorktree(repoPath, dir, env);
  if (reuse.note !== null) return { workdir: dir, note: reuse.note, warnings: reuse.warnings };
  const usable = branch !== null && (await isUsableBranch(repoPath, branch, env));
  const candidates = usable ? [`refs/heads/${branch}`, `refs/remotes/${REMOTE}/${branch}`] : [];
  // i/o secuencial con early-exit: la primera ref que exista gana.
  const found = await candidates.reduce<Promise<string | null>>(async (acc, ref) => (await acc) ?? resolveCommit(repoPath, ref, env), Promise.resolve(null));
  const sha = found ?? (await checkoutHead(repoPath, env));
  await addDetached(repoPath, dir, sha, env, platform);
  const warnings = [...reuse.warnings, ...(branch !== null && !found ? [`branch ${branch} no existe localmente: worktree sobre HEAD`] : [])];
  return { workdir: dir, note: `${found ? branch : 'HEAD'}@${sha.slice(0, SHORT_SHA_CHARS)}`, warnings, ...(reuse.parked ? { parked: reuse.parked } : {}) };
}

/** borra un worktree de run de reglas (forzado: son de solo lectura). nunca lanza. */
export async function removeRunWorktree(repoPath: string, dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await git(repoPath, ['worktree', 'remove', '--force', '--end-of-options', dir], env).catch((err: Error) => {
    console.error(`[runner] limpieza del worktree ${path.basename(dir)} falló: ${err.message}`);
  });
}

/** lo que un worktree guarda y se perdería al borrarlo: ficheros sin commitear y commits que ninguna rama, remoto ni
 *  tag contiene; los de sus submódulos incluidos, donde solo salva un remoto (ver cabecera). */
export interface WorktreeWork {
  dirtyFiles: number;
  unpushedCommits: number;
  // repos de submódulo que guarda el worktree (poblados, o de-inicializados con su repo aún bajo modules/): con alguno,
  // git no lo borra sin --force. ausente = ninguno. no viaja en worktree_report.
  submodules?: number;
}

const lineCount = (out: string): number => (out ? out.split('\n').length : 0);
const countOf = (out: string): number => Number.parseInt(out, 10) || 0;
const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);

// git dirs de submódulo bajo `modules` y, anidados, bajo el modules/ de cada uno: ahí sigue también el repo de un
// submódulo de-inicializado, con sus commits, aunque el foreach ya no lo visite.
function moduleGitDirs(modules: string): string[] {
  if (!fs.existsSync(modules)) return [];
  return fs
    .readdirSync(modules, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => {
      const dir = path.join(modules, e.name);
      return fs.existsSync(path.join(dir, GIT_DIR_MARKER)) ? [dir, ...moduleGitDirs(path.join(dir, MODULES_DIR))] : moduleGitDirs(dir);
    });
}

// lo que guardan los submódulos de un worktree: lo sin commitear y los commits propios de cada poblado, más los commits
// de los repos de submódulo que el foreach no visita (de-inicializados). un git que falla lanza: el gc lo conserva.
async function submoduleWork(dir: string, env: NodeJS.ProcessEnv): Promise<Required<WorktreeWork>> {
  const populated = (await git(dir, POPULATED_SUBMODULES, env)).split('\0').filter((p) => p !== '');
  const visited = await Promise.all(
    populated.map(async (p) => {
      const sub = path.join(dir, p);
      const [status, commits, gitDir] = await Promise.all([git(sub, WORK_STATUS, env), git(sub, SUBMODULE_ONLY_COMMITS, env), git(sub, ['rev-parse', '--absolute-git-dir'], env)]);
      return { dirtyFiles: lineCount(status), commits: countOf(commits), gitDir: fs.realpathSync(gitDir) };
    }),
  );
  const seen = new Set(visited.map((v) => v.gitDir));
  const modules = path.resolve(dir, await git(dir, ['rev-parse', '--git-path', MODULES_DIR], env));
  const parked = moduleGitDirs(modules).filter((d) => !seen.has(fs.realpathSync(d)));
  const parkedCommits = await Promise.all(parked.map(async (gitDir) => countOf(await git(dir, [`--git-dir=${gitDir}`, ...SUBMODULE_ONLY_COMMITS], env))));
  return {
    dirtyFiles: sum(visited.map((v) => v.dirtyFiles)),
    unpushedCommits: sum(visited.map((v) => v.commits)) + sum(parkedCommits),
    submodules: visited.length + parked.length,
  };
}

/** recuentos del trabajo que guarda un worktree, sus submódulos incluidos (los anuncia worktree_report: nunca paths). */
export async function worktreeWork(dir: string, env: NodeJS.ProcessEnv): Promise<WorktreeWork> {
  const [status, orphans, subs] = await Promise.all([git(dir, WORK_STATUS, env), git(dir, WORKTREE_ONLY_COMMITS, env), submoduleWork(dir, env)]);
  return {
    dirtyFiles: lineCount(status) + subs.dirtyFiles,
    unpushedCommits: countOf(orphans) + subs.unpushedCommits,
    ...(subs.submodules > 0 ? { submodules: subs.submodules } : {}),
  };
}

/** motivo para NO borrar un worktree (cambios sin commitear o commits que ninguna rama/remoto guarda), o null. */
export function describeWork(work: WorktreeWork): string | null {
  if (work.dirtyFiles > 0) return `${work.dirtyFiles} cambios sin commitear`;
  return work.unpushedCommits > 0 ? 'commits que ninguna rama ni remoto contiene' : null;
}

/** motivo para NO borrar un worktree, o null (worktreeWork + describeWork). */
export async function unsavedWork(dir: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return describeWork(await worktreeWork(dir, env));
}

/**
 * borra un worktree de conversación LIMPIO. sin --force (git se niega si aparece algo sucio) salvo con el `work` de
 * worktreeWork limpio y con submódulos: git los da siempre por sucios y ahí la cuenta del daemon hace de red.
 */
export async function removeCleanWorktree(repoPath: string, dir: string, env: NodeJS.ProcessEnv, work?: WorktreeWork): Promise<void> {
  const force = work !== undefined && (work.submodules ?? 0) > 0 && describeWork(work) === null;
  await git(repoPath, ['worktree', 'remove', ...(force ? ['--force'] : []), '--end-of-options', dir], env);
}
