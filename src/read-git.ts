// ramas en una conversación de lectura (t#738, runner-protocol read-git.ts, capability `read_git`): con el bloque `readGit`
// del claim, el segmento de lectura lleva unos settings (--settings, como el hook de end-turn.ts) con un hook PreToolUse
// sobre Bash: el propio runner por su entrada mínima (read-git-hook.ts), que lee lo que le pasa el cli por stdin.
// - un comando que no nombra git fetch/switch/checkout (en ninguno de sus trozos): sin opinión, decide la shell de lectura
//   del cli como siempre (dontAsk niega lo que no clasifica como lectura).
// - uno suelto, con las opciones que se conocen y con la shell en el worktree de la conversación: allow, reescrito con
//   `updatedInput` a `git -C <worktree> -c core.hooksPath=/dev/null …`: los hooks del repo apagados (una rama ajena trae
//   lo que quiera), sin fsmonitor ni submódulos, sin escribir symlinks al cambiar de rama (core.symlinks=false: la guarda
//   de la shell de lectura solo los revisa al empezar el segmento) ni bajar lfs, y un fetch sin transportes locales.
// - lo demás que los nombra (encadenado, con cd, `git -C`, `--git-dir`, `-c`, asignaciones `GIT_*=`, una opción que no se
//   conoce, rutas, forzar, fuera del worktree): deny con el motivo.
// verificado con el cli 2.1.334 (READ_GIT_CLI_MIN_VERSION): la entrada lleva `cwd` = el directorio actual de la shell (un
// `cd` anterior lo mueve), allow + updatedInput ejecuta el comando reescrito en dontAsk, un allow gana a una regla de deny
// concreta (`Bash(git switch:*)`) y con Bash negada entera la tool ni existe (el hook no corre). por eso el hook solo
// permite lo que reescribe él, y una shell retirada (read-shell-guard.ts) no lo deja pasar.
// decisiones:
// - lista de opciones permitidas, no de prohibidas: git acepta prefijos únicos de las largas (`--upload-p=…`) y opciones
//   cortas juntas; lo que no está escrito tal cual aquí se rechaza.
// - cambiar de rama nunca descarta trabajo del worktree: sin -f/--discard-changes/--merge, sin rutas (checkout lleva `--`
//   al final: lo de antes es una rama o un commit) y sin -B/-C (reescribiría una rama que ya existe, quizá de la persona).
// - fetch solo de un remoto por su nombre (nunca una url ni una ruta), sin refspecs con destino (`a:b` movería una rama
//   local) ni --upload-pack.
// - el directorio actual se mira con el realpath nativo de los dos lados; sin `cwd` en la entrada, deny (fail-closed).
// - el hook nunca falla: con una entrada que no entiende no escribe nada y el cli decide como siempre.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { READ_GIT_SUBCOMMANDS, type ReadGitSubcommand } from './vendor/runner-protocol/read-git.js';

const PRE_TOOL_USE = 'PreToolUse';
const BASH_TOOL = 'Bash';
const BASH_MATCHER = `^${BASH_TOOL}$`;
// la entrada mínima del hook, junto a este módulo en dist/.
const HOOK_ENTRY = fileURLToPath(new URL('./read-git-hook.js', import.meta.url));
const GIT = 'git';
const END_OF_OPTIONS = '--';
const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// lo que git siempre lleva al correr desde el hook (ver cabecera).
const BASE_CONFIG = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'submodule.recurse=false'];
const SWITCH_CONFIG = ['core.symlinks=false'];
const FETCH_CONFIG = ['protocol.file.allow=never', 'protocol.ext.allow=never', 'fetch.recurseSubmodules=false'];
// git-lfs no baja nada de la url que una rama ajena ponga en su .lfsconfig: deja los punteros.
const SWITCH_ENV = 'GIT_LFS_SKIP_SMUDGE=1';

