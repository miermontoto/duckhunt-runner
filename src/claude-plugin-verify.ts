// verificar un plugin instalado de claude contra el git de su marketplace (t#652 c): el cli actualiza solo sus plugins
// (varias veces por semana en una máquina real) y eso cambiaba la huella de claude-config-integrity.ts, bloqueando las
// lecturas sin que ningún run hubiera tocado nada. un plugin cuya copia en la caché es idéntica, blob a blob, al árbol
// remoto del commit con que se instaló viene de su marketplace, no de un run.
// cómo:
// - el repo de confianza sale de known_marketplaces.json (github → https://github.com/<repo>.git; git → su url). ese
//   fichero entra en la huella: cambiar de marketplace o añadir uno bloquea igual.
// - el commit es el `gitCommitSha` de la instalación. si en ese commit el marketplace.json remoto declara el plugin con una
//   ruta relativa, se compara ese subárbol; si lo declara con `{source: url, url, sha}` (un repo aparte), se compara la
//   raíz de ese repo en ese sha. lo que se lee del marketplace sale siempre del remoto, nunca de la copia local.
// - un repo bare por url en el home del runner, con fetch superficial y sin blobs (`--filter=blob:none`): `ls-tree` da los
//   ids de los blobs y los de la caché se calculan en local (sha1 de `blob <n>\0<contenido>`), con el modo (ejecutable o
//   symlink). solo se baja el marketplace.json, a demanda.
// - lo generado en la copia (`node_modules`, `__pycache__`, `.in_use`) no se compara: no está en el repo.
// - todo fallo (sin red, un commit que no existe, un fichero de más o distinto, una fuente que no es git) es un no: la
//   lectura sigue bloqueada con el motivo. nunca lanza.
// non-goal: un marketplace comprometido en origen. la confianza es la del repo que la persona añadió.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { runnerHome } from './config.js';

const execFileP = promisify(execFile);

const VERIFY_SUBDIR = 'plugin-verify';
const MARKETPLACE_MANIFEST = '.claude-plugin/marketplace.json';
/** lo que el cli o el propio plugin generan dentro de su copia (por proceso, al instalar dependencias, al compilar): no
 *  viene de su repo, así que no se compara (la huella sí lo cuenta: claude-config-integrity.ts). */
export const PLUGIN_GENERATED: ReadonlySet<string> = new Set(['.in_use', 'node_modules', '__pycache__']);
/** los marcadores por proceso del cli en una copia instalada. */
export const IN_USE_DIR = '.in_use';
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
// owner/repo de github: ningún segmento empieza por punto (nada de `..`).
const GITHUB_REPO_RE = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;
const MODE = { file: '100644', exec: '100755', link: '120000' } as const;

/** una instalación de installed_plugins.json. */
export interface PluginInstall {
  // `<plugin>@<marketplace>`.
  key: string;
  installPath: string;
  gitCommitSha: string | null;
}

/** un marketplace de known_marketplaces.json: su fuente y dónde está su copia local. */
export interface KnownMarketplace {
  source?: { source?: unknown; repo?: unknown; url?: unknown };
  installLocation?: unknown;
}

export type PluginVerdict = { ok: true; anchor: string } | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** la url git de confianza de un marketplace, o null si su fuente no es un repo git. */
export function marketplaceRepoUrl(marketplace: KnownMarketplace | undefined): string | null {
  const source = marketplace?.source;
  if (source?.source === 'github' && typeof source.repo === 'string' && GITHUB_REPO_RE.test(source.repo)) return `https://github.com/${source.repo}.git`;
  if (source?.source === 'git' && typeof source.url === 'string' && source.url !== '') return source.url;
  return null;
}

const git = async (args: string[], cwd?: string): Promise<string> =>
  (
    await execFileP('git', cwd ? ['-C', cwd, ...args] : args, {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    })
  ).stdout;

/** el repo bare de una url (lo crea con su remoto promisor la primera vez). */
async function bareFor(url: string, root: string): Promise<string> {
  const dir = path.join(root, `${crypto.createHash('sha256').update(url).digest('hex').slice(0, 16)}.git`);
  if (!fs.existsSync(path.join(dir, 'HEAD'))) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    await git(['init', '-q', '--bare', dir]);
    await git(['remote', 'add', 'origin', url], dir);
    await git(['config', 'remote.origin.promisor', 'true'], dir);
    await git(['config', 'remote.origin.partialclonefilter', 'blob:none'], dir);
  }
  return dir;
}

/** trae `sha` (sin blobs) si no está ya. */
async function ensureCommit(dir: string, sha: string): Promise<void> {
  const have = await git(['cat-file', '-e', `${sha}^{commit}`], dir).then(
    () => true,
    () => false,
  );
  if (!have) await git(['fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', sha], dir);
}

/** ruta → `modo blob` del subárbol `sub` de `sha` (rutas relativas a `sub`). */
async function remoteTree(dir: string, sha: string, sub: string): Promise<Map<string, string>> {
  const prefix = sub === '' ? '' : `${sub}/`;
  const out = await git(['ls-tree', '-r', '-z', sha, '--', ...(sub === '' ? [] : [sub])], dir);
  return new Map(
    out
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, file] = line.split('\t') as [string, string];
        const [mode, , blob] = meta.split(' ') as [string, string, string];
        return [file.slice(prefix.length), `${mode} ${blob}`] as [string, string];
      }),
  );
}

const blobId = (content: Buffer): string => crypto.createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

