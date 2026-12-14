// codex detrás del seam (t#440 P7a), SOLO en sombra: nunca corre un run. con `defaults.backends.codex.mode: "shadow"`,
// por cada segmento que ejecuta otro driver construye lo que le mandaría a codex (codex-render.ts), pasa la guarda de
// esquema del binario instalado (codex-schema-guard.ts, una vez por binario) y el auto-chequeo, y devuelve un veredicto
// para la auditoría local: `planned`, `gap:<motivos>` o `unsupported:<motivo>`, con el hash del plan y lo que recortaría.
// decisiones:
// - no es un backend reclamable: `enabled()` es false con cualquier config, así que no se anuncia (el cable no cambia) y un
//   claim con `run.backend: codex` falla neutral como hoy. prepare/run lanzan: llegar ahí sería un fallo del daemon.
// - en sombra no toca disco: el home se calcula (ruta y config con su hash) pero no se escribe; sin auth (decisión 6).
// - las rutas que el perfil niega salen por segmento de secret-paths.ts::osReadDenyPaths (solo lee el disco), las mismas
//   fuentes que el deny de claude.
// - sin el modo, ni siquiera busca el binario: un daemon sin codex no lo ejecuta nunca.
// - el veredicto no lleva el prompt, el plan, rutas ni tokens: códigos fijos, la versión y un sha256.
// - nunca lanza: un fallo inesperado es `unsupported:internal` y se dice en el log.
// non-goals (P7b/P8): lanzar el app-server, las sondas G1-G13 contra el cli real, la auth enlazada y el puente de
// aprobaciones con la plataforma.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { resolveOnPath } from '../../conformance/cli-binary.js';
import { osReadDenyPaths } from '../../secret-paths.js';
import { RUNNER_BACKEND } from '../../vendor/runner-protocol/index.js';
import { runnerVersion } from '../../version.js';
import type { AgentDriver, HostFacts, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec, ShadowInput, ShadowVerdict } from '../agent-driver.js';
import { codexGitAdmins } from './codex-git.js';
import { codexHomePath } from './codex-home.js';
import { CODEX_MODE, codexModeOf } from './codex-mode.js';
import { CODEX_COMMAND, CodexPlanRefused, planCodex, renderCodexPlan, type CodexRunSpec } from './codex-render.js';
import { codexSchemaGuard, type CodexGuard } from './codex-schema-guard.js';

/** los resultados de una sombra. */
export const CODEX_SHADOW_OUTCOME = {
  planned: 'planned',
  gap: 'gap',
  unsupported: 'unsupported',
} as const;
const INTERNAL = 'internal';
const TOKEN_IN_ENV = 'token_in_env';
const UNKNOWN_CLIENT_VERSION = '0.0.0';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** codex en sombra (ver cabecera). */
export class CodexDriver implements AgentDriver {
  readonly id = RUNNER_BACKEND.codex;
  readonly command = CODEX_COMMAND;
  private detected: string | null = null;
  // la guarda de cada binario (ruta real + tamaño + mtime): un codex actualizado se vuelve a comprobar.
  private readonly guards = new Map<string, Promise<CodexGuard>>();
  private readonly warned = new Set<string>();

  /** la versión que dio la última guarda (null hasta la primera sombra). */
  get version(): string | null {
    return this.detected;
  }

  // sin el modo no se busca el binario (ver cabecera).
  async detect(): Promise<void> {}

  start(): void {}

  capabilities(_facts: HostFacts): string[] {
    return [];
  }

  // P7a: nunca reclamable, ni en sombra.
  enabled(): boolean {
    return false;
  }

  prepare(_spec: SegmentSpec): PreparedSegment {
    throw new Error('codex solo corre en sombra: no prepara segmentos');
  }

  run(_spec: SegmentSpec, _prepared: PreparedSegment, _io: SegmentIo): Promise<SegmentOutcome> {
    return Promise.reject(new Error('codex solo corre en sombra: no lanza segmentos'));
  }

  async shadow(input: ShadowInput): Promise<ShadowVerdict | null> {
    const { mode, warning } = codexModeOf(input.backends);
    if (warning !== null) this.warnOnce(warning);
    if (mode !== CODEX_MODE.shadow) return null;
    try {
      const guard = await this.guard();
      this.detected = guard.version;
      if (!guard.ok) return this.verdict(guard.version, `${CODEX_SHADOW_OUTCOME.unsupported}:${guard.reason}`, null, []);
      const spec = this.specOf(input);
      const secrets = [input.claim.mcp, ...(input.claim.extraMcp ?? [])].map((m) => m.token).filter((t) => t.length > 0);
      const leaks = Object.values(input.env).some((v) => typeof v === 'string' && secrets.some((s) => v.includes(s))) ? [TOKEN_IN_ENV] : [];
      try {
        if (leaks.length > 0) throw new CodexPlanRefused(leaks);
        const plan = planCodex(spec, secrets);
        return this.verdict(guard.version, CODEX_SHADOW_OUTCOME.planned, sha256(JSON.stringify(plan)), plan.dropped);
      } catch (err) {
        if (!(err instanceof CodexPlanRefused)) throw err;
        return this.verdict(guard.version, `${CODEX_SHADOW_OUTCOME.gap}:${err.reasons.join(',')}`, null, renderCodexPlan(spec).dropped);
      }
    } catch (err) {
      console.error(`[runner] codex en sombra, run ${input.claim.run.id}: ${(err as Error).message}`);
      return this.verdict(this.detected, `${CODEX_SHADOW_OUTCOME.unsupported}:${INTERNAL}`, null, []);
    }
  }

  private specOf(input: ShadowInput): CodexRunSpec {
    const { run } = input.claim;
    return {
      toolset: input.toolset,
      model: run.model,
      effort: run.effort,
      cwd: input.cwd,
      addDirs: input.addDirs.map((a) => ({ dir: a.dir, readOnly: a.readOnly })),
      home: codexHomePath(input.platform, run.id),
      denyPaths: osReadDenyPaths({ platform: input.platform, runId: run.id }),
      gitAdmin: codexGitAdmins([input.cwd, ...input.addDirs.filter((a) => !a.readOnly).map((a) => a.dir)]),
      clientVersion: runnerVersion() ?? UNKNOWN_CLIENT_VERSION,
    };
  }

  private verdict(version: string | null, outcome: string, planSha256: string | null, dropped: string[]): ShadowVerdict {
    return { backend: this.id, version, outcome, planSha256, dropped };
  }

  // la guarda del codex del PATH, una vez por binario.
  private guard(): Promise<CodexGuard> {
    const bin = resolveOnPath(CODEX_COMMAND, process.env);
    if (bin === null) return codexSchemaGuard(null);
    const real = fs.realpathSync(bin);
    const st = fs.statSync(real);
    const key = `${real}:${st.size}:${st.mtimeMs}`;
    const known = this.guards.get(key);
    if (known) return known;
    const fresh = codexSchemaGuard(real);
    this.guards.set(key, fresh);
    return fresh;
  }

  private warnOnce(text: string): void {
    if (this.warned.has(text)) return;
    this.warned.add(text);
    console.warn(`[runner] ${text}`);
  }
}
