// las claves de api de otros clis de agente en el env de claude (t#652 b, `defaults.scrubVendorKeys`): el env del daemon
// es el de la persona, y la shell de un run de lectura podría leer OPENAI_API_KEY y compañía (`env`, `printenv`). claude
// no las necesita; un driver de otro backend sí conserva la suya (t#440: este filtro es del driver de claude).
// modos, cada uno su propio interruptor: `off` (el de siempre, sin tocar nada) → `shadow` (solo dice en el log qué
// quitaría) → `read` (los runs de lectura salen sin ellas). la edición desatendida (`read_unattended` del plan) espera a
// que el claim diga si hay alguien detrás: hoy no lo dice.
// solo se nombran las variables, nunca su valor.

export const VENDOR_KEY_SCRUB = { off: 'off', shadow: 'shadow', read: 'read' } as const;
export type VendorKeyScrub = (typeof VENDOR_KEY_SCRUB)[keyof typeof VENDOR_KEY_SCRUB];

/** las variables con credenciales de otros clis de agente. */
export const VENDOR_API_KEYS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AMP_API_KEY', 'CURSOR_API_KEY', 'COPILOT_GITHUB_TOKEN'] as const;

const MODES = new Set<string>(Object.values(VENDOR_KEY_SCRUB));

/** el modo de la config; uno desconocido es off (lo dice `warning`). */
export function vendorKeyScrubOf(wanted: unknown): { mode: VendorKeyScrub; warning: string | null } {
  if (wanted === undefined) return { mode: VENDOR_KEY_SCRUB.off, warning: null };
  if (typeof wanted === 'string' && MODES.has(wanted)) return { mode: wanted as VendorKeyScrub, warning: null };
  return { mode: VENDOR_KEY_SCRUB.off, warning: `defaults.scrubVendorKeys no es ${[...MODES].join(', ')}: uso off` };
}

/** el env de claude para un run según el modo: `dropped` = lo que quitó; `shadow` = lo que quitaría (solo en sombra). */
export function scrubVendorKeys(env: NodeJS.ProcessEnv, mode: VendorKeyScrub, readRun: boolean): { env: NodeJS.ProcessEnv; dropped: string[]; shadow: string[] } {
  const present = readRun && mode !== VENDOR_KEY_SCRUB.off ? VENDOR_API_KEYS.filter((k) => env[k] !== undefined) : [];
  if (mode !== VENDOR_KEY_SCRUB.read || present.length === 0) return { env, dropped: [], shadow: mode === VENDOR_KEY_SCRUB.shadow ? present : [] };
  const gone = new Set<string>(present);
  return { env: Object.fromEntries(Object.entries(env).filter(([k]) => !gone.has(k))), dropped: present, shadow: [] };
}
