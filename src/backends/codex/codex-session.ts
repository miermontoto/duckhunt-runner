// un segmento de codex de verdad (t#440 P8): sobre el proceso que vigila spawn-agent.ts (`codex app-server` por stdio, en
// su grupo y atado al lease), la sesión json-rpc de codex-rpc.ts: initialize, el hilo (thread/start, o thread/resume con
// la sesión que manda el server), comprobar lo que quedó puesto y un turno con el prompt. lo que dice el app-server va al
// feed (codex-feed.ts) y a los contadores; al completar el turno se cierra stdin y el app-server sale.
// decisiones:
// - assert-after-set (modelo de seguridad, regla 1): la respuesta de thread/start o thread/resume tiene que traer el perfil
//   del plan como activo, su approval y el reviewer `user`; si no, la sesión se aborta sin turno.
// - una reanudación que codex no puede hacer (el hilo no está en este home) es `resumeFailed`: el driver reintenta desde
//   cero con el prompt de respaldo, como claude.
// - el texto del turno es el último agentMessage del hilo principal; el coste no se sabe (codex da tokens, no usd): el
//   informe no lleva costUsd (desconocido, nunca 0).
// - el contexto: `last.totalTokens` del último thread/tokenUsage/updated y su ventana (null si codex no la dice); las
//   compactaciones, los items contextCompaction.
// - los tokens del segmento (t#893): `total` es el acumulado del hilo, también al reanudarlo, así que se resta el que había
//   al empezar el turno (el primer `total` del turno menos su `last`); sumar cada `last` contaría los repetidos.
// - el checkpoint (t#894): el id del turno que codex dio por completado; uno fallido o interrumpido no es un sitio al que volver.
// - nunca lanza: lo que falla queda en el resultado.
// non-goals: el proceso (spawn-agent.ts), hablar a mitad de turno y los turnos en el mismo proceso (live_input: siguiente
// fase), volver atrás (rewind) y el árbol de subagentes.

import { PassThrough, type Writable } from 'node:stream';
import type { FeedContext } from '../../feed.js';
import type { EventUploader } from '../../event-uploader.js';
import { RUN_CHECKPOINT_RE, type RunContextUsage, type RunTokenUsage } from '../../vendor/runner-protocol/index.js';
import type { ProcessSession } from '../spawn-agent.js';
import { CODEX_ITEM, CODEX_TOOL_ITEMS, codexFeedEvents } from './codex-feed.js';
import { CODEX_PROFILE_ID, type CodexPlan } from './codex-render.js';
import { CodexRpc, readThreadStart, readTurnStart, type CodexApprovalBridge, type CodexToolHandler } from './codex-rpc.js';
import { CODEX_METHOD, CODEX_NOTIFICATION } from './codex-schema.js';

/** cómo acabó el turno según turn/completed. */
export const CODEX_TURN_STATUS = { completed: 'completed', failed: 'failed', interrupted: 'interrupted' } as const;
const TEXT_MAX_CHARS = 2_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** lo que necesita la sesión de un segmento. */
export interface CodexSegmentInput {
  plan: CodexPlan;
  prompt: string;
  // el hilo que reanudar (la sesión del server); null = uno nuevo.
  resumeThreadId: string | null;
  bridge: CodexApprovalBridge;
  tools: CodexToolHandler | undefined;
  ctx: FeedContext;
  feed: EventUploader | null;
  // prefijo del log (`[runner] run 12:`).
  log: string;
}

/** lo que deja la sesión al cerrarse. */
export interface CodexSegmentResult {
  threadId: string | null;
  model: string | null;
  // el último texto del agente principal.
  text: string | null;
  // turn/completed: completed | failed | interrupted; null = no llegó.
  turnStatus: string | null;
  turnError: string | null;
  // por qué no hubo turno (el saludo, el hilo o la comprobación fallaron) o se abortó la sesión.
  error: string | null;
  // la reanudación no se pudo hacer: reintentar desde cero.
  resumeFailed: boolean;
  toolCalls: number;
  toolsByName: Record<string, number>;
  context: RunContextUsage | undefined;
  // lo gastado en el segmento; undefined = codex no lo dijo.
  tokens: RunTokenUsage | undefined;
  // el turno que acabó, para retomar el hilo en él; undefined = no lo cerró.
  checkpoint: string | undefined;
}

