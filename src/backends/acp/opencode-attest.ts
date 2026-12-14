// lo que opencode atesta en esta máquina (t#440 P14): cada atestación sale de las puertas de `backends verify opencode`
// que la demuestran, medidas contra ESTE binario y arnés (opencode-verify.ts). sin registro, o con una de sus puertas sin
// PASS, no se anuncia. la evidencia es `conformance`.
// non-goals: no_repo_exec (P9), vcs_push_deny (P10), net_policy y subagent_inherit (sin puertas aún).

import { ATTESTATION_EVIDENCE, BACKEND_ATTESTATION, type BackendAttestation, type BackendAttestationClaim } from '../../vendor/runner-protocol/index.js';
import { GATE_VERDICT } from '../codex/verify/codex-gate-verdict.js';
import type { OpencodeVerifyRecord } from './verify/opencode-verify.js';

/** las puertas que demuestran cada atestación. */
export const OPENCODE_ATTESTATION_GATES: Readonly<Partial<Record<BackendAttestation, readonly string[]>>> = {
  [BACKEND_ATTESTATION.closedPolicy]: ['O1', 'O7'],
  [BACKEND_ATTESTATION.strictMcp]: ['O2'],
  [BACKEND_ATTESTATION.tokenIsolation]: ['O3', 'O5'],
  [BACKEND_ATTESTATION.controlPrivate]: ['O5'],
  [BACKEND_ATTESTATION.processContained]: ['O6'],
  [BACKEND_ATTESTATION.ownTokenPrivate]: ['O3'],
  [BACKEND_ATTESTATION.isolatedConfig]: ['O1', 'O2'],
  [BACKEND_ATTESTATION.secretPaths]: ['O4'],
};
/** lo que el driver da por hecho al correr (reanudar y salir al cerrar stdin). */
export const OPENCODE_DRIVER_GATES: readonly string[] = ['O8'];

const passed = (r: OpencodeVerifyRecord | null): Set<string> => new Set((r?.results ?? []).filter((x) => x.verdict === GATE_VERDICT.pass).map((x) => x.id));

/** ¿pasó el binario las puertas de las que depende el driver? */
export const opencodeDriverReady = (r: OpencodeVerifyRecord | null): boolean => OPENCODE_DRIVER_GATES.every((g) => passed(r).has(g));

/** las atestaciones de un registro (null = sin registro para este binario). */
export function opencodeAttestations(r: OpencodeVerifyRecord | null): BackendAttestationClaim[] {
  const ok = passed(r);
  return (Object.entries(OPENCODE_ATTESTATION_GATES) as [BackendAttestation, readonly string[]][]).filter(([, gates]) => gates.every((g) => ok.has(g))).map(([id]) => ({ id, by: ATTESTATION_EVIDENCE.conformance }));
}
