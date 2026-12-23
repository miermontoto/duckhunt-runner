// config del daemon (~/.duckhunt-runner.json): credencial oauth + mapa repo→path local + mapa
// cuenta aws→perfil local + defaults. el server jamás ve estos paths ni perfiles — la resolución
// repo→checkout y cuenta→perfil vive SOLO aquí. ~/.duckhunt-runner/ guarda el scratch dir (runs
// sin repo, donde claude code acumula memoria), los logs opcionales, el lock del daemon y (0.10.2)
// los mcp-config de los runs en run-config/ (0700, run-mcp-config.ts). DUCKHUNT_RUNNER_CONFIG y
// DUCKHUNT_RUNNER_HOME los desvían (otra cuenta, otro server, pruebas e2e sin tocar la config real).
// desde t#495 (M1) las rutas de cada plataforma (scratch, logs, run-config, server-state, worktrees) salen
// de paths.ts; aquí quedan las de la máquina: el fichero de config y runnerHome.
// escritura (0.10.1): nadie reescribe el fichero con su copia en memoria. saveConfig relee el fichero,
// cambia SOLO las claves del que escribe y lo guarda atómico (tmp + fsync + rename, 600; en sitio si
// el directorio no lo permite): `login` la credencial, la cli y los comandos de repos de duckhunt sus
// entradas de los mapas, el refresh del daemon su refreshToken. antes el refresh (cada hora) volcaba
// la config entera de memoria y deshacía en silencio un `login`, `repos add` o `aws add` hechos con el
// daemon en marcha; ahora el daemon los recarga en cada vuelta de su loop. footgun aceptado: dos
// escritores en el mismo instante (relectura y escritura son síncronas, sub-milisegundo) se pisan y
// gana el último.
// identidad (0.11.0, t#465 P12): machineId + machineHost (machine.ts) y replacesClientId, el client_id
// del login anterior que viaja con la credencial hasta su primer claim. `logout` borra la credencial y
// deja el resto (mapas, defaults, la identidad de la máquina): loadStoredConfig la lee sin credencial.
// <runnerHome>/server-state.json guarda lo último que el server dijo de esta máquina (server-state.ts).
// config v2 (t#495, M2): el modelo con recursos por tipo y plataformas (RunnerConfigV2, loadConfigV2/saveConfigV2)
// sobre el MISMO fichero: las claves de siempre siguen siendo donde viven la credencial de duckhunt y sus repos y
// cuentas aws, y lo solo-v2 va aparte (config-legacy.ts). un fichero sin `version` es v1; uno de una versión que
// este runner no conoce no se lee (ni se escribe): interpretarlo a medias podría exponer lo que no debe.
// (0.49.0) la credencial de duckhunt es opcional para arrancar el daemon si hay otra plataforma v0 vinculada
// (parseDaemonConfig): una máquina vinculada solo a otra plataforma no necesita duckhunt. sin ninguna de las dos, falla.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BackendsConfig } from './backends/codex/codex-mode.js';
import type { ClaudeTokenChannel } from './claude-token-channel.js';
import { filePatch, fromFile } from './config-legacy.js';
import { messages } from './messages.js';
import { LEGACY_PLATFORM_ID, LOCAL_PLATFORM_ID } from './paths.js';
import { PROTOCOL } from './platforms/platform.js';
import type { PlatformConfig } from './platforms/types.js';
import type { ProveConfig } from './proof-lab.js';
import type { ProvidersConfig } from './resources/browser/config.js';
import { RUNNER_DAEMON_SLOTS_MAX, type RepoProofFailure } from './vendor/runner-protocol/index.js';
import type { VendorKeyScrub } from './vendor-keys.js';

// permisos del fichero de config: lleva el refresh token.
const CONFIG_FILE_MODE = 0o600;
// errores del tmp + rename con los que la escritura cae a en sitio (writeAtomic).
const IN_PLACE_FALLBACK_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EBUSY', 'EXDEV']);

// instancia por defecto de `login`: la pública. otra instancia se pasa como primer argumento.
export const DEFAULT_BASE_URL = 'https://duckhunt.info';

