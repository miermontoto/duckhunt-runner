// el seam de drivers (t#440 P1): lo único que el daemon sabe de un cli de agente. executeRun hace lo neutral
// (recursos, turnos del cwd, fotos del diff, feed, latido, auditoría, informe) y delega en el driver del backend lo
// propio del cli: qué anuncia, qué prepara por segmento, cómo se lanza, cómo se lee su salida y cómo se cierra.
// decisiones:
// - claude es el driver #0 y se envuelve EN SU SITIO (backends/claude/claude-driver.ts): sus módulos (claude.ts,
//   claude-args.ts, run-mcp-config.ts, live-session.ts, read-shell-guard.ts, user-permissions.ts, slash-commands.ts)
//   no se mueven, así el plan de lanzamiento, la salida y el cable quedan iguales byte a byte (spawn-plan.json,
//   claude-output.json, wire-legacy).
// - el proceso lo vigila spawn-agent.ts (grupo propio, latido del lease, timeout, stderr, log, progreso): la mitad
//   neutral de lo que era spawnClaude. el driver solo abre la sesión que lee su stdout.
// - los turnos dentro de un proceso vivo (t#636, fase 3) son del daemon: el driver le avisa con TurnEnded neutral
//   (`onTurnEnd`), nunca con el evento de su cli.
// - el informe sale del driver ya con la forma del status; recortarlo y enmascararlo es neutral (clampReport en la
//   plataforma) y vale para todo driver.
// - el claim sigue siendo el del cable legacy (ClaimResponse): el RunSpec neutral con su `legacy` aparte llega con el
//   cable de backends (P4), cuando un claim no-claude traiga solo su toolset.
// - el driver de cada run (P4a): `run.backend` del claim; ausente = el principal. un backend que el daemon no tiene o
//   tiene apagado (`enabled`) cierra el segmento con RUN_BACKEND_UNAVAILABLE_ERROR sin lanzar nada (nunca cae en otro).
// - sombra (P7a): un driver puede observar los segmentos que ejecuta otro (`shadow`) y decir qué habría hecho, sin lanzar
//   nada; el daemon lo llama sin esperarlo y escribe su veredicto en la auditoría. un fallo de la sombra nunca toca el run.
// non-goals (P1): deny-paths neutral (P7, cuando codex necesite las rutas absolutas para su deny_read), vocabulario
// canónico de tools (P4/P7).

import type { Writable } from 'node:stream';
import type { AttemptFacts } from '../audit.js';
import type { ClaimResponse } from '../claim.js';
import type { EventUploader } from '../event-uploader.js';
import type { FeedContext } from '../feed.js';
import type { BackendSlashCommands, SlashRepo } from './backend-slash.js';
import type { MaterializedRun, RunMcp } from '../resources/lifecycle.js';
import type { RunLease } from '../run-lease.js';
import type { BackendAttestationClaim, SlashCommand, ToolsetV1, V0BackendInfo } from '../vendor/runner-protocol/index.js';
import type { StatusReport } from '../status-report.js';
import type { RunInboxCommand, RunTurnReport } from '../vendor/runner-protocol/index.js';
import type { RunProgressExtra } from '../platforms/platform.js';

/** lo que el daemon sabe de la máquina y de su config, de lo que dependen las capabilities de un driver. */
export interface HostFacts {
  hasAws: boolean;
  bypassPermissions: boolean;
  remoteRepoEdits: boolean | undefined;
  toolsetRender: boolean | undefined;
  browser: boolean;
}

/** lo que un proceso llevaba contado al empezar el turno en curso (t#636, fase 3): cada informe cuenta solo lo de su tramo. */
export interface TurnBase {
  toolCalls: number;
  // compactaciones del contexto (t#682).
  compactions: number;
}

/** lo que un `result` del agente principal cuenta de su turno (t#636, fase 3): el informe y los totales del proceso. */
export interface TurnEnded {
  // los totales del proceso al cerrarlo: la base del turno siguiente.
  totals: TurnBase;
  report: RunTurnReport;
}

/** los límites de turno dentro de un proceso vivo, del lado del daemon. */
export interface TurnHooks {
  onTurnEnd(ended: TurnEnded): void;
  // empieza un turno nuevo en el mismo proceso; `delivered` = los mensajes que lo abren.
  onTurnStart(delivered: string[]): void;
  // mensajes tomados a mitad de un turno (entran en él).
  onDelivered(ids: string[]): void;
}

/** a quién entrega el buzón del run sus órdenes mientras el proceso vive. */
export interface InboxTarget {
  readonly open: boolean;
  command(c: RunInboxCommand): boolean;
}

/** lo que el daemon pone a disposición del driver durante un segmento. */
export interface SegmentIo {
  // prefijo del log del daemon para la plataforma del run (`[runner]` o `[runner:<id>]`).
  readonly log: string;
  readonly feed: EventUploader | null;
  readonly ctx: FeedContext;
  note(text: string): void;
  // el progreso del segmento (fuego y olvido); `workdir` solo en el primer envío de cada proceso.
  progress(toolCalls: number, extra?: RunProgressExtra): void;
  // atiende el buzón del run mientras `target` siga abierto (long-poll); nunca lanza.
  serveInbox(target: InboxTarget, waitMs: number, signal: AbortSignal): void;
  // el log crudo del proceso (--verbose del daemon): su ruta, que se calcula al abrirlo (crea su directorio); null = sin log.
  readonly verboseLog: (() => string) | null;
  // lo que el proceso llevaba contado al empezar el turno en curso (t#636, fase 3).
  turnBase(): TurnBase;
  // los límites de turno del daemon; el driver los usa solo si su cli parte turnos en el mismo proceso.
  readonly turns: TurnHooks;
}

