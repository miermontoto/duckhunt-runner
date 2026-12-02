// avisos locales del daemon al agente del run (t#784): lo que solo sabe esta máquina y el agente necesita para seguir
// (un worktree que git ya no reconocía y se apartó). van al final del prompt y del de respaldo, tras una línea en
// blanco: la segunda excepción a pasar el prompt tal cual (la primera, la carpeta de adjuntos). sin avisos, el claim
// tal cual. el server no los ve: solo el aviso del feed, sin paths absolutos.

import type { ClaimResponse } from './claim.js';

const NOTES_SEPARATOR = '\n\n';

/** el claim con los avisos de los recursos al final de `prompt` y `fallbackPrompt` (sin avisos, el mismo claim). */
export function withAgentNotes(claim: ClaimResponse, notes: readonly string[]): ClaimResponse {
  if (notes.length === 0) return claim;
  const put = (text: string): string => [text, ...notes].join(NOTES_SEPARATOR);
  return { ...claim, prompt: put(claim.prompt), fallbackPrompt: claim.fallbackPrompt === null ? null : put(claim.fallbackPrompt) };
}
