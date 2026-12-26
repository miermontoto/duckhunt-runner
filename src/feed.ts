// feed de progreso de un run (t#378): traduce el stream-json de `claude -p` a eventos cortos que el
// daemon sube a POST /api/runner/runs/:id/events. `text` = prosa del asistente; `tool` = una línea
// por tool call (nombre + argumento corto: ruta relativa, patrón, primera línea del comando, refs de
// una tool mcp); `system` = notas del propio daemon (worktree, rama, fallback).
// non-goals a propósito: NUNCA tool_result, contenido de ficheros ni salida de comandos, y ninguna
// ruta absoluta (el worktree pasa a `.`, el home a `~`, un fichero fuera del worktree a `…/nombre`).
// el diff de cada turno (t#514) no pasa por aquí: va por su propio canal, turn-changes.ts.
// todo cuerpo pasa por redactar rutas → enmascarar secretos → recortar, en ese orden (recortar antes
// de enmascarar podría dejar medio secreto sin reconocer).
// valores tecleados (t#495): de una tool que NO es del mcp de la plataforma, lo que el agente escribe o
// ejecuta en una página (`value` de un fill, `expression` de un evaluate…) sale solo como su longitud. las
// tools de la plataforma no se redactan: sus argumentos ya le llegan a ella con la llamada misma, así que
// ocultarlos del feed no protege nada. y de toda url solo salen origen y ruta: query y fragmento (tokens,
// ids de sesión) nunca.
// tools de una sesión de navegador (t#495, M7, mcp__res_browser_<clave>__<tool>): un resumen propio de las que
// teclean o ejecutan algo, sin lo tecleado ni el js: fill / select_option, su selector; evaluate, `js ‹n›` (el largo
// de la expresión) y su selector si lo hay; handle_dialog, la acción; press_key, la tecla. el resto, el genérico.
// subagentes y tareas (t#636): cada tool call lleva su id (`toolUseId`) y lo hecho dentro de un subagente, la de su padre
// (`parentToolUseId`, del parent_tool_use_id del cli); los system task_started / task_progress / task_notification salen
// como eventos `task` (id, tipo, estado y el nombre de un workflow) con su descripción corta y, al acabar, el resumen
// solo de un workflow (el de un subagente ya llegó como su prosa; el de un comando podría llevar su salida), saneados
// como el resto. un id que no tiene la forma de los del cli no viaja (el evento sale sin él, o no sale si es el de su tarea).

import path from 'node:path';
import type { StreamContent, StreamLine } from './claude.js';
import { maskSecrets } from './secret-mask.js';
import {
  AGENT_RUN_EVENT_ID_RE,
  AGENT_RUN_EVENT_KIND,
  AGENT_RUN_EVENT_TOOL_MAX_CHARS,
  AGENT_RUN_TASK_NAME_MAX_CHARS,
  AGENT_RUN_TASK_POWER_MAX_CHARS,
  AGENT_RUN_TASK_TOKENS_MAX,
  AGENT_RUN_TASK_STATUS,
  AGENT_RUN_TASK_TYPE,
  type AgentRunEventKind,
  type AgentRunEventTask,
  type AgentRunTaskStatus,
  type AgentRunTaskType,
  type AgentRunToolKind,
} from './vendor/runner-protocol/index.js';

// tipos de evento del feed (AGENT_RUN_EVENT_KIND del protocolo).
export const FEED_KIND = AGENT_RUN_EVENT_KIND;
export type FeedKind = AgentRunEventKind;

export interface FeedEvent {
  kind: FeedKind;
  tool?: string;
  body: string;
  // t#636: la tool call de un evento tool, la de la que cuelga uno hecho dentro de un subagente y la tarea de uno task.
  toolUseId?: string;
  parentToolUseId?: string;
  task?: AgentRunEventTask;
  // t#894: la clase de una tool call y el nombre que le da su cli; claude no los lleva.
  toolKind?: AgentRunToolKind;
  nativeTool?: string;
}

export interface FeedContext {
  // cwd del run (worktree o scratch): las rutas dentro se muestran relativas.
  cwd: string;
  home: string;
  bodyMaxChars: number;
  toolArgMaxChars: number;
  // nombre del servidor mcp de la plataforma (mcp.serverName del claim): sus tools no se redactan.
  // ausente = toda tool se redacta.
  platformServer?: string;
  // esfuerzo con el que corre el árbol de subagentes (run.subagents.effort o, sin él, el del run): viaja en sus hitos.
  subagentEffort?: string;
  // modelo que reportó cada subagente en sus mensajes, por la tool call que lo lanzó: estado del run, solo local.
  subagentModels?: Map<string, string>;
  // t#743: las tool calls de Monitor del run (su tarea es local_bash para el cli: el tipo `monitor` sale de la tool).
  // ausente = un server que no sabe del tipo (el claim no trajo la clave `monitor`): sus tareas van como shell.
  monitorToolUses?: Set<string>;
}

