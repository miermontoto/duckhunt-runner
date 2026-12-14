// el modo de codex en la config (t#440 P7a, `defaults.backends.codex.mode`): backend-mode.ts con su id. `shadow` audita
// lo que codex habría hecho; `on` (P8) lo anuncia y corre sus runs.

import { BACKEND_MODE, backendModeOf, type BackendMode } from '../backend-mode.js';

export const CODEX_MODE = BACKEND_MODE;
export type CodexMode = BackendMode;
export type { BackendsConfig } from '../backend-mode.js';

/** el modo de codex de `defaults.backends`. */
export const codexModeOf = (backends: unknown): { mode: CodexMode; warning: string | null } => backendModeOf(backends, 'codex');
