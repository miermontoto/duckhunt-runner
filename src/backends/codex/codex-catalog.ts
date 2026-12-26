// el catálogo de modelos de codex (t#440 P12, backend-catalog.ts): model/list de un app-server de un solo uso, con el
// home del catálogo (sin config: el cli por defecto) y la auth de la persona enlazada como en los runs, así la lista es
// la de SU cuenta. fuera de la guarda de esquema: es una lectura, y cada modelo se valida aquí (id y esfuerzos como
// strings); lo que no tiene forma se descarta.

import { spawn } from 'node:child_process';
import type { BackendModel } from '../backend-catalog.js';
import { CodexRpc } from './codex-rpc.js';
import { CODEX_APP_SERVER_ARGS, CODEX_CLIENT_NAME } from './codex-render.js';

const MODEL_LIST = 'model/list';
const CLOSED = 'closed';
const PAGE_LIMIT = 100;
const PAGES_MAX = 5;
/** lo que espera una lectura entera antes de cortar el proceso. */
export const CODEX_CATALOG_TIMEOUT_MS = 30_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** los modelos de una página de model/list (los ocultos no: el selector de codex tampoco los ofrece). */
export function codexModelsOf(result: unknown): { models: BackendModel[]; next: string | null } {
  const data = isObj(result) && Array.isArray(result.data) ? result.data.filter(isObj) : [];
  const models = data
    .filter((m) => m.hidden !== true)
    .map((m) => ({
      id: str(m.model) ?? str(m.id) ?? '',
      efforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e) => (isObj(e) ? str(e.reasoningEffort) : null)).filter((e): e is string => e !== null),
      isDefault: m.isDefault === true,
    }))
    .filter((m) => m.id !== '');
  return { models, next: isObj(result) ? str(result.nextCursor) : null };
}

/** un app-server de un solo uso con el home `home` y la sesión ya saludada para `use`; lanza si no contesta a tiempo. */
export async function withCodexServer<T>(command: string, home: string, clientVersion: string, use: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  const child = spawn(command, [...CODEX_APP_SERVER_ARGS], { env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), CODEX_CATALOG_TIMEOUT_MS);
  const rpc = new CodexRpc(child.stdout, child.stdin, { onNotification: () => {} });
  child.on('exit', () => rpc.abort(CLOSED));
  child.on('error', () => rpc.abort(CLOSED));
  try {
    await rpc.initialize({ clientInfo: { name: CODEX_CLIENT_NAME, version: clientVersion }, capabilities: { experimentalApi: true } });
    return await use(rpc);
  } finally {
    clearTimeout(timer);
    rpc.abort(CLOSED);
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

/** lee el catálogo con `command` y el home `home`; lanza si el app-server no contesta a tiempo. */
export const readCodexCatalog = (command: string, home: string, clientVersion: string): Promise<BackendModel[]> =>
  withCodexServer(command, home, clientVersion, async (rpc) => {
    const models: BackendModel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < PAGES_MAX; page++) {
      const read = codexModelsOf(await rpc.request(MODEL_LIST, { limit: PAGE_LIMIT, ...(cursor !== null ? { cursor } : {}) }));
      models.push(...read.models);
      cursor = read.next;
      if (cursor === null) break;
    }
    return models;
  });
