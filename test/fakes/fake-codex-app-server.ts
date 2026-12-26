// el app-server de codex falso de las pruebas (t#440 P7a), en proceso y guiado por el recorte vendorizado: cada petición
// del cliente se valida contra el esquema de sus params (una que no casa recibe un error), cada respuesta del cliente a
// una petición server→client se valida contra el esquema de su respuesta, y lo que pasa queda en `log`. contesta
// initialize, thread/start (devolviendo lo que se puso), thread/resume (P8: de los hilos que conoce; si no, error),
// turn/start y turn/interrupt, y al empezar un turno lanza las peticiones server→client del guion (y sus notificaciones,
// en orden) antes de cerrarlo con turn/completed (con `afterAnswers`, cuando el cliente contestó todas).

import { PassThrough } from 'node:stream';
import { paramsSchema, responseSchema, schemaErrors, vendoredSubset } from '../../src/backends/codex/codex-schema.js';

const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;

/** una petición server→client del guion y, cuando llega, la respuesta del cliente; `notification` = se manda sin id. */
export interface ScriptedRequest {
  method: string;
  params: unknown;
  notification?: true;
}

export interface FakeLogEntry {
  dir: 'in' | 'out';
  message: Record<string, unknown>;
  // errores de esquema de lo que llegó (vacío = casa).
  schemaErrors?: string[];
}

type Msg = Record<string, unknown>;

/** el app-server falso: `toServer` es lo que escribe el cliente, `toClient` lo que lee. */
export class FakeCodexAppServer {
  readonly toServer = new PassThrough();
  readonly toClient = new PassThrough();
  readonly log: FakeLogEntry[] = [];
  // las respuestas del cliente a cada petición del guion, por método.
  readonly answers = new Map<string, Msg>();
  private buffer = '';
  private nextServerId = 1000;
  private readonly waiting = new Map<number, string>();

  private pendingAnswers = 0;
  private completion: (() => void) | null = null;

  constructor(
    private readonly script: readonly ScriptedRequest[] = [],
    private readonly opts: { profile?: string | null; threads?: readonly string[]; afterAnswers?: boolean; turnStatus?: string } = {},
  ) {
    this.toServer.setEncoding('utf8');
    this.toServer.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      lines.filter((l) => l.trim() !== '').forEach((l) => this.onMessage(JSON.parse(l) as Msg));
    });
  }

  /** escribe al cliente tal cual (líneas rotas, mensajes inválidos…). */
  raw(text: string): void {
    this.toClient.write(text);
  }

  send(message: Msg): void {
    this.log.push({ dir: 'out', message });
    this.toClient.write(`${JSON.stringify(message)}\n`);
  }

  private onMessage(msg: Msg): void {
    const subset = vendoredSubset();
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      const schema = paramsSchema(subset, 'ClientRequest.json', msg.method);
      const errors = schema === null ? [`método desconocido ${msg.method}`] : schemaErrors(schema, msg.params);
      this.log.push({ dir: 'in', message: msg, schemaErrors: errors });
      if (schema === null) return this.send({ id: msg.id, error: { code: METHOD_NOT_FOUND, message: 'unknown method' } });
      if (errors.length > 0) return this.send({ id: msg.id, error: { code: INVALID_PARAMS, message: errors.join('; ') } });
      return this.reply(msg.id as number, msg.method, msg.params as Msg);
    }
    if (typeof msg.method === 'string') {
      this.log.push({ dir: 'in', message: msg });
      return;
    }
    // la respuesta del cliente a una petición del guion.
    const method = this.waiting.get(msg.id as number);
    const schema = method === undefined ? null : responseSchema(subset, method);
    const errors = method === undefined ? ['respuesta a nada'] : msg.error !== undefined ? [] : schema === null ? ['sin esquema'] : schemaErrors(schema, msg.result);
    this.log.push({ dir: 'in', message: msg, schemaErrors: errors });
    if (method !== undefined) this.answers.set(method, msg);
    if (method !== undefined && --this.pendingAnswers === 0) this.completion?.();
  }

  // lo que devuelve thread/start o thread/resume: lo que se puso y el perfil (el del plan, salvo `profile`).
  private threadResult(threadId: string, params: Msg): Msg {
    const sandbox = { type: 'workspaceWrite', networkAccess: false, writableRoots: [] };
    const profile = this.opts.profile !== undefined ? this.opts.profile : typeof params.permissions === 'string' ? params.permissions : null;
    return { thread: { id: threadId }, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox, activePermissionProfile: profile === null ? null : { id: profile }, cwd: params.cwd, model: 'gpt-fake', modelProvider: 'openai' };
  }

  private reply(id: number, method: string, params: Msg): void {
    if (method === 'initialize') return this.send({ id, result: { userAgent: 'fake-codex/0.172.0', codexHome: '/fake/home', platformFamily: 'unix', platformOs: 'linux' } });
    if (method === 'thread/start') {
      // como el de verdad (0.177.4): `mcp__` es suyo y una tool dinámica que empiece así tira la sesión.
      const reserved = (Array.isArray(params.dynamicTools) ? (params.dynamicTools as Msg[]) : []).find((d) => String(d.name).startsWith('mcp__'));
      if (reserved) return this.send({ id, error: { code: INVALID_REQUEST, message: `dynamic tool name is reserved: ${String(reserved.name)}` } });
      // el sandbox heredado que codex sigue devolviendo y el perfil elegido por nombre.
      this.send({ id, result: this.threadResult('thr_1', params) });
      return this.send({ method: 'thread/started', params: { thread: { id: 'thr_1' } } });
    }
    if (method === 'thread/resume') {
      const threadId = String(params.threadId);
      if (!(this.opts.threads ?? []).includes(threadId)) return this.send({ id, error: { code: INVALID_REQUEST, message: `no rollout found for thread id ${threadId}` } });
      return this.send({ id, result: this.threadResult(threadId, params) });
    }
    if (method === 'turn/start') {
      this.send({ id, result: { turn: { id: 'turn_1', status: 'inProgress', items: [] } } });
      this.send({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'inProgress', items: [] } } });
      const complete = (): void => this.send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: this.opts.turnStatus ?? 'completed', items: [], ...(this.opts.turnStatus === 'failed' ? { error: { message: 'el modelo falló' } } : {}) } } });
      this.pendingAnswers = this.script.filter((r) => !r.notification).length;
      this.script.forEach((r) => {
        if (r.notification) return this.send({ method: r.method, params: r.params });
        const sid = this.nextServerId++;
        this.waiting.set(sid, r.method);
        this.send({ id: sid, method: r.method, params: r.params });
      });
      if (this.opts.afterAnswers && this.pendingAnswers > 0) {
        this.completion = complete;
        return;
      }
      return complete();
    }
    if (method === 'turn/interrupt') return this.send({ id, result: {} });
  }
}