/** ruta → `modo blob` de un directorio local (sin lo generado, PLUGIN_GENERATED), como los daría git. */
export function localTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) out.set(rel, `${MODE.link} ${blobId(Buffer.from(fs.readlinkSync(abs)))}`);
    else if (st.isDirectory())
      fs.readdirSync(abs)
        .filter((n) => !PLUGIN_GENERATED.has(n))
        .forEach((n) => walk(rel === '' ? n : `${rel}/${n}`));
    else out.set(rel, `${st.mode & 0o111 ? MODE.exec : MODE.file} ${blobId(fs.readFileSync(abs))}`);
  };
  walk('');
  return out;
}

// la primera diferencia entre dos árboles, o null.
function treeDiff(local: Map<string, string>, remote: Map<string, string>): string | null {
  const extra = [...local.keys()].find((k) => !remote.has(k));
  if (extra !== undefined) return `${extra} no está en el repo`;
  const missing = [...remote.keys()].find((k) => !local.has(k));
  if (missing !== undefined) return `falta ${missing}`;
  const changed = [...local.keys()].find((k) => local.get(k) !== remote.get(k));
  return changed === undefined ? null : `${changed} es distinto del repo`;
}

// el plugin `name` del marketplace.json remoto de `sha`, o null si no está o el commit no es de ese repo.
async function remotePluginDef(dir: string, sha: string, name: string): Promise<Obj | null> {
  const raw = await git(['cat-file', 'blob', `${sha}:${MARKETPLACE_MANIFEST}`], dir).catch(() => null);
  if (raw === null) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    // un marketplace.json roto en el remoto: no hay definición que creer.
    return null;
  }
  const plugins = isObj(manifest) && Array.isArray(manifest.plugins) ? manifest.plugins : [];
  return (plugins.find((p) => isObj(p) && p.name === name) as Obj | undefined) ?? null;
}

// `./plugins/x` → `plugins/x`; null si sale del repo.
function relativeSubdir(source: string): string | null {
  const norm = path.posix.normalize(source.replace(/^\.\//, ''));
  if (norm === '.' || norm === '') return '';
  return norm.startsWith('..') || path.posix.isAbsolute(norm) ? null : norm.replace(/\/$/, '');
}

/** verifica una instalación contra el git de su marketplace (ver cabecera). nunca lanza. */
export async function verifyPluginInstall(install: PluginInstall, marketplace: KnownMarketplace | undefined, root: string = path.join(runnerHome(), VERIFY_SUBDIR)): Promise<PluginVerdict> {
  const no = (reason: string): PluginVerdict => ({ ok: false, reason: `${install.key}: ${reason}` });
  try {
    const at = install.key.lastIndexOf('@');
    const name = install.key.slice(0, at);
    const url = marketplaceRepoUrl(marketplace);
    if (at <= 0 || url === null) return no('su marketplace no es un repo git conocido');
    const sha = install.gitCommitSha;
    if (sha === null || !SHA_RE.test(sha)) return no('la instalación no dice de qué commit sale');
    if (!fs.existsSync(install.installPath)) return no('no está su copia en la caché');
    const local = localTree(install.installPath);
    const market = await bareFor(url, root);
    // ruta relativa: el sha es un commit del propio marketplace.
    const inMarket = await ensureCommit(market, sha).then(
      () => remotePluginDef(market, sha, name),
      () => null,
    );
    if (inMarket !== null && typeof inMarket.source === 'string') {
      const sub = relativeSubdir(inMarket.source);
      if (sub === null) return no('su ruta en el marketplace sale del repo');
      const diff = treeDiff(local, await remoteTree(market, sha, sub));
      return diff === null ? { ok: true, anchor: `${url}@${sha.slice(0, 12)}:${sub || '.'}` } : no(diff);
    }
    // repo aparte: lo declara el marketplace.json del commit que tiene el marketplace en local (leído del remoto).
    const head = await marketplaceHead(marketplace);
    if (head === null) return no('no se sabe en qué commit está su marketplace');
    await ensureCommit(market, head);
    const def = await remotePluginDef(market, head, name);
    const src = def?.source;
    if (!isObj(src) || src.source !== 'url' || typeof src.url !== 'string' || (typeof src.sha === 'string' && src.sha !== sha)) {
      return no('el marketplace no declara este commit para el plugin');
    }
    const repo = await bareFor(src.url, root);
    await ensureCommit(repo, sha);
    const diff = treeDiff(local, await remoteTree(repo, sha, ''));
    return diff === null ? { ok: true, anchor: `${src.url}@${sha.slice(0, 12)}` } : no(diff);
  } catch (err) {
    return no(`no se pudo verificar (${(err as Error).message.split('\n')[0]})`);
  }
}

// el commit en que está la copia local de un marketplace: el HEAD de su clon o el `.gcs-sha` de uno descargado. es solo
// un puntero: lo que dice ese commit se lee del remoto.
async function marketplaceHead(marketplace: KnownMarketplace | undefined): Promise<string | null> {
  const location = typeof marketplace?.installLocation === 'string' ? marketplace.installLocation : null;
  if (location === null) return null;
  const gcs = path.join(location, '.gcs-sha');
  if (fs.existsSync(gcs)) {
    const sha = fs.readFileSync(gcs, 'utf8').trim();
    return SHA_RE.test(sha) ? sha : null;
  }
  const head = await git(['rev-parse', 'HEAD'], location).catch(() => null);
  return head !== null && SHA_RE.test(head.trim()) ? head.trim() : null;
}
