// un segmento de un agente acp (t#440 P14): sobre el proceso que vigila spawn-agent.ts (el cli dentro del guard), la
// sesión json-rpc de acp-rpc.ts: initialize, la sesión (session/new, o session/resume con la que manda el server, sin
// volver a contar su historia), un prompt y, al acabar, stdin cerrado (el cli sale). lo que dice el agente va al feed en
// el vocabulario canónico (el de claude: Bash, Read, Edit, Write, Grep, Glob, WebFetch, WebSearch, TodoWrite y
// mcp__<servidor>__<tool>) y a los contadores.
// decisiones:
// - el agente tiene que servir mcp por http (el mcp de la plataforma llega por el relé del daemon): si no, no hay sesión.
// - una tool call sale al feed en cuanto trae lo que la describe (el comando, la ruta, la url): opencode la anuncia
//   pendiente sin argumentos y los manda en su primera actualización.
// - la clase de una tool (t#894): la de su nombre canónico y, sin él, su `kind` de acp.
// - los permisos (session/request_permission) van al puente: sí = la opción allow_once, no = reject_once; nunca
//   allow_always (nada queda aprobado para la próxima). sin esas opciones, cancelled.
// - el texto del turno es lo que el agente dijo después de su última tool call; el coste, el último que dijo
//   usage_update (en usd, de la sesión entera); el contexto, sus `used` y `size`.
// - un stopReason `cancelled` tras un permiso denegado es un turno que acabó (la persona dijo que no), no un fallo.
// - nunca lanza: lo que falla queda en el resultado.
// - el modelo y el esfuerzo que pide el claim se ponen en la sesión antes del prompt (acp-config.ts, best-effort).
// non-goals: el proceso, hablar a mitad de turno (steering) y volver atrás.

import { PassThrough, type Writable } from 'node:stream';
import { feedEventsFromStream, type FeedContext } from '../../feed.js';
import type { StreamContent } from '../../claude.js';
import type { EventUploader } from '../../event-uploader.js';
import { AGENT_RUN_TOOL_KIND, type AgentRunToolKind, type RunContextUsage, type RunEffort } from '../../vendor/runner-protocol/index.js';
import type { ProcessSession } from '../spawn-agent.js';
import { canonicalToolUse } from '../tool-kind.js';
import { AcpError, AcpRpc } from './acp-rpc.js';
import { applyAcpConfig } from './acp-config.js';

/** la versión del protocolo acp que habla el cliente. */
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_CLIENT_NAME = 'duckhunt-runner';
const TEXT_MAX_CHARS = 2_000;
const USD = 'USD';
/** cómo acaba un prompt (stopReason de acp). */
export const ACP_STOP = { endTurn: 'end_turn', cancelled: 'cancelled', maxTokens: 'max_tokens', maxTurns: 'max_turn_requests', refusal: 'refusal' } as const;
// el `kind` de una tool call en acp → la clase del feed (tool-kind.ts); los demás, `other`.
const KIND_OF_ACP: ReadonlyMap<string, AgentRunToolKind> = new Map([
  ['read', AGENT_RUN_TOOL_KIND.read],
  ['edit', AGENT_RUN_TOOL_KIND.edit],
  ['delete', AGENT_RUN_TOOL_KIND.edit],
  ['move', AGENT_RUN_TOOL_KIND.edit],
  ['search', AGENT_RUN_TOOL_KIND.search],
  ['execute', AGENT_RUN_TOOL_KIND.shell],
  ['fetch', AGENT_RUN_TOOL_KIND.web],
]);
const ACP_PLAN = 'plan';
const ALLOW_ONCE = 'allow_once';
const REJECT_ONCE = 'reject_once';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** lo que el puente sabe de una petición de permiso, ya en el vocabulario canónico. */
export interface AcpApproval {
  toolCallId: string;
  tool: string;
  input: Obj;
}
/** decide un permiso: true = sí (una vez), false = no. */
export type AcpApprovalBridge = (a: AcpApproval) => Promise<boolean>;

