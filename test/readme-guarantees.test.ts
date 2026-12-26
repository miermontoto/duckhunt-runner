// las dos tablas de «What is checked» del README (t#440 P15) son las del código: las puertas de cada atestación
// (codex-attest.ts, opencode-attest.ts) y las clases de run que admite cada backend con todas ellas en PASS (backends.ts
// del protocolo). una puerta, una atestación o una clase nueva sin su fila rompe esta prueba.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { OPENCODE_ATTESTATION_GATES, OPENCODE_DRIVER_GATES } from '../src/backends/acp/opencode-attest.js';
import { CODEX_ATTESTATION_GATES, CODEX_DRIVER_GATES } from '../src/backends/codex/codex-attest.js';
import { ATTESTATION_EVIDENCE, BACKEND_ATTESTATION, backendAttestsClass, RUN_CLASS, RUNNER_BACKEND, type BackendAnnounce, type BackendAttestation } from '../src/vendor/runner-protocol/index.js';

type Gates = Readonly<Partial<Record<BackendAttestation, readonly string[]>>>;

const README = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const NO = 'no';
const YES = 'yes';
// fila de una tabla: descripción, id entre comillas invertidas, codex y opencode.
const ROW_RE = /^\| [^|]+ \| `([a-z_]+)` \| ([^|]+) \| ([^|]+) \|$/gm;
const rows = new Map(Array.from(README.matchAll(ROW_RE), (m) => [m[1]!, [m[2]!.trim(), m[3]!.trim()]]));

const announceOf = (id: string, gates: Gates): BackendAnnounce => ({
  id,
  version: null,
  capabilities: [],
  attestations: (Object.keys(gates) as BackendAttestation[]).map((a) => ({ id: a, by: ATTESTATION_EVIDENCE.conformance })),
});

test('la tabla de garantías es la de las puertas del código, y la de runs, la de las clases que admite cada backend', () => {
  const gatesOf = (gates: Gates, id: BackendAttestation): string => gates[id]?.join(', ') ?? NO;
  const guarantees = Object.values(BACKEND_ATTESTATION).map((id) => [id, [gatesOf(CODEX_ATTESTATION_GATES, id), gatesOf(OPENCODE_ATTESTATION_GATES, id)]] as const);
  const codex = announceOf(RUNNER_BACKEND.codex, CODEX_ATTESTATION_GATES);
  const opencode = announceOf(RUNNER_BACKEND.opencode, OPENCODE_ATTESTATION_GATES);
  const classes = Object.values(RUN_CLASS).map((c) => [c, [codex, opencode].map((b) => (backendAttestsClass(b, c) ? YES : NO))] as const);
  assert.deepEqual(Object.fromEntries(rows), Object.fromEntries([...guarantees, ...classes]));
});

test('el README nombra las puertas sin las que un backend no se enciende', () => {
  const [codex, opencode] = [CODEX_DRIVER_GATES, OPENCODE_DRIVER_GATES].map((gates) => gates.join(' and '));
  assert.ok(README.includes(`(${codex} in Codex, ${opencode} in OpenCode)`));
});
