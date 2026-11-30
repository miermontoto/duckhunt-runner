// el mcp de la plataforma a través del daemon (t#652, canal endurecido de claude-token-channel.ts): el cli habla json-rpc
// con un servidor `{type: 'sdk'}` por su canal de control (control-channel.ts) y el daemon lo reenvía por http
// streamable a la url de la plataforma con el token per-run en la cabecera, que así nunca sale de su memoria.
// decisiones:
// - un POST por mensaje, con Accept json + sse: la sesión (mcp-session-id) se adopta de la primera respuesta que la trae
//   y se reenvía, y la versión del protocolo (mcp-protocol-version) es la que devolvió el initialize. lo mismo que hace
//   el cliente http del cli.
// - sin GET de sse: la plataforma de duckhunt es stateless y no empuja nada. una que sí lo haga pierde esas
//   notificaciones, nunca una respuesta.
// - el token no sigue redirecciones (redirect manual): un 3xx es un error más.
// - nunca lanza: un fallo de red, un http que no es 2xx o un cuerpo que no se entiende vuelve al cli como el error
//   json-rpc de esa petición (el agente lo ve como el fallo de una tool). el motivo lleva el status, nunca el cuerpo ni
//   las cabeceras (podrían reflejar el token). una notificación no espera respuesta: null.

import type { McpServer } from './claim.js';
import { JSONRPC_VERSION, rpcError } from './local/mcp.js';

/** un mensaje json-rpc tal como lo manda (o lo espera) el cli. */
export type JsonRpcMessage = Record<string, unknown>;

/** un servidor mcp de la plataforma visto desde el canal de control. */
export interface McpRelay {
  send(message: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage | null>;
}

const SESSION_HEADER = 'mcp-session-id';
const PROTOCOL_HEADER = 'mcp-protocol-version';
const ACCEPT = 'application/json, text/event-stream';
const SSE_TYPE = 'text/event-stream';
const INITIALIZE = 'initialize';
const HTTP_NO_CONTENT = new Set([202, 204]);
// error json-rpc interno (la spec reserva -32603 para los fallos del servidor).
const RPC_INTERNAL_ERROR = -32603;
// lo que cabe en una cabecera (la sesión y la versión vienen del servidor: una rara no rompe las peticiones siguientes).
const HEADER_VALUE_RE = /^[\x21-\x7e]{1,256}$/;
const SSE_DATA = 'data:';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

// los eventos de un cuerpo sse: el json de las líneas `data:` de cada uno (un evento acaba en una línea en blanco).
function sseMessages(text: string): unknown[] {
  const events = text.split(/\r?\n\r?\n/).map((block) =>
    block
      .split(/\r?\n/)
      .filter((l) => l.startsWith(SSE_DATA))
      .map((l) => l.slice(SSE_DATA.length).replace(/^ /, ''))
      .join('\n'),
  );
  return events.filter((d) => d !== '').flatMap((d) => {
    try {
      return [JSON.parse(d) as unknown];
    } catch {
      // un evento que no es json (un comentario, un keep-alive): no es una respuesta.
      return [];
    }
  });
}

// la respuesta json-rpc a `id` de un cuerpo (json suelto, un lote o sse), o null si no está.
function responseOf(body: string, sse: boolean, id: string | number): JsonRpcMessage | null {
  let candidates: unknown[];
  if (sse) candidates = sseMessages(body);
  else {
    try {
      const parsed = JSON.parse(body) as unknown;
      candidates = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return null;
    }
  }
  return (candidates.filter(isObj).find((m) => m.id === id && ('result' in m || 'error' in m)) as JsonRpcMessage | undefined) ?? null;
}

/** un servidor mcp de la plataforma (la url y el token del claim) servido por el daemon (ver cabecera). */
export class PlatformMcpProxy implements McpRelay {
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;

  constructor(
    private readonly server: Pick<McpServer, 'url' | 'token'>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage | null> {
    const id = isId(message.id) ? message.id : null;
    const isRequest = id !== null && typeof message.method === 'string';
    const fail = (why: string): JsonRpcMessage | null => (isRequest ? rpcError(id, RPC_INTERNAL_ERROR, `el mcp de la plataforma falló: ${why}`) : null);
    let res: Response;
    let body: string;
    try {
      res = await this.fetchImpl(this.server.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.server.token}`,
          'Content-Type': 'application/json',
          Accept: ACCEPT,
          ...(this.sessionId !== null ? { [SESSION_HEADER]: this.sessionId } : {}),
          ...(this.protocolVersion !== null ? { [PROTOCOL_HEADER]: this.protocolVersion } : {}),
        },
        body: JSON.stringify(message),
        redirect: 'manual',
        signal,
      });
      body = await res.text();
    } catch (err) {
      return fail((err as Error).message);
    }
    const session = res.headers.get(SESSION_HEADER);
    if (session !== null && HEADER_VALUE_RE.test(session)) this.sessionId = session;
    if (!res.ok) return fail(`HTTP ${res.status}`);
    if (!isRequest) return null;
    if (HTTP_NO_CONTENT.has(res.status)) return fail(`HTTP ${res.status} sin respuesta a una petición`);
    const reply = responseOf(body, (res.headers.get('content-type') ?? '').includes(SSE_TYPE), id);
    if (reply === null) return fail('la respuesta no trae la de esta petición');
    if (message.method === INITIALIZE && isObj(reply.result) && typeof reply.result.protocolVersion === 'string' && HEADER_VALUE_RE.test(reply.result.protocolVersion)) this.protocolVersion = reply.result.protocolVersion;
    return { ...reply, jsonrpc: JSONRPC_VERSION };
  }
}
