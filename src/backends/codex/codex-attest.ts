// lo que codex atesta en esta máquina (t#440 P8): cada atestación del protocolo (backends.ts) sale de las puertas de
// `backends verify codex` que la demuestran, medidas contra ESTE binario (versión, sha256, sistema y arnés exactos: la
// clave de la caché). sin registro para el binario instalado, o con una de sus puertas sin PASS, la atestación no se
// anuncia; el server no le dará la clase que la necesita (lo no demostrado se ve como «sin soporte»).
// decisiones:
// - la evidencia es `conformance`: la medida local contra el cli real con el proveedor guionizado.
// - token_isolation además pide kernel.yama.ptrace_scope ≥ 1 en linux (P6): con 0, un proceso del mismo usuario lee la
//   memoria de otro.
// - una versión de codex que este runner no conoce (guarda con `known: false`) solo vale con TODAS las puertas en PASS: en
//   una conocida, una puerta que falla solo le quita lo que demuestra; en una nueva es que algo cambió.
// - subagent_inherit (multi_agent va apagado) no sale de ninguna puerta aún.

import { ATTESTATION_EVIDENCE, BACKEND_ATTESTATION, type BackendAttestation, type BackendAttestationClaim } from '../../vendor/runner-protocol/index.js';
import { GATE_VERDICT } from './verify/codex-gate-verdict.js';
import { CODEX_GATES } from './verify/codex-gates.js';
import type { CodexVerifyRecord } from './verify/codex-verify.js';

/** las puertas que demuestran cada atestación (ver cabecera). */
export const CODEX_ATTESTATION_GATES: Readonly<Partial<Record<BackendAttestation, readonly string[]>>> = {
  [BACKEND_ATTESTATION.closedPolicy]: ['G6'],
  [BACKEND_ATTESTATION.strictMcp]: ['G7'],
  [BACKEND_ATTESTATION.tokenIsolation]: ['G1', 'G3'],
  [BACKEND_ATTESTATION.controlPrivate]: ['G4'],
  [BACKEND_ATTESTATION.processContained]: ['G5'],
  [BACKEND_ATTESTATION.ownTokenPrivate]: ['G1'],
  [BACKEND_ATTESTATION.isolatedConfig]: ['G6', 'G7', 'G9'],
  [BACKEND_ATTESTATION.secretPaths]: ['G2'],
  [BACKEND_ATTESTATION.ownCredentialConfined]: ['G2', 'G8'],
  [BACKEND_ATTESTATION.netPolicy]: ['G10'],
  // P9: un run de lectura no ejecuta nada del repo (sin shell ni su AGENTS.md, con las tools de leer del daemon), ni su
  // mcp ni sus features.
  [BACKEND_ATTESTATION.noRepoExec]: ['G16', 'G7', 'G9'],
  // P10: una edición sin push no publica (ni por red ni a un repo fuera de sus raíces).
  [BACKEND_ATTESTATION.vcsPushDeny]: ['G17', 'G10'],
};
/** lo que el driver da por hecho al correr (no son atestaciones): reanudar conserva tools y perfil, y codex sale al cerrar
 *  stdin (G14); el tmp propio de una edición se escribe y el resto de /tmp no (G15). sin ellas en PASS el driver no se
 *  enciende. */
export const CODEX_DRIVER_GATES: readonly string[] = ['G14', 'G15'];
// el ptrace_scope mínimo para token_isolation.
const PTRACE_SCOPE_MIN = 1;

/** el registro con el que se puede contar para esa versión (ver cabecera); null = con ninguno. */
export const codexUsableRecord = (record: CodexVerifyRecord | null, known: boolean): CodexVerifyRecord | null =>
  record !== null && (known || CODEX_GATES.every((g) => record.results.some((r) => r.id === g.id && r.verdict === GATE_VERDICT.pass))) ? record : null;

/** ¿pasó el binario las puertas de las que depende el driver? */
export const codexDriverReady = (record: CodexVerifyRecord | null): boolean =>
  record !== null && CODEX_DRIVER_GATES.every((g) => record.results.some((r) => r.id === g && r.verdict === GATE_VERDICT.pass));

/** las atestaciones de un registro de verify (null = sin registro para este binario) con este ptrace_scope. */
export function codexAttestations(record: CodexVerifyRecord | null, ptraceScope: string, platform: NodeJS.Platform = process.platform): BackendAttestationClaim[] {
  if (record === null) return [];
  const passed = new Set(record.results.filter((r) => r.verdict === GATE_VERDICT.pass).map((r) => r.id));
  const ptraceOk = platform !== 'linux' || Number(ptraceScope) >= PTRACE_SCOPE_MIN;
  return (Object.entries(CODEX_ATTESTATION_GATES) as [BackendAttestation, readonly string[]][])
    .filter(([id, gates]) => gates.every((g) => passed.has(g)) && (id !== BACKEND_ATTESTATION.tokenIsolation || ptraceOk))
    .map(([id]) => ({ id, by: ATTESTATION_EVIDENCE.conformance }));
}
