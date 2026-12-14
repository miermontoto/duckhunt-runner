// cliente json-rpc del app-server de codex por stdio (t#440 P7a): un mensaje json por línea, sin dependencias. lo que
// llega es salida del agente y no es de fiar: líneas acotadas, cada mensaje se estrecha antes de usarlo y lo que no se
// entiende aborta la sesión en vez de adivinarse.
// decisiones:
// - las peticiones server→client se contestan con una tabla FIJA (CODEX_SERVER_REQUEST_ANSWER): aprobación de comando y
//   de cambio de ficheros → el puente decide y se contesta SOLO `accept` o `decline` (nunca acceptForSession, cancel ni
//   ninguna *Amendment, aunque codex la ofrezca en availableDecisions); permisos extra, elicitación mcp y preguntas al
//   usuario → decline. un método que no está en la tabla (también los que el esquema conoce: refresco de tokens,
//   atestación) recibe un error y aborta la sesión. las tools dinámicas (item/tool/call, t#440 P8) van a `tools` si quien
//   abre la sesión lo atiende (las de la plataforma, codex-tools.ts): solo una tool que se registró, sin namespace, de
//   este hilo; sin `tools`, como cualquier otra petición desconocida.
// - las aprobaciones fallan cerradas, sin preguntar: una clave fuera de CODEX_APPROVAL_KEYS, una que amplía (red,
//   permisos extra, grantRoot…) con valor, un entorno que no es el local, un comando sin texto o sin cwd, otro `kind` que
//   command, o un cambio de ficheros cuyo item no se vio empezar → decline. la enmienda de execpolicy propuesta y las
//   decisiones disponibles se toleran (t#440 P7c: llegan en toda aprobación rutinaria) y se ignoran: un accept sin
//   enmienda no deja nada persistido: el siguiente comando igual vuelve a preguntar (G6). el puente ve siempre qué
//   aprueba: el comando y su cwd, o las rutas y el tipo de cada cambio, sacados del item/started del fileChange (un
//   mapa acotado por sesión, que se vacía con el item/completed y el turn/completed).
// - toda respuesta se valida contra el recorte vendorizado antes de escribirse; una que no casa aborta.
// - un puente que falla o tarda lo que tarde: su fallo es decline.
// - se escribe sin `jsonrpc` (los tipos del app-server no lo llevan) y se acepta con o sin él.
// non-goals: el proceso (lo lanza y lo mata el driver), reintentos, y lo que significa cada notificación (el driver).

import type { Readable, Writable } from 'node:stream';
import { CODEX_APPROVAL_KEYS, CODEX_DYNAMIC_TOOL_CALL, CODEX_LOCAL_ENVIRONMENT, CODEX_METHOD, CODEX_NOTIFICATION, responseSchema, schemaErrors, vendoredSubset, type CodexApprovalKeys, type Json } from './codex-schema.js';

/** tope de una línea del app-server (un item con salida grande cabe; uno sin fin no). */
export const CODEX_RPC_LINE_MAX_BYTES = 4 * 1024 * 1024;
const METHOD_MAX_CHARS = 128;
const TEXT_MAX_CHARS = 500;
const METHOD_NOT_FOUND = -32601;
// topes del mapa de cambios de ficheros: items vivos por sesión, cambios por item y largo de una ruta.
const FILE_CHANGE_ITEMS_MAX = 64;
const FILE_CHANGES_PER_ITEM_MAX = 256;
const PATH_MAX_CHARS = 4096;
const FILE_CHANGE_ITEM_TYPE = 'fileChange';
const COMMAND_KIND = 'command';
const FILE_CHANGE_KINDS = ['add', 'delete', 'update'] as const;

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

/** un cambio de un fichero de un item fileChange (movePath: el destino de un update que mueve). */
export interface CodexFileChange {
  path: string;
  kind: (typeof FILE_CHANGE_KINDS)[number];
  movePath?: string;
}

/** lo que el puente de aprobaciones recibe de una petición (ya estrechado). */
export interface CodexApproval {
  kind: 'command' | 'fileChange';
  threadId: string;
  turnId: string;
  itemId: string;
  // el comando tal cual y su cwd (solo `command`).
  command?: string;
  cwd?: string;
  // las rutas que toca (también los destinos) y cada cambio (solo `fileChange`).
  paths?: string[];
  changes?: CodexFileChange[];
}

