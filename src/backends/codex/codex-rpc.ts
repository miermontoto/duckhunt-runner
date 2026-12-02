// cliente json-rpc del app-server de codex por stdio (t#440 P7a): un mensaje json por línea, sin dependencias. lo que
// llega es salida del agente y no es de fiar: líneas acotadas, cada mensaje se estrecha antes de usarlo y lo que no se
// entiende aborta la sesión en vez de adivinarse.
// decisiones:
// - las peticiones server→client se contestan con una tabla FIJA (CODEX_SERVER_REQUEST_ANSWER): aprobación de comando y
//   de cambio de ficheros → el puente decide accept o decline (nunca acceptForSession ni las *Amendment; un comando sin
//   su texto se declina sin preguntar); permisos extra, elicitación mcp y preguntas al usuario → decline. un método que
//   no está en la tabla (también los que el esquema conoce: refresco de tokens, atestación, tools dinámicas) recibe un
//   error y aborta la sesión.
// - toda respuesta se valida contra el recorte vendorizado antes de escribirse; una que no casa aborta.
// - un puente que falla o tarda lo que tarde: su fallo es decline.
// - se escribe sin `jsonrpc` (los tipos del app-server no lo llevan) y se acepta con o sin él.
// non-goals: el proceso (lo lanza y lo mata el driver), reintentos, y lo que significa cada notificación (el driver).

import type { Readable, Writable } from 'node:stream';
import { CODEX_METHOD, responseSchema, schemaErrors, vendoredSubset, type Json } from './codex-schema.js';

/** tope de una línea del app-server (un item con salida grande cabe; uno sin fin no). */
export const CODEX_RPC_LINE_MAX_BYTES = 4 * 1024 * 1024;
const METHOD_MAX_CHARS = 128;
const TEXT_MAX_CHARS = 500;
const METHOD_NOT_FOUND = -32601;

/** por qué se abortó una sesión. */
export const CODEX_RPC_ABORT = {
  lineTooLong: 'line_too_long',
  invalidJson: 'invalid_json',
  invalidMessage: 'invalid_message',
  unknownResponse: 'unknown_response',
  unknownRequest: 'unknown_request',
  invalidAnswer: 'invalid_answer',
  listenerFailed: 'listener_failed',
  closed: 'closed',
} as const;

/** lo que el puente de aprobaciones recibe de una petición (ya estrechado). */
export interface CodexApproval {
  kind: 'command' | 'fileChange';
  threadId: string;
  turnId: string;
  itemId: string;
  // el comando tal cual (solo `command`).
  command?: string;
  cwd?: string;
}

/** decide una aprobación: true = accept, false = decline. */
export type CodexApprovalBridge = (approval: CodexApproval) => Promise<boolean>;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const clip = (s: string): string => s.slice(0, TEXT_MAX_CHARS);

// los ids de una petición de aprobación; null si falta alguno.
function approvalIds(p: unknown): Pick<CodexApproval, 'threadId' | 'turnId' | 'itemId'> | null {
  if (!isObj(p)) return null;
  const [threadId, turnId, itemId] = [str(p.threadId), str(p.turnId), str(p.itemId)];
  return threadId !== null && turnId !== null && itemId !== null ? { threadId, turnId, itemId } : null;
}

const decision = async (ok: Promise<boolean>): Promise<Json> => ({ decision: (await ok.catch(() => false)) === true ? 'accept' : 'decline' });

/** la respuesta fija a cada petición server→client (ver cabecera). */
export const CODEX_SERVER_REQUEST_ANSWER: Readonly<Record<string, (params: unknown, bridge: CodexApprovalBridge) => Promise<Json>>> = {
  'item/commandExecution/requestApproval': (p, bridge) => {
    const ids = approvalIds(p);
    const command = isObj(p) ? str(p.command) : null;
    // sin el comando no hay nada que enseñar: decline sin preguntar.
    if (ids === null || command === null) return decision(Promise.resolve(false));
    const cwd = isObj(p) ? str(p.cwd) : null;
    return decision(bridge({ kind: 'command', ...ids, command, ...(cwd !== null ? { cwd } : {}) }));
  },
  'item/fileChange/requestApproval': (p, bridge) => {
    const ids = approvalIds(p);
    return decision(ids === null ? Promise.resolve(false) : bridge({ kind: 'fileChange', ...ids }));
  },
  'item/permissions/requestApproval': async () => ({ permissions: {}, scope: 'turn' }),
  'mcpServer/elicitation/request': async () => ({ action: 'decline' }),
  'item/tool/requestUserInput': async () => ({ answers: {} }),
};

/** el puente que declina todo (sombra y pruebas). */
export const declineAll: CodexApprovalBridge = async () => false;

