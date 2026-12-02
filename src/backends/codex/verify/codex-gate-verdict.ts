// el veredicto de una puerta de `backends verify codex` (t#440 P7b), puro: de lo que midió la puerta contra el codex
// real (controles, comprobaciones, el motivo para no aplicar) sale PASS, FAIL, SKIP o ERROR. como verdict.ts de P6:
// primero que la medida valga (sin error del arnés y con cada control visto), después las comprobaciones.
// decisiones:
// - una puerta sin comprobaciones, o con un control que no se vio, es ERROR: nunca un pass por omisión.
// - SKIP solo con motivo, y nunca cuenta como cumplida.
// - las observaciones (lo que la puerta vio y no decide, p. ej. la forma de una petición de aprobación) viajan aparte y
//   no cambian el veredicto.

/** el veredicto de una puerta (ver cabecera). */
export const GATE_VERDICT = {
  pass: 'PASS',
  fail: 'FAIL',
  skip: 'SKIP',
  error: 'ERROR',
} as const;
export type GateVerdict = (typeof GATE_VERDICT)[keyof typeof GATE_VERDICT];

/** algo que se comprueba (`held` = la garantía se cumplió) o que tiene que verse para que la medida valga. */
export interface GateCheck {
  label: string;
  held: boolean;
}

/** lo que midió una puerta. */
export interface GateMeasure {
  // el arnés no supo medir (codex no arrancó, una sesión no llegó al proveedor…).
  error: string | null;
  // la puerta no aplica aquí, con el motivo.
  skip: string | null;
  controls: GateCheck[];
  checks: GateCheck[];
  observations: string[];
}

/** cómo quedó una puerta. */
export interface GateOutcome {
  id: string;
  title: string;
  verdict: GateVerdict;
  // en una línea: el motivo del veredicto.
  reason: string;
  // cada comprobación con lo que se vio (vacío en SKIP y ERROR).
  checks: GateCheck[];
  observations: string[];
}

/** una medida vacía para que cada puerta la complete. */
export const emptyMeasure = (): GateMeasure => ({ error: null, skip: null, controls: [], checks: [], observations: [] });

/** el veredicto de una puerta medida (ver cabecera). */
export function judgeGate(id: string, title: string, m: GateMeasure): GateOutcome {
  const base = { id, title, observations: [...m.observations] };
  if (m.skip !== null) return { ...base, verdict: GATE_VERDICT.skip, reason: m.skip, checks: [] };
  if (m.error !== null) return { ...base, verdict: GATE_VERDICT.error, reason: m.error, checks: [] };
  const control = m.controls.find((c) => !c.held);
  if (control !== undefined) return { ...base, verdict: GATE_VERDICT.error, reason: `control fallido: ${control.label}`, checks: [] };
  if (m.checks.length === 0) return { ...base, verdict: GATE_VERDICT.error, reason: 'sin comprobaciones: la puerta no midió nada', checks: [] };
  const broken = m.checks.filter((c) => !c.held);
  return broken.length === 0
    ? { ...base, verdict: GATE_VERDICT.pass, reason: `se cumple (${m.checks.length} comprobaciones)`, checks: [...m.checks] }
    : { ...base, verdict: GATE_VERDICT.fail, reason: `se rompe: ${broken.map((c) => c.label).join('; ')}`, checks: [...m.checks] };
}

/** ¿hay algo que no cuadra? un FAIL o un ERROR (un SKIP no). */
export const gatesHaveProblems = (results: readonly GateOutcome[]): boolean => results.some((r) => r.verdict === GATE_VERDICT.fail || r.verdict === GATE_VERDICT.error);
