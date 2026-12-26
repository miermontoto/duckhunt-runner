// los tokens que gastó un segmento (t#893; el contrato, en el protocolo: usage.ts, 0.45.0). los dice un backend que no da
// su coste en usd (codex): van en el informe y en la auditoría, de donde sale la cuota diaria `tokensPerDay`.
// - `inputTokens` incluye lo servido de caché, que `cachedInputTokens` repite aparte; `outputTokens`, el razonamiento.
// - la cuota cuenta lo nuevo (sin la caché, como el total que enseña codex): releer el contexto en cada llamada la
//   agotaría sin gastar casi nada.

/** los tokens de un segmento (ver cabecera); enteros ≥ 0. */
export interface RunTokenUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}

/** lo que cuenta un segmento para la cuota (ver cabecera). */
export const quotaTokens = (t: RunTokenUsage): number => Math.max(0, t.inputTokens - (t.cachedInputTokens ?? 0)) + t.outputTokens;
