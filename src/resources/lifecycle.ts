// ciclo de vida de los recursos de un run (t#495, M2): materializar todo o nada → juntar (cwd, env, nota, avisos,
// locks) → turnos exclusivos → (el daemon lanza claude) → soltar al revés. el orden lo fijan las fases
// (types.ts::PHASE_ORDER): cada una hereda el env de las anteriores.
// - todo o nada: si el recurso i falla, los 0…i-1 ya materializados se sueltan al revés con `aborted` y el run
//   se cierra como failed con resource_unavailable {type, key, kind}, nunca se lanza con parte de sus recursos.
// - env: el base saneado y encima el de cada recurso en orden de fase. la misma variable con valores distintos
//   de dos recursos es un env_conflict (aborta como arriba): ninguno gana en silencio.
// - cwd: el del proveedor de la fase cwd; sin él (sin repo, o un repo sin mapear que degrada) el scratch de la
//   plataforma, con turno exclusivo si el run escribe en él.
// - directorios adicionales (t#597): los repos adicionales de la conversación (Materialized.addDir), en orden y sin
//   repetir el cwd ni entre ellos. la nota del run (agent_run.workdir, acotada en el server) es la del principal; la de
//   cada adicional sale al feed aparte (extraNotes). uno que no está no degrada el run: sigue sin él, con su aviso.
// - locks: los de todos los recursos, sin repetir y ORDENADOS (dos runs que piden A y B nunca se esperan en
//   cruz), esperando con el run vivo: un run cancelado mientras espera deja de esperar y suelta lo que le llegue.
// - soltar: al revés del orden de materialización, cada recurso en su try/catch (uno que falla no deja a los
//   demás sin soltar).
// - mcp (t#495, M7): con los turnos tomados, `mcp()` prepara el servidor de cada recurso de la fase mcp
//   (res_<tipo>_<clave>) con sus tools ya con prefijo (mcp__res_<tipo>_<clave>__<tool>): las que el run puede llamar
//   al allow y las que se le niegan al deny. si uno falla, lanza ResourceUnavailableError y el daemon suelta todo con
//   `aborted` sin lanzar el run.

import path from 'node:path';
import type { KeyedMutex } from '../keyed-mutex.js';
import type { PlannedResource } from './registry.js';
import {
  PHASE,
  PHASE_NOTE_ORDER,
  PHASE_ORDER,
  RELEASE,
  ResourceUnavailableError,
  UNAVAILABLE_KIND,
  type Materialized,
  type McpServerEntry,
  type Phase,
  type ReleaseOutcome,
  type ResourceLock,
  type RunAddDir,
  type RunContext,
  type RunCwd,
} from './types.js';

/** nota del feed de un run que espera turno en un cwd compartido. */
export const CWD_WAIT_NOTE = 'esperando turno: otro run trabaja en este mismo directorio';
/** nota de workdir de un run sin cwd de ningún proveedor. */
export const SCRATCH_NOTE = 'scratch · sin repo';

/** el cwd por defecto: el scratch de la plataforma (se crea al pedirlo) y si el run escribe en él. */
export interface ScratchDefault {
  dir: () => string;
  exclusive: boolean;
}

/** qué se materializó de cada recurso (la auditoría local, audit.ts): sin paths. degraded = pedido pero sin mapear
 *  en esta máquina (o un checkout que no está: corrió en el scratch); isolated = sin petición, aislado (toolset_v1). */
export interface MaterializedSummary {
  type: string;
  key: string | null;
  degraded: boolean;
  isolated: boolean;
}

/** los servidores mcp de los recursos de un run (por nombre) y sus tools con prefijo. */
export interface RunMcp {
  servers: Readonly<Record<string, McpServerEntry>>;
  allowed: string[];
  deny: string[];
}

// prefijo de los servidores mcp de los recursos: ninguna plataforma puede usarlo (platforms/claim-v0.ts).
const RESOURCE_SERVER_PREFIX = 'res_';
const MCP_TOOL_PREFIX = 'mcp__';
const MCP_TOOL_SEPARATOR = '__';

/** el nombre del servidor mcp de un recurso en el run. */
export const resourceServerName = (type: string, key: string): string => `${RESOURCE_SERVER_PREFIX}${type}_${key}`;