/** un item fileChange visto empezar. */
export interface CodexFileChangeItem {
  threadId: string;
  turnId: string;
  changes: CodexFileChange[];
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

/** las únicas respuestas a una aprobación: ni para la sesión ni con enmiendas. */
export const CODEX_APPROVAL_DECISION = { accept: 'accept', decline: 'decline' } as const;
const decision = async (ok: Promise<boolean>): Promise<Json> => ({ decision: (await ok.catch(() => false)) === true ? CODEX_APPROVAL_DECISION.accept : CODEX_APPROVAL_DECISION.decline });
const DECLINE = (): Promise<Json> => decision(Promise.resolve(false));

const unset = (v: unknown): boolean => v === undefined || v === null;
// solo claves conocidas, ninguna que amplíe con valor y el entorno, si lo dice, el local.
const vetted = (p: Obj, keys: CodexApprovalKeys): boolean =>
  Object.keys(p).every((k) => keys.vetted.includes(k) || keys.informative.includes(k) || keys.local.includes(k) || keys.elevating.includes(k)) &&
  keys.elevating.every((k) => unset(p[k])) &&
  keys.local.every((k) => unset(p[k]) || p[k] === CODEX_LOCAL_ENVIRONMENT);

/** lo que la tabla fija sabe de la sesión: los items fileChange vivos. */
export interface CodexAnswerContext {
  bridge: CodexApprovalBridge;
  fileChanges: ReadonlyMap<string, CodexFileChangeItem>;
}

/** la respuesta fija a cada petición server→client (ver cabecera). */
export const CODEX_SERVER_REQUEST_ANSWER: Readonly<Record<string, (params: unknown, ctx: CodexAnswerContext) => Promise<Json>>> = {
  'item/commandExecution/requestApproval': (p, { bridge }) => {
    const ids = approvalIds(p);
    if (ids === null || !isObj(p) || !vetted(p, CODEX_APPROVAL_KEYS.command) || (p.kind !== undefined && p.kind !== COMMAND_KIND)) return DECLINE();
    const [command, cwd] = [str(p.command), str(p.cwd)];
    // sin el comando o su cwd no hay nada que enseñar.
    if (command === null || cwd === null) return DECLINE();
    return decision(bridge({ kind: 'command', ...ids, command, cwd }));
  },
  'item/fileChange/requestApproval': (p, { bridge, fileChanges }) => {
    const ids = approvalIds(p);
    if (ids === null || !isObj(p) || !vetted(p, CODEX_APPROVAL_KEYS.fileChange)) return DECLINE();
    const item = fileChanges.get(ids.itemId);
    if (item === undefined || item.threadId !== ids.threadId || item.turnId !== ids.turnId) return DECLINE();
    const paths = [...new Set(item.changes.flatMap((c) => (c.movePath !== undefined ? [c.path, c.movePath] : [c.path])))];
    return decision(bridge({ kind: 'fileChange', ...ids, paths, changes: item.changes.map((c) => ({ ...c })) }));
  },
  'item/permissions/requestApproval': async () => ({ permissions: {}, scope: 'turn' }),
  'mcpServer/elicitation/request': async () => ({ action: 'decline' }),
  'item/tool/requestUserInput': async () => ({ answers: {} }),
};

const pathOk = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= PATH_MAX_CHARS;

// un cambio de un item fileChange; null si no se entiende.
function fileChangeOf(c: unknown): CodexFileChange | null {
  if (!isObj(c) || !pathOk(c.path) || !isObj(c.kind)) return null;
  const { type, move_path: move } = c.kind;
  const kind = FILE_CHANGE_KINDS.find((k) => k === type);
  if (kind === undefined) return null;
  if (move === undefined || move === null) return { path: c.path, kind };
  return kind === 'update' && pathOk(move) ? { path: c.path, kind, movePath: move } : null;
}

// el item fileChange de un item/started: undefined = no es un fileChange; null = lo es pero no se entiende.
function fileChangeItemOf(params: unknown): { itemId: string; item: CodexFileChangeItem | null } | undefined {
  if (!isObj(params) || !isObj(params.item)) return undefined;
  const item = params.item;
  const itemId = str(item.id);
  if (itemId === null || item.type !== FILE_CHANGE_ITEM_TYPE) return undefined;
  const [threadId, turnId] = [str(params.threadId), str(params.turnId)];
  const raw = Array.isArray(item.changes) && item.changes.length > 0 && item.changes.length <= FILE_CHANGES_PER_ITEM_MAX ? item.changes.map(fileChangeOf) : null;
  const changes = raw !== null && raw.every((c) => c !== null) ? (raw as CodexFileChange[]) : null;
  return { itemId, item: threadId !== null && turnId !== null && changes !== null ? { threadId, turnId, changes } : null };
}

/** el puente que declina todo (sombra y pruebas). */
export const declineAll: CodexApprovalBridge = async () => false;

/** una llamada a una tool dinámica (ya estrechada). */
export interface CodexToolCall {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: unknown;
}

/** atiende una tool dinámica: la respuesta de DynamicToolCallResponse (nunca lanza: un fallo es success false). */
export type CodexToolHandler = (call: CodexToolCall) => Promise<Json>;

// la llamada de un item/tool/call; null si no se entiende o trae namespace.
function toolCallOf(p: unknown): CodexToolCall | null {
  if (!isObj(p) || !unset(p.namespace)) return null;
  const [threadId, turnId, callId, tool] = [str(p.threadId), str(p.turnId), str(p.callId), str(p.tool)];
  return threadId !== null && turnId !== null && callId !== null && tool !== null ? { threadId, turnId, callId, tool, arguments: p.arguments } : null;
}

/** la respuesta a una tool dinámica que falla sin llegar a correr. */
export const codexToolError = (message: string): Json => ({ success: false, errorMessage: clip(message) });

export interface CodexRpcOptions {
  onNotification(method: string, params: unknown): void;
  bridge?: CodexApprovalBridge;
  // las tools dinámicas (ver cabecera); ausente = item/tool/call aborta.
  tools?: CodexToolHandler;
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
  // los items fileChange vivos, por itemId (ver cabecera).
  private readonly fileChanges = new Map<string, CodexFileChangeItem>();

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
    this.track(method, params);
    try {
      this.opts.onNotification(method, params);
    } catch {
      this.abort(CODEX_RPC_ABORT.listenerFailed);
    }
  }

