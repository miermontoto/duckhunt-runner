// el modo de un backend que no es claude en la config (t#440, `defaults.backends.<id>.mode`): ausente = apagado;
// `shadow` = por cada run que ejecuta otro driver se calcula y audita lo que haría, sin lanzarlo (solo los que lo
// saben hacer); `on` = se anuncia y corre los runs que le manda el server (si su binario está verificado). una config que
// no es exactamente esa forma cuenta como apagada y lo dice `warning`, como vendorKeyScrubOf.

export const BACKEND_MODE = { off: 'off', shadow: 'shadow', on: 'on' } as const;
export type BackendMode = (typeof BACKEND_MODE)[keyof typeof BACKEND_MODE];
/** los backends que admite `defaults.backends` y los modos de cada uno. */
export const CONFIGURABLE_BACKENDS: Readonly<Record<string, readonly BackendMode[]>> = {
  codex: [BACKEND_MODE.shadow, BACKEND_MODE.on],
  opencode: [BACKEND_MODE.on],
};

/** lo que la config admite en `defaults.backends` (config.ts). */
export type BackendsConfig = { [id in keyof typeof CONFIGURABLE_BACKENDS]?: { mode?: BackendMode } };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const off = (why: string, id: string): { mode: BackendMode; warning: string } => ({ mode: BACKEND_MODE.off, warning: `defaults.backends ${why}: ${id} queda apagado` });

/** el modo de `id` en `defaults.backends` (ver cabecera). */
export function backendModeOf(backends: unknown, id: string): { mode: BackendMode; warning: string | null } {
  const accepted = CONFIGURABLE_BACKENDS[id] ?? [];
  if (backends === undefined) return { mode: BACKEND_MODE.off, warning: null };
  if (!isObj(backends)) return off('no es un objeto', id);
  const extra = Object.keys(backends).filter((k) => !Object.hasOwn(CONFIGURABLE_BACKENDS, k));
  if (extra.length > 0) return off(`con backends desconocidos (${extra.join(', ')})`, id);
  const entry = backends[id];
  if (entry === undefined) return { mode: BACKEND_MODE.off, warning: null };
  const modes = accepted.map((m) => `"${m}"`).join(' | ');
  if (!isObj(entry) || Object.keys(entry).some((k) => k !== 'mode')) return off(`.${id} solo admite { "mode": ${modes} }`, id);
  if (entry.mode === undefined) return { mode: BACKEND_MODE.off, warning: null };
  if (typeof entry.mode !== 'string' || !accepted.includes(entry.mode as BackendMode)) return off(`.${id}.mode solo admite ${accepted.map((m) => `"${m}"`).join(' o ')}`, id);
  return { mode: entry.mode as BackendMode, warning: null };
}