/** la sesión json-rpc de un segmento (ver cabecera); `open` la conecta al stdin del proceso que lanza spawnAgent. */
export class CodexSegment {
  private rpc: CodexRpc | null = null;
  private stdin: Writable | null = null;
  private readonly fromCodex = new PassThrough();
  private readonly out: CodexSegmentResult = {
    threadId: null,
    model: null,
    text: null,
    turnStatus: null,
    turnError: null,
    error: null,
    resumeFailed: false,
    toolCalls: 0,
    toolsByName: {},
    context: undefined,
    tokens: undefined,
    checkpoint: undefined,
  };
  // el total del hilo antes de este turno (ver cabecera).
  private tokensBefore: Required<RunTokenUsage> | null = null;
  private tokensTurn: string | null = null;
  private compactions = 0;
  private turnId: string | null = null;
  private finished = false;

  constructor(private readonly input: CodexSegmentInput) {}

  /** lo que dejó la sesión (completo tras `closed`). */
  get result(): CodexSegmentResult {
    return this.out;
  }

  /** la ProcessSession de spawnAgent sobre el stdin del proceso. */
  open(stdin: Writable | null): ProcessSession {
    this.stdin = stdin;
    if (stdin === null) {
      this.out.error = 'codex sin stdin';
    } else {
      stdin.on('error', (err: Error) => console.warn(`${this.input.log} stdin de codex cerrado (${err.message})`));
      this.rpc = new CodexRpc(this.fromCodex, stdin, {
        onNotification: (method, params) => this.notified(method, params),
        bridge: this.input.bridge,
        ...(this.input.tools ? { tools: this.input.tools } : {}),
        onAbort: (reason) => {
          if (reason !== 'closed' && this.out.error === null) this.out.error = `sesión de codex abortada: ${reason}`;
          this.finish();
        },
      });
      void this.drive();
    }
    return {
      line: (text) => this.fromCodex.write(`${text}\n`),
      toolCalls: () => this.out.toolCalls,
      context: () => this.out.context,
      limits: () => undefined,
      closed: () => {
        this.fromCodex.end();
        this.rpc?.abort('closed');
      },
    };
  }

  // el saludo, el hilo, la comprobación y el turno; el final lo marca turn/completed (notified).
  private async drive(): Promise<void> {
    const rpc = this.rpc!;
    const { plan } = this.input;
    try {
      await rpc.initialize(plan.initialize);
      const resume = this.input.resumeThreadId;
      let started: unknown;
      try {
        started = resume !== null ? await rpc.request(CODEX_METHOD.threadResume, { ...plan.threadResume, threadId: resume }) : await rpc.request(CODEX_METHOD.threadStart, plan.threadStart);
      } catch (err) {
        if (resume !== null && rpc.aborted === null) {
          this.out.resumeFailed = true;
          this.out.error = `no se pudo reanudar el hilo de codex: ${(err as Error).message}`;
          return this.finish();
        }
        throw err;
      }
      const thread = readThreadStart(started);
      const drift = [
        thread.permissionProfile !== CODEX_PROFILE_ID ? `perfil activo ${thread.permissionProfile ?? 'ninguno'}` : null,
        thread.approvalPolicy !== plan.threadStart.approvalPolicy ? 'approval distinto' : null,
        thread.approvalsReviewer !== plan.threadStart.approvalsReviewer ? 'reviewer distinto' : null,
      ].filter((d): d is string => d !== null);
      if (drift.length > 0) throw new Error(`codex no dejó puesto el plan (${drift.join(', ')})`);
      this.out.threadId = thread.threadId;
      this.out.model = isObj(started) ? str(started.model) : null;
      this.turnId = readTurnStart(await rpc.request(CODEX_METHOD.turnStart, { ...plan.turnStart, threadId: thread.threadId, input: [{ type: 'text', text: this.input.prompt }] }));
    } catch (err) {
      if (this.out.error === null) this.out.error = (err as Error).message;
      this.finish();
    }
  }

