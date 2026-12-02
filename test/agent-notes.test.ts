// avisos del daemon al agente (t#784): al final del prompt y del de respaldo; sin avisos, el claim tal cual.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withAgentNotes } from '../src/agent-notes.js';
import type { ClaimResponse } from '../src/claim.js';

const claim = (fallbackPrompt: string | null): ClaimResponse => ({ prompt: 'haz x', fallbackPrompt }) as unknown as ClaimResponse;

test('los avisos van tras el prompt y el de respaldo, con una línea en blanco; sin avisos, el mismo claim', () => {
  const out = withAgentNotes(claim('desde cero: haz x'), ['aviso 1', 'aviso 2']);
  assert.equal(out.prompt, 'haz x\n\naviso 1\n\naviso 2');
  assert.equal(out.fallbackPrompt, 'desde cero: haz x\n\naviso 1\n\naviso 2');
  assert.equal(withAgentNotes(claim(null), ['aviso']).fallbackPrompt, null);
  const plain = claim('y');
  assert.equal(withAgentNotes(plain, []), plain);
});
