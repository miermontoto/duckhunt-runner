// el canal de control de claude por stdio (t#652, el canal endurecido de claude-token-channel.ts): el lado del daemon del
// protocolo stream-json del cli. lo que el cli pide por stdout como `control_request` se contesta por su stdin con un
// `control_response` del mismo request_id:
// - `can_use_tool` (--permission-prompt-tool stdio): la petición de permiso, que el daemon hace a la plataforma en su
//   propio proceso (permission-server.ts::askPermission) con el token per-run que solo él tiene. la respuesta es la de
//   la tool de permisos de siempre: {behavior: allow, updatedInput} con la entrada original, o {behavior: deny, message}.
// - `mcp_message` (los servidores `{type: 'sdk'}` del mcp-config): un mensaje json-rpc para el mcp de la plataforma, que
//   reenvía su relé (platform-mcp-proxy.ts) y vuelve en `{mcp_response}`. a una notificación se le acusa recibo con la
//   respuesta vacía que espera el cli (la del agent sdk).
// - `control_cancel_request`: aborta la petición en vuelo; su respuesta ya no se escribe.
// verificado con el cli 2.1.332, sin `initialize` (claude-token-channel.ts).
// decisiones:
// - la salida del cli se trata como no fiable: un servidor que no es de la plataforma de este segmento, un can_use_tool
//   en un run que no pregunta o un subtipo desconocido se contestan con error o deny, nunca se reenvían a ningún sitio.
// - cada petición se atiende en cuanto llega (una espera de permiso de minutos no bloquea el mcp) y su respuesta sale
//   cuando está.
// - `close` (el proceso salió o se cerró su stdin) aborta lo que queda en vuelo.

import { PERMISSION_DECISION } from './vendor/runner-protocol/index.js';
import type { PermissionAnswer } from './permission-server.js';
import { JSONRPC_VERSION } from './local/mcp.js';
import type { JsonRpcMessage, McpRelay } from './platform-mcp-proxy.js';

export const CONTROL_TYPE = { request: 'control_request', response: 'control_response', cancel: 'control_cancel_request' } as const;
export const CONTROL_SUBTYPE = { canUseTool: 'can_use_tool', mcpMessage: 'mcp_message' } as const;

/** lo que el canal hace con cada petición. */
export interface ControlHandlers {
  // la petición de permiso del cli ({tool_name, input, tool_use_id}); null = el run no pregunta: se deniega.
  permission: ((call: Record<string, unknown>, signal: AbortSignal) => Promise<PermissionAnswer>) | null;
  // el relé de cada servidor de la plataforma, por su nombre en el mcp-config.
  mcp: ReadonlyMap<string, McpRelay>;
}

// el acuse de una notificación: el cli espera una respuesta a todo mcp_message.
const NOTIFICATION_ACK: JsonRpcMessage = { jsonrpc: JSONRPC_VERSION, result: {}, id: 0 };
const REQUEST_ID_MAX_CHARS = 200;
const DENIED_NOT_ASKING = 'este run no pregunta permisos: denegada';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const requestIdOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= REQUEST_ID_MAX_CHARS ? v : null);

/** el canal de control de un proceso de claude (ver cabecera). */
export class ControlChannel {
  private readonly inFlight = new Map<string, AbortController>();
  private closed = false;

  constructor(
    // escribe una línea en el stdin del cli (descarta si ya está cerrado).
    private readonly write: (line: string) => void,
    private readonly handlers: ControlHandlers,
    // prefijo del log (`[runner] run N:`).
    private readonly log: string,
  ) {}

  /** un evento del stdout del cli: true si era del canal (una petición o su cancelación). */
  observe(ev: Obj): boolean {
    if (ev.type === CONTROL_TYPE.cancel) {
      const id = requestIdOf(ev.request_id);
      if (id !== null) this.inFlight.get(id)?.abort();
      return true;
    }
    if (ev.type !== CONTROL_TYPE.request) return false;
    const id = requestIdOf(ev.request_id);
    if (id === null || !isObj(ev.request)) {
      console.warn(`${this.log} control_request sin request_id o sin request: descartado`);
      return true;
    }
    if (this.closed || this.inFlight.has(id)) return true;
    const abort = new AbortController();
    this.inFlight.set(id, abort);
    void this.answer(ev.request, abort.signal).then((reply) => {
      this.inFlight.delete(id);
      if (abort.signal.aborted || this.closed) return;
      this.write(`${JSON.stringify({ type: CONTROL_TYPE.response, response: 'error' in reply ? { subtype: 'error', request_id: id, error: reply.error } : { subtype: 'success', request_id: id, response: reply.ok } })}\n`);
    });
    return true;
  }

  /** el proceso salió o se cerró su stdin: lo que quede en vuelo se aborta. idempotente. */
  close(): void {
    this.closed = true;
    this.inFlight.forEach((a) => a.abort());
    this.inFlight.clear();
  }

  // la respuesta a una petición; nunca rechaza.
  private async answer(req: Obj, signal: AbortSignal): Promise<{ ok: unknown } | { error: string }> {
    try {
      if (req.subtype === CONTROL_SUBTYPE.canUseTool) {
        if (this.handlers.permission === null) return { ok: { behavior: PERMISSION_DECISION.deny, message: DENIED_NOT_ASKING } };
        return { ok: await this.handlers.permission({ tool_name: req.tool_name, input: req.input, tool_use_id: req.tool_use_id }, signal) };
      }
      if (req.subtype === CONTROL_SUBTYPE.mcpMessage) {
        const relay = typeof req.server_name === 'string' ? this.handlers.mcp.get(req.server_name) : undefined;
        if (relay === undefined || !isObj(req.message)) return { error: 'servidor mcp desconocido en este segmento' };
        return { ok: { mcp_response: (await relay.send(req.message, signal)) ?? NOTIFICATION_ACK } };
      }
      console.warn(`${this.log} control_request ${String(req.subtype).slice(0, 40)} sin soporte en el daemon: error`);
      return { error: 'petición de control sin soporte en el runner' };
    } catch (err) {
      // los handlers no lanzan (deny o error json-rpc); esto es un fallo propio del canal.
      console.error(`${this.log} control_request ${String(req.subtype).slice(0, 40)} falló: ${(err as Error).message}`);
      return { error: `el runner falló al atender la petición: ${(err as Error).message}` };
    }
  }
}
