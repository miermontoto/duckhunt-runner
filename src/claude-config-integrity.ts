// la integridad de la config de usuario de claude (t#652 c): un run de edición con Bash entero puede plantar en ~/.claude
// un hook, una skill, un comando o un plugin que después ejecutan los runs de lectura (cargan los settings de usuario con
// `--setting-sources user`), que prometen no ejecutar código. el daemon guarda una huella de lo que carga código o
// instrucciones en una lectura y, si cambió desde la última vez que la persona la aceptó, no lanza lecturas.
// decisiones:
// - la huella es (tamaño, ctime, modo) de cada fichero, sin leer contenidos: el ctime lo pone el kernel en cualquier
//   escritura o cambio de metadatos y no se puede fijar a mano (a diferencia del mtime). barata con miles de ficheros.
// - qué entra: settings.json, settings.local.json y CLAUDE.md; los directorios commands, agents, skills, hooks,
//   output-styles y rules (siguiendo symlinks: suelen apuntar a unos dotfiles); cada instalación de installed_plugins.json
//   (plugin, commit, ámbito) con los ficheros de su installPath; y la fuente de cada marketplace de known_marketplaces.json
//   (sin su lastUpdated). lo demás de ~/.claude (proyectos, cachés, credenciales, historial) cambia con el uso y no carga
//   código.
// - el cli actualiza solo sus plugins (varias veces por semana). si lo único que cambió son plugins, cada instalación
//   tocada se verifica contra el git de su marketplace (claude-plugin-verify.ts) y, si todas cuadran, la base se acepta
//   sola. cualquier otra cosa (settings, una skill, un marketplace nuevo, un plugin que no cuadra) bloquea.
// - la base vive en el home del runner. se crea al arrancar si no existe (confianza en el primer uso); si desaparece con
//   el daemon en marcha, las lecturas se bloquean igual. tras cada segmento de edición que la cambió se anota el run.
// - aceptar: `duckhunt-runner claude-config accept` en la máquina.
// - lo que el cli o el plugin generan en su copia (`node_modules`, `__pycache__`) no está en su repo: cuenta en la huella
//   pero no se verifica. se acepta solo si aparece junto con una instalación que cambió (la actualización lo crea); un
//   cambio ahí en una instalación que no cambió bloquea. los marcadores `.in_use` del cli no cuentan, ni el
//   `.last-complete-round` de cada sincronización de las skills de la cuenta, ni el `.git` de un directorio que es un
//   repo; los directorios cuentan solo por estar. el manifest.json de las skills sincronizadas cuenta por su contenido sin
//   su lastUpdated (el cli lo reescribe en cada ronda).
// non-goals: los scripts a los que apunta un hook fuera de esos directorios; lo generado que llega con una actualización
// verificada (se acepta con ella sin compararlo con nada); una
// lectura ya en marcha cuando un run de edición concurrente cambia la config (se comprueba al prepararla); y un run que
// reescribe la base o acepta por su cuenta (mismo uid). esto deja rastro en su feed, no lo impide: lo impide el guard de
// t#440 (P13).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IN_USE_DIR, PLUGIN_GENERATED, verifyPluginInstall, type KnownMarketplace, type PluginInstall, type PluginVerdict } from './claude-plugin-verify.js';
import { runnerHome } from './config.js';