export interface RepoConfig {
  // path absoluto al checkout local del repo.
  path: string;
  // DEPRECADO (0.11.0, se retira en una versión posterior): opt-in per-repo a
  // --dangerously-skip-permissions. solo los kinds de reglas heredados (investigate/resume) de un server
  // anterior a t#465 P6: desde P6 toda conversación, las de reglas incluidas, es un prompt run y cumple
  // el perfil read|edit del server. `repos add` y `status` avisan de que se ignora.
  dangerouslySkipPermissions?: boolean;
  // DEPRECADO (ídem): aislar cada run en un git worktree (default true). false = correr en el
  // checkout. mismo alcance que el anterior: un prompt run usa siempre el worktree de su conversación
  // (o el checkout si el usuario lo eligió al abrirla).
  worktree?: boolean;
  // la prueba de arreglos de este repo (fix-proof.ts), encendida desde duckhunt o con `prove on`; sin ella, apagada.
  prove?: RepoProve;
}

/** la prueba de arreglos de un repo en esta máquina. */
export interface RepoProve {
  on: boolean;
  // los comandos que puso la persona (`prove on --config`); sin ellos, los reconoce proof-recipes.ts en cada medida.
  config?: ProveConfig;
  // lo que dio probarla al encenderla; sin él, aún no se ha probado.
  checked?: ProofCheck;
}

/** cómo salió probar los tests de un repo sin tocar nada. */
export interface ProofCheck {
  at: string;
  tools: string[];
  tests: number;
  failed: number;
  seconds: number;
  // ausente = sirve.
  failure?: RepoProofFailure;
  // el final de lo que dijo el comando que falló, enmascarado: solo en la máquina.
  detail?: string;
}

// aviso de los flags de repo que ya no aplica nada (se retiran en una versión posterior).
export const REPO_FLAGS_DEPRECATED = 'ignorado: duckhunt ejecuta las investigaciones en el sandbox de lectura (se retira en una versión posterior)';

/** flags deprecados de un repo del mapa, con su nombre en la config (`repos add`, `repos list` y `status` los avisan). */
export function deprecatedRepoFlags(repo: RepoConfig): string[] {
  return [...(repo.worktree === false ? ['worktree: false'] : []), ...(repo.dangerouslySkipPermissions ? ['dangerouslySkipPermissions'] : [])];
}

export interface AwsAccountConfig {
  // perfil de ~/.aws/config que la aws cli usa para esa cuenta.
  profile: string;
  region?: string;
  // lectura de objetos s3 desde un run (t#495, resources/s3-read.ts): true = cualquier bucket que lea el perfil; una
  // lista = solo esos `bucket` o `bucket/prefijo`. ausente = sin ella.
  s3Read?: true | readonly string[];
}

export interface RunnerDefaults {
  // modelo de esta máquina (--model) cuando duckhunt no pide ninguno: desde 0.12.0 el del claim (la
  // elección de la persona para esa conversación) manda sobre este. ausente = el default del cli.
  model?: string;
  // runs en paralelo (slots). ausente = 1, el comportamiento de siempre: un run a la vez. desde 0.29.0 (t#670) es el
  // valor por defecto: el tope que fije la persona en duckhunt para esta máquina manda sobre él.
  maxConcurrent?: number;
  // presupuesto por run (--max-budget-usd). ausente = automático: el flag solo se pasa si el
  // daemon corre con ANTHROPIC_API_KEY (coste real); con login de suscripción el coste es
  // nominal y el guard contra loops es el timeout. un número lo fuerza; 0 lo desactiva siempre.
  maxBudgetUsd?: number;
  // cambios del mapa de repos pedidos desde duckhunt (quitar un repo, elegir su carpeta entre las
  // que este daemon encontró; repo-commands.ts). ausente = permitidos; false = solo por la cli.
  remoteRepoEdits?: boolean;
  // actualizarse desde duckhunt (t#670, self-update.ts): la persona lo pide en la web y el daemon drena y se reinicia en
  // la versión nueva. ausente = permitido si sabe reiniciarse solo; false = solo a mano.
  remoteUpdate?: boolean;
  // días que se guarda la auditoría local de cada plataforma (audit.ts, t#495 M6.6). ausente = 180.
  auditRetentionDays?: number;
  // el flip de toolset_v1 (t#495, M5): los runs de duckhunt que traen `toolset` se lanzan con el render del daemon
  // (toolset/legacy-render.ts). ausente = encendido; false = el interruptor: solo en sombra, sin el flip.
  toolsetRender?: boolean;
  // por dónde viaja el token per-run de claude (t#652, claude-token-channel.ts): hardened (ausente desde 0.43.0: solo en la
  // memoria del daemon, por el canal de control) | legacy (el de antes: en el mcp-config y en el env de la tool de permisos).
  claudeTokenChannel?: ClaudeTokenChannel;
  // claves de otros clis de agente en el env de claude (t#652, vendor-keys.ts): off (ausente) | shadow | read.
  scrubVendorKeys?: VendorKeyScrub;
  // otros backends de agente (t#440): hoy solo codex en sombra (backends/codex/codex-mode.ts). ausente = ninguno.
  backends?: BackendsConfig;
}

