// rutas reales de las credenciales de ESTA máquina que todo kit de lectura niega a Read (0.11.0,
// capability secret_paths, t#465 P12). el server ya manda AGENT_SECRET_READ_DENY, una lista genérica y
// relativa a ~ (~/.aws/**, ~/.duckhunt-runner.json, ~/.claude/.credentials.json…) porque nunca ve paths
// del usuario; lo que esa lista no puede saber lo añade aquí el daemon, sin mandarlo a ningún sitio:
// - su config de verdad (DUCKHUNT_RUNNER_CONFIG si la desvía) y su estado (DUCKHUNT_RUNNER_HOME): logs
//   de los runs, lock, server-state y los mcp-config (ya negados por run-mcp-config.ts). el scratch NO: es
//   el cwd de los runs sin repo (negarlo dejaría a uno de lectura sin poder leer su propio directorio) y la
//   shell de lectura no sale de su cwd, así que el resto del estado solo lo alcanzaría la tool Read.
// - el estado de cada plataforma no legacy (t#495, <runnerHome>/platforms/<id>/): sus logs, run-config y
//   server-state, nunca su scratch (el cwd de sus runs sin repo, por la misma razón que el de arriba).
// - $CLAUDE_CONFIG_DIR/.credentials.json y AWS_SHARED_CREDENTIALS_FILE / AWS_CONFIG_FILE si están.
// - el realpath de cada una y de las de la lista genérica cuando difiere (dotfiles: ~/.aws enlazado a otro
//   sitio deja ~/.aws/** sin efecto sobre la ruta real).
// una ruta que no cabe en una regla de claude (comas, paréntesis, comodines) se salta y se avisa al
// arrancar: es defensa en profundidad sobre la lista del server, no la única barrera.
// verificado con el cli 2.1.296 (sondas de t#465 P6, el mismo cli que el de esta versión): Read, Grep y
// Glob honran estos deny, también en búsquedas recursivas y a través de symlinks; la shell de solo lectura
// no aprueba nada fuera de su cwd (vetado o no) y dentro honra una ruta nombrada, pero no una lectura
// recursiva (`grep -r`), que read-shell-guard.ts cierra quitando la shell si un symlink sale del cwd.
// el scratch de las OTRAS plataformas (t#495, M6.3, otherScratchDeny): no va en secretPathsDeny porque es de
// cada run (el propio es su cwd) y se calcula en cada segmento, como el run-config de todas. lo mismo lo privado
// de las otras (otherPlatformsDeny: su estado y su auditoría): calculado al arrancar, una plataforma añadida en
// caliente no lo tendría; por segmento y AÑADIDO detrás, el deny de la legacy no cambia ni de orden.
// la auditoría (audit/, t#495 M6.6) no va en RUNNER_HOME_PRIVATE: cambiaría el deny de toda instalación aunque no
// exista; en cuanto existe, la lista de lo presente en runnerHome la niega entera desde el siguiente arranque.
// el vault de sesiones de navegador (t#495, M7: cookies y tokens vivos), con su realpath, solo si existe o hay alguna
// sesión configurada: sin navegador el deny es el de siempre. el de por defecto vive en runnerHome (ya lo cubre la
// lista de lo presente); uno en otra ruta (providers.browser.vaultDir) va aparte, detrás de todo lo demás.
// los adjuntos de las conversaciones (t#680, attachments/<runId>/ de cada plataforma) tampoco van en secretPathsDeny: cada
// run lee los suyos, y un deny de la carpeta entera ganaría a cualquier permiso. van por segmento (attachmentsDeny): las
// carpetas de los demás runs de su plataforma presentes al lanzarlo y la raíz entera de las demás plataformas (exista o
// no). riesgo aceptado: una conversación de la MISMA plataforma que baje sus adjuntos mientras corre el segmento de otra
// no entra en el deny de esa hasta su siguiente segmento (un deny de la raíz ganaría a la carpeta propia: deny manda).
// un backend que niega por ruta a nivel de SO (codex, t#440 P7c: rutas a `none` en su perfil de permisos) no habla en
// reglas Read: osReadDenyPaths le da las MISMAS fuentes como rutas absolutas (con su realpath), la lista genérica del
// server (HOME_SECRETS + AGENT_CLI_CREDENTIAL_PATHS) resuelta contra el home, cada patrón recortado a su prefijo literal
// (más ancho: `.claude/projects/**/*.jsonl` niega `.claude/projects` entero, ahí no hay memoria nativa que leer), más
// <runnerHome>/backends entero (los homes de agente de toda conversación). fuera: el /tmp de los daemons < 0.10.2
// (un patrón que solo abarcaría todo /tmp; el arranque ya los barre).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configPath, loadConfigV2, runnerHome } from './config.js';
import { readDenyRule } from './run-mcp-config.js';
import { vaultDirOf } from './resources/browser/config.js';
import { RESOURCE_TYPE } from './resources/types.js';
import { AGENT_CLI_CREDENTIAL_PATHS } from './vendor/runner-protocol/index.js';
import {
  attachmentsRoot,
  auditPath,
  BACKENDS_DIR_NAME,
  LEGACY_PLATFORM_ID,
  PLATFORM_ATTACHMENTS_SUBDIR,
  PLATFORM_ID_RE,
  PLATFORM_PRIVATE_ENTRIES,
  PLATFORM_SCRATCH_SUBDIR,
  PLATFORMS_DIR_NAME,
  platformHome,
  scratchPath,
} from './paths.js';