/** el fichero de la base, en el home del runner. */
export const CLAUDE_CONFIG_TRUST_FILE = 'claude-config-trust.json';
const WATCHED_FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md'] as const;
const WATCHED_DIRS = ['commands', 'agents', 'skills', 'hooks', 'output-styles', 'rules'] as const;
const INSTALLED_PLUGINS = path.join('plugins', 'installed_plugins.json');
const KNOWN_MARKETPLACES = path.join('plugins', 'known_marketplaces.json');
// prefijos de las claves que no son una ruta de la config.
const KEY = { plugin: 'plugin:', installed: 'installed:', marketplace: 'marketplace:' } as const;
// el marcador de cada ronda de sincronización de las skills de la cuenta (skills/synced): el cli lo reescribe en cada una.
const SYNC_ROUND_MARKER = '.last-complete-round';
const DIR_SIGN = 'dir';
// el manifiesto de las skills de la cuenta: el cli lo reescribe en cada sincronización cambiando solo su lastUpdated.
const SYNC_MANIFEST_RE = /^skills\/synced\/[^/]+\/manifest\.json$/;
const CONTENT_SIGN = 'json:';
const VOLATILE_FIELD = 'lastUpdated';
// los metadatos de un directorio que es un repo git (unos dotfiles): cambian con cada operación de git y claude no los carga.
const TOP_GIT_RE = new RegExp(`^(${['commands', 'agents', 'skills', 'hooks', 'output-styles', 'rules'].join('|')})/\\.git$`);
const SYNC_ROUND_RE = /^skills\/synced\/[^/]+\/\.last-complete-round$/;
// tope de entradas recorridas: más allá, la huella no se calcula (mejor bloquear que mirar a medias).
const MAX_ENTRIES = 100_000;
const MAX_CHANGED_SHOWN = 5;
const MAX_CHANGED_BY = 10;
// 2 (0.41.1): plugins por instalación y marketplaces por fuente. una base de la 1 se migra al arrancar (ver
// ensureClaudeConfigBaseline).
const TRUST_VERSION = 2;
const TRUST_VERSION_V1 = 1;
// las claves de la 1 que cambiaron de forma (lo demás es igual en las dos).
// la clave de la 1 que la 2 sustituye por una por instalación.
const V1_INSTALLED_KEY = 'plugins/installed_plugins.json';

/** ruta → firma (`tamaño:ctime:modo`); una ruta ausente no está. */
export type Fingerprint = Record<string, string>;

interface TrustState {
  version: number;
  fingerprint: Fingerprint;
  acceptedAt: string;
  // los runs de edición durante los que cambió (r#N), del más viejo al más nuevo.
  changedBy: string[];
}

/** lo que cambió respecto a la base aceptada. */
export interface ConfigDrift {
  changed: string[];
  changedBy: string[];
  // sin base (se borró con el daemon en marcha).
  missingBaseline: boolean;
  // los plugins que cambiaron y no cuadran con su marketplace, con el motivo.
  unverified: string[];
}

/** verifica una instalación de plugin (inyectable en las pruebas). */
export type PluginVerifier = (install: PluginInstall, marketplace: KnownMarketplace | undefined) => Promise<PluginVerdict>;

/** una instalación de installed_plugins.json con lo que cuenta en la huella. */
interface Installed extends PluginInstall {
  scope: string;
  projectPath: string;
}

const sign = (st: fs.Stats): string => `${st.size}:${Math.trunc(st.ctimeMs)}:${st.mode}`;

// la firma por contenido del manifiesto de skills sincronizadas, sin su lastUpdated; uno que no se entiende, por su stat.
function manifestSign(abs: string, st: fs.Stats): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch {
    // ilegible o roto: cuenta como cualquier fichero.
    return sign(st);
  }
  const stable = isObj(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== VOLATILE_FIELD)) : parsed;
  return `${CONTENT_SIGN}${crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex')}:${st.mode}`;
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (err) {
    // una ruta que no está (o un symlink roto) no entra en la huella; lo demás sube.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// un json de ~/.claude/plugins: undefined si no está, null si no se entiende.
function readJson(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // roto: cuenta en la huella como tal (ver claudeConfigFingerprint).
    return null;
  }
}

// las instalaciones de installed_plugins.json; null si el fichero existe y no se entiende.
function pluginInstalls(configDir: string): Installed[] | null {
  const raw = readJson(path.join(configDir, INSTALLED_PLUGINS));
  if (raw === undefined) return [];
  if (!isObj(raw) || !isObj(raw.plugins)) return null;
  return Object.entries(raw.plugins).flatMap(([key, list]) =>
    (Array.isArray(list) ? list : []).filter(isObj).map((e) => ({
      key,
      installPath: str(e.installPath),
      gitCommitSha: typeof e.gitCommitSha === 'string' ? e.gitCommitSha : null,
      scope: str(e.scope),
      projectPath: str(e.projectPath),
    })),
  );
}

