// las tools de la plataforma en un run de codex (t#440 P8): el daemon las lista de su servidor mcp (la url y el token
// per-run del claim, por PlatformMcpProxy) y se las da a codex como `dynamicTools` de thread/start; cada item/tool/call
// vuelve al daemon, que la reenvía con el token. así el token nunca entra en codex: ni en su argv, ni en su env, ni en
// su home (G1 de `backends verify codex`).
// decisiones:
// - solo las que concede el toolset (`platformTools`), con un nombre que codex acepta como función; una repetida entre
//   servidores, la del primero (el de la plataforma del run va delante).
// - una llamada a una tool que no se listó, o con argumentos que no son un objeto, falla sin salir de la máquina.
// - el resultado vuelve como texto (`inputText`) o imagen (`inputImage`, un adjunto o la captura de un navegador); lo
//   demás (recursos, audio) se dice, no se pasa.
// - las tools de los recursos del run (navegador, lectura s3: local-mcp-tools.ts) se contestan igual (localToolHandler).
// - nunca lanza: un fallo del servidor es `success: false` con su motivo (sin el cuerpo ni cabeceras: PlatformMcpProxy).
// non-goals: la paginación más allá de MAX_PAGES.

import type { McpServer } from '../../claim.js';
import { JSONRPC_VERSION } from '../../local/mcp.js';
import type { LocalMcpTools } from '../../local-mcp-tools.js';
import { PlatformMcpProxy, type JsonRpcMessage } from '../../platform-mcp-proxy.js';
import type { CodexDynamicTool } from './codex-render.js';
import { codexToolError, type CodexToolCall, type CodexToolHandler } from './codex-rpc.js';
import type { Json } from './codex-schema.js';

// la versión del protocolo mcp con la que el daemon se presenta (la plataforma contesta la suya).
const MCP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'duckhunt-runner-codex', version: '1' };
const LIST_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 300_000;
const MAX_PAGES = 10;
// el nombre de una función para el modelo.
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NON_TEXT = (type: string): string => `[contenido ${type} omitido]`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** las tools de la plataforma de un segmento (ver cabecera). */
export class CodexPlatformTools {
  private readonly byName = new Map<string, PlatformMcpProxy>();
  private nextId = 1;

  private constructor(readonly tools: readonly CodexDynamicTool[]) {}

  /** lista las tools concedidas de cada servidor; lanza si el de la plataforma no contesta (sin él no hay respuesta). */
  static async open(servers: readonly Pick<McpServer, 'url' | 'token'>[], allowed: readonly string[], fetchImpl: typeof fetch = fetch): Promise<CodexPlatformTools> {
    const wanted = new Set(allowed.filter((n) => TOOL_NAME_RE.test(n)));
    const listed: [CodexDynamicTool, PlatformMcpProxy][] = [];
    for (const server of servers) {
      // i/o secuencial: el orden de los servidores decide quién gana un nombre repetido.
      const proxy = new PlatformMcpProxy(server, fetchImpl);
      const tools = await listTools(proxy);
      listed.push(...tools.filter((t) => wanted.has(t.name) && !listed.some(([l]) => l.name === t.name)).map((t): [CodexDynamicTool, PlatformMcpProxy] => [t, proxy]));
    }
    const out = new CodexPlatformTools(listed.map(([t]) => t));
    listed.forEach(([t, proxy]) => out.byName.set(t.name, proxy));
    return out;
  }

  /** atiende item/tool/call (CodexRpcOptions.tools). */
  readonly handler: CodexToolHandler = async (call: CodexToolCall): Promise<Json> => {
    const proxy = this.byName.get(call.tool);
    if (proxy === undefined) return codexToolError(`la tool ${call.tool} no es de este run`);
    if (!isObj(call.arguments)) return codexToolError('los argumentos de una tool son un objeto');
    const reply = await proxy.send({ jsonrpc: JSONRPC_VERSION, id: this.nextId++, method: 'tools/call', params: { name: call.tool, arguments: call.arguments } }, AbortSignal.timeout(CALL_TIMEOUT_MS));
    return resultOf(reply);
  };
}

// una petición al servidor; lanza con su error.
async function request(proxy: PlatformMcpProxy, id: number, method: string, params: Obj): Promise<Obj> {
  const reply = await proxy.send({ jsonrpc: JSONRPC_VERSION, id, method, params }, AbortSignal.timeout(LIST_TIMEOUT_MS));
  if (reply === null || !isObj(reply.result)) throw new Error(`el mcp de la plataforma no contestó a ${method}${isObj(reply?.error) && typeof reply.error.message === 'string' ? `: ${reply.error.message}` : ''}`);
  return reply.result;
}

// las tools de un servidor como DynamicToolSpec.
async function listTools(proxy: PlatformMcpProxy): Promise<CodexDynamicTool[]> {
  await request(proxy, 1, 'initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
  await proxy.send({ jsonrpc: JSONRPC_VERSION, method: 'notifications/initialized' }, AbortSignal.timeout(LIST_TIMEOUT_MS));
  const tools: CodexDynamicTool[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await request(proxy, page + 2, 'tools/list', cursor !== null ? { cursor } : {});
    (Array.isArray(result.tools) ? result.tools : []).filter(isObj).forEach((t) => {
      if (typeof t.name === 'string' && TOOL_NAME_RE.test(t.name)) tools.push({ type: 'function', name: t.name, description: typeof t.description === 'string' ? t.description : '', inputSchema: isObj(t.inputSchema) ? t.inputSchema : { type: 'object' } });
    });
    cursor = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : null;
    if (cursor === null) break;
  }
  return tools;
}

// la respuesta de tools/call como DynamicToolCallResponse.
function resultOf(reply: JsonRpcMessage | null): Json {
  if (reply === null) return codexToolError('el mcp de la plataforma no contestó');
  if (isObj(reply.error)) return codexToolError(typeof reply.error.message === 'string' ? reply.error.message : 'error del mcp de la plataforma');
  return contentOf(isObj(reply.result) ? reply.result : {});
}

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/;
// un bloque de contenido mcp como DynamicToolCallOutputContentItem.
function contentItem(c: Obj): { type: string; text: string } | { type: string; imageUrl: string } {
  if (c.type === 'text' && typeof c.text === 'string') return { type: 'inputText', text: c.text };
  if (c.type === 'image' && typeof c.data === 'string' && typeof c.mimeType === 'string' && IMAGE_MIME_RE.test(c.mimeType)) return { type: 'inputImage', imageUrl: `data:${c.mimeType};base64,${c.data}` };
  return { type: 'inputText', text: NON_TEXT(String(c.type)) };
}

// el resultado de tools/call como DynamicToolCallResponse.
function contentOf(result: Obj): Json {
  const content = (Array.isArray(result.content) ? result.content : []).filter(isObj);
  return { contentItems: content.map(contentItem), success: result.isError !== true };
}

/** atiende las tools de los recursos del run (ver cabecera). */
export const localToolHandler =
  (local: LocalMcpTools): CodexToolHandler =>
  async (call) =>
    isObj(call.arguments) ? contentOf(await local.call(call.tool, call.arguments)) : codexToolError('los argumentos de una tool son un objeto');