/** credencial oauth del runner: la escribe `login` y su refreshToken lo rota el daemon (oauth.ts). */
export interface RunnerCredential {
  baseUrl: string;
  clientId: string;
  refreshToken: string;
  // client_id del login anterior de esta máquina, hasta el primer claim con éste (0.11.0): duckhunt
  // adopta su fila y revoca la credencial vieja.
  replacesClientId?: string;
  // token endpoint de una plataforma cuyo oauth no lo tiene en <baseUrl>/oauth/token (su metadata rfc 8414, t#495
  // M6.4). la de duckhunt nunca lo lleva.
  tokenEndpoint?: string;
}

export interface RunnerConfig extends RunnerCredential {
  // etiqueta del runner en agent_run.runner_label (default: hostname).
  label?: string;
  // uuid estable de esta máquina (machine.ts) y el hostname con el que se generó.
  machineId?: string;
  machineHost?: string;
  // secreto de esta máquina con el que se derivan sus ids por plataforma (machine.ts, t#495 M6.5). no lo lee
  // parseConfig: solo ensureMachineSecret, y solo con una plataforma que no es la legacy.
  machineSecret?: string;
  // mapa clave ws/slug → checkout local.
  repos: Record<string, RepoConfig>;
  // mapa id de cuenta aws (12 dígitos) → perfil local.
  aws: Record<string, AwsAccountConfig>;
  defaults: RunnerDefaults;
}

/** versión del modelo de config que este runner lee y escribe (un fichero sin `version` es v1). */
export const CONFIG_VERSION = 2;

/** tipo de recurso → clave → su entrada en esta máquina (checkout, perfil aws…). */
export type ResourcesConfig = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** el modelo v2: los recursos de la máquina por tipo y cada plataforma con su credencial, su exposición y su techo. */
export interface RunnerConfigV2 {
  version: typeof CONFIG_VERSION;
  label?: string;
  machineId?: string;
  machineHost?: string;
  resources: ResourcesConfig;
  platforms: Readonly<Record<string, PlatformConfig>>;
  defaults: RunnerDefaults;
  // dónde están las herramientas de los recursos (odysea y su vault, t#495 M7). ausente = las de por defecto.
  providers?: ProvidersConfig;
}

/** lo que el daemon recarga en caliente en cada vuelta de su loop: todo menos la credencial. */
export type LocalConfig = Omit<RunnerConfig, keyof RunnerCredential>;

/** el fichero tal cual, con los mapas ausentes vacíos: la credencial puede faltar (sin `login` aún). */
export type StoredConfig = Partial<RunnerCredential> & LocalConfig;

// tope del pool: cada claude son ~300-450 MB y todos gastan la misma ventana del plan (8 hasta 0.29.0, t#670).
export const MAX_CONCURRENT_LIMIT = RUNNER_DAEMON_SLOTS_MAX;

const validSlots = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1;

/** slots del daemon, en [1, MAX_CONCURRENT_LIMIT]: los que fijó la persona en duckhunt (`fromServer`, el maxSlots del
 *  bloque runner) o, sin ellos, defaults.maxConcurrent; ausente o inválido = 1. */
export function concurrency(defaults: RunnerDefaults, fromServer: number | null = null): number {
  const n = validSlots(fromServer) ? fromServer : defaults.maxConcurrent;
  return validSlots(n) ? Math.min(n, MAX_CONCURRENT_LIMIT) : 1;
}

/** fichero de config: DUCKHUNT_RUNNER_CONFIG o ~/.duckhunt-runner.json. */
export function configPath(): string {
  return process.env.DUCKHUNT_RUNNER_CONFIG ?? path.join(os.homedir(), '.duckhunt-runner.json');
}

/** directorio de estado del daemon (el lock y el estado de cada plataforma: paths.ts). */
export function runnerHome(): string {
  return process.env.DUCKHUNT_RUNNER_HOME ?? path.join(os.homedir(), '.duckhunt-runner');
}