/** un servidor mcp por http tal como lo recibe el agente en session/new. */
export interface AcpMcpServer {
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

export interface AcpSegmentInput {
  prompt: string;
  cwd: string;
  addDirs: readonly string[];
  resumeSessionId: string | null;
  // el modelo y el esfuerzo del claim (t#440 P12, ya contra el catálogo); null = los de la sesión.
  model: string | null;
  effort: RunEffort | null;
  mcpServers: readonly AcpMcpServer[];
  // el servidor mcp del run (sus tools salen en el feed como las de la plataforma) y el de la plataforma.
  runServer: string;
  bridge: AcpApprovalBridge;
  ctx: FeedContext;
  feed: EventUploader | null;
  clientVersion: string;
  log: string;
}

export interface AcpSegmentResult {
  sessionId: string | null;
  model: string | null;
  text: string | null;
  stopReason: string | null;
  error: string | null;
  resumeFailed: boolean;
  toolCalls: number;
  toolsByName: Record<string, number>;
  context: RunContextUsage | undefined;
  costUsd: number | undefined;
}

// una tool call de opencode en el vocabulario canónico; null si aún no trae con qué describirla.
export function canonicalTool(name: string, rawInput: unknown, runServer: string, platformServer: string | undefined): { tool: string; input: Obj } | null {
  const raw = isObj(rawInput) ? rawInput : {};
  const s = (k: string): string | null => (typeof raw[k] === 'string' && (raw[k] as string).trim() !== '' ? (raw[k] as string) : null);
  const withArg = (tool: string, key: string, value: string | null, extra: Obj = {}): { tool: string; input: Obj } | null => (value === null ? null : { tool, input: { [key]: value, ...extra } });
  switch (name) {
    case 'shell':
      return withArg('Bash', 'command', s('command'));
    case 'read':
      return withArg('Read', 'file_path', s('path') ?? s('filePath'));
    case 'edit':
      return withArg('Edit', 'file_path', s('path') ?? s('filePath'));
    case 'write':
      return withArg('Write', 'file_path', s('path') ?? s('filePath'));
    case 'glob':
      return withArg('Glob', 'pattern', s('pattern'), s('path') ? { path: s('path') } : {});
    case 'grep':
      return withArg('Grep', 'pattern', s('pattern'), s('path') ? { path: s('path') } : {});
    case 'webfetch':
      return withArg('WebFetch', 'url', s('url'));
    case 'websearch':
      return withArg('WebSearch', 'query', s('query'));
    default: {
      const prefix = `${runServer}_`;
      if (name.startsWith(prefix) && platformServer !== undefined) return { tool: `mcp__${platformServer}__${name.slice(prefix.length)}`, input: raw };
      return Object.keys(raw).length > 0 ? { tool: name, input: raw } : null;
    }
  }
}

/** la sesión acp de un segmento (ver cabecera); `open` la conecta al stdin del proceso que lanza spawnAgent. */
export class AcpSegment {
  private rpc: AcpRpc | null = null;
  private stdin: Writable | null = null;
  private readonly fromAgent = new PassThrough();
  private readonly out: AcpSegmentResult = { sessionId: null, model: null, text: null, stopReason: null, error: null, resumeFailed: false, toolCalls: 0, toolsByName: {}, context: undefined, costUsd: undefined };
  // tool calls ya contadas y ya en el feed, y el texto del agente desde la última.
  private readonly seen = new Set<string>();
  private readonly fed = new Set<string>();
  // el nombre de cada tool call (solo lo trae el primer aviso; las actualizaciones traen los argumentos).
  private readonly names = new Map<string, string>();
  private readonly kinds = new Map<string, AgentRunToolKind>();
  private pendingText = '';
  private finished = false;

  constructor(private readonly input: AcpSegmentInput) {}

  get result(): AcpSegmentResult {
    return this.out;
  }

  open(stdin: Writable | null): ProcessSession {
    this.stdin = stdin;
    if (stdin === null) this.out.error = 'el agente sin stdin';
    else {
      stdin.on('error', (err: Error) => console.warn(`${this.input.log} stdin del agente cerrado (${err.message})`));
      this.rpc = new AcpRpc(this.fromAgent, stdin, {
        onNotification: (method, params) => this.notified(method, params),
        handlers: { 'session/request_permission': (p) => this.permission(p) },
        onAbort: (reason) => {
          if (reason !== 'closed' && this.out.error === null) this.out.error = `sesión acp abortada: ${reason}`;
          this.finish();
        },
      });
      void this.drive();
    }
    return {
      line: (text) => this.fromAgent.write(`${text}\n`),
      toolCalls: () => this.out.toolCalls,
      context: () => this.out.context,
      limits: () => undefined,
      closed: () => {
        this.fromAgent.end();
        this.rpc?.abort('closed');
      },
    };
  }

