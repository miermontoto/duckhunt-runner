// la integridad de la config de usuario de claude (t#652 c): un run de edición con Bash entero puede plantar en ~/.claude
// un hook, una skill, un comando o un plugin que después ejecutan los runs de lectura (cargan los settings de usuario con
// `--setting-sources user`), que prometen no ejecutar código. el daemon guarda una huella de lo que carga código o
// instrucciones en una lectura y, si cambió desde la última vez que la persona la aceptó, no lanza lecturas.
// decisiones:
// - la huella es (tamaño, ctime, modo) de cada fichero, sin leer contenidos: el ctime lo pone el kernel en cualquier
//   escritura o cambio de metadatos y no se puede fijar a mano (a diferencia del mtime). barata con miles de ficheros.
// - qué entra: settings.json, settings.local.json, CLAUDE.md y installed_plugins.json, los directorios commands, agents,
//   skills, hooks, output-styles y rules (siguiendo symlinks: suelen apuntar a unos dotfiles) y el installPath de cada plugin
//   instalado, sin sus marcadores `.in_use` (el cli los crea por proceso). lo demás de ~/.claude (proyectos, cachés,
//   credenciales, historial) cambia solo con el uso y no carga código.
// - la base vive en el home del runner. se crea al arrancar si no existe (confianza en el primer uso); si desaparece con
//   el daemon en marcha, las lecturas se bloquean igual. tras cada segmento de edición que la cambió se anota el run.
// - aceptar: `duckhunt-runner claude-config accept` en la máquina.
// non-goals: los scripts a los que apunta un hook fuera de esos directorios; una lectura ya en marcha cuando un run de
// edición concurrente cambia la config (se comprueba al prepararla); y un run que reescribe la base o acepta por su cuenta
// (mismo uid). esto deja rastro en su feed, no lo impide: lo impide el guard de t#440 (P13).

import fs from 'node:fs';
import path from 'node:path';
import { runnerHome } from './config.js';

/** el fichero de la base, en el home del runner. */
export const CLAUDE_CONFIG_TRUST_FILE = 'claude-config-trust.json';
const WATCHED_FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md'] as const;
const WATCHED_DIRS = ['commands', 'agents', 'skills', 'hooks', 'output-styles', 'rules'] as const;
const INSTALLED_PLUGINS = path.join('plugins', 'installed_plugins.json');
// lo que el cli escribe dentro de un plugin instalado con cada proceso que lo usa.
const IN_USE_DIR = '.in_use';
// tope de entradas recorridas: más allá, la huella no se calcula (mejor bloquear que mirar a medias).
const MAX_ENTRIES = 100_000;
const MAX_CHANGED_SHOWN = 5;
const MAX_CHANGED_BY = 10;
const TRUST_VERSION = 1;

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
}

const sign = (st: fs.Stats): string => `${st.size}:${Math.trunc(st.ctimeMs)}:${st.mode}`;

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (err) {
    // una ruta que no está (o un symlink roto) no entra en la huella; lo demás sube.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// los installPath de los plugins instalados; un fichero ilegible no da ninguno (su propia firma ya cuenta en la huella).
function pluginPaths(configDir: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(configDir, INSTALLED_PLUGINS), 'utf8'));
  } catch {
    // sin plugins instalados o un json roto: nada que recorrer.
    return [];
  }
  const plugins = typeof raw === 'object' && raw !== null ? (raw as { plugins?: unknown }).plugins : undefined;
  if (typeof plugins !== 'object' || plugins === null) return [];
  return Object.values(plugins as Record<string, unknown>)
    .flatMap((v) => (Array.isArray(v) ? v : []))
    .map((e) => (typeof e === 'object' && e !== null ? (e as { installPath?: unknown }).installPath : undefined))
    .filter((p): p is string => typeof p === 'string');
}

/** la huella de lo que carga código o instrucciones en un run de lectura (ver cabecera). lanza si no se puede calcular. */
export function claudeConfigFingerprint(configDir: string): Fingerprint {
  const out: Fingerprint = {};
  const seen = new Set<string>();
  let entries = 0;
  // un fichero o un directorio (recursivo, siguiendo symlinks, sin ciclos ni `.in_use`), con su clave.
  const walk = (abs: string, key: string): void => {
    if (++entries > MAX_ENTRIES) throw new Error(`la config de claude pasa de ${MAX_ENTRIES} entradas: no se puede comprobar su integridad`);
    const st = statOrNull(abs);
    if (st === null) return;
    out[key] = sign(st);
    if (!st.isDirectory()) return;
    const real = fs.realpathSync(abs);
    if (seen.has(real)) return;
    seen.add(real);
    fs.readdirSync(abs)
      .filter((n) => n !== IN_USE_DIR)
      .sort()
      .forEach((n) => walk(path.join(abs, n), `${key}/${n}`));
  };
  [...WATCHED_FILES, INSTALLED_PLUGINS, ...WATCHED_DIRS].forEach((rel) => walk(path.join(configDir, rel), rel));
  // un installPath que no es absoluto no se recorre (¿relativo a qué?), pero cuenta: cambiarlo es cambiar la huella.
  pluginPaths(configDir).forEach((p) => (path.isAbsolute(p) ? walk(p, `plugin:${p}`) : (out[`plugin-path:${p}`] = 'relativo')));
  return out;
}

/** dónde vive la base de esta máquina. */
export const claudeConfigTrustFile = (): string => path.join(runnerHome(), CLAUDE_CONFIG_TRUST_FILE);

function readTrust(file: string): TrustState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`la base de la config de claude (${file}) no se puede leer: ${(err as Error).message}`);
  }
  const s = raw as Partial<TrustState>;
  if (s.version !== TRUST_VERSION || typeof s.fingerprint !== 'object' || s.fingerprint === null || !Array.isArray(s.changedBy)) {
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

/** al arrancar el daemon: crea la base si no existe. true si la creó. */
export function ensureClaudeConfigBaseline(configDir: string, file: string = claudeConfigTrustFile()): boolean {
  if (readTrust(file) !== null) return false;
  acceptClaudeConfig(configDir, file);
  return true;
}

/** lo que cambió desde la base aceptada; null si nada. */
export function claudeConfigDrift(configDir: string, file: string = claudeConfigTrustFile()): ConfigDrift | null {
  const trust = readTrust(file);
  if (trust === null) return { changed: [], changedBy: [], missingBaseline: true };
  const changed = diff(trust.fingerprint, claudeConfigFingerprint(configDir));
  return changed.length === 0 ? null : { changed, changedBy: trust.changedBy, missingBaseline: false };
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
  return `la config de usuario de claude de esta máquina cambió desde que la aceptaste${by}: ${shown}${more}. un run de lectura la cargaría, así que no lo lanzo: ${how}`;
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
export function claudeConfigCommand(args: readonly string[], configDir: string): number {
  if (args[0] === 'accept') {
    acceptClaudeConfig(configDir);
    console.log(`config de usuario de claude (${configDir}) aceptada: las lecturas vuelven a lanzarse`);
    return 0;
  }
  if (args.length > 0) {
    console.error('uso: duckhunt-runner claude-config [accept]');
    return 1;
  }
  const drift = claudeConfigDrift(configDir);
  if (drift === null) {
    console.log(`config de usuario de claude (${configDir}): sin cambios desde que la aceptaste`);
    return 0;
  }
  console.log(driftMessage(drift));
  drift.changed.forEach((p) => console.log(`  ${p}`));
  return 0;
}
