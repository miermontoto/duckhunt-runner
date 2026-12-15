// el CODEX_HOME de cada conversación (t#440 P7a): <runnerHome>/backends/codex/<plataforma>.<run> (0700), nunca el
// ~/.codex de la persona ni uno compartido por plataforma. su config.toml la escribe el driver en cada segmento: borra
// el anterior, crea el nuevo en exclusiva (wx, 0600) y lo verifica por hash al releerlo; un home que no está como se
// dejó (otro modo, un symlink, otro dueño, instrucciones plantadas) lanza.
// valores fijados en todo run: hooks, plugins, apps, multi_agent(_v2), memories, view_image y daemon_auto_start off; las
// skills empaquetadas off; web_search off salvo que el toolset conceda web; el shell hereda el env del run tal cual
// (shell_environment_policy.inherit = all); cada raíz del run, proyecto NO de confianza. con `projectDocs` false
// (lectura) el AGENTS.md del repo no se carga (project_doc_max_bytes = 0); sin shell, shell_tool off.
// el sandbox es un perfil de permisos con nombre (t#440 P7c): `default_permissions` y `[permissions.<id>.filesystem]`
// (ruta → read | write | none; `:workspace_roots` las raíces del hilo) y `[permissions.<id>.network]` (`enabled`).
// decisiones:
// - nombres verificados con `--strict-config` contra codex-cli 0.172.0 (una clave que no conoce hace fallar el arranque).
//   salvo DENTRO de `[permissions.<id>]`: ahí una clave mal escrita se ignora sin error, así que las de perfil solo
//   valen probadas por comportamiento (G2, G10 y G13 de `backends verify codex`), nunca porque el config cargue.
// - nunca escribe AGENTS.md, skills ni hooks; un AGENTS.md en el home (instrucciones globales de codex) es un error.
// non-goals: la auth enlazada (decisión 6: en sombra no hace falta), el GC de homes (P8) y el estado de codex (sesiones,
// sqlite) que el home acumulará cuando corra de verdad.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backendsRoot, PLATFORM_ID_RE } from '../../paths.js';

const CODEX_DIR = 'codex';
// el home con el que se lee el catálogo de modelos (t#440 P12).
const CODEX_CATALOG_DIR = 'codex-catalog';
export const CODEX_CONFIG_FILE = 'config.toml';
const HOME_DIR_MODE = 0o700;
const CONFIG_FILE_MODE = 0o600;
const MODE_BITS = 0o777;
// el id de un run en una ruta: el del cable, sin separadores.
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// instrucciones globales de codex en su home: nunca las pone el driver.
const PLANTED_INSTRUCTIONS = ['AGENTS.md', 'AGENTS.override.md'] as const;

/** los switches de features que el driver fija a off en todo run (ver cabecera). */
export const CODEX_PINNED_FEATURES_OFF = ['hooks', 'plugins', 'apps', 'multi_agent', 'multi_agent_v2', 'memories', 'view_image', 'daemon_auto_start'] as const;

/** el acceso de una ruta en un perfil de permisos. */
export const CODEX_FS_ACCESS = { read: 'read', write: 'write', none: 'none' } as const;
export type CodexFsAccess = (typeof CODEX_FS_ACCESS)[keyof typeof CODEX_FS_ACCESS];
/** las raíces del hilo (el cwd) en un perfil. */
export const CODEX_WORKSPACE_ROOTS = ':workspace_roots';
// el id de un perfil va tal cual en una clave de tabla toml.
const PROFILE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** un perfil de permisos: rutas con su acceso (las más concretas mandan) y si los comandos tienen red. */
export interface CodexPermissionProfile {
  id: string;
  filesystem: readonly (readonly [string, CodexFsAccess])[];
  network: boolean;
}

/** lo que cambia de un run a otro en su config. */
export interface CodexHomeConfig {
  web: boolean;
  shell: boolean;
  // ¿carga codex el AGENTS.md de las raíces? false en lectura.
  projectDocs: boolean;
  // cwd y repos adicionales: todos `untrusted`.
  roots: readonly string[];
  permissions: CodexPermissionProfile;
}

/** string básico de toml: comillas, barra y controles escapados. */
export const tomlString = (s: string): string =>
  `"${s.replace(/[\\"\u0000-\u001f\u007f]/g, (c) => (c === '\\' ? '\\\\' : c === '"' ? '\\"' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))}"`;

const profileTable = (id: string, section: 'filesystem' | 'network'): string => `[permissions.${id}.${section}]`;

/** las tablas toml de un perfil (lanza con un id que no cabe en una clave). */
export function renderPermissionsToml(p: CodexPermissionProfile): string[] {
  if (!PROFILE_ID_RE.test(p.id)) throw new Error(`id de perfil de codex inválido: ${JSON.stringify(p.id)}`);
  return [
    '',
    profileTable(p.id, 'filesystem'),
    ...p.filesystem.map(([where, access]) => `${tomlString(where)} = ${tomlString(access)}`),
    '',
    profileTable(p.id, 'network'),
    `enabled = ${p.network}`,
  ];
}

const DEFAULT_PERMISSIONS_RE = /^default_permissions = "([^"]*)"$/m;
const FS_ENTRY_RE = /^("(?:[^"\\]|\\.)*") = "([a-z]+)"$/;
const NETWORK_ENABLED_RE = /^enabled = (true|false)$/;