/** los recursos de un run, juntos. */
export interface MaterializedRun {
  cwd: RunCwd;
  env: NodeJS.ProcessEnv;
  note: string;
  warnings: string[];
  // avisos de los recursos para el prompt del agente (agent-notes.ts), en el orden de las notas.
  agentNotes: string[];
  locks: ResourceLock[];
  // los directorios adicionales del run (--add-dir) y la nota de cada uno para el feed (ver cabecera).
  addDirs: RunAddDir[];
  extraNotes: string[];
  resources: MaterializedSummary[];
  // los servidores mcp de los recursos, con los turnos ya tomados (ver cabecera).
  mcp(): Promise<RunMcp>;
  release(outcome: ReleaseOutcome): Promise<void>;
}

interface Step {
  type: string;
  key: string | null;
  phase: Phase;
  m: Materialized;
  degraded: boolean;
  isolated: boolean;
}

const phaseRank = (order: readonly Phase[], phase: Phase): number => order.indexOf(phase);

// i/o secuencial al revés: cada recurso se suelta aunque falle el anterior.
async function releaseInReverse(steps: readonly Step[], outcome: ReleaseOutcome): Promise<void> {
  for (const s of [...steps].reverse()) {
    try {
      await s.m.release(outcome);
    } catch (err) {
      console.error(`[runner] soltar el recurso ${s.type}${s.key ? ` ${s.key}` : ''} falló: ${(err as Error).message}`);
    }
  }
}

// env con lo que pone un recurso (null = quitar). una variable que ya estaba conserva su sitio.
const applyEnv = (env: NodeJS.ProcessEnv, vars: Readonly<Record<string, string | null>>): NodeJS.ProcessEnv =>
  Object.entries(vars).reduce<NodeJS.ProcessEnv>((acc, [k, v]) => {
    if (v !== null) return { ...acc, [k]: v };
    const { [k]: _, ...rest } = acc;
    return rest;
  }, env);

// i/o secuencial por fases: cada recurso ve el env que dejaron los anteriores. lanza (tras deshacer) al primer fallo.
async function materializeSteps(plan: readonly PlannedResource[], ctx: RunContext): Promise<{ steps: Step[]; env: NodeJS.ProcessEnv }> {
  const ordered = [...plan].sort((a, b) => phaseRank(PHASE_ORDER, a.provider.phase) - phaseRank(PHASE_ORDER, b.provider.phase));
  const steps: Step[] = [];
  // variable → valor que le dio el primer recurso que la tocó (null = la quitó).
  const setBy = new Map<string, string | null>();
  let env: NodeJS.ProcessEnv = { ...ctx.env };
  try {
    for (const { provider, request, ref } of ordered) {
      const key = request?.key ?? null;
      const stepCtx: RunContext = { ...ctx, env };
      const m = await (request ? provider.materialize(request, ref, stepCtx) : provider.isolate!(stepCtx)).catch((err: unknown) => {
        throw err instanceof ResourceUnavailableError ? err : new ResourceUnavailableError(provider.type, key, UNAVAILABLE_KIND.failed, err);
      });
      // pedido y sin mapear (o un repo cuyo checkout no está, o un recurso mcp sin servidor): el run sigue, degradado.
      const degraded =
        request !== null &&
        (ref === null || (provider.phase === PHASE.cwd && m.cwd === undefined && m.addDir === undefined) || (provider.phase === PHASE.mcp && m.mcp === undefined));
      steps.push({ type: provider.type, key, phase: provider.phase, m, degraded, isolated: request === null });
      const vars = m.env ?? {};
      if (Object.entries(vars).some(([k, v]) => setBy.has(k) && setBy.get(k) !== v)) throw new ResourceUnavailableError(provider.type, key, UNAVAILABLE_KIND.envConflict);
      if (m.cwd && steps.some((s) => s !== steps.at(-1) && s.m.cwd)) throw new ResourceUnavailableError(provider.type, key, UNAVAILABLE_KIND.cwdConflict);
      Object.entries(vars).forEach(([k, v]) => setBy.set(k, v));
      env = applyEnv(env, vars);
    }
  } catch (err) {
    await releaseInReverse(steps, RELEASE.aborted);
    throw err;
  }
  return { steps, env };
}

