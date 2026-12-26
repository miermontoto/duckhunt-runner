// qué backends de la máquina se le ofrecen a una plataforma v0 además del principal (t#440 P15). en el cable legacy decide
// duckhunt (la admisión por clase de run); una plataforma v0 puede ser de un tercero y el cable no dice si hay alguien
// delante, así que lo decide el daemon, cerrado por defecto:
// - solo uno que atesta lo que piden la lectura y la edición SIN nadie delante. opencode aún no lo atesta.
// - uno que no informa de su coste, a una plataforma con tope diario en usd solo si también lo tiene en tokens: `announced`
//   ya lo trae sin soporte (driver-registry.ts, t#893).

import { backendAttestsClass, backendOffered, RUN_CLASS, RUNNER_BACKEND, type BackendAnnounce } from '../vendor/runner-protocol/index.js';

const REQUIRED_CLASSES = [RUN_CLASS.unattendedRead, RUN_CLASS.unattendedEdit] as const;

/** los ids de los backends que se ofrecen a una plataforma v0 (ver cabecera), sin el principal. */
export const platformBackends = (announced: readonly BackendAnnounce[] | null): string[] =>
  (announced ?? []).filter((b) => b.id !== RUNNER_BACKEND.claudeCode && backendOffered(b) && REQUIRED_CLASSES.every((c) => backendAttestsClass(b, c))).map((b) => b.id);
