// las tools de lectura de un run de lectura de codex (t#440 P9): sin shell (ejecutaría código del repo), codex lee con
// Read, Grep y Glob, que sirve el daemon como `dynamicTools`. lo que leen está acotado aquí, no en el modelo:
// - solo dentro de las raíces del run (el cwd y sus repos adicionales) y nunca en una ruta negada
//   (secret-paths.ts::osReadDenyPaths), comparando rutas reales: un symlink que sale de la raíz no lleva a ningún sitio.
// - Grep y Glob con ripgrep, argv fijo: `--no-config` (ni RIPGREP_CONFIG_PATH ni `--pre`), sin seguir symlinks, con
//   topes de resultados y de tiempo, y el env mínimo.
// - lo que devuelven va con topes (líneas, bytes), como el Read de claude.
// decisiones:
// - nunca lanza: un error vuelve al modelo como `success: false` con su motivo (sin rutas fuera de las raíces).
// non-goals: escribir (un run de lectura no escribe) y la shell de lectura (git log…): fuera de codex hasta que se pueda
// acotar sin ejecutar nada del repo.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CodexDynamicTool } from './codex-render.js';
import { codexToolError, type CodexToolCall } from './codex-rpc.js';
import type { Json } from './codex-schema.js';

const execFileP = promisify(execFile);
/** los nombres de las tools de lectura (los del vocabulario canónico). */
export const CODEX_READ_TOOL = { read: 'Read', grep: 'Grep', glob: 'Glob' } as const;
const READ_DEFAULT_LINES = 2000;
const READ_MAX_BYTES = 256 * 1024;
const LINE_MAX_CHARS = 2000;
const SEARCH_MAX_RESULTS = 200;
const SEARCH_TIMEOUT_MS = 30_000;
const SEARCH_MAX_BUFFER = 4 * 1024 * 1024;
const RG = 'rg';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : fallback);
const text = (t: string): Json => ({ contentItems: [{ type: 'inputText', text: t }], success: true });

// ¿está `p` en `dir` o debajo?
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/** las tools de lectura que ve codex. */
export const CODEX_READ_TOOLS: readonly CodexDynamicTool[] = [
  {
    type: 'function',
    name: CODEX_READ_TOOL.read,
    description: 'Read a text file inside the run directories. Returns numbered lines.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 } }, required: ['file_path'], additionalProperties: false },
  },
  {
    type: 'function',
    name: CODEX_READ_TOOL.grep,
    description: 'Search file contents with a regular expression (ripgrep) inside the run directories. Returns path:line:text.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, ignore_case: { type: 'boolean' } }, required: ['pattern'], additionalProperties: false },
  },
  {
    type: 'function',
    name: CODEX_READ_TOOL.glob,
    description: 'List files matching a glob pattern inside the run directories.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
  },
];

/** las tools de lectura de un run (ver cabecera). */
export class CodexReadTools {
  private readonly roots: string[];
  private readonly deny: string[];

  constructor(roots: readonly string[], deny: readonly string[]) {
    this.roots = roots.map((r) => fs.realpathSync(r));
    this.deny = deny.map((d) => path.resolve(d));
  }

  /** ¿es una de las suyas? */
  static has(tool: string): boolean {
    return Object.values(CODEX_READ_TOOL).includes(tool as (typeof CODEX_READ_TOOL)[keyof typeof CODEX_READ_TOOL]);
  }

  // la ruta real de `p` (relativa al cwd del run) si está en una raíz y no en una negada; si no, null.
  resolve(p: string | null): string | null {
    const raw = path.resolve(this.roots[0]!, p ?? '.');
    let real: string;
    try {
      real = fs.realpathSync(raw);
    } catch {
      return null;
    }
    if (!this.roots.some((r) => within(real, r))) return null;
    return this.deny.some((d) => within(real, d) || within(raw, d)) ? null : real;
  }

  /** atiende una llamada a Read, Grep o Glob; nunca lanza. */
  async call(call: Pick<CodexToolCall, 'tool' | 'arguments'>): Promise<Json> {
    const args = isObj(call.arguments) ? call.arguments : {};
    try {
      if (call.tool === CODEX_READ_TOOL.read) return this.read(args);
      if (call.tool === CODEX_READ_TOOL.grep) return await this.search(args, false);
      if (call.tool === CODEX_READ_TOOL.glob) return await this.search(args, true);
      return codexToolError(`tool desconocida: ${call.tool}`);
    } catch (err) {
      return codexToolError((err as Error).message);
    }
  }

  private read(args: Obj): Json {
    const file = this.resolve(str(args.file_path));
    if (file === null) return codexToolError('fuera de los directorios del run, o no existe');
    const st = fs.statSync(file);
    if (st.isDirectory()) return text(fs.readdirSync(file).sort().join('\n'));
    const fd = fs.openSync(file, 'r');
    let buf: Buffer;
    try {
      buf = Buffer.alloc(Math.min(st.size, READ_MAX_BYTES));
      fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (buf.includes(0)) return codexToolError('fichero binario');
    const offset = int(args.offset, 0);
    const limit = int(args.limit, READ_DEFAULT_LINES);
    const lines = buf.toString('utf8').split('\n').slice(offset, offset + limit);
    return text(lines.map((l, i) => `${offset + i + 1}\t${l.slice(0, LINE_MAX_CHARS)}`).join('\n') + (st.size > READ_MAX_BYTES ? '\n[recortado]' : ''));
  }

  // Grep (`files` false) o Glob (true) con ripgrep (ver cabecera).
  private async search(args: Obj, files: boolean): Promise<Json> {
    const pattern = str(args.pattern);
    if (pattern === null) return codexToolError('falta pattern');
    const where = this.resolve(str(args.path));
    if (where === null) return codexToolError('fuera de los directorios del run, o no existe');
    const glob = files ? pattern : str(args.glob);
    const argv = [
      '--no-config',
      '--no-follow',
      '--color',
      'never',
      ...(files ? ['--files'] : ['--line-number', '--no-heading', '--max-columns', String(LINE_MAX_CHARS), ...(args.ignore_case === true ? ['-i'] : []), '-e', pattern]),
      ...(glob !== null ? ['--glob', glob] : []),
      '--',
      where,
    ];
    let out = '';
    try {
      out = (await execFileP(RG, argv, { timeout: SEARCH_TIMEOUT_MS, maxBuffer: SEARCH_MAX_BUFFER, env: { PATH: process.env.PATH ?? '' } })).stdout;
    } catch (err) {
      // rg sale con 1 sin coincidencias: no es un error.
      const e = err as { code?: number; stdout?: string };
      if (e.code !== 1) throw new Error('la búsqueda falló');
      out = e.stdout ?? '';
    }
    // nada de lo que se devuelve puede estar en una ruta negada (un dir negado dentro de la raíz).
    const lines = out.split('\n').filter((l) => l !== '' && !this.deny.some((d) => within(l.split(':')[0]!, d)));
    const shown = lines.slice(0, SEARCH_MAX_RESULTS).map((l) => (l.startsWith(this.roots[0]!) ? path.relative(this.roots[0]!, l.split(':')[0]!) + l.slice(l.split(':')[0]!.length) : l));
    return text(shown.join('\n') + (lines.length > SEARCH_MAX_RESULTS ? `\n[${lines.length - SEARCH_MAX_RESULTS} más]` : '') || '(sin resultados)');
  }
}