/** texto del fichero de config, o null si no existe. el daemon lo compara para recargar solo si cambió. */
export function readConfigText(): string | null {
  try {
    return fs.readFileSync(configPath(), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// objeto json del fichero (claves desconocidas incluidas: se conservan al escribir).
function parseObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`config inválida en ${configPath()}: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config inválida en ${configPath()}: no es un objeto json`);
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.version !== undefined && raw.version !== CONFIG_VERSION) {
    throw new Error(`config en ${configPath()} de otra versión (version ${JSON.stringify(raw.version)}): este runner lee hasta la ${CONFIG_VERSION}, actualízalo`);
  }
  return raw;
}

const stored = (raw: Record<string, unknown>): StoredConfig => {
  const cfg = raw as Partial<RunnerConfig>;
  return { ...cfg, repos: cfg.repos ?? {}, aws: cfg.aws ?? {}, defaults: cfg.defaults ?? {} };
};

// ¿está entera la credencial de duckhunt (las claves de siempre)?
const hasCredential = (cfg: StoredConfig): cfg is RunnerConfig => Boolean(cfg.baseUrl && cfg.clientId && cfg.refreshToken);

/** lo que el daemon lee del fichero: la credencial de duckhunt si está entera y lo que recarga en caliente; nada más. */
export const daemonView = (cfg: StoredConfig): StoredConfig => ({
  ...(hasCredential(cfg) ? { baseUrl: cfg.baseUrl, clientId: cfg.clientId, refreshToken: cfg.refreshToken } : {}),
  ...(hasCredential(cfg) && typeof cfg.replacesClientId === 'string' && cfg.replacesClientId ? { replacesClientId: cfg.replacesClientId } : {}),
  label: cfg.label,
  ...(typeof cfg.machineId === 'string' ? { machineId: cfg.machineId } : {}),
  ...(typeof cfg.machineHost === 'string' ? { machineHost: cfg.machineHost } : {}),
  repos: cfg.repos,
  aws: cfg.aws,
  defaults: cfg.defaults,
});

/** lo que el daemon lee del fichero sin exigir credencial (`runner run`, o duckhunt ya fuera). lanza si el json es inválido. */
export function parseDaemonView(text: string): StoredConfig {
  return daemonView(stored(parseObject(text)));
}

/** config a partir del texto del fichero; lanza si el json es inválido o le falta la credencial. */
export function parseConfig(text: string): RunnerConfig {
  const cfg = parseDaemonView(text);
  if (!hasCredential(cfg)) {
    throw new Error(`config incompleta en ${configPath()}: ejecuta \`duckhunt-runner login <base-url>\``);
  }
  return cfg;
}

/** las plataformas vinculadas que no son duckhunt ni la local: las de la config con su credencial. */
export function pairedPlatforms(cfg: RunnerConfigV2): [string, PlatformConfig][] {
  return Object.entries(cfg.platforms).filter(([id, p]) => id !== LEGACY_PLATFORM_ID && id !== LOCAL_PLATFORM_ID && p.credential !== undefined);
}

/** la config con la que arranca el daemon (`start`, 0.49.0): sin la credencial de duckhunt vale si hay una plataforma v0
 *  vinculada. lanza si el json es inválido o no hay ninguna de las dos (nada con lo que reclamar). */
export function parseDaemonConfig(text: string): StoredConfig {
  const raw = parseObject(text);
  const cfg = daemonView(stored(raw));
  if (!hasCredential(cfg) && !pairedPlatforms(fromFile(raw)).some(([, p]) => p.protocol === PROTOCOL.v0)) throw new Error(messages().start.incomplete(configPath()));
  return cfg;
}

/** separa la credencial de duckhunt (la rota el daemon; null si no está entera) de lo que recarga en caliente (mapas,
 *  etiqueta, defaults, máquina). */
export function splitConfig(cfg: StoredConfig): { credential: RunnerCredential | null; local: LocalConfig } {
  const { baseUrl, clientId, refreshToken, replacesClientId, ...local } = cfg;
  return { credential: baseUrl && clientId && refreshToken ? { baseUrl, clientId, refreshToken, ...(replacesClientId ? { replacesClientId } : {}) } : null, local };
}

/** carga la config; null si no existe (login pendiente). lanza si el json es inválido. */
export function loadConfig(): RunnerConfig | null {
  const text = readConfigText();
  return text === null ? null : parseConfig(text);
}

/** carga la config con la que arranca el daemon (parseDaemonConfig); null si no existe. */
export function loadDaemonConfig(): StoredConfig | null {
  const text = readConfigText();
  return text === null ? null : parseDaemonConfig(text);
}

/** el texto del fichero tal cual, también sin credencial. lanza si el json es inválido. */
export function parseStoredConfig(text: string): StoredConfig {
  return stored(parseObject(text));
}

