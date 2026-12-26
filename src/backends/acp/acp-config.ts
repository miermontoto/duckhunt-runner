// el modelo y el esfuerzo de un agente acp (t#440 P12) por las opciones de configuración de su sesión (configOptions de
// session/new, cambiadas con session/set_config_option): el catálogo (los valores de `model` y, por modelo, los de
// `effort`) y lo que pide el claim aplicado a la sesión del segmento.
// decisiones:
// - el catálogo se lee en una sesión de un solo uso, que se borra al acabar (session/delete): sin prompt, no toca la
//   cuenta de la persona ni deja rastro en su historial.
// - los esfuerzos dependen del modelo: se leen poniendo cada uno en la sesión del catálogo.
// - aplicar es best-effort: un modelo o un esfuerzo que el agente rechaza queda en el log y el turno corre con lo suyo.

import { spawn } from 'node:child_process';
import type { RunEffort } from '../../vendor/runner-protocol/index.js';
import { nearestEffort, type BackendModel } from '../backend-catalog.js';
import { ACP_ABORT, AcpRpc } from './acp-rpc.js';

/** las opciones de sesión que se tocan y el método que las cambia. */
export const ACP_CONFIG = { model: 'model', effort: 'effort' } as const;
export const ACP_SET_CONFIG = 'session/set_config_option';
const SESSION_DELETE = 'session/delete';
const SESSION_UPDATE = 'session/update';
/** lo que espera una lectura entera del catálogo antes de cortar el proceso. */
export const ACP_CATALOG_TIMEOUT_MS = 60_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** una opción select de la sesión (en un resultado con `configOptions`): su valor vigente y los posibles; null si no está. */
export function acpOption(result: unknown, id: string): { current: string | null; values: string[] } | null {
  const options = isObj(result) && Array.isArray(result.configOptions) ? result.configOptions.filter(isObj) : [];
  const own = options.find((o) => o.id === id);
  if (!own) return null;
  const values = (Array.isArray(own.options) ? own.options : []).map((o) => (isObj(o) ? str(o.value) : null)).filter((v): v is string => v !== null);
  return { current: str(own.currentValue), values };
}

/** cómo lanzar el agente para leer su catálogo. */
export interface AcpCatalogSpawn {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  clientVersion: string;
  protocolVersion: number;
  clientName: string;
}

/** abre una sesión de un solo uso (ver cabecera) para `use` y la borra; `onUpdate` recibe sus session/update. lanza si el
 *  agente no contesta a tiempo. */
export async function withAcpSession<T>(s: AcpCatalogSpawn, onUpdate: (update: Obj) => void, use: (rpc: AcpRpc, sessionId: string, opened: unknown) => Promise<T>): Promise<T> {
  const child = spawn(s.command, [...s.args], { cwd: s.cwd, env: s.env, stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), ACP_CATALOG_TIMEOUT_MS);
  const rpc = new AcpRpc(child.stdout, child.stdin, { onNotification: (method, params) => (method === SESSION_UPDATE && isObj(params) && isObj(params.update) ? onUpdate(params.update) : undefined) });
  child.on('exit', () => rpc.abort(ACP_ABORT.closed));
  child.on('error', () => rpc.abort(ACP_ABORT.closed));
  let sessionId: string | null = null;
  try {
    await rpc.request('initialize', { protocolVersion: s.protocolVersion, clientCapabilities: {}, clientInfo: { name: s.clientName, version: s.clientVersion } });
    const opened = await rpc.request('session/new', { cwd: s.cwd, mcpServers: [] });
    sessionId = isObj(opened) ? str(opened.sessionId) : null;
    if (sessionId === null) throw new Error('el agente no dio sesión');
    return await use(rpc, sessionId, opened);
  } finally {
    clearTimeout(timer);
    if (sessionId !== null && rpc.aborted === null) await rpc.request(SESSION_DELETE, { sessionId }).catch(() => undefined);
    rpc.abort(ACP_ABORT.closed);
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

/** lee el catálogo (ver cabecera); lanza si el agente no contesta a tiempo o no tiene la opción `model`. */
export const readAcpCatalog = (s: AcpCatalogSpawn): Promise<BackendModel[]> =>
  withAcpSession(s, () => {}, async (rpc, sessionId, opened) => {
    const model = acpOption(opened, ACP_CONFIG.model);
    if (model === null) throw new Error('el agente no ofrece la opción model en su sesión');
    const models: BackendModel[] = [];
    for (const id of model.values) {
      const set = id === model.current ? opened : await rpc.request(ACP_SET_CONFIG, { sessionId, configId: ACP_CONFIG.model, value: id }).catch(() => null);
      if (set === null) continue;
      models.push({ id, efforts: acpOption(set, ACP_CONFIG.effort)?.values ?? [], isDefault: id === model.current });
    }
    return models;
  });

/** pone en la sesión el modelo y el esfuerzo pedidos (ver cabecera): lo que no se pudo aplicar y las opciones que
 *  quedan (las del último cambio, o las de la sesión). */
export async function applyAcpConfig(
  rpc: Pick<AcpRpc, 'request'>,
  sessionId: string,
  opened: unknown,
  asked: { model: string | null; effort: RunEffort | null },
): Promise<{ failed: string[]; config: unknown }> {
  const failed: string[] = [];
  let current = opened;
  const model = acpOption(current, ACP_CONFIG.model);
  if (asked.model !== null && model?.current !== asked.model) {
    current = await rpc.request(ACP_SET_CONFIG, { sessionId, configId: ACP_CONFIG.model, value: asked.model }).catch((err: Error) => {
      failed.push(`model ${asked.model}: ${err.message}`);
      return current;
    });
  }
  const effort = acpOption(current, ACP_CONFIG.effort);
  const level = asked.effort !== null && effort !== null ? nearestEffort(asked.effort, effort.values) : null;
  if (asked.effort !== null && level === null) failed.push(`effort ${asked.effort}: el modelo no lo tiene`);
  if (level !== null && effort?.current !== level) {
    current = await rpc.request(ACP_SET_CONFIG, { sessionId, configId: ACP_CONFIG.effort, value: level }).catch((err: Error) => {
      failed.push(`effort ${level}: ${err.message}`);
      return current;
    });
  }
  return { failed, config: current };
}
