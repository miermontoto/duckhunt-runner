// de qué clase es una tool call de un backend que no es claude, y cómo la llama su cli (t#894, events.ts del protocolo): lo
// que el feed manda junto al nombre canónico. claude no lo lleva: sus nombres son los canónicos.
// - la clase sale del nombre canónico; una tool sin él usa la que diga su cli (el `kind` de acp) o `other`.
// - el nombre propio solo viaja si dice algo que el canónico no: ni `read` por Read ni el prefijo mcp de cada cli.

import type { StreamContent } from '../claude.js';
import { AGENT_RUN_TOOL_KIND as KIND, type AgentRunToolKind } from '../vendor/runner-protocol/index.js';

const MCP_PREFIX = 'mcp__';
const KIND_BY_TOOL: ReadonlyMap<string, AgentRunToolKind> = new Map([
  ['Read', KIND.read],
  ['Edit', KIND.edit],
  ['Write', KIND.edit],
  ['Bash', KIND.shell],
  ['Grep', KIND.search],
  ['Glob', KIND.search],
  ['WebFetch', KIND.web],
  ['WebSearch', KIND.web],
  ['TodoWrite', KIND.plan],
  ['Agent', KIND.agent],
]);

/** la clase de una tool por su nombre canónico; sin él, `fallback`. */
export const toolKindOf = (tool: string, fallback: AgentRunToolKind = KIND.other): AgentRunToolKind =>
  tool.startsWith(MCP_PREFIX) ? KIND.mcp : (KIND_BY_TOOL.get(tool) ?? fallback);

/** un tool_use canónico con su clase y, si no es el mismo, el nombre que le da su cli. */
export function canonicalToolUse(name: string, input: unknown, id: string | undefined, native: string, fallback?: AgentRunToolKind): StreamContent {
  const toolKind = toolKindOf(name, fallback);
  const named = toolKind !== KIND.mcp && native.toLowerCase() !== name.toLowerCase();
  return { type: 'tool_use', name, input, ...(id !== undefined ? { id } : {}), toolKind, ...(named ? { nativeTool: native } : {}) };
}
