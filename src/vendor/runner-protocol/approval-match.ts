// reglas «siempre aquí» de una conversación con autonomía (t#527): la regla del cli de claude que se le ofrece a la
// persona al pedir un permiso y si una regla ya aprobada cubre una petición nueva. puro, sin db. vive en el protocolo
// (t#440 P2) porque la misma coincidencia la aplicará el puente de aprobaciones de otro backend en el daemon («siempre
// aquí» se casa solo en el puente con approvalCovers); el chequeo de secretos (maskSecrets) se queda en el server
// (services/agent-harness/permissions.ts).
// decisiones:
// - la regla es un id de --allowedTools del cli (`Edit`, `Bash(pnpm test)`, `Bash(pnpm test:*)`, `WebFetch(domain:x)`,
//   `mcp__s__t`): desde el siguiente segmento la aplica el propio cli con su matcher. en el segmento que corre (el
//   proceso ya arrancó con su allow) la plataforma responde sola a lo que cubre `approvalCovers`, que es más estrecho
//   que el del cli a propósito: un comando con operadores de shell nunca casa (el cli parte `a && b`; aquí se vuelve a
//   preguntar) y una entrada recortada tampoco (lo que no se ve puede no casar: permissions.ts no la mira).
// - la shell (revisión de seguridad; desde P2 el prefijo se niega por defecto): la regla es el comando EXACTO
//   (`Bash(<comando>)`), salvo que lleve un separador `--` y lo anterior empiece por un runner de tests conocido
//   (BASH_TEST_RUNNERS; entre su orden y su subcomando solo las opciones de su tabla, RUNNER_OPTIONS, o un
//   `--opción=valor`: `pnpm --filter api test`; nada si la orden ya es un lanzador: `npx vitest`, `node --test`):
//   entonces el prefijo hasta él con comodín (`Bash(<prefijo>:*)`), sin acabar en una opción (`-c`, `-e`…) y nunca si
//   otra de sus palabras (por su nombre base) es una shell, un envoltorio o un intérprete, también con versión (bash,
//   env, sudo, xargs, npx, dlx, corepack, python3.12, node22…), ni si lleva un lanzador por su subcomando (uv run, pnpm
//   exec, cargo run, docker run, kubectl exec, mise exec…) o empieza por una asignación de entorno (`NODE_OPTIONS=…
//   pnpm test`): su prefijo dejaría pasar cualquier cosa. un runner de tests corre el código del repo por definición:
//   su regla confía en el repo (lo de detrás aún elige ficheros o config que cargar). un comando con operadores,
//   comillas, variables, escapes o comodines del cli (`*`, que en una regla «exacta» el cli leería como comodín) no
//   ofrece regla: solo esa vez. approvalCovers vuelve a comprobar la forma de la regla (approvalOffered: una que no
//   saldría hoy de aquí, como un prefijo de antes de P2 que no es un runner, no cubre nada) y que lo que va tras el
//   prefijo no lleve comillas, variables ni escapes.
// - las escrituras (Edit, Write, MultiEdit) y el resto de tools: la tool entera. la web: su dominio.

/** largo de una regla «siempre aquí» (el de un id de tool que el daemon acepta). */
export const AGENT_PERMISSION_APPROVAL_MAX_CHARS = 200;