// los marketplaces de known_marketplaces.json; null si el fichero existe y no se entiende.
function knownMarketplaces(configDir: string): Record<string, KnownMarketplace> | null {
  const raw = readJson(path.join(configDir, KNOWN_MARKETPLACES));
  if (raw === undefined) return {};
  return isObj(raw) ? (raw as Record<string, KnownMarketplace>) : null;
}

const installedKey = (i: Installed): string => `${KEY.installed}${i.key}#${i.installPath}#${i.scope}#${i.projectPath}`;

/** la huella de lo que carga código o instrucciones en un run de lectura (ver cabecera). lanza si no se puede calcular. */
export function claudeConfigFingerprint(configDir: string): Fingerprint {
  const out: Fingerprint = {};
  const seen = new Set<string>();
  let entries = 0;
  // un fichero o un directorio (recursivo, siguiendo symlinks, sin ciclos ni lo que `skip` aparta por su clave), con su clave.
  const walk = (abs: string, key: string, skip: (key: string) => boolean): void => {
    if (++entries > MAX_ENTRIES) throw new Error(`la config de claude pasa de ${MAX_ENTRIES} entradas: no se puede comprobar su integridad`);
    const st = statOrNull(abs);
    if (st === null) return;
    // un directorio cuenta solo por estar: sus ficheros ya dicen qué entra, sale o cambia, y su ctime se mueve con
    // cualquier escritura atómica (un fichero temporal renombrado) de algo que no cuenta.
    out[key] = st.isDirectory() ? DIR_SIGN : SYNC_MANIFEST_RE.test(key) ? manifestSign(abs, st) : sign(st);
    if (!st.isDirectory()) return;
    const real = fs.realpathSync(abs);
    if (seen.has(real)) return;
    seen.add(real);
    fs.readdirSync(abs)
      .filter((n) => !skip(`${key}/${n}`))
      .sort()
      .forEach((n) => walk(path.join(abs, n), `${key}/${n}`, skip));
  };
  // solo en su sitio exacto: el .git de la raíz de un directorio vigilado y el marcador de ronda de una cuenta sincronizada.
  const configNoise = (key: string): boolean => TOP_GIT_RE.test(key) || SYNC_ROUND_RE.test(key);
  // los marcadores por proceso del cli; lo demás que se genera en la copia (node_modules, __pycache__) sí cuenta.
  // en un plugin, solo los marcadores `.in_use` de su raíz.
  const pluginNoise =
    (root: string) =>
    (key: string): boolean =>
      key === `${root}/${IN_USE_DIR}`;
  [...WATCHED_FILES, ...WATCHED_DIRS].forEach((rel) => walk(path.join(configDir, rel), rel, configNoise));
  // un json de plugins que no se entiende cuenta tal cual: cambiarlo bloquea.
  const raw = (rel: string): void => {
    const st = statOrNull(path.join(configDir, rel));
    if (st !== null) out[rel] = `ilegible:${sign(st)}`;
  };
  const installs = pluginInstalls(configDir);
  if (installs === null) raw(INSTALLED_PLUGINS);
  (installs ?? []).forEach((i) => {
    out[installedKey(i)] = i.gitCommitSha ?? '-';
    // un installPath que no es absoluto no se recorre (¿relativo a qué?), pero su clave cuenta.
    if (path.isAbsolute(i.installPath)) walk(i.installPath, `${KEY.plugin}${i.installPath}`, pluginNoise(`${KEY.plugin}${i.installPath}`));
  });
  const markets = knownMarketplaces(configDir);
  if (markets === null) raw(KNOWN_MARKETPLACES);
  Object.entries(markets ?? {}).forEach(([name, m]) => (out[`${KEY.marketplace}${name}`] = JSON.stringify({ source: m.source ?? null, installLocation: m.installLocation ?? null })));
  return out;
}