// lo que el daemon escribe en su estado aunque aún no exista al arrancar (logs con --verbose, el lock y
// lo último que dijo el server): directorios con `/` final.
const RUNNER_HOME_PRIVATE = ['logs/', 'daemon.lock', 'server-state.json'];
// la lista genérica del server (AGENT_SECRET_READ_DENY), relativa a ~: aquí solo cuenta su realpath. las de otros clis
// de agente (t#651) se dan por su dir raíz: un almacén enlazado a otro sitio dejaría la regla ~/<p> del server sin
// efecto sobre la ruta real. NO va .claude/projects (su realpath negaría también los .md de memoria nativa, legibles):
// ahí basta la regla .jsonl del server.
const HOME_SECRETS = [
  '.aws/',
  '.ssh/',
  '.duckhunt-runner.json',
  '.claude/.credentials.json',
  '.config/gh/',
  '.netrc',
  '.git-credentials',
  '.docker/config.json',
  // credenciales y sesiones de otros clis de agente (t#651), por dir raíz.
  '.codex/',
  '.config/opencode/',
  '.local/share/opencode/',
  '.config/amp/',
  '.local/share/amp/',
  '.gemini/',
  '.copilot/',
  '.config/goose/',
  '.local/share/goose/',
  '.cursor/',
];
const CLAUDE_CREDENTIALS = '.credentials.json';

/** las reglas que se añaden al deny de lectura y las rutas que no cupieron en una regla (para avisar). */
export interface SecretPathsDeny {
  rules: string[];
  skipped: string[];
}

interface Candidate {
  path: string;
  dir: boolean;
}

const entry = (base: string, rel: string): Candidate => ({ path: path.join(base, rel.replace(/\/$/, '')), dir: rel.endsWith('/') });

// la ruta tal cual y su realpath si existe y difiere (un symlink, o uno de sus padres).
function withRealpath(c: Candidate): Candidate[] {
  try {
    const real = fs.realpathSync.native(c.path);
    return real === c.path ? [c] : [c, { path: real, dir: c.dir }];
  } catch (err) {
    // no existe (aún): queda la ruta lógica. cualquier otro fallo, también, sin tumbar el arranque.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[runner] secret_paths: ${c.path}: ${(err as Error).message}`);
    return [c];
  }
}

// entradas de `dir` (directorios con `/` final), vacío si no existe.
function listed(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return [];
  }
}

// lo que hay en `dir` salvo `skip`, más lo que se escribirá aunque aún no exista (`always`).
function privateEntries(dir: string, always: readonly string[], skip: readonly string[]): Candidate[] {
  const present = listed(dir)
    .filter((d) => !skip.includes(d.name))
    .map((d) => `${d.name}${d.isDirectory() ? '/' : ''}`);
  return Array.from(new Set([...present, ...always])).map((rel) => entry(dir, rel));
}

// lo de una plataforma que no es privado: su scratch (el cwd de sus runs sin repo) y sus adjuntos (los de cada run, por
// segmento: attachmentsDeny).
const PLATFORM_SHARED = [PLATFORM_SCRATCH_SUBDIR, PLATFORM_ATTACHMENTS_SUBDIR];

// lo que hay en el estado del daemon, salvo el scratch y los adjuntos, más lo que escribirá. platforms/ no se niega
// entero: dentro está el scratch de cada plataforma, que es el cwd de sus runs; se niega lo privado de cada una.
function runnerHomeEntries(home: string): Candidate[] {
  const platforms = path.join(home, PLATFORMS_DIR_NAME);
  return [
    ...privateEntries(home, RUNNER_HOME_PRIVATE, [...PLATFORM_SHARED, PLATFORMS_DIR_NAME]),
    ...listed(platforms)
      .filter((d) => d.isDirectory())
      .flatMap((d) => privateEntries(path.join(platforms, d.name), PLATFORM_PRIVATE_ENTRIES, PLATFORM_SHARED)),
  ];
}