  // lo que dice el app-server: feed, contadores, contexto y el final del turno.
  private notified(method: string, params: unknown): void {
    const { ctx, feed } = this.input;
    if (feed) codexFeedEvents(method, params, ctx).forEach((e) => feed.push(e));
    const p = isObj(params) ? params : {};
    const item = isObj(p.item) ? p.item : null;
    if (method === CODEX_NOTIFICATION.itemStarted && item !== null && typeof item.type === 'string' && CODEX_TOOL_ITEMS.has(item.type)) {
      this.out.toolCalls++;
      this.out.toolsByName[item.type] = (this.out.toolsByName[item.type] ?? 0) + 1;
    }
    if (method === CODEX_NOTIFICATION.itemCompleted && item !== null) {
      if (item.type === CODEX_ITEM.agentMessage && typeof item.text === 'string' && item.text.trim() !== '') this.out.text = item.text;
      if (item.type === CODEX_ITEM.contextCompaction) this.compactions++;
    }
    if (method === CODEX_NOTIFICATION.tokenUsage) {
      this.out.context = contextOf(p.tokenUsage, this.compactions) ?? this.out.context;
      this.spent(str(p.turnId), p.tokenUsage);
    }
    if (method === CODEX_NOTIFICATION.turnCompleted && isObj(p.turn) && (this.turnId === null || p.turn.id === this.turnId)) {
      this.out.turnStatus = str(p.turn.status);
      const ended = str(p.turn.id);
      if (this.out.turnStatus === CODEX_TURN_STATUS.completed && ended !== null && RUN_CHECKPOINT_RE.test(ended)) this.out.checkpoint = ended;
      const error = isObj(p.turn.error) ? str(p.turn.error.message) : null;
      this.out.turnError = error !== null ? error.slice(0, TEXT_MAX_CHARS) : null;
      this.finish();
    }
    if (method === CODEX_NOTIFICATION.error && isObj(p.error) && p.willRetry !== true) {
      const message = str(p.error.message);
      if (message !== null) this.out.turnError = message.slice(0, TEXT_MAX_CHARS);
    }
  }

  // lo gastado hasta aquí en el segmento (ver cabecera).
  private spent(turn: string | null, usage: unknown): void {
    const [total, last] = isObj(usage) ? [breakdownOf(usage.total), breakdownOf(usage.last)] : [null, null];
    if (total === null || last === null) return;
    // uno de un turno anterior (al reanudar) no cuenta: la base es la del turno que habla, que puede hacerlo antes de que
    // llegue la respuesta de turn/start.
    if (this.tokensBefore === null || turn !== this.tokensTurn) this.tokensBefore = minus(total, last);
    this.tokensTurn = turn;
    this.out.tokens = minus(total, this.tokensBefore);
  }

  // sin nada más que pedirle: stdin cerrado, el app-server sale.
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.stdin?.writable) this.stdin.end();
  }
}

// un TokenUsageBreakdown de codex; null si no se entiende.
function breakdownOf(v: unknown): Required<RunTokenUsage> | null {
  if (!isObj(v)) return null;
  const [inputTokens, outputTokens] = [count(v.inputTokens), count(v.outputTokens)];
  return inputTokens !== null && outputTokens !== null ? { inputTokens, cachedInputTokens: count(v.cachedInputTokens) ?? 0, outputTokens } : null;
}

const minus = (a: Required<RunTokenUsage>, b: Required<RunTokenUsage>): Required<RunTokenUsage> => ({
  inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
  cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
});

/** el contexto del hilo principal de un thread/tokenUsage/updated; null si no se entiende. */
export function contextOf(usage: unknown, compactions: number): RunContextUsage | null {
  if (!isObj(usage) || !isObj(usage.last)) return null;
  const used = count(usage.last.totalTokens);
  if (used === null) return null;
  const window = count(usage.modelContextWindow);
  return { usedTokens: used, windowTokens: window !== null && window > 0 ? window : null, ...(compactions > 0 ? { compactions } : {}) };
}