// i/o secuencial: el servidor de cada recurso mcp, en orden de materialización (lanza al primero que falla).
async function prepareMcp(steps: readonly Step[]): Promise<RunMcp> {
  const out: { servers: Record<string, McpServerEntry>; allowed: string[]; deny: string[] } = { servers: {}, allowed: [], deny: [] };
  for (const s of steps.filter((step) => step.m.mcp && step.key !== null)) {
    const name = resourceServerName(s.type, s.key!);
    const prefixed = (tool: string): string => `${MCP_TOOL_PREFIX}${name}${MCP_TOOL_SEPARATOR}${tool}`;
    const m = await s.m.mcp!().catch((err: unknown) => {
      throw err instanceof ResourceUnavailableError ? err : new ResourceUnavailableError(s.type, s.key, UNAVAILABLE_KIND.failed, err);
    });
    out.servers[name] = m.server;
    out.allowed.push(...m.tools.map(prefixed));
    out.deny.push(...m.denied.map(prefixed));
  }
  return out;
}

/** materializa el plan de un run, todo o nada (ver cabecera). lanza ResourceUnavailableError tras deshacer. */
export async function materializeRun(plan: readonly PlannedResource[], ctx: RunContext, scratch: ScratchDefault): Promise<MaterializedRun> {
  const { steps, env } = await materializeSteps(plan, ctx);
  const own = steps.find((s) => s.m.cwd)?.m.cwd;
  const cwd: RunCwd = own ?? { dir: scratch.dir(), checkout: false, skipPermissions: false };
  const scratchLock: ResourceLock[] = !own && scratch.exclusive ? [{ key: path.resolve(cwd.dir), waitNote: CWD_WAIT_NOTE }] : [];
  const byNotePhase = [...steps].sort((a, b) => phaseRank(PHASE_NOTE_ORDER, a.phase) - phaseRank(PHASE_NOTE_ORDER, b.phase));
  const extras = steps.filter((s) => s.m.addDir !== undefined);
  const addDirs = extras
    .map((s) => s.m.addDir!)
    .filter((a, i, all) => path.resolve(a.dir) !== path.resolve(cwd.dir) && all.findIndex((o) => path.resolve(o.dir) === path.resolve(a.dir)) === i);
  return {
    cwd,
    env,
    note: steps.find((s) => s.phase === PHASE.cwd && s.m.addDir === undefined && s.m.note !== undefined)?.m.note ?? SCRATCH_NOTE,
    warnings: byNotePhase.flatMap((s) => s.m.warnings),
    agentNotes: byNotePhase.flatMap((s) => s.m.agentNotes ?? []),
    locks: [...steps.flatMap((s) => s.m.locks ?? []), ...scratchLock],
    addDirs,
    extraNotes: extras.flatMap((s) => (s.m.note !== undefined ? [s.m.note] : [])),
    resources: steps.map(({ type, key, degraded, isolated }) => ({ type, key, degraded, isolated })),
    mcp: () => prepareMcp(steps),
    release: (outcome) => releaseInReverse(steps, outcome),
  };
}

/**
 * toma los turnos exclusivos del run, sin repetir y en orden (ver cabecera), avisando con su nota de los que
 * hay que esperar. devuelve con qué soltarlos. si el run muere esperando, deja de esperar: lo que tenía se suelta
 * con la función devuelta y lo que llegue tarde, en cuanto llega.
 */
export async function holdLocks(locks: readonly ResourceLock[], mutex: KeyedMutex, killed: Promise<unknown>, note: (text: string) => void): Promise<() => void> {
  const notes = new Map(locks.map((l) => [l.key, l.waitNote]));
  const held: (() => void)[] = [];
  const releaseAll = (): void => held.splice(0).reverse().forEach((release) => release());
  // i/o secuencial: un turno tras otro, en orden de clave.
  for (const key of [...notes.keys()].sort()) {
    if (mutex.busy(key)) note(notes.get(key)!);
    const acquiring = mutex.acquire(key);
    const release = await Promise.race([acquiring, killed.then(() => null)]);
    if (!release) {
      void acquiring.then((r) => r());
      break;
    }
    held.push(release);
  }
  return releaseAll;
}