// el vault de sesiones de navegador si existe o hay sesiones configuradas (ver cabecera); nada si la config no se lee.
function browserVaultCandidates(): Candidate[] {
  let cfg: ReturnType<typeof loadConfigV2>;
  try {
    cfg = loadConfigV2();
  } catch {
    return [];
  }
  const vault = path.resolve(vaultDirOf(cfg?.providers));
  const configured = Object.keys(cfg?.resources[RESOURCE_TYPE.browser] ?? {}).length > 0;
  return configured || fs.existsSync(vault) ? withRealpath({ path: vault, dir: true }) : [];
}

/** deny de Read del vault de sesiones de navegador (ver cabecera): vacío sin navegador. lo usa secretPathsDeny (kits
 *  de lectura) y servirá al deny por run de todo kit. */
export function browserVaultDeny(): string[] {
  return Array.from(new Set(browserVaultCandidates().map((c) => readDenyRule(c.path, c.dir)).filter((r): r is string => r !== null)));
}

// lo que el env del daemon dice de dónde viven las credenciales.
const envCandidates = (env: NodeJS.ProcessEnv): Candidate[] =>
  [
    env.CLAUDE_CONFIG_DIR ? entry(env.CLAUDE_CONFIG_DIR, CLAUDE_CREDENTIALS) : null,
    env.AWS_SHARED_CREDENTIALS_FILE ? { path: env.AWS_SHARED_CREDENTIALS_FILE, dir: false } : null,
    env.AWS_CONFIG_FILE ? { path: env.AWS_CONFIG_FILE, dir: false } : null,
    // homes reubicados por env de otros clis de agente (t#651): su dir raíz, solo si el env var está (si no, la lista
    // genérica ya cubre el ~/<p> por defecto). se niega también su realpath si difiere, como el resto.
    env.CODEX_HOME ? { path: env.CODEX_HOME, dir: true } : null,
    env.XDG_DATA_HOME ? { path: path.join(env.XDG_DATA_HOME, 'opencode'), dir: true } : null,
    env.OPENCODE_CONFIG_DIR ? { path: env.OPENCODE_CONFIG_DIR, dir: true } : null,
    env.GEMINI_CLI_HOME ? { path: env.GEMINI_CLI_HOME, dir: true } : null,
    env.COPILOT_HOME ? { path: env.COPILOT_HOME, dir: true } : null,
  ].filter((c): c is Candidate => c !== null);

/** deny de Read de las rutas reales de las credenciales de esta máquina (ver cabecera), con `env` el del daemon. */
export function secretPathsDeny(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): SecretPathsDeny {
  const own = [{ path: configPath(), dir: false }, ...runnerHomeEntries(runnerHome()), ...envCandidates(env)]
    .map((c) => ({ ...c, path: path.resolve(c.path) }))
    .flatMap(withRealpath);
  // de la lista genérica solo el realpath distinto: la ruta lógica ya la niega el server.
  const generic = HOME_SECRETS.map((rel) => entry(home, rel)).flatMap((c) => withRealpath(c).slice(1));
  const candidates = [...own, ...generic, ...browserVaultCandidates()];
  const rules = candidates.map((c) => readDenyRule(c.path, c.dir));
  return {
    rules: Array.from(new Set(rules.filter((r): r is string => r !== null))),
    skipped: candidates.filter((_, i) => rules[i] === null).map((c) => c.path),
  };
}

// las plataformas que no son `own`: las de la config (`configured`), las que tienen estado en disco y la legacy.
function otherPlatforms(own: string, configured: readonly string[]): string[] {
  const onDisk = listed(path.join(runnerHome(), PLATFORMS_DIR_NAME))
    .filter((d) => d.isDirectory() && PLATFORM_ID_RE.test(d.name))
    .map((d) => d.name);
  return Array.from(new Set([LEGACY_PLATFORM_ID, ...configured, ...onDisk])).filter((id) => id !== own);
}

// reglas de Read de unas rutas (con su realpath si difiere), sin repetir y sin las que no caben en una regla.
const denyRules = (candidates: readonly Candidate[]): string[] =>
  Array.from(
    new Set(
      candidates
        .map((c) => ({ ...c, path: path.resolve(c.path) }))
        .flatMap(withRealpath)
        .map((c) => readDenyRule(c.path, c.dir))
        .filter((r): r is string => r !== null),
    ),
  );

/** deny de Read del scratch de las plataformas que no son `own` (el cwd de sus runs sin repo y la auto-memory de su
 *  cli): las de la config (`configured`) y las que tienen estado en disco, con su realpath si difiere. vacío con
 *  una sola plataforma. */
export function otherScratchDeny(own: string, configured: readonly string[]): string[] {
  return denyRules(otherPlatforms(own, configured).map((id) => ({ path: scratchPath(id), dir: true })));
}

/** deny de Read de lo privado de las plataformas que no son `own` (t#495, M6): su estado (logs, run-config,
 *  server-state; el de la legacy, en la raíz de runnerHome) y su auditoría (audit/<id>/). por segmento: una
 *  plataforma añadida en caliente queda cubierta en el siguiente, y a todo kit (secretPathsDeny solo va a los de
 *  lectura). con una sola plataforma, vacío: el deny de la legacy es el de siempre. */
