// cliente json-rpc del Agent Client Protocol por stdio (t#440 P14): un mensaje json por línea, sin dependencias (el sdk
// de acp solo como oráculo en las pruebas, nunca en runtime). lo que llega es salida del agente y no es de fiar: líneas
// acotadas, cada mensaje se estrecha antes de usarlo y lo que no es json-rpc aborta la sesión.
// decisiones:
// - las peticiones agente→cliente las atiende `handlers` por método; una que no está (fs/*, terminal/*: el cliente no
//   las anuncia) recibe method-not-found y la sesión sigue: acp deja a los agentes añadir métodos propios (`_…`).
// - un handler que falla contesta con error interno; nunca se escapa del handler del stream.
// - se escribe y se acepta con `jsonrpc: "2.0"`.
// non-goals: el proceso (lo lanza y lo mata el driver) y lo que significa cada método (acp-session.ts).

import type { Readable, Writable } from 'node:stream';

/** tope de una línea del agente. */
export const ACP_LINE_MAX_BYTES = 8 * 1024 * 1024;
const JSONRPC = '2.0';
const METHOD_MAX_CHARS = 128;
const TEXT_MAX_CHARS = 500;
/** códigos json-rpc que usa el cliente. */
export const ACP_RPC_ERROR = { methodNotFound: -32601, internal: -32603 } as const;

/** por qué se abortó una sesión. */
export const ACP_ABORT = {
  lineTooLong: 'line_too_long',
  invalidJson: 'invalid_json',
  invalidMessage: 'invalid_message',
  unknownResponse: 'unknown_response',
  listenerFailed: 'listener_failed',
  closed: 'closed',
} as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const clip = (s: string): string => s.slice(0, TEXT_MAX_CHARS);

/** un error que devolvió el agente a una petición. */
export class AcpError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly data: unknown,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

export interface AcpRpcOptions {
  onNotification(method: string, params: unknown): void;
  // peticiones agente→cliente por método: su resultado (o lanza: error interno).
  handlers?: Readonly<Record<string, (params: unknown) => Promise<unknown>>>;
  onAbort?(reason: string): void;
  maxLineBytes?: number;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

/** una sesión json-rpc con un agente acp (ver cabecera). */
export class AcpRpc {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private abortReason: string | null = null;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly opts: AcpRpcOptions,
  ) {
    input.on('data', (chunk: Buffer | string) => this.onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    input.on('end', () => this.abort(ACP_ABORT.closed));
    input.on('error', () => this.abort(ACP_ABORT.closed));
  }

  get aborted(): string | null {
    return this.abortReason;
  }

  /** una petición; rechaza con AcpError si el agente devuelve error, o si la sesión se aborta. */
  request(method: string, params: unknown): Promise<unknown> {
    if (this.abortReason !== null) return Promise.reject(new Error(`sesión acp abortada: ${this.abortReason}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: JSONRPC, id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.abortReason === null) this.write({ jsonrpc: JSONRPC, method, ...(params === undefined ? {} : { params }) });
  }

  abort(reason: string): void {
    if (this.abortReason !== null) return;
    this.abortReason = reason;
    const err = new Error(`sesión acp abortada: ${reason}`);
    [...this.pending.values()].forEach((p) => p.reject(err));
    this.pending.clear();
    this.opts.onAbort?.(reason);
  }

  private write(message: Obj): void {
    if (this.output.writable) this.output.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: Buffer): void {
    if (this.abortReason !== null) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const max = this.opts.maxLineBytes ?? ACP_LINE_MAX_BYTES;
    let nl = this.buffer.indexOf(0x0a);
    while (nl >= 0 && this.abortReason === null) {
      const line = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      if (line.length > max) return this.abort(ACP_ABORT.lineTooLong);
      const text = line.toString('utf8');
      if (text.trim() !== '') this.onLine(text);
      nl = this.buffer.indexOf(0x0a);
    }
    if (this.buffer.length > max) this.abort(ACP_ABORT.lineTooLong);
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.abort(ACP_ABORT.invalidJson);
    }
    if (!isObj(msg)) return this.abort(ACP_ABORT.invalidMessage);
    const { method } = msg;
    if (method !== undefined) {
      if (typeof method !== 'string' || method.length === 0 || method.length > METHOD_MAX_CHARS) return this.abort(ACP_ABORT.invalidMessage);
      if (msg.id === undefined || msg.id === null) {
        try {
          this.opts.onNotification(method, msg.params);
        } catch {
          this.abort(ACP_ABORT.listenerFailed);
        }
        return;
      }
      if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return this.abort(ACP_ABORT.invalidMessage);
      return void this.answer(msg.id as string | number, method, msg.params);
    }
    this.onResponse(msg);
  }

  private onResponse(msg: Obj): void {
    const pending = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
    if (pending === undefined) return this.abort(ACP_ABORT.unknownResponse);
    this.pending.delete(msg.id as number);
    if (isObj(msg.error)) {
      const message = typeof msg.error.message === 'string' ? clip(msg.error.message) : 'error sin mensaje';
      return pending.reject(new AcpError(message, Number.isSafeInteger(msg.error.code) ? (msg.error.code as number) : null, msg.error.data));
    }
    if (!Object.hasOwn(msg, 'result')) return this.abort(ACP_ABORT.invalidMessage);
    pending.resolve(msg.result);
  }

  // una petición del agente: su handler o method-not-found.
  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    const handlers = this.opts.handlers ?? {};
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (handler === undefined) return this.write({ jsonrpc: JSONRPC, id, error: { code: ACP_RPC_ERROR.methodNotFound, message: `el cliente no atiende ${clip(method)}` } });
    try {
      const result = await handler(params);
      if (this.abortReason === null) this.write({ jsonrpc: JSONRPC, id, result });
    } catch (err) {
      if (this.abortReason === null) this.write({ jsonrpc: JSONRPC, id, error: { code: ACP_RPC_ERROR.internal, message: clip((err as Error).message) } });
    }
  }
}
