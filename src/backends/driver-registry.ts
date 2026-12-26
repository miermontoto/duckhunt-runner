// los drivers de agente del daemon por backend (t#440 P1), como resources/registry.ts para los recursos. el primero es
// el principal: el que anuncia las capabilities planas del cable legacy y ejecuta todo run hasta que el claim diga su
// backend (P4). en producción es claude code; las pruebas inyectan los suyos (DaemonOptions.drivers).
// P4a: el anuncio de `backends` (y su capability) solo sale con algún driver activo además del principal; sin ninguno el
// cable es el de siempre byte a byte. uno encendido en la config que no puede correr también se anuncia, `unsupported`
// con su motivo (offReason): no ofrece nada, pero la persona lo ve. P12: con su catálogo, los modelos de cada uno (ya acotados por backend-catalog.ts).

import { BACKEND_SCOPED_CAPABILITIES, BACKEND_UNSUPPORTED_MAX_CHARS, RUNNER_BACKENDS_MAX, RUNNER_CLAUDE_VERSION_MAX_CHARS, type BackendAnnounce } from '../vendor/runner-protocol/index.js';
import type { AgentDriver, HostFacts } from './agent-driver.js';

const SCOPED: ReadonlySet<string> = new Set(BACKEND_SCOPED_CAPABILITIES);

/** el motivo de un backend sin coste en usd ante una plataforma que solo tiene tope en usd (platforms/types.ts). */
export const UNBUDGETED = 'needs_token_budget';

export class DriverRegistry {
  private readonly byId: ReadonlyMap<string, AgentDriver>;

  constructor(readonly drivers: readonly AgentDriver[]) {
    if (drivers.length === 0) throw new Error('el daemon necesita al menos un driver de agente');
    const ids = drivers.map((d) => d.id);
    const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (repeated.length > 0) throw new Error(`driver de agente repetido: ${[...new Set(repeated)].join(', ')}`);
    this.byId = new Map(drivers.map((d) => [d.id, d]));
  }

  /** el driver principal (el primero registrado). */
  get primary(): AgentDriver {
    return this.drivers[0]!;
  }

  /** el driver de un backend; lanza si el daemon no lo tiene. */
  get(id: string): AgentDriver {
    const driver = this.byId.get(id);
    if (!driver) throw new Error(`el daemon no tiene driver para el backend ${id}`);
    return driver;
  }

  /** el driver de un backend si el daemon lo tiene y está activo; null si no (nunca lanza). */
  find(id: string): AgentDriver | null {
    const driver = this.byId.get(id);
    return driver !== undefined && this.active(driver) ? driver : null;
  }

  /** los backends del claim (t#440 P4a): null salvo con algún driver activo, o apagado con motivo, además del principal.
   *  `pricedOnly`: la plataforma tiene un tope en usd y ninguno en tokens (t#893), así que uno sin coste no se le ofrece. */
  announce(facts: HostFacts, pricedOnly = false): BackendAnnounce[] | null {
    const active = this.drivers.filter((d) => this.active(d) && !this.unbudgeted(d, pricedOnly));
    const off = this.drivers.flatMap((d) => {
      const reason = active.includes(d) ? null : this.active(d) ? UNBUDGETED : (d.offReason?.() ?? null);
      return reason === null ? [] : [{ id: d.id, version: this.shownVersion(d), capabilities: [], attestations: [], unsupported: reason.slice(0, BACKEND_UNSUPPORTED_MAX_CHARS) }];
    });
    if (active.length + off.length < 2) return null;
    const offered = active.map((d) => {
      const models = d.models?.() ?? [];
      return {
        id: d.id,
        version: this.shownVersion(d),
        capabilities: d.capabilities(facts).filter((c) => SCOPED.has(c)),
        attestations: d.attestations?.(facts) ?? [],
        ...(models.length > 0 ? { models: [...models] } : {}),
      };
    });
    return [...offered, ...off].slice(0, RUNNER_BACKENDS_MAX);
  }

  private shownVersion(driver: AgentDriver): string | null {
    return driver.version?.slice(0, RUNNER_CLAUDE_VERSION_MAX_CHARS) ?? null;
  }

  private unbudgeted(driver: AgentDriver, pricedOnly: boolean): boolean {
    return pricedOnly && driver.unpriced === true && driver !== this.primary;
  }

  private active(driver: AgentDriver): boolean {
    return driver === this.primary || driver.enabled?.() !== false;
  }

  /** la versión del cli de un backend; null si no está o el daemon no tiene su driver. */
  versionOf(id: string): string | null {
    return this.byId.get(id)?.version ?? null;
  }

  /** en el daemon: cada driver mide solo lo que le falte para correr. */
  keepVerified(): void {
    this.drivers.forEach((d) => d.keepVerified?.());
  }

  /** detecta el cli de cada driver. */
  async detect(): Promise<void> {
    await Promise.all(this.drivers.map((d) => d.detect()));
  }
}