  // lleva el mapa de items fileChange: lo que no se entiende se olvida (su aprobación se declinará).
  private track(method: string, params: unknown): void {
    if (method === CODEX_NOTIFICATION.itemStarted) {
      const seen = fileChangeItemOf(params);
      if (seen === undefined) return;
      this.fileChanges.delete(seen.itemId);
      if (seen.item === null) return;
      if (this.fileChanges.size >= FILE_CHANGE_ITEMS_MAX) this.fileChanges.delete(this.fileChanges.keys().next().value!);
      this.fileChanges.set(seen.itemId, seen.item);
    } else if (method === CODEX_NOTIFICATION.itemCompleted) {
      const itemId = isObj(params) && isObj(params.item) ? str(params.item.id) : null;
      if (itemId !== null) this.fileChanges.delete(itemId);
    } else if (method === CODEX_NOTIFICATION.turnCompleted) {
      const turnId = isObj(params) && isObj(params.turn) ? str(params.turn.id) : null;
      [...this.fileChanges].filter(([, i]) => i.turnId === turnId).forEach(([id]) => this.fileChanges.delete(id));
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

  // contesta una petición server→client con la tabla fija (o `tools`); fuera de ella, error y abortar.
  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    const tools = this.opts.tools;
    const handler =
      method === CODEX_DYNAMIC_TOOL_CALL && tools !== undefined
        ? async (p: unknown): Promise<Json> => {
            const call = toolCallOf(p);
            return call === null ? codexToolError('llamada a una tool dinámica que el runner no entiende') : tools(call).catch((err: Error) => codexToolError(err.message));
          }
        : Object.hasOwn(CODEX_SERVER_REQUEST_ANSWER, method)
          ? CODEX_SERVER_REQUEST_ANSWER[method]
          : undefined;
    if (handler === undefined) {
      this.write({ id, error: { code: METHOD_NOT_FOUND, message: `el runner no atiende ${clip(method)}` } });
      return this.abort(`${CODEX_RPC_ABORT.unknownRequest}:${clip(method)}`);
    }
    const result = await handler(params, { bridge: this.opts.bridge ?? declineAll, fileChanges: this.fileChanges });
    if (this.abortReason !== null) return;
    const schema = responseSchema(vendoredSubset(), method);
    if (schema === null || schemaErrors(schema, result).length > 0) return this.abort(`${CODEX_RPC_ABORT.invalidAnswer}:${clip(method)}`);
    this.write({ id, result });
  }
}

/** lo que el driver lee de la respuesta a thread/start (para comprobar lo que quedó puesto); lanza si no casa. */
export function readThreadStart(result: unknown): { threadId: string; approvalPolicy: unknown; approvalsReviewer: string; sandboxType: string; permissionProfile: string | null } {
  const thread = isObj(result) && isObj(result.thread) ? result.thread : null;
  const threadId = thread !== null ? str(thread.id) : null;
  const reviewer = isObj(result) ? str(result.approvalsReviewer) : null;
  const sandboxType = isObj(result) && isObj(result.sandbox) ? str(result.sandbox.type) : null;
  // el perfil activo (api experimental): null si codex no lo dice.
  const profile = isObj(result) && isObj(result.activePermissionProfile) ? str(result.activePermissionProfile.id) : null;
  if (threadId === null || reviewer === null || sandboxType === null || !isObj(result)) throw new Error('respuesta de thread/start de codex inesperada');
  return { threadId: clip(threadId), approvalPolicy: result.approvalPolicy, approvalsReviewer: reviewer, sandboxType, permissionProfile: profile === null ? null : clip(profile) };
}

/** el id del turno de la respuesta a turn/start; lanza si no casa. */
export function readTurnStart(result: unknown): string {
  const turn = isObj(result) && isObj(result.turn) ? result.turn : null;
  const id = turn !== null ? str(turn.id) : null;
  if (id === null) throw new Error('respuesta de turn/start de codex inesperada');
  return clip(id);
}