/** el fichero tal cual, también sin credencial (tras `logout`); null si no existe. lanza si el json es inválido. */
export function loadStoredConfig(): StoredConfig | null {
  const text = readConfigText();
  return text === null ? null : parseStoredConfig(text);
}

// path real del fichero: el tmp va a su lado y un symlink (dotfiles) sigue siendo symlink, también
// uno colgante (su destino aún no existe: se crea, como hacía writeFileSync).
function realConfigPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    return path.resolve(path.dirname(file), fs.readlinkSync(file));
  } catch (err) {
    // ENOENT = no existe; EINVAL = existe pero no es un symlink.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EINVAL') return file;
    throw err;
  }
}

// tmp + fsync + rename: un lector (el daemon recargando, otro comando) nunca ve un json a medias y un
// corte no deja el fichero vacío (perder el refresh token rotado obliga a un `login` nuevo). si el tmp
// no se puede crear a su lado o renombrar encima (directorio sin escritura, fichero montado suelto en
// un contenedor), se escribe en sitio como antes de 0.10.1: sin atomicidad, pero sin perder el refresh.
function writeAtomic(file: string, content: string): void {
  const target = realConfigPath(file);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', CONFIG_FILE_MODE);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (!IN_PLACE_FALLBACK_CODES.has((err as NodeJS.ErrnoException).code ?? '') || !fs.existsSync(target)) throw err;
    fs.writeFileSync(target, content, { mode: CONFIG_FILE_MODE });
  }
}

/** claves que cambia una escritura: las v1 y, desde la v2, las solo-v2 del fichero (config-legacy.ts::fileOf). */
export type ConfigPatch = Partial<RunnerConfig> & Partial<Record<'version' | 'platforms' | 'resources' | 'providers', unknown>>;

/**
 * cambia en la config SOLO las claves que devuelve `change`, calculadas sobre lo que hay AHORA en el
 * fichero (nunca sobre una copia en memoria); el resto, claves desconocidas incluidas, queda como
 * estaba. null = nada que escribir. devuelve la config que queda en el fichero.
 */
export function saveConfig(change: (current: StoredConfig) => ConfigPatch | null): StoredConfig {
  const text = readConfigText();
  const raw = text === null ? {} : parseObject(text);
  const patch = change(stored(raw));
  if (patch === null) return stored(raw);
  const next = { ...raw, ...patch };
  writeAtomic(configPath(), `${JSON.stringify(next, null, 2)}\n`);
  return stored(next);
}

/**
 * lleva al mapa del fichero (`current`) lo que cambió en memoria de `before` a `after`: quita las
 * claves quitadas y pone las añadidas o cambiadas. lo demás del fichero (lo que la cli añadió o quitó
 * mientras tanto) se conserva.
 */
export function mergeEntries<T>(current: Record<string, T>, before: Record<string, T>, after: Record<string, T>): Record<string, T> {
  const removed = new Set(Object.keys(before).filter((key) => !Object.hasOwn(after, key)));
  const changed = Object.entries(after).filter(([key, value]) => !Object.hasOwn(before, key) || JSON.stringify(before[key]) !== JSON.stringify(value));
  return { ...Object.fromEntries(Object.entries(current).filter(([key]) => !removed.has(key))), ...Object.fromEntries(changed) };
}

/** el modelo v2 a partir del texto del fichero (también un v1, vía fromLegacy). lanza si es inválido. */
export function parseConfigV2(text: string): RunnerConfigV2 {
  return fromFile(parseObject(text));
}

/** el fichero como modelo v2; null si no existe. lanza si es inválido. */
export function loadConfigV2(): RunnerConfigV2 | null {
  const text = readConfigText();
  return text === null ? null : parseConfigV2(text);
}

/**
 * saveConfig en el modelo v2: `change` recibe el fichero de AHORA como v2 y devuelve el v2 que debe quedar (null =
 * nada). solo se escriben las claves del fichero que cambian, así que lo que otro escritor (un daemon ≤ 0.12, la
 * cli) toque mientras tanto en otras claves se conserva. devuelve el v2 que queda en el fichero.
 */
export function saveConfigV2(change: (current: RunnerConfigV2) => RunnerConfigV2 | null): RunnerConfigV2 {
  const saved = saveConfig((current) => {
    const before = fromFile(current);
    const after = change(before);
    return after === null ? null : filePatch(before, after);
  });
  return fromFile(saved);
}
