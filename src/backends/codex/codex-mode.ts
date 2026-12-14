// el modo del backend codex en la config (t#440 P7a, `defaults.backends.codex.mode`): ausente = apagado; `shadow` = por
// cada run que ejecuta otro driver se calcula y audita lo que codex habría hecho, sin lanzarlo; `on` (P8) = codex se
// anuncia como backend y corre los runs que le manda el server (si su binario está verificado: codex-driver.ts). una
// config que no es exactamente esa forma cuenta como apagada y lo dice `warning`, como vendorKeyScrubOf.

export const CODEX_MODE = { off: 'off', shadow: 'shadow', on: 'on' } as const;
export type CodexMode = (typeof CODEX_MODE)[keyof typeof CODEX_MODE];
const ACCEPTED: readonly string[] = [CODEX_MODE.shadow, CODEX_MODE.on];

/** lo que la config admite en `defaults.backends` (config.ts). */
export interface BackendsConfig {
  codex?: { mode?: typeof CODEX_MODE.shadow | typeof CODEX_MODE.on };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const off = (why: string): { mode: CodexMode; warning: string } => ({ mode: CODEX_MODE.off, warning: `defaults.backends ${why}: codex queda apagado` });

/** el modo de codex de `defaults.backends` (ver cabecera). */
export function codexModeOf(backends: unknown): { mode: CodexMode; warning: string | null } {
  if (backends === undefined) return { mode: CODEX_MODE.off, warning: null };
  if (!isObj(backends)) return off('no es un objeto');
  const extra = Object.keys(backends).filter((k) => k !== 'codex');
  if (extra.length > 0) return off(`con backends desconocidos (${extra.join(', ')})`);
  const codex = backends.codex;
  if (codex === undefined) return { mode: CODEX_MODE.off, warning: null };
  if (!isObj(codex) || Object.keys(codex).some((k) => k !== 'mode')) return off('.codex solo admite { "mode": "shadow" | "on" }');
  if (codex.mode === undefined) return { mode: CODEX_MODE.off, warning: null };
  if (typeof codex.mode !== 'string' || !ACCEPTED.includes(codex.mode)) return off(`.codex.mode solo admite ${ACCEPTED.map((m) => `"${m}"`).join(' o ')}`);
  return { mode: codex.mode as CodexMode, warning: null };
}