export interface CodexRpcOptions {
  onNotification(method: string, params: unknown): void;
  bridge?: CodexApprovalBridge;
  // una sola vez, con el motivo.
  onAbort?(reason: string): void;
  maxLineBytes?: number;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

/** una sesión json-rpc con el app-server (ver cabecera). */
export class CodexRpc {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private abortReason: string | null = null;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly opts: CodexRpcOptions,
  ) {
    input.on('data', (chunk: Buffer | string) => this.onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    input.on('end', () => this.abort(CODEX_RPC_ABORT.closed));
    input.on('error', () => this.abort(CODEX_RPC_ABORT.closed));
  }

  /** null mientras la sesión sigue; si no, por qué se abortó. */
  get aborted(): string | null {
    return this.abortReason;
  }

  /** una petición de cliente; rechaza con el error del server o si la sesión se aborta. */
  request(method: string, params: unknown): Promise<unknown> {
    if (this.abortReason !== null) return Promise.reject(new Error(`sesión de codex abortada: ${this.abortReason}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  /** una notificación de cliente (initialized). */
  notify(method: string, params?: unknown): void {
    if (this.abortReason === null) this.write(params === undefined ? { method } : { method, params });
  }

  /** el saludo: initialize y su `initialized`. devuelve el resultado de initialize. */
  async initialize(params: unknown): Promise<unknown> {
    const result = await this.request(CODEX_METHOD.initialize, params);
    this.notify(CODEX_METHOD.initialized);
    return result;
  }

  /** corta la sesión: rechaza lo pendiente y deja de leer. */
  abort(reason: string): void {
    if (this.abortReason !== null) return;
    this.abortReason = reason;
    this.input.removeAllListeners('data');
    const err = new Error(`sesión de codex abortada: ${reason}`);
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
    let nl = this.buffer.indexOf(0x0a);
    while (nl >= 0 && this.abortReason === null) {
      const line = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      if (line.length > (this.opts.maxLineBytes ?? CODEX_RPC_LINE_MAX_BYTES)) return this.abort(CODEX_RPC_ABORT.lineTooLong);
      if (line.toString('utf8').trim() !== '') this.onLine(line.toString('utf8'));
      nl = this.buffer.indexOf(0x0a);
    }
    if (this.buffer.length > (this.opts.maxLineBytes ?? CODEX_RPC_LINE_MAX_BYTES)) this.abort(CODEX_RPC_ABORT.lineTooLong);
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.abort(CODEX_RPC_ABORT.invalidJson);
    }
    if (!isObj(msg)) return this.abort(CODEX_RPC_ABORT.invalidMessage);
    const method = msg.method;
    if (method !== undefined) {
      if (typeof method !== 'string' || method.length === 0 || method.length > METHOD_MAX_CHARS) return this.abort(CODEX_RPC_ABORT.invalidMessage);
      if (msg.id === undefined) return this.notified(method, msg.params);
      if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return this.abort(CODEX_RPC_ABORT.invalidMessage);
      return void this.answer(msg.id as string | number, method, msg.params);
    }
    this.onResponse(msg);
  }

  // un fallo de quien escucha no puede escaparse del handler del stream: aborta la sesión.
  private notified(method: string, params: unknown): void {
    try {
      this.opts.onNotification(method, params);
    } catch {
      this.abort(CODEX_RPC_ABORT.listenerFailed);
    }
  }

  private onResponse(msg: Obj): void {
    const id = msg.id;
    const pending = typeof id === 'number' ? this.pending.get(id) : undefined;
    if (pending === undefined) return this.abort(CODEX_RPC_ABORT.unknownResponse);
    this.pending.delete(id as number);
    if (isObj(msg.error)) {
      const message = str(msg.error.message) ?? 'error sin mensaje';
      const code = Number.isSafeInteger(msg.error.code) ? ` (${msg.error.code as number})` : '';
      return pending.reject(new Error(`codex: ${clip(message)}${code}`));
    }
    if (!Object.hasOwn(msg, 'result')) return this.abort(CODEX_RPC_ABORT.invalidMessage);
    pending.resolve(msg.result);
  }

  // contesta una petición server→client con la tabla fija; fuera de ella, error y abortar.
  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    const handler = Object.hasOwn(CODEX_SERVER_REQUEST_ANSWER, method) ? CODEX_SERVER_REQUEST_ANSWER[method] : undefined;
    if (handler === undefined) {
      this.write({ id, error: { code: METHOD_NOT_FOUND, message: `el runner no atiende ${clip(method)}` } });
      return this.abort(`${CODEX_RPC_ABORT.unknownRequest}:${clip(method)}`);
    }
    const result = await handler(params, this.opts.bridge ?? declineAll);
    if (this.abortReason !== null) return;
    const schema = responseSchema(vendoredSubset(), method);
    if (schema === null || schemaErrors(schema, result).length > 0) return this.abort(`${CODEX_RPC_ABORT.invalidAnswer}:${clip(method)}`);
    this.write({ id, result });
  }
}

/** lo que el driver lee de la respuesta a thread/start (para comprobar lo que quedó puesto); lanza si no casa. */
export function readThreadStart(result: unknown): { threadId: string; approvalPolicy: unknown; approvalsReviewer: string; sandboxType: string } {
  const thread = isObj(result) && isObj(result.thread) ? result.thread : null;
  const threadId = thread !== null ? str(thread.id) : null;
  const reviewer = isObj(result) ? str(result.approvalsReviewer) : null;
  const sandboxType = isObj(result) && isObj(result.sandbox) ? str(result.sandbox.type) : null;
  if (threadId === null || reviewer === null || sandboxType === null || !isObj(result)) throw new Error('respuesta de thread/start de codex inesperada');
  return { threadId: clip(threadId), approvalPolicy: result.approvalPolicy, approvalsReviewer: reviewer, sandboxType };
}

/** el id del turno de la respuesta a turn/start; lanza si no casa. */
export function readTurnStart(result: unknown): string {
  const turn = isObj(result) && isObj(result.turn) ? result.turn : null;
  const id = turn !== null ? str(turn.id) : null;
  if (id === null) throw new Error('respuesta de turn/start de codex inesperada');
  return clip(id);
}
