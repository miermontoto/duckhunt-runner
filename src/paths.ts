// rutas del runner por plataforma (t#495, M1): todo directorio o fichero que un run o su plataforma usan sale
// de aquí, en función del id de la plataforma. con varias plataformas cada una tiene su estado (scratch, logs,
// mcp-config de sus runs, lo último que dijo su server) y su espacio de worktrees dentro de cada checkout.
// decisiones:
// - LEGACY_PLATFORM_ID ('duckhunt') son las rutas EXACTAS de hoy: <runnerHome>/{scratch,run-config,logs},
//   <runnerHome>/server-state.json y <checkout>/.duckhunt/worktrees/. una instalación existente no mueve nada.
// - cualquier otra plataforma vive en <runnerHome>/platforms/<id>/{scratch,run-config,logs,server-state.json,
//   slash-commands.json}
//   y <checkout>/.runner/worktrees/<id>/ (todas bajo un mismo .runner/, que va una vez a info/exclude).
// - el id es la clave local e inmutable de la plataforma (PLATFORM_ID_RE: minúsculas, dígitos y '-'): acaba
//   en rutas, así que se valida al construirlas y uno inválido lanza.
// - la config, el lock del daemon y runnerHome son de la máquina, no de una plataforma: siguen en config.ts.
// - la auditoría local (t#495, M6.6) es de toda plataforma, la legacy incluida: <runnerHome>/audit/<id>/.
// - los directorios se crean al pedirlos (como antes en config.ts); run-config, 0700 aunque ya existiera.
// - los adjuntos de cada conversación (t#680, attachments.ts) viven en <platformHome>/attachments/<runId>/: fuera de
//   todo checkout, del run-config y del scratch (que comparten los runs sin repo). los crea quien los baja, o el daemon
//   antes cuando son el cwd de un segmento de lectura acotada (R1b, claim.ts::scopedRead).

import fs from 'node:fs';
import path from 'node:path';
import { runnerHome } from './config.js';

export const LEGACY_PLATFORM_ID = 'duckhunt';
// la plataforma local en proceso (`runner run`, por venir).
export const LOCAL_PLATFORM_ID = 'local';
// ids que `login --as` no da: la legacy (su `login` es el de siempre) y la local.
export const RESERVED_PLATFORM_IDS: ReadonlySet<string> = new Set([LEGACY_PLATFORM_ID, LOCAL_PLATFORM_ID]);
export const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const PLATFORMS_SUBDIR = 'platforms';
const SCRATCH_SUBDIR = 'scratch';
const LOGS_SUBDIR = 'logs';
const RUN_CONFIG_SUBDIR = 'run-config';
const SERVER_STATE_FILE = 'server-state.json';
const SLASH_COMMANDS_FILE = 'slash-commands.json';
// adjuntos bajados de las conversaciones (t#680): una carpeta por run.
const ATTACHMENTS_SUBDIR = 'attachments';
const ATTACHMENTS_DIR_MODE = 0o700;
// permisos del directorio de los mcp-config de los runs: llevan el token per-run.
const RUN_CONFIG_DIR_MODE = 0o700;
// auditoría local por plataforma (t#495, M6.6): <runnerHome>/audit/<id>/, 0700 (lleva qué corrió cada plataforma).
const AUDIT_SUBDIR = 'audit';
const AUDIT_DIR_MODE = 0o700;
// sesiones de navegador guardadas por defecto (t#495, M7): <runnerHome>/browser-vault/, 0700 (cookies y tokens
// vivos). es de la máquina, no de una plataforma: cada plataforma ve las claves que se le exponen.
const BROWSER_VAULT_SUBDIR = 'browser-vault';
const BROWSER_VAULT_DIR_MODE = 0o700;
// homes de agente por conversación (t#440): <runnerHome>/backends/, aún sin estructurar. se declara aquí para
// negarlo a los runs de lectura antes de que t#440 lo construya (la auth/sesión de los futuros backends).
const BACKENDS_SUBDIR = 'backends';
// worktrees de las pruebas de arreglos (fix-proof.ts): de la máquina, una medida a la vez.
const PROOFS_SUBDIR = 'proofs';
// dentro de un checkout: el directorio del daemon legacy y el de toda otra plataforma.
const LEGACY_CHECKOUT_DIR = '.duckhunt';
const CHECKOUT_DIR = '.runner';
const WORKTREES_SUBDIR = 'worktrees';

