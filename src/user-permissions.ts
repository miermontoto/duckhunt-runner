// reglas del allow de los settings de claude que carga un run, espejadas a su deny (deny gana a
// allow, así que espejarlas las anula sin tocar los ficheros).
// - prompt run de lectura (t#385): carga solo los settings de USUARIO (`--setting-sources user`) y ya
//   no niega Bash entero, así que un `Bash(npm run test:*)` de ese allow ejecutaría código de un
//   checkout que puede haber empujado cualquiera. tampoco niega ya Edit/Write enteras (t#434: sin
//   regla, solo alcanzan la memoria nativa del cli), así que un `Edit` o un `Write(src/**)` de ese
//   allow abriría el repo. se espejan Bash y las de escritura.
// - run de reglas (t#434): carga todas las fuentes (usuario, proyecto y local del checkout) y ya no
//   niega Edit/Write enteras, así que se espejan las de escritura de los tres. su Bash no: va entero en
//   el allow del run y espejar sus reglas negaría comandos que el run sí puede usar.
// - lectura acotada a la carpeta de adjuntos (R1b, claim.ts::scopedRead): Read sin ruta sale del deny y solo alcanza el
//   cwd del run, salvo lo que amplían los settings de usuario: cada regla de Read de su allow y cada entrada de
//   `permissions.additionalDirectories` (otro alcance implícito de Read) se espejan al deny, la de un directorio como
//   `Read(//<dir>/**)`. solo se espeja lo que no depende de dónde lo lea el cli (rutas absolutas o del home). el cli
//   resuelve el directorio al dar acceso y el deny casa con su texto: un directorio que no está en forma canónica (`.`,
//   `..`, `//`) no se espeja, y uno que es un symlink o cuelga de uno se niega por su ruta escrita y por la real.
// fail-closed: settings ilegibles, que no son json o con una regla que no cabe en argv → esa tool
// entera al deny (la lectura se queda sin shell, y sin memoria si la que falla es de escritura). en la lectura acotada,
// una regla o un directorio que no se puede espejar (Read entera, rutas relativas) → Read sigue negada entera.
// fuera de alcance: los managed settings del sistema (los fija un administrador, no el checkout).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASH_TOOL, isToolId } from './claim.js';

// built-in de escritura cuyo allow se espeja (las mismas que un run de lectura nunca puede permitir).
export const WRITE_TOOLS: readonly string[] = ['Edit', 'Write', 'NotebookEdit'];
// lo que se espeja en un prompt run de lectura: la shell y las de escritura.
export const READ_MIRRORED_TOOLS: readonly string[] = [BASH_TOOL, ...WRITE_TOOLS];
export const READ_TOOL = 'Read';
// una regla de Read que no depende de dónde se lea: absoluta (`//`) o del home (`~/`).
const CONTEXT_FREE_READ_RE = /^Read\((?:\/\/|~\/)[^()]*\)$/;
// un directorio que cabe en una regla: absoluto o del home, sin lo que cierra la regla ni comodines.
const RULE_DIR_RE = /^(?:\/|~(?:\/|$))[^(),*?[\]{}\\]*$/;
const TRAILING_SLASHES_RE = /\/+$/;
const DOUBLE_SLASH = '//';
const HOME_PREFIX = '~';
const ROOT = '/';

// settings de usuario de claude y los del proyecto, relativos al cwd del run.
const SETTINGS_FILE = 'settings.json';
const LOCAL_SETTINGS_FILE = 'settings.local.json';
const PROJECT_DIR = '.claude';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// tool a la que pertenece una regla (`Edit` o `Edit(src/**)` → Edit), o undefined.
const toolOf = (rule: string, tools: readonly string[]): string | undefined => tools.find((t) => rule === t || rule.startsWith(`${t}(`));

/** deny que anula las reglas de `tools` en `permissions.allow`; una regla que no cabe en argv → su tool entera. */
export function mirrorAllow(settings: unknown, tools: readonly string[]): string[] {
  const allow = isObj(settings) && isObj(settings.permissions) && Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  const rules = allow.filter((r): r is string => typeof r === 'string' && toolOf(r, tools) !== undefined);
  return Array.from(new Set(rules.map((r) => (isToolId(r) ? r : toolOf(r, tools)!))));
}