/** dónde vive la base de esta máquina. */
export const claudeConfigTrustFile = (): string => path.join(runnerHome(), CLAUDE_CONFIG_TRUST_FILE);

// la base tal cual, de cualquier versión; null si no existe.
function readTrustAnyVersion(file: string): TrustState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`la base de la config de claude (${file}) no se puede leer: ${(err as Error).message}`);
  }
  const s = raw as Partial<TrustState>;
  if (typeof s.version !== 'number' || typeof s.fingerprint !== 'object' || s.fingerprint === null || !Array.isArray(s.changedBy)) {
    throw new Error(`la base de la config de claude (${file}) no tiene la forma esperada: acéptala de nuevo con \`duckhunt-runner claude-config accept\``);
  }
  return s as TrustState;
}

const writeTrust = (file: string, state: TrustState): void => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
};

const diff = (a: Fingerprint, b: Fingerprint): string[] => Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).filter((k) => a[k] !== b[k]).sort();

/** acepta la config de ahora como base (el comando de la persona, y la primera vez al arrancar). */
export function acceptClaudeConfig(configDir: string, file: string = claudeConfigTrustFile()): void {
  writeTrust(file, { version: TRUST_VERSION, fingerprint: claudeConfigFingerprint(configDir), acceptedAt: new Date().toISOString(), changedBy: [] });
}

// la base en la versión de ahora; una de otra versión no se compara (sus claves no casan): lanza pidiendo aceptarla.
function readTrust(file: string): TrustState | null {
  const s = readTrustAnyVersion(file);
  if (s !== null && s.version !== TRUST_VERSION) {
    throw new Error(`la base de la config de claude (${file}) es de un formato anterior y no se pudo migrar: revisa la config y acéptala con \`duckhunt-runner claude-config accept\``);
  }
  return s;
}

/**
 * al arrancar el daemon: crea la base si no existe (true) y migra una de la versión 1 si lo que no son plugins no cambió
 * (los plugins se re-basan: sus claves cambiaron de forma). si cambió, la deja y las lecturas piden aceptarla.
 */
export function ensureClaudeConfigBaseline(configDir: string, file: string = claudeConfigTrustFile(), log: (text: string) => void = (text) => console.warn(`[runner] ${text}`)): boolean {
  const stored = readTrustAnyVersion(file);
  if (stored === null) {
    acceptClaudeConfig(configDir, file);
    return true;
  }
  if (stored.version !== TRUST_VERSION_V1) return false;
  // la base de la 1 se conserva firma a firma (sus claves de ficheros son las de la 2) y solo se le añade lo que la 1 no
  // registraba: las instalaciones cuya copia ya vigilaba y la fuente de cada marketplace. lo que haya cambiado desde
  // entonces (también un plugin nuevo o actualizado) aparece en la próxima comprobación y pasa por la verificación normal;
  // nada se acepta aquí sin mirar. los directorios pasan a contar solo por estar, como en la 2.
  const now = claudeConfigFingerprint(configDir);
  const old = stored.fingerprint;
  // lo que la 2 ya no recorre (y solo eso): el .git de la raíz de un directorio vigilado y el marcador de ronda.
  const isNoise = (k: string): boolean => k === V1_INSTALLED_KEY || SYNC_ROUND_RE.test(k) || TOP_GIT_RE.test(k.split('/').slice(0, 2).join('/'));
  const kept = Object.entries(old)
    .filter(([k]) => !isNoise(k))
    .map(([k, v]) => [k, now[k] === DIR_SIGN || now[k]?.startsWith(CONTENT_SIGN) ? now[k]! : v] as [string, string]);
  const watchedInstall = (k: string): boolean => {
    const installPath = k.slice(KEY.installed.length).split('#')[1] ?? '';
    return Object.hasOwn(old, `${KEY.plugin}${installPath}`);
  };
  const added = Object.entries(now).filter(([k]) => k.startsWith(KEY.marketplace) || (k.startsWith(KEY.installed) && watchedInstall(k)));
  writeTrust(file, { version: TRUST_VERSION, fingerprint: Object.fromEntries([...kept, ...added]), acceptedAt: new Date().toISOString(), changedBy: stored.changedBy });
  log('base de la config de claude migrada al formato nuevo: lo que cambió desde la anterior se comprueba en la próxima lectura');
  return false;
}