function checkedId(platform: string): string {
  if (!PLATFORM_ID_RE.test(platform)) throw new Error(`id de plataforma inválido: ${JSON.stringify(platform)}`);
  return platform;
}

const isLegacy = (platform: string): boolean => checkedId(platform) === LEGACY_PLATFORM_ID;

/** directorio con todas las plataformas no legacy (<runnerHome>/platforms). */
export function platformsRoot(): string {
  return path.join(runnerHome(), PLATFORMS_SUBDIR);
}

/** raíz del estado de una plataforma: runnerHome para la legacy, <runnerHome>/platforms/<id> para el resto. */
export function platformHome(platform: string): string {
  return isLegacy(platform) ? runnerHome() : path.join(platformsRoot(), platform);
}

const ensureDir = (dir: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** ruta del scratch de una plataforma, sin crearlo (el deny del de las demás: secret-paths.ts). */
export function scratchPath(platform: string): string {
  return path.join(platformHome(platform), SCRATCH_SUBDIR);
}

/** cwd FIJO de los runs sin repo de una plataforma: la auto-memory de claude code se indexa por ruta, así el
 *  conocimiento de infra (alarmas sin código) acumula entre runs, y no se mezcla con el de otra plataforma. */
export function scratchDir(platform: string): string {
  return ensureDir(scratchPath(platform));
}

/** raíz de los adjuntos de las conversaciones de una plataforma (t#680), sin crearla. */
export function attachmentsRoot(platform: string): string {
  return path.join(platformHome(platform), ATTACHMENTS_SUBDIR);
}

/** carpeta de los adjuntos de una conversación (t#680), sin crearla. `runId` ya validado (run-id.ts::RUN_ID_RE). */
export function attachmentsPath(platform: string, runId: string): string {
  return path.join(attachmentsRoot(platform), runId);
}

/** la carpeta de los adjuntos de una conversación, creada 0700 (ver cabecera). */
export function attachmentsDir(platform: string, runId: string): string {
  const dir = attachmentsPath(platform, runId);
  fs.mkdirSync(dir, { recursive: true, mode: ATTACHMENTS_DIR_MODE });
  fs.chmodSync(dir, ATTACHMENTS_DIR_MODE);
  return dir;
}

/** logs de los runs con --verbose. */
export function logsDir(platform: string): string {
  return ensureDir(path.join(platformHome(platform), LOGS_SUBDIR));
}

/** directorio 0700 de los mcp-config de los runs (run-mcp-config.ts) y de su aws vacía (resources/aws.ts). hermano
 *  del scratch: fuera de todo cwd de un run. un directorio que ya existía con otros permisos se cierra. */
export function runConfigDir(platform: string): string {
  const dir = path.join(platformHome(platform), RUN_CONFIG_SUBDIR);
  fs.mkdirSync(dir, { recursive: true, mode: RUN_CONFIG_DIR_MODE });
  fs.chmodSync(dir, RUN_CONFIG_DIR_MODE);
  return dir;
}

/** los run-config de TODAS las plataformas con estado en disco (la legacy siempre): el deny de Read de todo kit
 *  los cubre todos, así el run de una plataforma no lee los tokens per-run de otra. */
export function allRunConfigDirs(): string[] {
  const others = fs.existsSync(platformsRoot())
    ? fs
        .readdirSync(platformsRoot(), { withFileTypes: true })
        .filter((d) => d.isDirectory() && PLATFORM_ID_RE.test(d.name) && d.name !== LEGACY_PLATFORM_ID)
        .map((d) => path.join(platformsRoot(), d.name, RUN_CONFIG_SUBDIR))
        .filter((dir) => fs.existsSync(dir))
    : [];
  return [runConfigDir(LEGACY_PLATFORM_ID), ...others];
}

/** fichero con lo último que el server de la plataforma dijo de esta máquina (server-state.ts). */
export function serverStatePath(platform: string): string {
  return path.join(platformHome(platform), SERVER_STATE_FILE);
}

/** catálogo de slash commands de la plataforma (slash-commands.ts, t#555): solo lo que cargaron sus runs. */
export function slashCommandsPath(platform: string): string {
  return path.join(platformHome(platform), SLASH_COMMANDS_FILE);
}

/** raíz de la auditoría local de todas las plataformas (<runnerHome>/audit, audit.ts). */
export function auditRoot(): string {
  return path.join(runnerHome(), AUDIT_SUBDIR);
}

/** ruta de la auditoría de una plataforma (<runnerHome>/audit/<id>, también la legacy), sin crearla. */
export function auditPath(platform: string): string {
  return path.join(auditRoot(), checkedId(platform));
}

/** directorio 0700 de la auditoría de una plataforma (se crea al pedirlo; uno que ya existía se cierra). */
export function auditDir(platform: string): string {
  const dir = auditPath(platform);
  fs.mkdirSync(dir, { recursive: true, mode: AUDIT_DIR_MODE });
  fs.chmodSync(dir, AUDIT_DIR_MODE);
  return dir;
}

/** ruta por defecto del vault de sesiones de navegador (<runnerHome>/browser-vault), sin crearlo. */
export function defaultBrowserVaultPath(): string {
  return path.join(runnerHome(), BROWSER_VAULT_SUBDIR);
}

/** raíz de los homes de agente por conversación (<runnerHome>/backends), sin crearla (t#440). */
export function backendsRoot(): string {
  return path.join(runnerHome(), BACKENDS_SUBDIR);
}

/** raíz de los worktrees de las pruebas de arreglos (<runnerHome>/proofs), sin crearla. */
export function proofsRoot(): string {
  return path.join(runnerHome(), PROOFS_SUBDIR);
}

/** crea (o cierra a 0700) el vault de sesiones de navegador `dir` y lo devuelve. */
export function ensureBrowserVault(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: BROWSER_VAULT_DIR_MODE });
  fs.chmodSync(dir, BROWSER_VAULT_DIR_MODE);
  return dir;
}