const BASH_TOOL = 'Bash';
const WEB_FETCH_TOOL = 'WebFetch';
// el separador de opciones: lo que va detrás no entra en el prefijo.
const OPTIONS_END = '--';
// los runners de tests (orden y subcomando, si lo lleva): el único prefijo con comodín que se ofrece. corren la suite
// del repo (su script `test`, sus ficheros de test), no un programa que elija lo que va detrás. sin `python -m pytest`
// ni `pnpm exec vitest`: un intérprete o un lanzador delante nunca da prefijo.
const BASH_TEST_RUNNERS = [
  'pnpm test', 'npm test', 'yarn test', 'npx vitest', 'npx jest', 'pytest', 'go test', 'cargo test', 'node --test',
] as const;
const RUNNERS: readonly (readonly string[])[] = BASH_TEST_RUNNERS.map((runner) => runner.split(' '));
// operadores que encadenan, redirigen o sustituyen: un comando con alguno no ofrece regla ni casa con una.
const SHELL_OPERATOR_RE = /[;&|<>`\n\r]|\$\(/;
// lo que no cabe en una regla exacta (comillas, variables, escapes) ni en un id de --allowedTools (paréntesis, comas).
const EXACT_UNSAFE_RE = /['"$\\(),*?[\]{}]/;
const RULE_UNSAFE_RE = /[(),\n\r]/;
const OPTION_RE = /^-/;
// shells, intérpretes y envoltorios: su prefijo ejecuta cualquier cosa que venga detrás.
const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'env', 'eval', 'exec', 'source', 'command', 'builtin',
  'sudo', 'su', 'doas', 'nohup', 'timeout', 'nice', 'time', 'watch', 'xargs', 'parallel', 'ssh',
  'node', 'deno', 'bun', 'python', 'python3', 'perl', 'ruby', 'php', 'lua', 'awk', 'gawk', 'osascript',
  'tsx', 'ts-node', 'npx', 'pnpx', 'bunx', 'uvx', 'pipx', 'dlx', 'exec',
  // R1b: corepack lanza el gestor de paquetes que se le nombre (`corepack pnpm dlx x`), pkgx el paquete que sea y
  // nix-shell lo que lleve su --run.
  'corepack', 'pkgx', 'nix-shell',
]);
// intérpretes por su nombre, con o sin versión (python3.12, node22, perl5.36).
const INTERPRETER_RE = /^(python|node|ruby|perl|php|pypy|lua)\d*(\.\d+)*$/;
// lanzadores por su subcomando: `<orden> <subcomando>` ejecuta lo que venga detrás. sin `pnpm run`/`npm run` (ni
// `mise run`): los scripts del repo son de fiar por diseño. npm create e innit son alias de npm init (npm 10, cmd-list).
// R1b: contenedores y pods (la imagen y el comando los elige lo de detrás; `docker compose exec` casa por `docker exec`)
// y los gestores de versiones o entornos que ejecutan un comando dentro (mise x es alias de mise exec).
const LAUNCHER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'uv run', 'uv tool', 'poetry run', 'pipenv run', 'pnpm exec', 'pnpm dlx', 'pnpm create', 'npm exec', 'npm x',
  'npm init', 'npm create', 'npm innit', 'yarn exec', 'yarn dlx', 'yarn create', 'yarn node', 'cargo run', 'go run',
  'bundle exec',
  'docker exec', 'docker run', 'docker-compose exec', 'docker-compose run', 'podman exec', 'podman run',
  'kubectl exec', 'kubectl run', 'kubectl debug', 'kubectl attach',
  'mise exec', 'mise x', 'asdf exec', 'volta run', 'fnm exec', 'nvm exec', 'nvm run', 'hatch run', 'pdm run',
  'rye run', 'conda run', 'pixi run', 'pixi exec', 'nix run', 'nix shell', 'nix develop',
]);
// una asignación de entorno delante de la orden: el entorno elige lo que se carga o ejecuta (NODE_OPTIONS, LD_PRELOAD,
// BASH_ENV, GIT_SSH_COMMAND…).
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// las opciones que un runner admite entre su orden y su subcomando (true: su valor va en la palabra siguiente), de su
// ayuda o sus docs: pnpm 11 (-s es --sequential), npm 10 (-w es --workspace, no --workspace-root como en pnpm) y
// yarn. cualquier otra, salvo un `--opción=valor`, no da prefijo: el cli real puede leer su siguiente palabra como
// valor y el subcomando como otro (`npm --userconfig test x zx` corre `npm x zx`).
const RUNNER_OPTIONS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  pnpm: {
    '--filter': true, '-F': true, '--dir': true, '-C': true,
    '--recursive': false, '-r': false, '--workspace-root': false, '-w': false, '--parallel': false,
    '--silent': false, '-s': false,
  },
  npm: {
    '--workspace': true, '-w': true, '--prefix': true, '-C': true,
    '--workspaces': false, '-ws': false, '--silent': false, '-s': false,
  },
  yarn: { '--cwd': true },
};
// una opción larga con su valor pegado (`--filter=api`).
const LONG_OPTION_VALUE_RE = /^--[^=]+=/;
// el nombre base de una palabra (`/usr/bin/env` → `env`).
const baseName = (token: string): string => token.slice(token.lastIndexOf('/') + 1);

/** ¿alguna palabra de este prefijo ejecuta lo que venga detrás? una shell, un envoltorio o un intérprete (por su nombre
 *  base, también con versión; salvo en los índices de `named`, las palabras de un runner), un lanzador por su
 *  subcomando con CUALQUIER palabra posterior que no sea una opción (`npm --foo x`, `npm --userconfig test x`) o una
 *  asignación de entorno delante de la orden (`FOO=1 git push`). */
export const bashPrefixLaunches = (tokens: readonly string[], named: readonly number[] = []): boolean =>
  tokens.some((token, i) => {
    const name = baseName(token);
    const runs = !named.includes(i) && (WRAPPER_COMMANDS.has(name) || INTERPRETER_RE.test(name) || (i === 0 && ENV_ASSIGNMENT_RE.test(token)));
    return runs || tokens.slice(i + 1).some((t) => !OPTION_RE.test(t) && LAUNCHER_SUBCOMMANDS.has(`${name} ${t}`));
  });

// el índice de la primera palabra que no es una opción de RUNNER_OPTIONS (ni su valor) ni un `--opción=valor`, o -1
// si antes hay una opción que no está en la tabla.
const subAt = (tokens: readonly string[], options: Readonly<Record<string, boolean>>, at: number): number => {
  const token = tokens[at];
  if (token === undefined || !OPTION_RE.test(token)) return at;
  if (LONG_OPTION_VALUE_RE.test(token)) return subAt(tokens, options, at + 1);
  return Object.hasOwn(options, token) ? subAt(tokens, options, at + (options[token] ? 2 : 1)) : -1;
};

// los índices de las palabras de un runner con el que empieza el prefijo (la orden, y su subcomando tras las opciones
// de su tabla), o null. un runner cuya orden ya es un lanzador (npx, node) lleva el subcomando pegado: sus opciones
// eligen qué se ejecuta (`npx --package x vitest`).
const runnerAt = (tokens: readonly string[], [command, sub]: readonly string[]): number[] | null => {
  if (tokens[0] !== command) return null;
  if (sub === undefined) return [0];
  const at = bashPrefixLaunches([command]) ? 1 : subAt(tokens, RUNNER_OPTIONS[command!] ?? {}, 1);
  return at > 0 && tokens[at] === sub ? [0, at] : null;
};

// ¿vale este prefijo para una regla con comodín? (ver cabecera)
function prefixAllowed(tokens: readonly string[]): boolean {
  const runner = RUNNERS.map((r) => runnerAt(tokens, r)).find((words) => words !== null);
  if (!runner || tokens.some((t) => t === '' || t === OPTIONS_END)) return false;
  const last = tokens.length - 1;
  return !bashPrefixLaunches(tokens, runner) && !(OPTION_RE.test(tokens[last]!) && !runner.includes(last));
}
// forma de las reglas con argumento que se generan aquí.
const BASH_PREFIX_RULE_RE = /^Bash\((.+):\*\)$/;
const BASH_EXACT_RULE_RE = /^Bash\((.+)\)$/;
const DOMAIN_RULE_RE = /^WebFetch\(domain:([^)]+)\)$/;
// id de una tool del cli (lo que va entero en el allow).
const TOOL_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

const commandOf = (input: Record<string, unknown>): string | null => (typeof input.command === 'string' ? input.command.trim() : null);

function hostOf(input: Record<string, unknown>): string | null {
  if (typeof input.url !== 'string') return null;
  try {
    return new URL(input.url).hostname || null;
  } catch {
    // una url que no se puede leer no ofrece regla: se aprueba solo esa vez.
    return null;
  }
}

// la regla de un comando de shell (ver cabecera): el prefijo hasta `--` con comodín, o el comando exacto.
function bashRule(command: string): string | null {
  if (command === '' || SHELL_OPERATOR_RE.test(command) || EXACT_UNSAFE_RE.test(command)) return null;
  const tokens = command.split(/\s+/);
  const cut = tokens.indexOf(OPTIONS_END);
  const prefix = cut < 0 ? [] : tokens.slice(0, cut);
  return prefixAllowed(prefix) ? `${BASH_TOOL}(${prefix.join(' ')}:*)` : `${BASH_TOOL}(${tokens.join(' ')})`;
}

function ruleFor(toolName: string, input: Record<string, unknown>, truncated: boolean): string | null {
  // recortada, lo que se ve puede no ser lo que corre.
  if (truncated) return null;
  if (toolName === BASH_TOOL) {
    const command = commandOf(input);
    return command === null ? null : bashRule(command);
  }
  if (toolName === WEB_FETCH_TOOL) {
    const host = hostOf(input);
    return host === null || RULE_UNSAFE_RE.test(host) ? null : `${WEB_FETCH_TOOL}(domain:${host})`;
  }
  return TOOL_ID_RE.test(toolName) ? toolName : null;
}

/** la regla «siempre aquí» que se ofrece para una petición (null = no se ofrece: solo «permitir» esta vez). */
export function suggestApproval(toolName: string, input: Record<string, unknown>, truncated: boolean): string | null {
  const rule = ruleFor(toolName, input, truncated);
  // una regla más larga que un id de tool que el daemon acepta no se ofrece.
  return rule !== null && rule.length <= AGENT_PERMISSION_APPROVAL_MAX_CHARS ? rule : null;
}

// ¿el cuerpo de una regla de shell tiene la forma que da bashRule? (sin operadores ni lo inseguro, espacios simples)
const bashBodyShaped = (body: string): boolean =>
  !SHELL_OPERATOR_RE.test(body) && !EXACT_UNSAFE_RE.test(body) && body.trim().split(/\s+/).join(' ') === body;

/** ¿saldría hoy esta regla de suggestApproval, por su forma? una guardada que no (un prefijo de antes de P2 que no es
 *  un runner de tests, `Bash` entero) no cubre nada, y quien pase las guardadas al allow del cli debería descartarla. */
export function approvalOffered(rule: string): boolean {
  if (rule.length > AGENT_PERMISSION_APPROVAL_MAX_CHARS) return false;
  const prefix = BASH_PREFIX_RULE_RE.exec(rule);
  if (prefix) return bashBodyShaped(prefix[1]!) && prefixAllowed(prefix[1]!.split(' '));
  const exact = BASH_EXACT_RULE_RE.exec(rule);
  if (exact) return bashBodyShaped(exact[1]!);
  const domain = DOMAIN_RULE_RE.exec(rule);
  if (domain) return !RULE_UNSAFE_RE.test(domain[1]!);
  return TOOL_ID_RE.test(rule) && rule !== BASH_TOOL && rule !== WEB_FETCH_TOOL;
}

/** ¿la regla aprobada cubre esta petición? (más estrecho que el matcher del cli: ver cabecera; la entrada, sin recortar). */
export function approvalCovers(rule: string, toolName: string, input: Record<string, unknown>): boolean {
  if (!approvalOffered(rule)) return false;
  if (rule === toolName) return true;
  const command = toolName === BASH_TOOL ? commandOf(input) : null;
  const simple = command !== null && !SHELL_OPERATOR_RE.test(command);
  const prefix = BASH_PREFIX_RULE_RE.exec(rule);
  if (prefix) {
    const body = prefix[1]!;
    const rest = simple && command.startsWith(`${body} `) ? command.slice(body.length + 1) : null;
    return simple && (command === body || (rest !== null && !EXACT_UNSAFE_RE.test(rest)));
  }
  const exact = BASH_EXACT_RULE_RE.exec(rule);
  if (exact) return simple && command === exact[1];
  const domain = DOMAIN_RULE_RE.exec(rule);
  return domain !== null && toolName === WEB_FETCH_TOOL && hostOf(input) === domain[1];
}