/** lo que cambió desde la base aceptada; null si nada. */
export function claudeConfigDrift(configDir: string, file: string = claudeConfigTrustFile()): ConfigDrift | null {
  const trust = readTrust(file);
  if (trust === null) return { changed: [], changedBy: [], missingBaseline: true, unverified: [] };
  const changed = diff(trust.fingerprint, claudeConfigFingerprint(configDir));
  return changed.length === 0 ? null : { changed, changedBy: trust.changedBy, missingBaseline: false, unverified: [] };
}

// una resolución a la vez por proceso: varios slots preparando lecturas a la vez no verifican lo mismo dos veces.
let settling: Promise<unknown> = Promise.resolve();

/**
 * lo que cambió desde la base aceptada, tras verificar los plugins (ver cabecera): si solo cambiaron plugins y todos los
 * tocados cuadran con su marketplace, acepta la config de ahora y devuelve null. `log` recibe lo que se aceptó solo.
 */
export function settleClaudeConfigDrift(
  configDir: string,
  file: string = claudeConfigTrustFile(),
  verify: PluginVerifier = verifyPluginInstall,
  log: (text: string) => void = (text) => console.log(`[runner] ${text}`),
): Promise<ConfigDrift | null> {
  const next = settling.then(() => settle(configDir, file, verify, log));
  settling = next.catch(() => undefined);
  return next;
}

async function settle(configDir: string, file: string, verify: PluginVerifier, log: (text: string) => void): Promise<ConfigDrift | null> {
  const trust = readTrust(file);
  if (trust === null) return { changed: [], changedBy: [], missingBaseline: true, unverified: [] };
  // la huella antes de verificar: lo que cambie mientras tanto ya no casa con ella y se verá la próxima vez.
  const now = claudeConfigFingerprint(configDir);
  const changed = diff(trust.fingerprint, now);
  if (changed.length === 0) return null;
  const drift: ConfigDrift = { changed, changedBy: trust.changedBy, missingBaseline: false, unverified: [] };
  if (!changed.every((k) => k.startsWith(KEY.plugin) || k.startsWith(KEY.installed))) return drift;
  const installs = pluginInstalls(configDir);
  const markets = knownMarketplaces(configDir);
  if (installs === null || markets === null) return drift;
  const touched = (i: Installed): boolean =>
    changed.some((k) => k === installedKey(i) || k === `${KEY.plugin}${i.installPath}` || k.startsWith(`${KEY.plugin}${i.installPath}/`));
  // una por copia: varias instalaciones (proyectos) pueden compartir installPath. lo que ya no está (un plugin quitado) no
  // añade código: no se verifica.
  const affected = [...new Map(installs.filter(touched).map((i) => [`${i.key}#${i.installPath}`, i])).values()];
  const verdicts: PluginVerdict[] = [];
  // i/o secuencial: los plugins de un marketplace comparten su repo bare.
  for (const i of affected) verdicts.push(await verify(i, markets[i.key.slice(i.key.lastIndexOf('@') + 1)]));
  // lo generado en la copia solo entra con su instalación cambiada (una actualización); si no, nadie lo verifica.
  const generatedAlone = affected
    .filter((i) => !changed.includes(installedKey(i)))
    .flatMap((i) => changed.filter((k) => k.startsWith(`${KEY.plugin}${i.installPath}/`) && k.slice(KEY.plugin.length + i.installPath.length + 1).split('/').some((seg) => PLUGIN_GENERATED.has(seg))).map((k) => `${i.key}: ${k.slice(KEY.plugin.length + i.installPath.length + 1)} cambió sin una actualización del plugin`));
  const failed = [...generatedAlone, ...verdicts.flatMap((v) => (v.ok ? [] : [v.reason]))];
  if (failed.length > 0) return { ...drift, unverified: failed };
  writeTrust(file, { version: TRUST_VERSION, fingerprint: now, acceptedAt: new Date().toISOString(), changedBy: [] });
  log(`config de claude aceptada sola: solo cambiaron plugins y cuadran con su marketplace (${verdicts.map((v) => (v.ok ? v.anchor : '')).join(', ')})`);
  return null;
}