// trocea un comando por sus separadores de shell (para ver si algún trozo nombra uno de los subcomandos).
const SHELL_SPLIT_RE = /&&|\|\||\$\(|[;&|\n\r()`{}]/;
// asignación de entorno al principio de un trozo.
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// lo que puede envolver a un comando al principio de un trozo.
const WRAPPERS: ReadonlySet<string> = new Set(['env', 'command', 'exec', 'nohup', 'time', 'nice', 'builtin', 'sudo', 'xargs']);
// opciones globales de git con su valor en la palabra siguiente.
const GLOBAL_VALUED: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
// una palabra del comando estricto: suelta (sin nada que la shell expanda), o entre comillas sin nada que expandir.
const TOKEN_RE = /\s*(?:'([^'\n\r]*)'|"([^"$`\\!\n\r]*)"|([A-Za-z0-9._/@:+=%^,~-]+))(?=\s|$)/y;
// una virgulilla que bash expande: al principio de la palabra o tras `=` o `:`.
const TILDE_RE = /(?:^|[=:])~/;
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COUNT_RE = /^[1-9][0-9]{0,5}$/;
// una palabra no es un argumento de rama si empieza por `-` (salvo `-` sola: la rama anterior) o lleva un control.
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const SWITCH_FLAGS = ['-q', '--quiet', '--progress', '--no-progress', '-t', '--track', '--track=direct', '--track=inherit', '--no-track', '-d', '--detach', '--guess', '--no-guess', '--no-recurse-submodules'];
const FLAGS: Readonly<Record<ReadGitSubcommand, ReadonlySet<string>>> = {
  switch: new Set(SWITCH_FLAGS),
  checkout: new Set(SWITCH_FLAGS),
  fetch: new Set(['--all', '-p', '--prune', '-t', '--tags', '--no-tags', '-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '--dry-run', '--unshallow', '--multiple', '--no-recurse-submodules']),
};
// las que crean una rama nueva, con su nombre (en la palabra siguiente o tras `=`).
const CREATE: Readonly<Record<ReadGitSubcommand, ReadonlySet<string>>> = {
  switch: new Set(['-c', '--create']),
  checkout: new Set(['-b']),
  fetch: new Set(),
};
// las de fetch con un número tras `=`.
const FETCH_COUNTED = ['--depth=', '--deepen='];

const ALLOWED_TEXT = `solo se permiten git ${READ_GIT_SUBCOMMANDS.join(', ')} sueltos en el worktree de esta conversación`;

/** lo que el hook decide de un comando: sin opinión, rechazarlo con su motivo o dejarlo pasar reescrito. */
export type ReadGitDecision = { kind: 'none' } | { kind: 'deny'; reason: string } | { kind: 'allow'; command: string };

const NONE: ReadGitDecision = { kind: 'none' };
const deny = (why: string): ReadGitDecision => ({ kind: 'deny', reason: `${why}: ${ALLOWED_TEXT} (git <subcomando> <opciones>, sin cd, -C, -c ni encadenar).` });
const isSubcommand = (w: string | undefined): w is ReadGitSubcommand => w !== undefined && (READ_GIT_SUBCOMMANDS as readonly string[]).includes(w);

// palabras de un trozo, sin comillas (solo para reconocer el comando, nunca para ejecutarlo).
const looseWords = (segment: string): string[] => segment.split(/\s+/).map((w) => w.replace(/['"\\]/g, '')).filter((w) => w !== '');

// el subcomando de git de un trozo (tras asignaciones, envoltorios y opciones globales), o null si el trozo no es git.
function gitSubcommandOf(segment: string): string | null {
  const words = looseWords(segment);
  let i = 0;
  while (i < words.length && (ASSIGNMENT_RE.test(words[i]!) || WRAPPERS.has(words[i]!) || (i > 0 && words[i]!.startsWith('-') && WRAPPERS.has(words[i - 1]!)))) i += 1;
  const head = words[i];
  if (head === undefined || (head !== GIT && !head.endsWith(`/${GIT}`))) return null;
  i += 1;
  while (i < words.length && words[i]!.startsWith('-')) i += GLOBAL_VALUED.has(words[i]!) ? 2 : 1;
  return words[i] ?? null;
}

/** ¿nombra algún trozo del comando git fetch/switch/checkout? (los demás comandos no son cosa del hook). */
export const namesReadGit = (command: string): boolean => command.split(SHELL_SPLIT_RE).some((s) => isSubcommand(gitSubcommandOf(s) ?? undefined));

// las palabras del comando estricto, o null si algo no es una palabra suelta o entre comillas sin expansiones.
function strictWords(command: string): string[] | null {
  const words: string[] = [];
  const text = command.trim();
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < text.length) {
    const m = TOKEN_RE.exec(text);
    if (m === null) return null;
    const bare = m[3];
    if (bare !== undefined && TILDE_RE.test(bare)) return null;
    words.push(m[1] ?? m[2] ?? bare ?? '');
  }
  return words;
}

const branchArg = (w: string): boolean => w === '-' || (w !== '' && !w.startsWith('-') && !CONTROL_RE.test(w));
const refArg = (w: string): boolean => branchArg(w) && w !== '-' && !w.startsWith('+') && !w.includes(':');

// las opciones y argumentos tras el subcomando: null si valen, o el motivo.
function argsProblem(sub: ReadGitSubcommand, args: readonly string[]): string | null {
  const positionals: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]!;
    if (w === END_OF_OPTIONS) return sub === 'checkout' ? 'checkout sin rutas: solo cambia de rama' : `${w} no se admite aquí`;
    const created = [...CREATE[sub]].find((o) => w === o || (o.startsWith('--') && w.startsWith(`${o}=`)));
    if (created !== undefined) {
      const name = w === created ? args[(i += 1)] : w.slice(created.length + 1);
      if (name === undefined || name === '-' || !branchArg(name)) return `${created} necesita el nombre de la rama nueva`;
      flags.add(created);
      continue;
    }
    if (FLAGS[sub].has(w) || (sub === 'fetch' && FETCH_COUNTED.some((o) => w.startsWith(o) && COUNT_RE.test(w.slice(o.length))))) {
      flags.add(w);
      continue;
    }
    if (w.startsWith('-') && w !== '-') return `la opción ${w} no se admite`;
    positionals.push(w);
  }
  if (sub !== 'fetch') {
    if (positionals.length > 1) return `${sub} admite como mucho una rama o un commit (sin rutas)`;
    return positionals.every(branchArg) ? null : 'argumento de rama inválido';
  }
  if (flags.has('--all')) return positionals.length === 0 ? null : 'fetch --all no lleva remotos';
  const [remote, ...refs] = positionals;
  if (flags.has('--multiple')) return positionals.every((p) => REMOTE_RE.test(p)) ? null : 'fetch --multiple solo lleva nombres de remotos';
  if (remote !== undefined && !REMOTE_RE.test(remote)) return 'fetch solo de un remoto por su nombre (ni urls ni rutas)';
  return refs.every(refArg) ? null : 'fetch solo de ramas o refs del remoto, sin destino (a:b) ni +';
}

// realpath nativo o null si no existe.
function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    // un directorio que ya no existe no está dentro de nada: el llamante lo rechaza.
    return null;
  }
}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** lo que el hook decide de `command` con la shell en `cwd` (null = el cli no lo dijo) en el worktree `worktree`. */
export function readGitDecision(command: string, cwd: string | null, worktree: string): ReadGitDecision {
  if (!namesReadGit(command)) return NONE;
  const words = strictWords(command);
  if (words === null || words[0] !== GIT || !isSubcommand(words[1])) return deny('comando compuesto o con opciones globales de git');
  const sub = words[1];
  const args = words.slice(2);
  const problem = argsProblem(sub, args);
  if (problem !== null) return deny(problem);
  const root = realOrNull(worktree);
  const here = cwd === null ? null : realOrNull(cwd);
  if (root === null || here === null || !inside(root, here)) return deny('la shell no está en el worktree de esta conversación');
  const config = [...BASE_CONFIG, ...(sub === 'fetch' ? FETCH_CONFIG : SWITCH_CONFIG)].flatMap((c) => ['-c', c]);
  const rewritten = [GIT, '-C', root, ...config, sub, ...args, ...(sub === 'checkout' ? [END_OF_OPTIONS] : [])].map(shellQuote).join(' ');
  return { kind: 'allow', command: sub === 'fetch' ? rewritten : `${SWITCH_ENV} ${rewritten}` };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** lo que el hook escribe para la entrada `input` (el json que el cli le pasa por stdin) en el worktree `worktree`; null = nada. */
export function readGitOutput(input: string, worktree: string): string | null {
  let ev: unknown;
  try {
    ev = JSON.parse(input);
  } catch {
    // no es una entrada del cli: sin opinión.
    return null;
  }
  if (!isRecord(ev) || ev.hook_event_name !== PRE_TOOL_USE || ev.tool_name !== BASH_TOOL || !isRecord(ev.tool_input)) return null;
  const command = ev.tool_input.command;
  if (typeof command !== 'string') return null;
  const decision = readGitDecision(command, typeof ev.cwd === 'string' ? ev.cwd : null, worktree);
  if (decision.kind === 'none') return null;
  const out =
    decision.kind === 'deny'
      ? { hookEventName: PRE_TOOL_USE, permissionDecision: 'deny', permissionDecisionReason: decision.reason }
      : { hookEventName: PRE_TOOL_USE, permissionDecision: 'allow', permissionDecisionReason: 'git en el worktree de la conversación (readGit)', updatedInput: { ...ev.tool_input, command: decision.command } };
  return JSON.stringify({ hookSpecificOutput: out });
}

/** los hooks del segmento para el worktree `worktree` (se suman a los de otros settings del segmento). */
export function readGitHooks(worktree: string): Record<string, object[]> {
  const command = [process.execPath, HOOK_ENTRY, worktree].map(shellQuote).join(' ');
  return { [PRE_TOOL_USE]: [{ matcher: BASH_MATCHER, hooks: [{ type: 'command', command }] }] };
}

/** el hook (read-git-hook.ts): lee su entrada por stdin y el worktree de su argv. nunca falla. */
export function readGitHookCommand(argv: readonly string[]): void {
  try {
    const worktree = argv[2];
    if (worktree === undefined) return;
    const out = readGitOutput(fs.readFileSync(0, 'utf8'), worktree);
    if (out !== null) process.stdout.write(out);
  } catch {
    // sin stdin legible no hay nada que decidir: el cli decide como siempre.
  }
}
