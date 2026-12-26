// qué backends de la máquina se le ofrecen a una plataforma v0 además del principal (t#440 P15). en el cable legacy decide
// duckhunt (la admisión por clase de run); una plataforma v0 puede ser de un tercero y el cable no dice si hay alguien
// delante, así que lo decide el daemon, cerrado por defecto:
// - solo uno que atesta lo que piden la lectura y la edición SIN nadie delante. opencode aún no lo atesta.
// - ninguno a una plataforma con tope diario en usd (budgetUsdPerDay): los que no son claude no informan de su coste y la
//   cuota no los contaría.

import { backendAttestsClass, backendOffered, RUN_CLASS, RUNNER_BACKEND, type BackendAnnounce } from '../vendor/runner-protocol/index.js';
import type { PlatformConfig } from '../platforms/types.js';

const REQUIRED_CLASSES = [RUN_CLASS.unattendedRead, RUN_CLASS.unattendedEdit] as const;

/** los ids de los backends que se ofrecen a una plataforma v0 (ver cabecera), sin el principal. */
export const platformBackends = (announced: readonly BackendAnnounce[] | null, cfg: Pick<PlatformConfig, 'budgetUsdPerDay'> | undefined): string[] =>
  cfg?.budgetUsdPerDay !== undefined
    ? []
    : (announced ?? []).filter((b) => b.id !== RUNNER_BACKEND.claudeCode && backendOffered(b) && REQUIRED_CLASSES.every((c) => backendAttestsClass(b, c))).map((b) => b.id);