/** tras un segmento de edición: si la config ya no es la aceptada, anota el run (`r#N`). devuelve si cambió. */
export function noteClaudeConfigEdit(runRef: string, configDir: string, file: string = claudeConfigTrustFile()): boolean {
  const trust = readTrust(file);
  if (trust === null || diff(trust.fingerprint, claudeConfigFingerprint(configDir)).length === 0) return false;
  if (!trust.changedBy.includes(runRef)) writeTrust(file, { ...trust, changedBy: [...trust.changedBy, runRef].slice(-MAX_CHANGED_BY) });
  return true;
}

/** el motivo con el que no se lanza una lectura (y lo que enseña `claude-config`). */
export function driftMessage(drift: ConfigDrift): string {
  const how = 'revísala y acéptala en esta máquina con `duckhunt-runner claude-config accept`';
  if (drift.missingBaseline) return 'falta la base de la config de usuario de claude de esta máquina, así que no lanzo lecturas: revisa la config y acéptala con `duckhunt-runner claude-config accept`';
  const shown = drift.changed.slice(0, MAX_CHANGED_SHOWN).join(', ');
  const more = drift.changed.length > MAX_CHANGED_SHOWN ? ` y ${drift.changed.length - MAX_CHANGED_SHOWN} más` : '';
  const by = drift.changedBy.length > 0 ? ` (cambió mientras corría ${drift.changedBy.join(', ')})` : '';
  const unverified = drift.unverified.length > 0 ? ` (plugins que no cuadran con su marketplace: ${drift.unverified.join('; ')})` : '';
  return `la config de usuario de claude de esta máquina cambió desde que la aceptaste${by}: ${shown}${more}${unverified}. un run de lectura la cargaría, así que no lo lanzo: ${how}`;
}

/** el estado en una línea (para `status`). nunca lanza. */
export function claudeConfigSummary(configDir: string, file: string = claudeConfigTrustFile()): string {
  try {
    const drift = claudeConfigDrift(configDir, file);
    if (drift === null) return 'aceptada (las lecturas se lanzan)';
    return drift.missingBaseline ? 'sin base (la crea el daemon al arrancar)' : `cambió en ${drift.changed.length} ruta(s): las lecturas se bloquean (\`claude-config\` para verlas)`;
  } catch (err) {
    return `no se pudo comprobar (${(err as Error).message})`;
  }
}

/** `duckhunt-runner claude-config [accept]`: lo que cambió desde la base, o aceptar la de ahora. */
export async function claudeConfigCommand(args: readonly string[], configDir: string): Promise<number> {
  if (args[0] === 'accept') {
    acceptClaudeConfig(configDir);
    console.log(`config de usuario de claude (${configDir}) aceptada: las lecturas vuelven a lanzarse`);
    return 0;
  }
  if (args.length > 0) {
    console.error('uso: duckhunt-runner claude-config [accept]');
    return 1;
  }
  // los cambios que son solo plugins verificados se aceptan solos, como antes de una lectura.
  const drift = await settleClaudeConfigDrift(configDir, undefined, undefined, (text) => console.log(text));
  if (drift === null) {
    console.log(`config de usuario de claude (${configDir}): sin cambios sin aceptar`);
    return 0;
  }
  console.log(driftMessage(drift));
  drift.changed.forEach((p) => console.log(`  ${p}`));
  return 0;
}