// los settings de un fichero: sin fichero, vacíos; ilegible o no json, null (se loguea con `outcome`, lo que pasa).
function readSettings(file: string, outcome: string): { settings: unknown } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: {} };
    console.error(`[runner] no se pueden leer los settings de claude (${file}): ${(err as Error).message}; ${outcome}`);
    return null;
  }
  try {
    return { settings: JSON.parse(raw) as unknown };
  } catch (err) {
    console.error(`[runner] los settings de claude no son json (${file}): ${(err as Error).message}; ${outcome}`);
    return null;
  }
}

// reglas espejadas de un fichero de settings; sin fichero, nada; ilegible o no json, `tools` enteras.
function mirrorFile(file: string, tools: readonly string[]): string[] {
  const read = readSettings(file, `${tools.join(', ')} negadas enteras`);
  return read === null ? [...tools] : mirrorAllow(read.settings, tools);
}

// la regla que niega un directorio: `~…` tal cual, uno absoluto con su `//` (la raíz, `Read(//**)`).
const dirRule = (dir: string): string => `${READ_TOOL}(${dir.startsWith(HOME_PREFIX) || dir === ROOT ? dir : `/${dir}`}/**)`;

// el deny de un directorio de additionalDirectories (ver cabecera): el de su ruta escrita y, si resuelve a otra, el de
// la real; null si no se puede expresar (no canónico, una ruta real que no cabe en la regla, un error al resolverla
// que no sea que no existe).
function dirDeny(dir: unknown): string[] | null {
  if (typeof dir !== 'string' || !RULE_DIR_RE.test(dir)) return null;
  const written = dir.replace(TRAILING_SLASHES_RE, '') || ROOT;
  // lo que sigue a `~` se comprueba como lo de una absoluta: el home es del sistema, no de los settings.
  const rest = written.startsWith(HOME_PREFIX) ? written.slice(HOME_PREFIX.length) : written;
  if (rest !== '' && (path.posix.normalize(rest) !== rest || rest.includes(DOUBLE_SLASH))) return null;
  const expanded = rest === written ? written : path.join(os.homedir(), rest);
  let real = expanded;
  try {
    real = fs.realpathSync(expanded);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  if (!RULE_DIR_RE.test(real)) return null;
  const rules = Array.from(new Set([dirRule(written), ...(real === expanded ? [] : [dirRule(real)])]));
  return rules.every(isToolId) ? rules : null;
}

/** el deny que deja la lectura acotada en lo que amplían unos settings (ver cabecera); null si algo no se puede espejar. */
export function scopedReadOf(settings: unknown): string[] | null {
  if (!isObj(settings) || (settings.permissions !== undefined && !isObj(settings.permissions))) return null;
  const permissions = settings.permissions ?? {};
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  const reads = allow.filter((r): r is string => typeof r === 'string' && toolOf(r, [READ_TOOL]) !== undefined);
  const dirs = permissions.additionalDirectories ?? [];
  if (!Array.isArray(dirs) || reads.some((r) => !CONTEXT_FREE_READ_RE.test(r) || !isToolId(r))) return null;
  const dirRules = dirs.map(dirDeny);
  return dirRules.every((r) => r !== null) ? [...reads, ...(dirRules as string[][]).flat()] : null;
}

/** el deny de la lectura acotada en los settings de `files` (los que carga el run); null = Read sigue negada entera. */
export function scopedReadDeny(files: readonly string[]): string[] | null {
  const perFile = files.map((file) => {
    const read = readSettings(file, `${READ_TOOL} sigue negada entera`);
    return read === null ? null : scopedReadOf(read.settings);
  });
  return perFile.every((rules) => rules !== null) ? Array.from(new Set((perFile as string[][]).flat())) : null;
}

/**
 * settings que carga un run: el de usuario (CLAUDE_CONFIG_DIR o ~/.claude) siempre y, si no va con
 * `--setting-sources user`, los del proyecto y el local de su cwd.
 */
export function settingsFilesFor(cwd: string, userOnly: boolean): string[] {
  const user = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), SETTINGS_FILE);
  return userOnly ? [user] : [user, path.join(cwd, PROJECT_DIR, SETTINGS_FILE), path.join(cwd, PROJECT_DIR, LOCAL_SETTINGS_FILE)];
}

/** deny extra de un run: las reglas de `tools` del allow de cada settings que carga, espejadas. */
export function mirroredDeny(files: readonly string[], tools: readonly string[]): string[] {
  return Array.from(new Set(files.flatMap((file) => mirrorFile(file, tools))));
}
