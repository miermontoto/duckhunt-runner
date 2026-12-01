// por dónde viaja el token per-run de un segmento de claude (t#652, `defaults.claudeTokenChannel`). desde 0.43.0 el
// default es `hardened` (sin la clave en la config) en todo cli verificado; `legacy` queda como interruptor explícito.
// - `legacy` (el de antes): el mcp de la plataforma como servidor http con el token en la cabecera del mcp-config
//   (0600 en el run-config, que solo una regla Read() protege) y la tool de permisos como servidor stdio del runner con
//   el token en su env. con Bash entero, un run de edición alcanza el de un run hermano (`cat` del fichero o
//   /proc/<pid>/environ del servidor de permisos, mismo uid).
// - `hardened`: el token no sale de la memoria del daemon. el mcp de la plataforma va en el mcp-config como servidor
//   `{type: 'sdk'}` y el cli lo habla por su canal de control (stdin/stdout en stream-json), que el daemon proxya a la
//   url con el token (platform-mcp-proxy.ts); los permisos van por `--permission-prompt-tool stdio` (control-channel.ts).
//   stdin es un socketpair (libuv): otro proceso no lo reabre por /proc ni inyecta respuestas. todo segmento lleva stdin
//   en stream-json, con el prompt como primer mensaje.
// verificado con el cli 2.1.332 (2026-11-30): can_use_tool y mcp_message sin `initialize`, el servidor sdk conectado en
// el init, y el mcp-config leído solo al arrancar. un cli más viejo (o sin --input-format) se queda en legacy con aviso.
// non-goal: la memoria del daemon. con `kernel.yama.ptrace_scope` 0 cualquier proceso del mismo uid la lee (status lo
// enseña: ptrace-scope.ts).

import { claudeAtLeast, type OptionalFlag } from './claude.js';

export const CLAUDE_TOKEN_CHANNEL = { legacy: 'legacy', hardened: 'hardened' } as const;
export type ClaudeTokenChannel = (typeof CLAUDE_TOKEN_CHANNEL)[keyof typeof CLAUDE_TOKEN_CHANNEL];

/** la versión del cli con la que se verificó el canal endurecido (ver cabecera). */
export const HARDENED_CHANNEL_MIN_VERSION = '2.1.332';

const CHANNELS = new Set<string>(Object.values(CLAUDE_TOKEN_CHANNEL));

/** el canal de un segmento y, si no es el que pidió la config, por qué (para el log). */
export interface TokenChannelChoice {
  channel: ClaudeTokenChannel;
  warning: string | null;
}

/** el canal que usa un segmento: el de la config si este cli lo cumple; si no, legacy con el motivo. */
export function resolveTokenChannel(wanted: unknown, version: string | null, supported: ReadonlySet<OptionalFlag>): TokenChannelChoice {
  if (wanted === CLAUDE_TOKEN_CHANNEL.legacy) return { channel: CLAUDE_TOKEN_CHANNEL.legacy, warning: null };
  if (wanted !== undefined && (typeof wanted !== 'string' || !CHANNELS.has(wanted))) {
    return { channel: CLAUDE_TOKEN_CHANNEL.legacy, warning: `defaults.claudeTokenChannel no es ${[...CHANNELS].join(' ni ')}: uso legacy` };
  }
  if (!claudeAtLeast(version, HARDENED_CHANNEL_MIN_VERSION) || !supported.has('--input-format')) {
    return { channel: CLAUDE_TOKEN_CHANNEL.legacy, warning: `el canal endurecido se verificó con claude >= ${HARDENED_CHANNEL_MIN_VERSION} y este es ${version ?? 'desconocido'}: uso legacy` };
  }
  return { channel: CLAUDE_TOKEN_CHANNEL.hardened, warning: null };
}