/** lo que un config.toml dice del perfil `id` (el auto-chequeo lee el texto, que es lo que lee codex). */
export function readCodexProfile(config: string, id: string): { defaultPermissions: string | null; filesystem: [string, string][]; network: boolean | null } {
  const lines = config.split('\n');
  // las líneas de una tabla: desde su cabecera hasta la siguiente.
  const table = (header: string): string[] => {
    const start = lines.indexOf(header);
    if (start < 0) return [];
    const end = lines.findIndex((l, i) => i > start && l.startsWith('['));
    return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim() !== '');
  };
  const filesystem = table(profileTable(id, 'filesystem')).flatMap((l): [string, string][] => {
    const m = FS_ENTRY_RE.exec(l);
    return m ? [[JSON.parse(m[1]!) as string, m[2]!]] : [[l, '']];
  });
  const network = table(profileTable(id, 'network')).map((l) => NETWORK_ENABLED_RE.exec(l));
  return {
    defaultPermissions: DEFAULT_PERMISSIONS_RE.exec(config)?.[1] ?? null,
    filesystem,
    network: network.length === 1 && network[0] ? network[0][1] === 'true' : null,
  };
}

/** el config.toml de un run (ver cabecera). puro: mismo input, mismo texto. */
export function renderCodexConfig(c: CodexHomeConfig): string {
  const roots = [...new Set(c.roots)].sort();
  return [
    `default_permissions = ${tomlString(c.permissions.id)}`,
    `web_search = ${tomlString(c.web ? 'live' : 'disabled')}`,
    ...(c.projectDocs ? [] : ['project_doc_max_bytes = 0']),
    '',
    '[features]',
    ...CODEX_PINNED_FEATURES_OFF.map((f) => `${f} = false`),
    ...(c.shell ? [] : ['shell_tool = false']),
    '',
    '[skills.bundled]',
    'enabled = false',
    '',
    '[shell_environment_policy]',
    'inherit = "all"',
    ...roots.flatMap((r) => ['', `[projects.${tomlString(r)}]`, 'trust_level = "untrusted"']),
    ...renderPermissionsToml(c.permissions),
    '',
  ].join('\n');
}

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

/** el home de una conversación (sin crearlo); lanza si la plataforma o el run no caben en una ruta. */
export function codexHomePath(platform: string, runId: string): string {
  if (!PLATFORM_ID_RE.test(platform) || !RUN_ID_RE.test(runId)) throw new Error(`conversación sin home de codex: ${JSON.stringify(`${platform}.${runId}`)}`);
  return path.join(backendsRoot(), CODEX_DIR, `${platform}.${runId}`);
}

// un directorio 0700 propio que no es un symlink (lo crea si no está y lo cierra si estaba abierto).
function ownedDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: HOME_DIR_MODE });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`home de codex no es un directorio: ${dir}`);
  if (process.getuid !== undefined && st.uid !== process.getuid()) throw new Error(`home de codex de otro usuario: ${dir}`);
  if ((st.mode & MODE_BITS) !== HOME_DIR_MODE) fs.chmodSync(dir, HOME_DIR_MODE);
}

/** el home del catálogo de modelos (codex-catalog.ts): 0700, sin config propio (el cli por defecto) y fuera de los de
 *  las conversaciones (el gc no lo mira). */
export function codexCatalogHome(): string {
  const dir = path.join(backendsRoot(), CODEX_CATALOG_DIR);
  [path.dirname(dir), dir].forEach(ownedDir);
  return dir;
}

/** comprueba que el home sigue como lo dejó el driver: 0700, su config con ese hash y sin instrucciones plantadas. */
export function verifyCodexHome(dir: string, configSha256: string): void {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (st.mode & MODE_BITS) !== HOME_DIR_MODE) throw new Error(`home de codex con otro modo: ${dir}`);
  const file = path.join(dir, CODEX_CONFIG_FILE);
  const fst = fs.lstatSync(file);
  if (!fst.isFile() || (fst.mode & MODE_BITS) !== CONFIG_FILE_MODE) throw new Error(`config de codex con otro modo: ${file}`);
  if (sha256(fs.readFileSync(file)) !== configSha256) throw new Error(`config de codex cambiada: ${file}`);
  const planted = PLANTED_INSTRUCTIONS.filter((f) => fs.existsSync(path.join(dir, f)));
  if (planted.length > 0) throw new Error(`instrucciones en el home de codex que no puso el driver: ${planted.join(', ')}`);
}

/** reescribe el config.toml del home (borrar + crear en exclusiva) y lo verifica; devuelve su hash. */
export function writeCodexHome(dir: string, config: string): string {
  [path.dirname(path.dirname(dir)), path.dirname(dir), dir].forEach(ownedDir);
  const file = path.join(dir, CODEX_CONFIG_FILE);
  fs.rmSync(file, { force: true });
  const fd = fs.openSync(file, 'wx', CONFIG_FILE_MODE);
  try {
    fs.writeFileSync(fd, config);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const sha = sha256(config);
  verifyCodexHome(dir, sha);
  return sha;
}

/** las rutas negadas que el perfil puede llevar: sin los symlinks (bwrap no monta sobre uno: «Can't mount on symlink
 *  destination», y todo comando falla). osReadDenyPaths ya trae el destino real de cada uno, que es el que se niega. */
export const sandboxDenyPaths = (paths: readonly string[]): string[] => paths.filter((p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() !== true);

/** el hash del config.toml que se escribiría (para el plan, sin tocar disco). */
export const codexConfigSha256 = (config: string): string => sha256(config);