/** directorio de los worktrees de una plataforma dentro de un checkout. */
export function worktreesDir(repoPath: string, platform: string): string {
  return isLegacy(platform)
    ? path.join(repoPath, LEGACY_CHECKOUT_DIR, WORKTREES_SUBDIR)
    : path.join(repoPath, CHECKOUT_DIR, WORKTREES_SUBDIR, platform);
}

/** patrón de .git/info/exclude (anclado a la raíz del checkout) que esconde los worktrees de la plataforma. */
export function checkoutExcludePattern(platform: string): string {
  return `/${isLegacy(platform) ? LEGACY_CHECKOUT_DIR : CHECKOUT_DIR}/`;
}

/** entradas privadas del estado de una plataforma, relativas a su raíz (directorios con `/` final): todo salvo
 *  el scratch, que es el cwd de sus runs sin repo. lo que aún no existe también (lo escribirá). */
export const PLATFORM_PRIVATE_ENTRIES: readonly string[] = [`${LOGS_SUBDIR}/`, `${RUN_CONFIG_SUBDIR}/`, SERVER_STATE_FILE];
export const PLATFORM_SCRATCH_SUBDIR = SCRATCH_SUBDIR;
// los adjuntos tampoco son privados de la plataforma: cada run lee los suyos (el deny de los ajenos va por segmento).
export const PLATFORM_ATTACHMENTS_SUBDIR = ATTACHMENTS_SUBDIR;
export const PLATFORMS_DIR_NAME = PLATFORMS_SUBDIR;
export const BACKENDS_DIR_NAME = BACKENDS_SUBDIR;