  private async drive(): Promise<void> {
    const rpc = this.rpc!;
    const { input } = this;
    try {
      const init = await rpc.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: ACP_CLIENT_NAME, version: input.clientVersion },
      });
      const caps = isObj(init) && isObj(init.agentCapabilities) ? init.agentCapabilities : {};
      if (!(isObj(caps.mcpCapabilities) && caps.mcpCapabilities.http === true)) throw new Error('el agente no carga servidores mcp por http');
      const session = { cwd: input.cwd, mcpServers: input.mcpServers.map((m) => ({ type: 'http', ...m })), ...(input.addDirs.length > 0 ? { additionalDirectories: [...input.addDirs] } : {}) };
      let opened: unknown;
      if (input.resumeSessionId !== null) {
        try {
          opened = await rpc.request('session/resume', { ...session, sessionId: input.resumeSessionId });
          this.out.sessionId = input.resumeSessionId;
        } catch (err) {
          if (!(err instanceof AcpError)) throw err;
          this.out.resumeFailed = true;
          this.out.error = `no se pudo reanudar la sesión del agente: ${err.message}`;
          return this.finish();
        }
      } else {
        opened = await rpc.request('session/new', session);
        this.out.sessionId = isObj(opened) ? str(opened.sessionId) : null;
        if (this.out.sessionId === null) throw new Error('el agente no dio sesión');
      }
      const applied = await applyAcpConfig(rpc, this.out.sessionId!, opened, { model: input.model, effort: input.effort });
      if (applied.failed.length > 0) console.log(`${input.log} opencode no tomó ${applied.failed.join('; ')}: el turno corre con lo de la sesión`);
      this.out.model = modelOf(applied.config) ?? modelOf(opened);
      const done = await rpc.request('session/prompt', { sessionId: this.out.sessionId, prompt: [{ type: 'text', text: input.prompt }] });
      this.flushText();
      this.out.stopReason = isObj(done) ? str(done.stopReason) : null;
      this.finish();
    } catch (err) {
      if (this.out.error === null) this.out.error = (err as Error).message.slice(0, TEXT_MAX_CHARS);
      this.finish();
    }
  }

  // session/update: el feed, los contadores, el texto, el contexto y el coste.
  private notified(method: string, params: unknown): void {
    if (method !== 'session/update' || !isObj(params) || !isObj(params.update)) return;
    const u = params.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = isObj(u.content) && u.content.type === 'text' ? str(u.content.text) : null;
        if (text !== null) this.pendingText += text;
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        return this.toolCall(u);
      case ACP_PLAN: {
        const entries = Array.isArray(u.entries) ? u.entries.filter(isObj).map((e) => str(e.content)).filter((c): c is string => c !== null) : [];
        if (entries.length > 0) this.push([canonicalToolUse('TodoWrite', { todos: entries }, undefined, ACP_PLAN)]);
        return;
      }
      case 'usage_update': {
        const used = count(u.used);
        const size = count(u.size);
        if (used !== null) this.out.context = { usedTokens: used, windowTokens: size !== null && size > 0 ? size : null };
        if (isObj(u.cost) && u.cost.currency === USD && typeof u.cost.amount === 'number' && Number.isFinite(u.cost.amount)) this.out.costUsd = u.cost.amount;
        return;
      }
      case 'config_option_update': {
        const model = modelOf(u);
        if (model !== null) this.out.model = model;
        return;
      }
      default:
        return;
    }
  }

  // una tool call: se cuenta al verla y sale al feed cuando trae con qué describirla.
  private toolCall(u: Obj): void {
    const id = str(u.toolCallId);
    if (id === null) return;
    const name = str(u.name) ?? this.names.get(id) ?? str(u.kind) ?? 'tool';
    this.names.set(id, name);
    const kind = KIND_OF_ACP.get(str(u.kind) ?? '');
    if (kind !== undefined) this.kinds.set(id, kind);
    if (!this.seen.has(id)) {
      this.seen.add(id);
      this.out.toolCalls++;
      this.out.toolsByName[name] = (this.out.toolsByName[name] ?? 0) + 1;
    }
    if (this.fed.has(id)) return;
    const canonical = canonicalTool(name, u.rawInput, this.input.runServer, this.input.ctx.platformServer);
    if (canonical === null) return;
    this.fed.add(id);
    this.flushText();
    this.push([canonicalToolUse(canonical.tool, canonical.input, id, name, this.kinds.get(id))]);
  }

  // el texto acumulado al feed (y como el último del turno).
  private flushText(): void {
    const text = this.pendingText.trim();
    this.pendingText = '';
    if (text === '') return;
    this.out.text = text;
    this.push([{ type: 'text', text }]);
  }

  private push(content: StreamContent[]): void {
    if (this.input.feed) feedEventsFromStream({ type: 'assistant', message: { content } }, this.input.ctx).forEach((e) => this.input.feed!.push(e));
  }

  // un permiso: el puente decide; solo allow_once o reject_once.
  private async permission(params: unknown): Promise<unknown> {
    const p = isObj(params) ? params : {};
    const call = isObj(p.toolCall) ? p.toolCall : {};
    const options = Array.isArray(p.options) ? p.options.filter(isObj) : [];
    const pick = (kind: string): string | null => str(options.find((o) => o.kind === kind)?.optionId);
    const [allow, reject] = [pick(ALLOW_ONCE), pick(REJECT_ONCE)];
    const name = str(call.name) ?? this.names.get(str(call.toolCallId) ?? '') ?? str(call.kind) ?? 'tool';
    const canonical = canonicalTool(name, call.rawInput, this.input.runServer, this.input.ctx.platformServer) ?? { tool: name, input: isObj(call.rawInput) ? call.rawInput : {} };
    const ok = allow !== null && (await this.input.bridge({ toolCallId: str(call.toolCallId) ?? '', tool: canonical.tool, input: canonical.input }).catch(() => false));
    const chosen = ok ? allow : reject;
    return { outcome: chosen === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: chosen } };
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.stdin?.writable) this.stdin.end();
  }
}

// el modelo de la sesión (la opción `model` de sus configOptions).
function modelOf(v: unknown): string | null {
  const options = isObj(v) && Array.isArray(v.configOptions) ? v.configOptions.filter(isObj) : [];
  return str(options.find((o) => o.id === 'model')?.currentValue);
}
