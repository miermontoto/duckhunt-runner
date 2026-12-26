// el feed de un run de codex (t#440 P8): cada item del app-server se traduce al vocabulario canónico que la web ya pinta
// (el de claude: Bash, Edit, Write, WebSearch, TodoWrite, mcp__<servidor>__<tool>) y pasa por feedEventsFromStream, así
// el recorte, la redacción de rutas y de secretos y el no-goal del feed (nunca salida de tools) son los mismos para todo
// backend.
// decisiones:
// - las tool calls salen al EMPEZAR su item (como un tool_use de claude): commandExecution → Bash con el comando sin el
//   envoltorio `bash -lc`; fileChange → un Write (add) o un Edit (update, delete) por fichero; mcpToolCall →
//   mcp__<server>__<tool>; dynamicToolCall (las tools de la plataforma) → mcp__<servidor de la plataforma>__<tool>, salvo
//   las de leer del daemon (Read, Grep, Glob, P9), que ya se llaman así. la
//   prosa y lo que solo se sabe al acabar (la búsqueda web, el plan) salen al COMPLETAR: agentMessage → texto,
//   webSearch → WebSearch, plan → TodoWrite.
// - aggregatedOutput, el resultado de una tool y el razonamiento nunca entran.
// - cada tool call lleva su clase y, si no se llama igual, el tipo de su item (tool-kind.ts, t#894).
// - lo que no se reconoce no sale (un tipo nuevo de item no rompe el run).
// non-goals: el árbol de subagentes (multi_agent va apagado; P12) y el conteo (codex-session.ts).

import { feedEventsFromStream, type FeedContext, type FeedEvent } from '../../feed.js';
import type { StreamContent } from '../../claude.js';
import { canonicalToolUse } from '../tool-kind.js';
import { CodexReadTools } from './codex-read-tools.js';
import { CODEX_NOTIFICATION } from './codex-schema.js';

/** los tipos de item del app-server que el feed sabe leer. */
export const CODEX_ITEM = {
  agentMessage: 'agentMessage',
  commandExecution: 'commandExecution',
  fileChange: 'fileChange',
  mcpToolCall: 'mcpToolCall',
  dynamicToolCall: 'dynamicToolCall',
  webSearch: 'webSearch',
  plan: 'plan',
  contextCompaction: 'contextCompaction',
} as const;

/** los items que cuentan como tool call (para el progreso y el informe). */
export const CODEX_TOOL_ITEMS: ReadonlySet<string> = new Set([CODEX_ITEM.commandExecution, CODEX_ITEM.fileChange, CODEX_ITEM.mcpToolCall, CODEX_ITEM.dynamicToolCall, CODEX_ITEM.webSearch]);

// el envoltorio con que codex lanza cada comando: `/usr/bin/bash -lc '<comando>'` (o sh, zsh; con o sin ruta).
const SHELL_WRAP_RE = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/;
const SINGLE_QUOTED_RE = /^'([\s\S]*)'$/;
const DOUBLE_QUOTED_RE = /^"([\s\S]*)"$/;
const PLAN_STEP_RE = /^\s*(?:[-*]|\d+[.)])\s+\S/;
const DELETED = 'borrado';
const MCP_PREFIX = 'mcp__';
// una tool de un recurso del run: el prefijo `res_` lo reserva el daemon (resources/lifecycle.ts).
const RESOURCE_TOOL_RE = /^res_\w+?__/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** el comando que escribió el agente, sin el envoltorio de la shell de codex. */
export function unwrapCommand(command: string): string {
  const inner = SHELL_WRAP_RE.exec(command.trim())?.[1]?.trim();
  if (inner === undefined) return command;
  const single = SINGLE_QUOTED_RE.exec(inner)?.[1];
  if (single !== undefined) return single.replace(/'\\''/g, "'");
  return DOUBLE_QUOTED_RE.exec(inner)?.[1] ?? inner;
}

// el tool_use canónico de un item; `native` = cómo lo llama codex, si no es el mismo nombre.
const toolUse = (name: string, input: Obj, id: string, native: string = name): StreamContent => canonicalToolUse(name, input, id, native);

// lo que dice un item al empezar (las tool calls).
function startedContent(item: Obj, id: string, platformServer: string | undefined): StreamContent[] {
  switch (item.type) {
    case CODEX_ITEM.commandExecution: {
      const command = str(item.command);
      return command !== null ? [toolUse('Bash', { command: unwrapCommand(command) }, id, CODEX_ITEM.commandExecution)] : [];
    }
    case CODEX_ITEM.fileChange:
      return (Array.isArray(item.changes) ? item.changes : []).filter(isObj).flatMap((c, i): StreamContent[] => {
        const file = str(c.path);
        const kind = isObj(c.kind) ? str(c.kind.type) : null;
        if (file === null || kind === null) return [];
        const sub = i === 0 ? id : `${id}-${i}`;
        return [kind === 'add' ? toolUse('Write', { file_path: file }, sub, CODEX_ITEM.fileChange) : toolUse('Edit', { file_path: kind === 'delete' ? `${file} (${DELETED})` : file }, sub, CODEX_ITEM.fileChange)];
      });
    case CODEX_ITEM.mcpToolCall: {
      const [server, tool] = [str(item.server), str(item.tool)];
      return server !== null && tool !== null ? [toolUse(`mcp__${server}__${tool}`, isObj(item.arguments) ? item.arguments : {}, id)] : [];
    }
    case CODEX_ITEM.dynamicToolCall: {
      const tool = str(item.tool);
      const args = isObj(item.arguments) ? item.arguments : {};
      // las de leer del daemon (P9) ya se llaman como las canónicas; las de un recurso (t#893) llevan su servidor delante
      // (local-mcp-tools.ts); las demás son de la plataforma.
      if (tool !== null && RESOURCE_TOOL_RE.test(tool)) return [toolUse(`${MCP_PREFIX}${tool}`, args, id)];
      if (tool !== null && CodexReadTools.has(tool)) return [toolUse(tool, args, id)];
      return tool !== null && platformServer !== undefined ? [toolUse(`mcp__${platformServer}__${tool}`, args, id)] : [];
    }
    default:
      return [];
  }
}

// lo que dice un item al acabar (la prosa, la búsqueda y el plan).
function completedContent(item: Obj, id: string): StreamContent[] {
  switch (item.type) {
    case CODEX_ITEM.agentMessage: {
      const text = str(item.text);
      return text !== null && text.trim() !== '' ? [{ type: 'text', text }] : [];
    }
    case CODEX_ITEM.webSearch: {
      const query = str(item.query);
      return query !== null && query.trim() !== '' ? [toolUse('WebSearch', { query }, id)] : [];
    }
    case CODEX_ITEM.plan: {
      const steps = (str(item.text) ?? '').split('\n').filter((l) => PLAN_STEP_RE.test(l));
      return steps.length > 0 ? [toolUse('TodoWrite', { todos: steps }, id, CODEX_ITEM.plan)] : [];
    }
    default:
      return [];
  }
}

/** los eventos de feed de una notificación del app-server ([] = nada que contar). */
export function codexFeedEvents(method: string, params: unknown, ctx: FeedContext): FeedEvent[] {
  if (!isObj(params) || !isObj(params.item)) return [];
  const item = params.item;
  const id = str(item.id) ?? '';
  const content =
    method === CODEX_NOTIFICATION.itemStarted ? startedContent(item, id, ctx.platformServer) : method === CODEX_NOTIFICATION.itemCompleted ? completedContent(item, id) : [];
  return content.length > 0 ? feedEventsFromStream({ type: 'assistant', message: { content } }, ctx) : [];
}