/** lo de un segmento que el driver necesita y no sale del claim. */
export interface SegmentSpec {
  readonly claim: ClaimResponse;
  // el toolset efectivo (tras el techo y el perfil); null = el claim no lo trajo. claude lanza con las listas del claim;
  // otro backend, con esto (t#440 P8).
  readonly toolset: ToolsetV1 | null;
  readonly res: MaterializedRun;
  // los servidores mcp de los recursos (t#495, M7), ya preparados.
  readonly resourceMcp: RunMcp;
  readonly lease: RunLease;
  // la plataforma del run y las configuradas, leídas en cada intento (lo privado de las demás se niega).
  readonly platform: { readonly id: string; configured(): string[] };
  // lo que la config del daemon fija por defecto, leído en cada intento (la config se recarga en caliente). los de t#652
  // llegan tal cual del fichero: los valida el driver.
  defaults(): { model: string | undefined; maxBudgetUsd: number | undefined; claudeTokenChannel?: unknown; scrubVendorKeys?: unknown };
}

/** cómo acabó un segmento, ya traducido por el driver. */
export interface SegmentOutcome {
  report: StatusReport;
  // para la auditoría: cómo acabó el intento que cerró el segmento, nunca su salida.
  facts: AttemptFacts;
  toolsByName: Record<string, number>;
  // los slash commands que cargó el segmento, resueltos con el cwd aún en pie (null = el cli no dijo ninguno).
  // `projectCwd` = el cwd cuyos comandos de proyecto cuentan (solo en edición).
  commands(projectCwd: string | null): SlashCommand[] | null;
}

/** lo que el driver dejó preparado para un segmento y retira al cerrarlo. */
export interface PreparedSegment {
  dispose(): void;
}

/** lo que un driver en sombra ve de un segmento que ejecuta otro (t#440 P7a). */
export interface ShadowInput {
  claim: ClaimResponse;
  // el toolset efectivo (tras el techo y el perfil); null = el claim no trajo toolset.
  toolset: ToolsetV1 | null;
  platform: string;
  cwd: string;
  addDirs: readonly { dir: string; readOnly: boolean }[];
  env: NodeJS.ProcessEnv;
  // `defaults.backends` de la config tal cual: lo valida el driver.
  backends: unknown;
}

/** lo que habría hecho un driver en sombra (va a la auditoría: códigos y hashes, nunca el plan ni el prompt). */
export interface ShadowVerdict {
  backend: string;
  version: string | null;
  // planned | gap:<motivos> | unsupported:<motivo>
  outcome: string;
  planSha256: string | null;
  dropped: string[];
}

/** un cli de agente detrás del seam. */
export interface AgentDriver {
  // el backend que sirve (RUNNER_BACKEND del protocolo).
  readonly id: string;
  // el ejecutable (y cómo se le nombra en el log y en los errores del proceso).
  readonly command: string;
  // la versión del cli instalado; null = no está o no se ha detectado.
  readonly version: string | null;
  // la shell del agente es la de la máquina, sin sandbox del cli: la prueba de un arreglo (fix-proof.ts) puede correr igual.
  readonly hostShell?: true;
  // no dice su coste en usd, solo tokens (t#893): una plataforma con budgetUsdPerDay no lo ofrece sin tokensPerDay.
  readonly unpriced?: true;
  /** detecta el cli instalado (versión y flags). */
  detect(): Promise<void>;
  /** comprobaciones y cálculos del arranque del daemon; lanza si el driver no puede trabajar. */
  start(): void;
  /** las capabilities que este cli deja anunciar, en el orden del cable. */
  capabilities(facts: HostFacts): string[];
  /** ¿corre runs ahora? ausente = sí. el principal corre siempre. */
  enabled?(): boolean;
  /** por qué no corre runs estando encendido en la config (un código, backend-verifier.ts); null o ausente = nada que decir. */
  offReason?(): string | null;
  /** en el daemon: mantiene al día por su cuenta lo que el driver necesita verificar para correr. */
  keepVerified?(): void;
  /** la cuenta del cli para `backend.info` (0.39): solo método de auth y proveedor; null = no se sabe. ausente = no la
   *  da. nunca lanza. */
  backendInfo?(): Promise<V0BackendInfo | null>;
  /** los modelos que acepta en `run.model` (t#440 P12, backend-catalog.ts); vacío o ausente = solo el suyo. */
  models?(): readonly string[];
  /** sus slash commands, leídos ahora (backend-slash.ts): los de la persona y los de cada checkout; null = no se ofrece.
   *  ausente = no tiene, o salen de sus runs (claude). lanza si el cli no contesta. */
  slashCommands?(repos: readonly SlashRepo[]): Promise<BackendSlashCommands | null>;
  /** las atestaciones que demuestra su versión (backends.ts del protocolo); ausente = ninguna. */
  attestations?(facts: HostFacts): readonly BackendAttestationClaim[];
  /** lo de un segmento que vive en disco mientras corre (y que `dispose` borra); lanza si no se puede preparar. */
  prepare(spec: SegmentSpec): PreparedSegment | Promise<PreparedSegment>;
  /** lanza el segmento (con los reintentos propios del cli) y lo traduce a su informe; nunca lanza. */
  run(spec: SegmentSpec, prepared: PreparedSegment, io: SegmentIo): Promise<SegmentOutcome>;
  /** observa en sombra un segmento que ejecuta otro driver, sin lanzar nada; null = no observa. ausente = nunca. */
  shadow?(input: ShadowInput): Promise<ShadowVerdict | null>;
}

/** el stdin de un proceso, si el driver lo pidió. */
export type AgentStdin = Writable | null;