export function otherPlatformsDeny(own: string, configured: readonly string[]): string[] {
  return denyRules(
    otherPlatforms(own, configured).flatMap((id) => [...PLATFORM_PRIVATE_ENTRIES.map((rel) => entry(platformHome(id), rel)), { path: auditPath(id), dir: true }]),
  );
}

/** deny de Read de los adjuntos ajenos a la conversación `runId` de `own` (t#680, ver cabecera): las carpetas de los
 *  demás runs de `own` presentes ahora y la raíz de adjuntos de cada otra plataforma. por segmento y a todo kit. con una
 *  sola plataforma y sin carpetas ajenas en disco, vacío: el deny de siempre. `runId` null niega todas las de `own`. */
export function attachmentsDeny(own: string, runId: string | null, configured: readonly string[]): string[] {
  const root = attachmentsRoot(own);
  const siblings = listed(root)
    .filter((d) => d.name !== runId)
    .map((d) => ({ path: path.join(root, d.name), dir: d.isDirectory() }));
  // la raíz de las demás aunque aún no exista (como su scratch): una que la cree durante el segmento ya está negada.
  const others = otherPlatforms(own, configured).map((id) => ({ path: attachmentsRoot(id), dir: true }));
  return denyRules([...siblings, ...others]);
}

// el prefijo literal de un patrón relativo (hasta el primer segmento con comodines) y si es un directorio.
const GLOB_CHARS_RE = /[*?[\]{}]/;
function literalPrefix(rel: string): { rel: string; dir: boolean } {
  const segments = rel.replace(/\/$/, '').split('/');
  const cut = segments.findIndex((seg) => GLOB_CHARS_RE.test(seg));
  if (cut < 0) return { rel: segments.join('/'), dir: rel.endsWith('/') };
  return { rel: segments.slice(0, cut).join('/'), dir: true };
}

// la raíz del estado de una plataforma bajo `rh` (como paths.ts::platformHome, sin el runnerHome global).
const platformHomeIn = (rh: string, id: string): string => (id === LEGACY_PLATFORM_ID ? rh : path.join(rh, PLATFORMS_DIR_NAME, id));

/** lo que necesita osReadDenyPaths: el run y, para medirlo en un canario, otro home, estado y env que los del daemon. */
export interface OsReadDenyOptions {
  platform: string;
  runId: string;
  home?: string;
  runnerHome?: string;
  configFile?: string;
  env?: NodeJS.ProcessEnv;
}

/** las rutas absolutas que ningún run lee, para un backend que las niega a nivel de SO (ver cabecera): las fuentes de
 *  secretPathsDeny y de la lista genérica del server, el estado de los demás runs y plataformas (run-config, logs,
 *  auditoría, scratch y adjuntos ajenos) y los homes de agente. ordenadas y sin repetir. */
export function osReadDenyPaths(o: OsReadDenyOptions): string[] {
  const rh = path.resolve(o.runnerHome ?? runnerHome());
  const home = o.home ?? os.homedir();
  const others = Array.from(
    new Set([
      LEGACY_PLATFORM_ID,
      ...listed(path.join(rh, PLATFORMS_DIR_NAME))
        .filter((d) => d.isDirectory() && PLATFORM_ID_RE.test(d.name))
        .map((d) => d.name),
    ]),
  ).filter((id) => id !== o.platform);
  const ownAttachments = path.join(platformHomeIn(rh, o.platform), PLATFORM_ATTACHMENTS_SUBDIR);
  const candidates: Candidate[] = [
    { path: o.configFile ?? configPath(), dir: false },
    ...runnerHomeEntries(rh),
    { path: path.join(rh, BACKENDS_DIR_NAME), dir: true },
    ...envCandidates(o.env ?? process.env),
    ...[...HOME_SECRETS, ...AGENT_CLI_CREDENTIAL_PATHS].map(literalPrefix).map((p) => entry(home, `${p.rel}${p.dir ? '/' : ''}`)),
    ...others.flatMap((id) => [PLATFORM_SCRATCH_SUBDIR, PLATFORM_ATTACHMENTS_SUBDIR].map((sub) => ({ path: path.join(platformHomeIn(rh, id), sub), dir: true }))),
    ...listed(ownAttachments)
      .filter((d) => d.name !== o.runId)
      .map((d) => ({ path: path.join(ownAttachments, d.name), dir: d.isDirectory() })),
    ...browserVaultCandidates(),
  ];
  return Array.from(new Set(candidates.map((c) => path.resolve(c.path)).flatMap((p) => withRealpath({ path: p, dir: false }).map((c) => c.path)))).sort();
}