// la tool del cli que vigila un comando (t#743).
const MONITOR_TOOL = 'Monitor';

// tope del nombre de la tool (AGENT_RUN_EVENT_TOOL_MAX_CHARS del protocolo).
const TOOL_NAME_MAX_CHARS = AGENT_RUN_EVENT_TOOL_MAX_CHARS;
const ELLIPSIS = '…';
// el nombre del meta de un workflow inline (`name: 'x'`), para su línea del feed sin enseñar el script.
const WORKFLOW_META_NAME_RE = /\bname:\s*['"]([^'"\n]{1,80})['"]/;
// prefijo de una ruta fuera del worktree (solo se enseña el nombre del fichero).
const OUTSIDE_PREFIX = `${ELLIPSIS}/`;
// resumen genérico de argumentos (tools mcp y desconocidas): cuántos campos y cuán largos.
const ARG_FIELDS_MAX = 4;
const ARG_VALUE_MAX_CHARS = 40;
// claves de argumentos mcp que son referencias a filas de duckhunt → t#N / e#N / r#N.
const REF_PREFIX_BY_KEY: ReadonlyMap<string, string> = new Map([
  ['targetId', 't#'],
  ['target_id', 't#'],
  ['entryId', 'e#'],
  ['entry_id', 'e#'],
  ['runId', 'r#'],
  ['run_id', 'r#'],
]);
// valores que el agente teclea o ejecuta en una página: de una tool ajena a la plataforma, solo su longitud.
const REDACTED_ARG_KEYS: ReadonlySet<string> = new Set(['value', 'values', 'expression', 'promptText']);
// argumentos que son urls: solo origen + ruta (displayUrl).
const URL_ARG_KEYS: ReadonlySet<string> = new Set(['url']);
// marca de una url que llevaba query o fragmento.
const URL_TAIL_MARK = `?${ELLIPSIS}`;
// esquemas cuya url se muestra como origen + ruta; del resto (data:, file:, javascript:…) solo el esquema.
const WEB_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);
const MCP_PREFIX = 'mcp__';
const MCP_SEPARATOR = '__';
// campos de texto largo (cuerpos de notas, descripciones…) que no aportan a una línea de resumen.
const LONG_TEXT_KEYS = new Set(['body', 'text', 'content', 'description', 'note', 'summary', 'markdown', 'message', 'prompt', 'data', 'context', 'answer', 'instruction']);
// tools cuyo argumento principal es una ruta.
const PATH_KEY_BY_TOOL: ReadonlyMap<string, string> = new Map([
  ['Read', 'file_path'],
  ['Edit', 'file_path'],
  ['MultiEdit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
  ['NotebookRead', 'notebook_path'],
]);

// tools de una sesión de navegador (ver cabecera): prefijo del servidor y el resumen de las que teclean o ejecutan.
const BROWSER_TOOL_PREFIX = `${MCP_PREFIX}res_browser_`;
const browserArg = (args: Args, key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '');
const BROWSER_SUMMARY: ReadonlyMap<string, (args: Args) => string> = new Map([
  ['fill', (a: Args) => browserArg(a, 'selector')],
  ['select_option', (a: Args) => browserArg(a, 'selector')],
  ['evaluate', (a: Args) => [`js ‹${browserArg(a, 'expression').length}›`, browserArg(a, 'selector')].filter(Boolean).join(' ')],
  ['handle_dialog', (a: Args) => browserArg(a, 'action')],
  ['press_key', (a: Args) => browserArg(a, 'key')],
]);

// el resumen propio de una tool de navegador, o null si no es una (o no lo tiene).
function browserSummary(name: string, args: Args): string | null {
  if (!name.startsWith(BROWSER_TOOL_PREFIX)) return null;
  const summary = BROWSER_SUMMARY.get(name.slice(name.lastIndexOf(MCP_SEPARATOR) + MCP_SEPARATOR.length));
  return summary ? summary(args) : null;
}

// la lectura de objetos s3 de la aws del run (t#495, 0.13.0, mcp__res_aws_<clave>__s3_read): qué objeto y qué
// ventana de bytes se pidió, nunca su contenido (el resultado de una tool no llega nunca al feed).
const S3_READ_TOOL_PREFIX = `${MCP_PREFIX}res_aws_`;
const S3_READ_TOOL_SUFFIX = `${MCP_SEPARATOR}s3_read`;
function s3ReadSummary(name: string, args: Args): string | null {
  if (!name.startsWith(S3_READ_TOOL_PREFIX) || !name.endsWith(S3_READ_TOOL_SUFFIX)) return null;
  const window = ['offset', 'maxBytes'].filter((k) => typeof args[k] === 'number').map((k) => `${k}=${args[k] as number}`);
  return [`s3://${browserArg(args, 'bucket')}/${browserArg(args, 'key')}`, ...window].join(' ');
}

// tools internas del cli (carga diferida de otras tools): no son trabajo del agente, fuera del feed.
const INTERNAL_TOOLS: ReadonlySet<string> = new Set(['ToolSearch']);

type Args = Record<string, unknown>;

const isArgs = (v: unknown): v is Args => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** recorta a `max` caracteres con elipsis final. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}${ELLIPSIS}` : text;
}

/** sustituye las rutas absolutas conocidas: el cwd del run por `.` y el home por `~`. */
export function redactPaths(text: string, ctx: Pick<FeedContext, 'cwd' | 'home'>): string {
  // el cwd suele vivir bajo el home: primero el más largo.
  return [
    [ctx.cwd, '.'],
    [ctx.home, '~'],
  ].reduce((acc, [abs, short]) => (abs && abs.length > 1 ? acc.split(abs).join(short) : acc), text);
}

const sanitize = (text: string, ctx: FeedContext, max: number): string => clip(maskSecrets(redactPaths(text, ctx)), max);

/** url para el feed: origen + ruta, con `?…` si llevaba query o fragmento; de un esquema no web, solo el esquema. lo que no parsea sale tal cual (y se enmascara igual). */
export function displayUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!WEB_SCHEMES.has(u.protocol)) return `${u.protocol}${ELLIPSIS}`;
    return `${u.origin}${u.pathname}${u.search || u.hash ? URL_TAIL_MARK : ''}`;
  } catch {
    return raw;
  }
}

// una tool del propio mcp de la plataforma (mcp__<server>__<tool>).
const isPlatformTool = (name: string, ctx: FeedContext): boolean =>
  ctx.platformServer !== undefined && name.startsWith(`${MCP_PREFIX}${ctx.platformServer}${MCP_SEPARATOR}`);

// valor de un argumento para el resumen: tecleado de una tool ajena → ‹longitud›; url → origen + ruta.
function argValue(key: string, value: string, redact: boolean): string {
  if (redact && REDACTED_ARG_KEYS.has(key)) return `‹${value.length}›`;
  return URL_ARG_KEYS.has(key) ? displayUrl(value) : value;
}

// ruta para mostrar: relativa al worktree si cae dentro; si no, solo el nombre del fichero.
function displayPath(p: string, ctx: FeedContext): string {
  const abs = path.resolve(ctx.cwd, p);
  const rel = path.relative(ctx.cwd, abs);
  if (rel === '') return '.';
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return outside ? `${OUTSIDE_PREFIX}${path.basename(abs)}` : rel;
}

function lineRange(args: Args): string {
  const offset = typeof args.offset === 'number' && args.offset > 0 ? args.offset : null;
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : null;
  if (offset === null && limit === null) return '';
  const start = offset ?? 1;
  return limit === null ? `:${start}-` : `:${start}-${start + limit - 1}`;
}

// resumen genérico: refs primero (t#318), luego campos escalares cortos `clave=valor` (redactados si `redact`).
function summarizeArgs(args: Args, redact: boolean): string {
  const refs = Object.entries(args).flatMap(([k, v]) => {
    const prefix = REF_PREFIX_BY_KEY.get(k);
    return prefix && (typeof v === 'number' || typeof v === 'string') && String(v) ? [`${prefix}${v}`] : [];
  });
  const fields = Object.entries(args)
    .filter(([k, v]) => !REF_PREFIX_BY_KEY.has(k) && !LONG_TEXT_KEYS.has(k) && ['string', 'number', 'boolean'].includes(typeof v))
    .map(([k, v]) => [k, oneLine(argValue(k, String(v), redact))] as const)
    .filter(([, v]) => v.length > 0)
    .slice(0, ARG_FIELDS_MAX)
    .map(([k, v]) => `${k}=${clip(v, ARG_VALUE_MAX_CHARS)}`);
  return [...refs, ...fields].join(' ');
}

/** una línea que resume una tool call SIN su resultado: ruta, patrón, comando o argumentos cortos. */
export function summarizeToolUse(name: string, input: unknown, ctx: FeedContext): string {
  const args = isArgs(input) ? input : {};
  const pathKey = PATH_KEY_BY_TOOL.get(name);
  const str = (k: string): string | null => (typeof args[k] === 'string' && (args[k] as string).trim() ? (args[k] as string) : null);
  const raw = ((): string => {
    if (pathKey) {
      const p = str(pathKey);
      return p ? `${displayPath(p, ctx)}${name === 'Read' ? lineRange(args) : ''}` : '';
    }
    if (name === 'Grep' || name === 'Glob') {
      const where = str('path');
      return [str('pattern'), where ? displayPath(where, ctx) : null, str('glob')].filter(Boolean).join(' · ');
    }
    if (name === 'Bash') {
      const lines = (str('command') ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
      return lines.length > 1 ? `${lines[0]} ${ELLIPSIS}` : lines[0] ?? '';
    }
    if (name === 'WebFetch') {
      const url = str('url');
      return url ? displayUrl(url) : '';
    }
    if (name === 'WebSearch') return str('query') ?? '';
    if (name === 'Task' || name === 'Agent') return str('description') ?? '';
    // un workflow: su nombre (el de la tool o el de su meta), nunca el script.
    if (name === 'Workflow') return str('name') ?? WORKFLOW_META_NAME_RE.exec(str('script') ?? '')?.[1] ?? '';
    if (name === 'TodoWrite') return Array.isArray(args.todos) ? `${args.todos.length} tareas` : '';
    return browserSummary(name, args) ?? s3ReadSummary(name, args) ?? summarizeArgs(args, !isPlatformTool(name, ctx));
  })();
  return sanitize(oneLine(raw), ctx, ctx.toolArgMaxChars);
}

// un id del cli que puede viajar (AGENT_RUN_EVENT_ID_RE); otra cosa, null.
const cliId = (v: unknown): string | null => (typeof v === 'string' && AGENT_RUN_EVENT_ID_RE.test(v) ? v : null);

function eventFromContent(c: StreamContent, ctx: FeedContext, parent: string | null): FeedEvent | null {
  const under = parent !== null ? { parentToolUseId: parent } : {};
  if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
    return { kind: FEED_KIND.text, body: sanitize(c.text.trim(), ctx, ctx.bodyMaxChars), ...under };
  }
  if (c.type === 'tool_use' && typeof c.name === 'string' && c.name && !INTERNAL_TOOLS.has(c.name)) {
    const id = cliId(c.id);
    return {
      kind: FEED_KIND.tool,
      tool: clip(c.name, TOOL_NAME_MAX_CHARS),
      body: summarizeToolUse(c.name, c.input, ctx),
      ...(id ? { toolUseId: id } : {}),
      ...under,
      ...(c.toolKind ? { toolKind: c.toolKind } : {}),
      ...(c.nativeTool ? { nativeTool: clip(c.nativeTool, TOOL_NAME_MAX_CHARS) } : {}),
    };
  }
  // thinking, tool_result, imágenes…: fuera del feed a propósito.
  return null;
}

// los hitos de una tarea que el cli emite como system (ver cabecera).
const TASK_SUBTYPES: ReadonlySet<string> = new Set(['task_started', 'task_progress', 'task_notification']);
const TASK_TYPE_OF: ReadonlyMap<string, AgentRunTaskType> = new Map([
  ['local_agent', AGENT_RUN_TASK_TYPE.agent],
  ['local_workflow', AGENT_RUN_TASK_TYPE.workflow],
  ['local_bash', AGENT_RUN_TASK_TYPE.shell],
]);
// cómo acabó una tarea según su task_notification (el cli dice completed, stopped…; lo que no se reconoce, completed).
const STOPPED_RE = /stop|kill|cancel|abort/i;
const FAILED_RE = /fail|error/i;
const taskStatusOf = (subtype: string, status: unknown): AgentRunTaskStatus => {
  if (subtype !== 'task_notification') return AGENT_RUN_TASK_STATUS.running;
  const s = typeof status === 'string' ? status : '';
  if (STOPPED_RE.test(s)) return AGENT_RUN_TASK_STATUS.stopped;
  return FAILED_RE.test(s) ? AGENT_RUN_TASK_STATUS.failed : AGENT_RUN_TASK_STATUS.completed;
};
// un id de modelo o un nivel de esfuerzo que puede viajar (letras, cifras y . _ [ ] -); otra cosa, null.
const POWER_RE = /^[A-Za-z0-9._\[\]-]+$/;
const powerOf = (v: unknown): string | null => (typeof v === 'string' && v.length <= AGENT_RUN_TASK_POWER_MAX_CHARS && POWER_RE.test(v) ? v : null);
// total_tokens del usage de un hito (task_progress y task_notification); null sin cifra válida.
const tokensOf = (usage: unknown): number | null => {
  const n = typeof usage === 'object' && usage !== null ? (usage as Record<string, unknown>).total_tokens : null;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= AGENT_RUN_TASK_TOKENS_MAX ? n : null;
};
const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

// el evento task de un hito (ver cabecera); null sin un id de tarea que pueda viajar.
function taskEvent(ev: StreamLine, ctx: FeedContext): FeedEvent | null {
  const subtype = ev.subtype ?? '';
  const id = cliId(ev.task_id);
  if (id === null) return null;
  const toolUseId = cliId(ev.tool_use_id);
  const monitor = toolUseId !== null && ctx.monitorToolUses?.has(toolUseId) === true;
  const type = monitor ? AGENT_RUN_TASK_TYPE.monitor : ((typeof ev.task_type === 'string' ? TASK_TYPE_OF.get(ev.task_type) : undefined) ?? AGENT_RUN_TASK_TYPE.other);
  const name = textOf(ev.workflow_name);
  // modelo, esfuerzo y tokens solo de un subagente: el modelo es el que reportaron sus propios mensajes.
  const isAgent = type === AGENT_RUN_TASK_TYPE.agent;
  const model = isAgent && toolUseId ? powerOf(ctx.subagentModels?.get(toolUseId)) : null;
  const effort = isAgent ? powerOf(ctx.subagentEffort) : null;
  const tokens = tokensOf(ev.usage);
  // el non-goal del feed (nunca salida de tools): en marcha, solo la descripción corta de lo que hace (la escribe el
  // agente, como el argumento de una tool); al acabar, el resumen SOLO de un workflow, cuyo interior no viaja. el de un
  // subagente ya llegó como su prosa (--forward-subagent-text) y el de un comando puede llevar su salida: nunca.
  const workflowSummary = subtype === 'task_notification' && type === AGENT_RUN_TASK_TYPE.workflow ? textOf(ev.summary) : null;
  const description = subtype === 'task_notification' ? null : textOf(ev.description);
  return {
    kind: FEED_KIND.task,
    body: workflowSummary ? sanitize(workflowSummary, ctx, ctx.bodyMaxChars) : description ? sanitize(oneLine(description), ctx, ctx.toolArgMaxChars) : '',
    task: { id, type, status: taskStatusOf(subtype, ev.status),
      ...(name ? { name: sanitize(oneLine(name), ctx, AGENT_RUN_TASK_NAME_MAX_CHARS) } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(tokens !== null ? { tokens } : {}),
    },
    ...(toolUseId ? { toolUseId } : {}),
  };
}

/** eventos de feed de un evento del stream-json: los mensajes del asistente (del principal o de un subagente) y los hitos de sus tareas. */
export function feedEventsFromStream(ev: StreamLine, ctx: FeedContext): FeedEvent[] {
  if (ev.type === 'system' && TASK_SUBTYPES.has(ev.subtype ?? '')) {
    const task = taskEvent(ev, ctx);
    return task ? [task] : [];
  }
  if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) return [];
  const parent = cliId(ev.parent_tool_use_id);
  const model = powerOf(ev.message.model);
  if (parent !== null && model !== null) ctx.subagentModels?.set(parent, model);
  // las tool calls de Monitor, para el tipo de su tarea (llega después, con su tool_use_id).
  ev.message.content.forEach((c) => {
    if (c.type === 'tool_use' && c.name === MONITOR_TOOL && typeof c.id === 'string') ctx.monitorToolUses?.add(c.id);
  });
  return ev.message.content.map((c) => eventFromContent(c, ctx, parent)).filter((e): e is FeedEvent => e !== null);
}

/** nota del daemon para el feed (worktree, rama, reintentos), saneada como el resto. */
export function systemEvent(text: string, ctx: FeedContext): FeedEvent {
  return { kind: FEED_KIND.system, body: sanitize(text, ctx, ctx.bodyMaxChars) };
}
