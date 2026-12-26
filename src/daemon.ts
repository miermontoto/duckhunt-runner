// loop del daemon (contrato 42 + prompts libres t#378): reclama runs por poll, lanza `claude -p`
// headless en un worktree del checkout del repo (o en el scratch dir si no hay repo) con el mcp de
// duckhunt adjunto y el perfil de tools del claim, sube el feed de progreso y reporta el cierre.
// hasta `defaults.maxConcurrent` runs a la vez (slots, default 1): el cómputo es la máquina del
// usuario. el server nunca ve paths ni perfiles — el mapa repo→checkout y cuenta→perfil vive en la
// config local.
// decisiones:
// - el cli de agente va tras el seam de drivers (t#440 P1, backends/agent-driver.ts): executeRun hace lo neutral y el
//   driver lo propio del cli (qué anuncia, el mcp-config del segmento, el argv, la lectura de su salida, el informe).
//   claude code es el driver #0, envuelto en su sitio (backends/claude/claude-driver.ts); este fichero no lo nombra.
// - el agente corre en su PROPIO grupo de procesos (detached, backends/spawn-agent.ts): cancelar, el timeout o parar el
//   daemon matan también lo que lanzó la tool Bash (tests, servidores). por eso el daemon instala sus
//   handlers de SIGINT/SIGTERM: ctrl-c ya no le llega al hijo por la terminal.
// - kind=prompt usa un worktree POR CONVERSACIÓN que sobrevive entre segmentos (resources/repo/worktree.ts); lo
//   recoge resources/repo/gc.ts en el loop de claim. los kinds de reglas heredados (servers anteriores a
//   t#465 P6, que ya manda toda conversación como prompt run) siguen con su worktree efímero.
//   si el usuario abrió la conversación en el checkout (run.isolation, 0.6.0), corre en el checkout
//   tal cual, sin worktree, y se turna con los demás runs de ese checkout (cwdLocks).
// - runs en paralelo (r#105): el server ya reclama atómicamente y una conversación es UNA fila, así
//   que nunca corre dos veces a la vez. lo compartido en la máquina se serializa aquí: git sobre un
//   mismo checkout (gitLocks: preparar, borrar, gc) y el cwd de los runs no aislados (cwdLocks:
//   checkout con `worktree: false`, scratch en perfil edit). el latido arranca en el claim
//   (run-lease.ts), así un run que espera turno sigue vivo para el server.
// - el worktree de un run se toca (touch / borrado) ANTES de reportar el status: el server puede
//   re-encolar la misma fila al recibirlo y otro slot la reclamaría sobre el worktree que se borra.
// - el feed (event-uploader.ts) se vacía ANTES de reportar el status: el server rechaza eventos de
//   un run cerrado. igual el diff del turno (t#514, turn-changes.ts): si el claim trae `changes`, foto del árbol
//   tras tomar el turno del cwd y otra antes de soltar los recursos (el worktree puede borrarse); su diff se sube
//   tras el feed y antes del status, y un fallo solo se loguea.
// - volver atrás (0.17.0, t#564): con `restore` en el claim, el worktree vuelve a esa foto (rewind-files.ts) ANTES de
//   la foto de turn-changes, ya con el turno del cwd tomado; si no puede, el segmento falla con REWIND_RESTORE_ERROR y
//   claude no se lanza. el status lleva la foto del inicio (startTree, la de turn-changes) con su HEAD, y el uuid del
//   último mensaje del asistente; con `run.resumeAt`, la reanudación va en una sesión nueva desde ese mensaje.
// - despertador (0.59.1, t#934, platforms/wake-listener.ts): junto a su poll, cada plataforma que lo ofrece escucha un
//   long-poll que avisa de trabajo en cola (reclama ya, en vez de en hasta CLAIM_POLL_MS) y de un run cancelado (sus runs
//   laten ya, en vez de en hasta heartbeatMs). solo adelanta: el poll y el latido siguen a su ritmo, con un server anterior
//   o con la escucha caída.
// - el segmento del claim viaja en heartbeat/progress/events/status: es lo que distingue a ESTE
//   proceso del siguiente turno de la misma fila. el latido mata claude en cuanto el run deja de ser
//   suyo (cancelado, re-encolado tras detenerlo, dado por fallido, borrado → 404, reclamado por otro
//   segmento), no solo con `cancel`: un proceso detenido no puede seguir 30 min con Bash.
// - salud de los repos mapeados (resources/repo/health.ts, t#463): el primer chequeo se ESPERA al arrancar (el
//   primer claim ya la lleva) y luego se refresca en segundo plano sin frenar el claim. se imprime
//   al cambiar y viaja en cada claim como `repoIssues` + `repoCandidates` (sin paths). si la
//   respuesta del claim trae la cabecera de comandos pendientes, el daemon los pide, los aplica a SU
//   config (repo-commands.ts), la guarda, re-chequea y reporta; luego reclama ya para que la
//   presencia nueva llegue sin esperar al poll.
// - config en caliente (0.10.1): en cada vuelta del loop (antes del claim, y también con los slots
//   llenos) relee el fichero (solo si su texto cambió) y toma mapas, etiqueta y defaults (slots
//   incluidos), así `repos add`, `aws add` o una edición a mano valen sin reiniciar; si cambian los
//   repos, re-chequea su salud antes del claim. la credencial NO se recarga: vive en memoria y solo
//   la cambia el refresh (oauth.ts). un `login` nuevo de la misma instancia (otro clientId) o un
//   refresh rotado que no se pudo guardar fuerzan un refresh, que adopta o reescribe lo que toca. al
//   guardar, el daemon solo escribe sus claves (config.ts).
// - sandbox de lectura (0.10.2, t#465): el mcp-config de cada segmento (token per-run) va a
//   <runnerHome>/run-config/ (0700) y todo kit niega Read de ese directorio (run-mcp-config.ts); al
//   arrancar se borran los que dejó un daemon muerto. y antes de cada segmento con shell de lectura se
//   revisan los symlinks commiteados del cwd: si alguno sale de él, ese segmento va sin shell
//   (read-shell-guard.ts; los paths solo al log local, al feed el recuento).
// - ciclo de vida (0.11.0, t#465 P12): reclama con el machine id de la config (machine.ts; lo genera al
//   arrancar si no lo hay) y, hasta su primer claim aceptado, con el client_id que su `login` reemplaza:
//   duckhunt adopta así la fila de esta máquina en vez de dejar una fantasma. guarda lo que el server dice
//   de ella (bloque runner, motivo de la cabecera, worktrees conservados) en server-state.json para
//   `status`. con todos los slots ocupados el loop no reclama: la adopción de un `login` llega con el
//   siguiente claim (al liberarse uno); mientras, los latidos ya van con la credencial nueva. si el refresh
//   de la credencial se rechaza (desvinculada desde duckhunt o con `logout`, revocada o caducada), lo vea el
//   claim o el latido de un run, para: corta sus runs, no reintenta y sale con EXIT_CODE_UNPAIRED (un
//   servicio puede no reiniciarlo con ese código: sin `login` no vuelve). además borra esa credencial del
//   fichero (t#510): desvincular desde la web hace en la máquina lo mismo que `logout`, sin ir a ella.
// - endurecimiento de lectura (0.11.0): secret_paths (secret-paths.ts) al deny de todo kit de lectura,
//   aws_strict (resources/aws.ts: una cuenta sin mapear corre con la aws vacía) y seed_budget (claude-args.ts).
//   el gc anuncia en cada claim lo que conservó por guardar trabajo (worktree_report, recuentos; una
//   conversación que vuelve a reclamarse deja de anunciarse en el acto, sin esperar al siguiente gc). al
//   arrancar barre una vez los mcp-config que los daemons < 0.10.2 dejaban en el tmpdir.
// - ids de run opacos (t#495, M1): por dentro todo id es texto (run-id.ts); el cable legacy sigue idéntico
//   byte a byte. las rutas /runs/<id> salen con el mismo texto y los dos cuerpos que llevan ids
//   (/conversations y keptWorktrees del claim) los pasan a número con legacyWireRunId, que lanza si le llega
//   uno opaco: antes se filtran con isLegacyRunId (un worktree con id opaco solo lo recoge el ttl).
// - modelo por run (0.12.0, t#465): anuncia `model` si el cli lista --model (announced-capabilities.ts)
//   y pasa a claude el del claim; sin él, `defaults.model` de la config; sin ninguno, el default del cli.
//   el claim manda sobre la config porque es la elección de la persona para esa conversación (su
//   default de ajustes, el composer, el hilo o la acción de una regla); la config queda como el default
//   de la máquina. también al reanudar: --model con --resume cambia el modelo de la sesión desde ese
//   turno, y el reintento desde cero usa el mismo. el modelo que se reporta en /status es el que de
//   verdad usó el bucle principal (claude.ts::reportedModel).
// - esfuerzo por segmento (0.31.0, r#563): anuncia `effort` si el cli lista --effort y pasa a claude el del claim
//   (--effort) y el tier de subagentes (su env, claude-args.ts::claudeRunEnv); sin ellos, lo de la máquina.
// - recursos (t#495, M2): el cwd del run (y lo que se suelta al cerrar) sale del ciclo de vida de recursos
//   (resources/lifecycle.ts) con las peticiones que se derivan del claim legacy (resources/legacy.ts): todo o
//   nada, al revés al soltar, y los turnos exclusivos ordenados. el plan que ve claude es el de siempre
//   (test/spawn-plan.test.ts lo fija byte a byte).
// - toolset_v1 en sombra (t#495, M5): con `toolset_v1` anunciado, el claim puede traer `toolset`. el daemon lo corta
//   con el techo de la plataforma, lo renderiza (toolset/) y lo compara con las listas del claim, que siguen
//   mandando; el resultado va en el status del segmento (toolsetShadow) y lo que no casa, al log. claim.toolset
//   sigue null: un toolset en sombra no aísla la aws ni cambia nada del spawn.
// - el flip (t#495, M5, `toolset_render`): por defecto ese toolset MANDA (enforceToolset → toolset/legacy-render.ts):
//   las listas del render, los recursos de sus grants y la aws aislada sin grant; las del server pasan a ser la
//   comparación. `defaults.toolsetRender: false` vuelve a la sombra de arriba (el cable y los runs sin el flip). al
//   arrancar avisa si la máquina tiene aws y duckhunt no ve su identidad por defecto (`resource add aws default`):
//   un run sin cuenta ya no la hereda.
// - plataformas (t#495, M6): todo lo que el daemon le dice a duckhunt pasa por el seam de plataforma
//   (platforms/platform.ts): el cable legacy y su credencial viven en platforms/duckhunt42.ts y
//   platforms/http-transport.ts, con los mismos cuerpos y respuestas (test/wire-legacy.test.ts,
//   test/wire-responses.test.ts). cada plataforma tiene su supervisor (platforms/supervisor.ts) con su
//   propio poll, sus runs y su server-state; los slots de la máquina se reparten con el scheduler
//   (platforms/scheduler.ts: pool global + cuota por plataforma, reservar antes de reclamar). una credencial
//   muerta para SOLO esa plataforma; el daemon sale con EXIT_CODE_UNPAIRED cuando no queda ninguna usable.
//   con una sola plataforma con todo el pool es el loop de siempre.
// - plataformas en la config (t#495, M6.3): los supervisores salen de `platforms` de la config v2 y se ajustan
//   en cada vuelta (alta, pausa, retirada, otra credencial). la de duckhunt sigue con su credencial en las claves
//   de siempre; otra, en su entrada (platforms/credentials.ts), y cada una rota y guarda solo la suya. una sin
//   credencial o con un protocolo que este runner no habla se avisa y no reclama. cuota de slots por plataforma
//   (la legacy, todo el pool; una nueva, PLATFORM_DEFAULT_SLOTS) y lo que ve de la máquina, su `expose` (lo que
//   anuncia y lo que un run suyo puede usar; la legacy, todo). una que no es la legacy corre con la aws aislada,
//   sin machine id (M6.5) y sin comandos de repos.
// - deny de todo kit por segmento (t#495): el run-config de todas las plataformas con estado en disco, el scratch
//   de las demás y lo privado de las demás (su estado y su auditoría), recalculados al lanzar cada segmento y
//   añadidos detrás del deny de siempre: una plataforma añadida en caliente queda cubierta y, con una sola, el deny
//   de la legacy no cambia.
// - reparto justo (t#495, M6.5): un slot que se libera se ofrece a la siguiente plataforma en round-robin de las que
//   esperan uno (platforms/scheduler.ts), y una sin trabajo pasa el turno en el acto. a una plataforma que no es la
//   legacy se le anuncia un machine id derivado (machine.ts: HMAC del secreto de la máquina y su emisor) y su
//   etiqueta propia si la tiene. sus líneas del log van con `[runner:<id>]`; las de la legacy, como siempre.
// - la prueba de un arreglo (t#972, fix-proof.ts): tras entregar el informe de un turno de edición, sin slot; una
//   actualización la espera, y otro turno de edición de esa conversación o la parada la cortan.
// - auditoría local (t#495, M6.6, audit.ts): claimed, rejected y closed de cada plataforma en
//   <runnerHome>/audit/<id>/, sin prompts, resultados, argumentos, paths ni tokens; podada al arrancar y a diario.
//   la cuota diaria de una plataforma (budgetUsdPerDay, tokensPerDay, runsPerDay) se cuenta ahí: agotada, no reclama hasta
//   medianoche (estado budget).
// - backends en sombra (t#440 P7a): tras materializar los recursos, cada otro driver con `shadow` (codex con
//   defaults.backends.codex.mode "shadow") recibe el segmento sin que se le espere y su veredicto va a la auditoría como
//   un registro `shadow`. nunca cambia el run: ni lo que ve el driver que lo ejecuta, ni el cable, ni el informe.
// - plataforma local (t#495, M7, platforms/local.ts): el daemon la aloja y la sirve en local.sock (local/socket.ts)
//   para `runner run`; sus runs comparten slots, cuota, lock de git y auditoría con los demás. no cuenta para el exit
//   78 (no tiene credencial que muera), no sale de la config y su estado solo entra en el deny de las demás desde que
//   existe en disco. sin daemon, `runner run` arranca este mismo núcleo solo con ella (localOnly): sin duckhunt ni
//   las demás de la config, sin socket ni señales propias (las lleva el cli).
// - la máquina desde duckhunt (0.29.0, t#670): con `remote_slots` el pool es el tope que fijó la persona (el maxSlots
//   del último bloque runner de la legacy, que el supervisor guarda entre arranques); sin tope, defaults.maxConcurrent.
//   con `self_update` (solo si sabe reiniciarse solo: self-update.ts) un bloque con `update` lo pone a DRENAR: ninguna
//   plataforma reclama trabajo nuevo (la legacy sigue preguntando, el server no le da nada y así se entera de si la
//   persona lo cancela), y sin runs comprueba la versión y se reinicia en ella; si no puede, sigue como estaba y lo
//   dice en su siguiente claim (updateFailed) hasta que el server suelta la petición. las dos solo a la legacy.
// - adjuntos de una conversación (t#680, attachments.ts): con el bloque `attachments` en el claim, el daemon los baja a
//   <platformHome>/attachments/<runId>/ antes de tomar los turnos del cwd (no lo tocan) y sustituye
//   RUN_ATTACHMENTS_DIR_TOKEN del prompt por esa ruta: una de las dos excepciones a pasar el prompt tal cual, y sin el
//   bloque no la hay. es neutral (el driver recibe el claim ya con la ruta) y nunca falla el segmento: lo que no baja se
//   anota y el agente lo lee por mcp. el gc de conversaciones borra la carpeta con la conversación cerrada (o inactiva),
//   tenga worktree o no.
// - avisos de los recursos al agente (t#784, agent-notes.ts): la otra excepción. lo que solo sabe esta máquina y el
//   agente necesita para seguir (un worktree que git ya no reconocía, apartado y rehecho: dónde quedó la copia) va al
//   final del prompt y del de respaldo. sin avisos, el prompt tal cual.
// - una máquina solo de otras plataformas (0.49.0): sin la credencial de duckhunt el daemon arranca si hay una plataforma
//   v0 vinculada (config.ts::parseDaemonConfig) y la legacy no se supervisa: ni su cable, ni el pool ni las
//   actualizaciones que manda duckhunt, ni sus comandos de repos. un `login` posterior la da de alta en caliente.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  concurrency,
  configPath,
  daemonView,
  mergeEntries,
  parseConfigV2,
  parseDaemonConfig,
  parseDaemonView,
  readConfigText,
  saveConfig,
  splitConfig,
  type LocalConfig,
  type ProofCheck,
  type RepoConfig,
  type RunnerConfigV2,
  type RunnerCredential,
  type StoredConfig,
} from './config.js';
import { derivedMachineId, ensureMachineId, ensureMachineSecret } from './machine.js';
import { CLAIM_OUTCOME } from './server-state.js';
import type { AgentDriver, HostFacts, InboxTarget, ShadowInput, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec, TurnBase, TurnEnded, TurnHooks } from './backends/agent-driver.js';
import { ClaudeDriver } from './backends/claude/claude-driver.js';
import { CodexDriver } from './backends/codex/codex-driver.js';
import { OpencodeDriver } from './backends/acp/opencode-driver.js';
import { DriverRegistry } from './backends/driver-registry.js';
import { platformBackends } from './backends/platform-backends.js';
import { backendHomes, removeBackendHomes } from './backends/home-gc.js';
import { canBypassPermissions, EVENTS_DEFAULTS, PROMPT_PROFILE, RUN_ISOLATION, type ClaimResponse } from './claim.js';
import { EventUploader } from './event-uploader.js';
import { clip, systemEvent, type FeedContext } from './feed.js';
import { FixProver, proofAllowed } from './fix-proof.js';
import { LocalTrunkWatch } from './local-trunk.js';
import { checkProof, hasProveFile, interruptedCheck, repoProofs } from './proof-setup.js';
import { scrubEnv } from './scrub-env.js';
import type { StatusReport } from './status-report.js';
import { combineChanges, headOf, remainingLimits, runChanges, startSnapshot, turnChanges, type TurnStartSnapshot } from './turn-changes.js';
import { assertRestorable, restoreTree } from './rewind-files.js';
import { sameRepoKey } from './repo-key.js';
import { AuditLog, AUDIT_OUTCOME, claimedRecord, closedRecord, DAY_MS, nextMidnight, outcomeCode, pruneAudit, quotaExhausted, rejectedRecord, retentionDays, shadowRecord, toolsetSummary, type AuditSubject, type ClaimedRecord } from './audit.js';
import { clearLegacyTmpConfigs, clearRunMcpConfigs } from './run-mcp-config.js';
import { CONVERSATION_GC_INTERVAL_MS, listWorktreeCandidates, removeWorktrees, selectForRemoval, type WorktreeCandidate } from './resources/repo/gc.js';
import { attachmentFolders, removeAttachmentFolders, syncAttachments, withAttachmentsDir } from './attachments.js';
import { withAgentNotes } from './agent-notes.js';
import { KeyedMutex } from './keyed-mutex.js';
import { describeFinding, REPO_HEALTH_INTERVAL_MS, repoChoices, repoFindings, repoIssues, scanRepos, type RepoChoice, type RepoIssue } from './resources/repo/health.js';
import { ProviderRegistry } from './resources/registry.js';
import { holdLocks, materializeRun, type MaterializedRun, type RunMcp } from './resources/lifecycle.js';
import { browserProvider } from './resources/browser/provider.js';
import { vaultDirOf, type BrowserRef, type ProvidersConfig } from './resources/browser/config.js';
import { BROWSER_HEALTH_INTERVAL_MS, browserHealth, PROBE_MODE, type BrowserFinding } from './resources/browser/health.js';
import { detectOdysea, type OdyseaDetection } from './resources/browser/odysea-cli.js';
import { legacyRequests, legacyResourceError, legacyScratchExclusive } from './resources/legacy.js';
import { repoProvider } from './resources/repo/provider.js';
import { AWS_ACCOUNT_ID_RE, AWS_DEFAULT_KEY, awsProvider, machineHasAws } from './resources/aws.js';
import { LEGACY_RESOURCE_KEYS, legacyPlatform } from './config-legacy.js';
import { RELEASE, RESOURCE_TYPE, ResourceUnavailableError, type ReleaseOutcome } from './resources/types.js';
import { applyRepoCommand, type RepoCommandResult } from './repo-commands.js';
import { RunLease } from './run-lease.js';
import { compareRunIds } from './run-id.js';
import { attachmentsDir, attachmentsPath, LEGACY_PLATFORM_ID, LOCAL_PLATFORM_ID, logsDir, platformHome, runConfigDir, scratchDir, slashCommandsPath } from './paths.js';
import { RepoFilesSync } from './repo-files.js';
import { SlashCommandCatalog } from './slash-commands.js';
import { boundedSlash, SLASH_READ_TTL_MS, type SlashRepo } from './backends/backend-slash.js';
import { runnerVersion } from './version.js';
import { processUpdater, UPDATE_MODE, UpdateError, type SelfUpdater } from './self-update.js';
import { PlatformRejectedError, PROTOCOL, type ClaimAnnounce, type Platform, type PlatformContext, type PlatformFactories, type Protocol, type RunProgressExtra, type RunSegment } from './platforms/platform.js';
import { DEFAULT_CEILING, EXPOSE_ALL, isExposed, LOCAL_PLATFORM_DEFAULTS, PLATFORM_DEFAULT_SLOTS, type PlatformConfig } from './platforms/types.js';
import { credentialStore } from './platforms/credentials.js';
import { PLATFORM_FACTORIES } from './platforms/factories.js';
import { Scheduler } from './platforms/scheduler.js';
import { listenForWakes } from './platforms/wake-listener.js';
import { PLATFORM_STATE, PlatformSupervisor, type SupervisorHooks } from './platforms/supervisor.js';
import { isNewerRunnerVersion, REWIND_RESTORE_ERROR, RUN_BACKEND_UNAVAILABLE_ERROR, RUN_CHANGES_SCOPE, RUNNER_CAPABILITY, RUNNER_LABEL_MAX_CHARS, RUNNER_UPDATE_ERROR_MAX_CHARS, type LegacyClaimChanges, type RepoProofAnnounce, type RunChangesReport, type ToolsetShadow, type ToolsetV1, type RunContextUsage, type RunInboxCommand, V0_BACKEND } from './vendor/runner-protocol/index.js';
import { shadowOf } from './toolset/shadow.js';
import { intersectToolset } from './toolset/intersect.js';
import { v0Announce } from './platforms/v0.js';
import { CLAIM_REJECT, ClaimRejectedError, forProfile } from './platforms/claim-v0.js';
import { renderLegacyClaim } from './toolset/legacy-render.js';
import { LocalPlatform } from './platforms/local.js';
import { evaluateRequest, type LocalRequest } from './local/policy.js';
import { serveLocal, type LocalEvaluation } from './local/socket.js';

const execFileP = promisify(execFile);

const CLAIM_POLL_MS = 5_000;
const MIN_HEARTBEAT_MS = 5_000;
// tras SIGINT/SIGTERM: margen para cerrar el run en curso antes de salir a la fuerza.
const SHUTDOWN_GRACE_MS = 20_000;
const EXIT_CODE_SIGINT = 130;
const EXIT_CODE_SIGTERM = 143;
// el turno en curso de un proceso vivo (t#636, fase 3): su foto de inicio y lo que contó el `result` que lo cerró.
// la foto del inicio de un repo adicional (t#597): sin HEAD no se fotografía (su vuelta atrás lo necesita).
type ExtraStart = { repo: string; dir: string } & TurnStartSnapshot & { head: string };
interface TurnStart {
  changesFrom: TurnStartSnapshot | null;
  extraFrom: ExtraStart[];
  start: { startTree?: string; startHead?: string; extraStarts?: Array<{ repo: string; tree: string; head: string }> };
}
// la foto base del diff neto de la conversación (t#642): la del principal y la de cada repo adicional.
interface RunDiffFrom {
  primary: TurnStartSnapshot;
  extras: ExtraStart[];
}
interface TurnState extends TurnStart {
  // fija en todo el proceso (los turnos que parte no la cambian); null = el claim no pide el diff neto.
  runFrom: RunDiffFrom | null;
  // lo que el proceso llevaba contado al empezar el turno en curso (tool calls y compactaciones, t#682).
  at: TurnBase;
  ended: TurnEnded | null;
  // t#743: el turno en curso lo abrió un despertar del cli (lo de fondo acabó o un monitor avisó), no un mensaje.
  woken: boolean;
  // los cambios de turno van en fila: uno no empieza hasta que acaba el anterior.
  chain: Promise<void>;
}
// pausa entre long-polls del buzón cuando uno vuelve vacío antes de tiempo (error de red, server que no espera).
const INBOX_RETRY_MS = 2_000;
// espera que se corta al abortar (el proceso salió).
const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
// la credencial ya no vale (desvinculada, revocada o caducada): EX_CONFIG de sysexits, sin `login` no vuelve.
export const EXIT_CODE_UNPAIRED = 78;
// tope de la nota de workdir.
// prefijo del log del daemon; el de una plataforma que no es la legacy lleva su id (`[runner:<id>]`).
const LOG_PREFIX = 'runner';
// el código de un claim rechazado por el runner (platforms/claim-v0.ts): `claim rechazado por el runner (<código>: …)`.
const REJECT_CODE_RE = /\(([a-z_]+):/;
const REJECT_CODES: ReadonlySet<string> = new Set(Object.values(CLAIM_REJECT));

// el código de un claim que no se aceptó: el del runner si lo lleva; si no (un claim legacy que no parsea), inválido.
function rejectCode(error: string): string {
  const code = REJECT_CODE_RE.exec(error)?.[1];
  return code !== undefined && REJECT_CODES.has(code) ? code : CLAIM_REJECT.invalid;
}

// el contexto del cierre con solo las compactaciones desde `at`; ausente = ninguna (usage.ts), como lo deja el driver.
const contextSince = ({ compactions = 0, ...rest }: RunContextUsage, at: number): RunContextUsage => {
  const left = Math.max(0, compactions - at);
  return { ...rest, ...(left > 0 ? { compactions: left } : {}) };
};
// el informe del cierre con solo lo del último turno de un proceso vivo (t#636, fase 3): el driver cuenta tool calls y
// compactaciones (t#682) desde que el proceso empezó; sin turnos partidos, la base es cero y no cambia nada.
const lastTurnOf = (report: StatusReport, at: TurnBase): StatusReport => ({
  ...report,
  ...(report.toolCalls !== undefined ? { toolCalls: Math.max(0, report.toolCalls - at.toolCalls) } : {}),
  ...(report.context ? { context: contextSince(report.context, at.compactions) } : {}),
});

// cómo suelta sus recursos un run según su cierre.
const RELEASE_BY_STATUS: Readonly<Record<StatusReport['status'], ReleaseOutcome>> = {
  done: RELEASE.done,
  failed: RELEASE.failed,
  canceled: RELEASE.canceled,
};

export interface DaemonOptions {
  verboseLog?: boolean;
  // cómo se crea la plataforma de cada protocolo (platforms/duckhunt42.ts; las pruebas, una falsa).
  factories?: PlatformFactories;
  // `runner run` sin daemon (t#495, M7): el núcleo solo con la plataforma local (ver cabecera).
  localOnly?: boolean;
  // los clis de agente (t#440): el primero es el principal. por defecto, claude code y codex (solo en sombra, P7a).
  drivers?: AgentDriver[];
  // cómo se actualiza (t#670, self-update.ts); ausente = el de este proceso. las pruebas pasan uno falso.
  updater?: SelfUpdater;
}


// la conversación en la cola de medidas (fix-proof.ts): el id de un run solo es único en su plataforma.
const proofKey = (platform: string, runId: string): string => `${platform}:${runId}`;
// la prueba de los tests de un repo, en la misma cola.
const proofCheckKey = (repo: string): string => `check:${repo}`;

// la foto y el HEAD de cada repo adicional del run (t#597) al empezar el turno; uno que no se puede fotografiar se queda
// fuera (su diff y su vuelta atrás no estarán). i/o secuencial: git, uno tras otro.
async function extraSnapshots(res: MaterializedRun): Promise<ExtraStart[]> {
  const out: ExtraStart[] = [];
  for (const a of res.addDirs.filter((d) => d.checkout)) {
    const snap = await startSnapshot(a.dir, res.env);
    if (snap !== null && snap.head !== null) out.push({ repo: a.key, dir: a.dir, ...snap, head: snap.head });
  }
  return out;
}

/** la base del diff neto (t#642, turn-changes.ts): la de `changes.run.since` (cada adicional en su worktree de este run) o,
 *  sin ella, la del primer turno del proceso; null = el claim no lo pide o el cwd no es un checkout. */
export function runDiffFrom(claim: Pick<ClaimResponse, 'changes'>, res: Pick<MaterializedRun, 'cwd' | 'addDirs'>, first: TurnStart): RunDiffFrom | null {
  const run = claim.changes?.run;
  if (!run || !res.cwd.checkout) return null;
  if (!run.since) return first.changesFrom !== null ? { primary: first.changesFrom, extras: first.extraFrom } : null;
  const { tree, head, at, extras = [] } = run.since;
  const dirs = new Map(res.addDirs.filter((d) => d.checkout).map((d) => [d.key, d.dir]));
  return {
    primary: { tree, head, at },
    extras: extras.flatMap((x) => {
      const dir = dirs.get(x.repo);
      return dir ? [{ repo: x.repo, dir, tree: x.tree, head: x.head, at }] : [];
    }),
  };
}

/** el diff neto de la conversación con el de sus adicionales detrás, con scope run (t#642); null = su base ya no está. */
export async function runDiffReport(dir: string, from: RunDiffFrom, limits: LegacyClaimChanges, env: NodeJS.ProcessEnv): Promise<RunChangesReport | null> {
  const primary = await runChanges(dir, env, from.primary, limits);
  if (primary === null) return null;
  const all = (await withExtraChanges(primary, from.extras, limits, env)) ?? primary;
  return { ...all, scope: RUN_CHANGES_SCOPE.run };
}

/** el diff del turno con el de cada repo adicional detrás, cada uno con los topes que le dejan los anteriores (t#597,
 *  turn-changes.ts::combineChanges): el informe entero nunca pasa de filesMax ni de patchMaxChars. i/o secuencial
 *  por lo mismo. */
export async function withExtraChanges(
  primary: RunChangesReport | null,
  extras: ReadonlyArray<{ repo: string; dir: string } & TurnStartSnapshot>,
  limits: LegacyClaimChanges,
  env: NodeJS.ProcessEnv,
): Promise<RunChangesReport | null> {
  let combined = primary;
  for (const x of extras) {
    const left = remainingLimits(limits, combined);
    // sin sitio en la lista solo cuenta en filesTotal: el patch de un fichero que no sale en ella no lo encontraría nadie.
    const room = left.filesMax === 0 ? { ...left, patchMaxChars: 0 } : left;
    combined = combineChanges([combined, await turnChanges(x.dir, env, x, room, x.repo)]);
  }
  return combined;
}

export class RunnerDaemon {
  // una por plataforma (platforms/supervisor.ts): hoy la legacy, con las rutas de siempre (paths.ts).
  private readonly supervisors = new Map<string, PlatformSupervisor>();
  // los slots de la máquina, repartidos entre plataformas.
  private readonly scheduler = new Scheduler(() => this.slots);
  // el poll de cada supervisor (la parada los espera).
  private readonly polls: Promise<void>[] = [];
  // cómo se crea la plataforma de cada protocolo que este runner habla.
  private readonly factories: PlatformFactories;
  // la config de cada plataforma (config v2, se recarga con el fichero); hasta leerlo, la legacy con lo de siempre.
  private platformsCfg: Readonly<Record<string, PlatformConfig>> = { [LEGACY_PLATFORM_ID]: legacyPlatform() };
  // la credencial de duckhunt en el fichero (las claves de siempre): con otro clientId reaviva su supervisor. null en
  // un `runner run` sin daemon (localOnly) y en una máquina solo de otras plataformas (0.49.0).
  private legacyCredential: RunnerCredential | null;
  // la plataforma local alojada aquí (null hasta hostLocal) y con qué cerrar su socket.
  private local: LocalPlatform | null = null;
  private closeLocalSocket: (() => Promise<void>) | null = null;
  // plataformas de la config que no reclaman (sin credencial, o con un protocolo que este runner no habla) y por qué.
  private readonly skipped = new Map<string, string>();
  // los clis de agente (t#440, backends/): el daemon solo habla con ellos por AgentDriver.
  private readonly drivers: DriverRegistry;
  private hasAws = false;
  // mapas, etiqueta y defaults: los recarga reloadConfig en cada vuelta del loop.
  private cfg: LocalConfig;
  // texto del fichero en la última recarga (undefined = aún sin leer).
  private configText: string | null | undefined;
  // git sobre un mismo checkout (clave: path resuelto del checkout) y turnos exclusivos de los recursos
  // compartidos (clave: la del recurso, hoy el cwd resuelto).
  private readonly gitLocks = new KeyedMutex();
  private readonly cwdLocks = new KeyedMutex();
  // sesiones de navegador de la config v2 (resources.browser), dónde están odysea y su vault, odysea hallado (null =
  // sin sesiones configuradas: ni se busca), la última salud de cada sesión y el mutex de los ficheros del vault.
  private browserRefs: Readonly<Record<string, BrowserRef>> = {};
  private providersCfg: ProvidersConfig | undefined;
  private odysea: OdyseaDetection | null = null;
  private browserFindings: BrowserFinding[] = [];
  private lastBrowserHealthAt = 0;
  private browserHealthRun: Promise<void> | null = null;
  private readonly lastProbe = new Map<string, number>();
  private readonly vaultLocks = new KeyedMutex();
  // proveedores de recursos de los runs (resources/registry.ts).
  private readonly registry = new ProviderRegistry([
    repoProvider,
    awsProvider,
    browserProvider({
      odysea: () => this.odysea,
      vaultDir: () => vaultDirOf(this.providersCfg),
      vaultLocks: this.vaultLocks,
      health: (key) => this.browserFindings.filter((f) => f.key === key).map((f) => f.kind),
    }),
  ]);
  private stopping = false;
  private exitCode = 0;
  // corta las escuchas del despertador al parar (t#934).
  private readonly listening = new AbortController();
  // espera del loop principal (la parada y el cierre de los runs en vuelo).
  private wake: (() => void) | null = null;
  // última foto de la salud de los repos (lo que anuncia el claim; null = aún sin chequeo que haya
  // terminado: el claim no la manda, nunca un [] que el server leería como "todo sano") y su huella.
  private repoHealth: RepoIssue[] | null = null;
  // repos con carpeta que elegir (lo que se anuncia) y el path local de cada id (lo que se acepta).
  private repoChoices: RepoChoice[] | null = null;
  // la prueba de arreglos de cada repo (proof-setup.ts), de la misma foto.
  private repoProofs: RepoProofAnnounce[] | null = null;
  private candidatePaths: ReadonlyMap<string, { repo: string; path: string }> = new Map();
  private repoCommandsInFlight = false;
  private repoHealthPrint: string | null = null;
  private lastRepoHealthAt = 0;
  // chequeo en curso: los forzados lo esperan en vez de solaparse con él.
  private repoHealthRun: Promise<void> | null = null;
  // auditoría local de cada plataforma (audit.ts) y cuándo se podó por última vez.
  private readonly audit = new AuditLog();
  private lastAuditPruneAt = 0;
  // secreto de la máquina para los machine id por plataforma (undefined = aún sin pedir; null = no se pudo guardar).
  private machineSecret: string | null | undefined;
  // catálogo de slash commands de cada plataforma (t#555, slash-commands.ts: solo lo que cargaron sus runs) y las que
  // están subiendo el suyo.
  private readonly slashCatalogs = new Map<string, SlashCommandCatalog>();
  private readonly slashUploads = new Set<string>();
  // cuándo se leyeron por última vez los de los demás backends (t#893) y las plataformas con una lectura en marcha.
  private readonly backendSlashAt = new WeakMap<PlatformSupervisor, Map<string, number>>();
  private readonly backendSlashReading = new WeakSet<PlatformSupervisor>();
  // índice de ficheros de los repos de cada plataforma (t#678, repo-files.ts): por supervisor, así un login nuevo (que
  // puede ser otro server) empieza sin huellas.
  private readonly repoFiles = new WeakMap<PlatformSupervisor, RepoFilesSync>();
  // lo que se fusiona en local (local-trunk.ts), también por supervisor.
  private readonly localTrunks = new WeakMap<PlatformSupervisor, LocalTrunkWatch>();
  // actualizarse desde duckhunt (t#670, ver cabecera): cómo (updater.mode null = no sabe: sin la capability), la versión
  // a la que drena, si ya la está comprobando, la que no pudo (se anuncia hasta que el server la suelte) y el pool que
  // dijo el último log.
  private readonly updater: SelfUpdater;
  // la prueba de los arreglos (fix-proof.ts): una a la vez, tras cerrar el turno y sin ocupar slot.
  private readonly prover = new FixProver();
  private draining: string | null = null;
  private updateInFlight = false;
  private updateFailed: { version: string; error: string } | null = null;
  private loggedSlots: number | null = null;
  // lo que cada supervisor necesita del daemon.
  private readonly hooks: SupervisorHooks = {
    announce: (sup) => this.announce(sup),
    rejected: (sup, err) => this.platformRejected(sup, err),
    commandsPending: (sup) => void this.syncRepoCommands(sup),
    rejectedClaim: (sup, runId, error) => this.audit.append(rejectedRecord(this.auditSubject(sup), runId, rejectCode(error))),
  };

  constructor(
    cfg: StoredConfig,
    private readonly opts: DaemonOptions = {},
  ) {
    this.drivers = new DriverRegistry(opts.drivers ?? [new ClaudeDriver(), new CodexDriver(() => this.cfg.defaults.backends), new OpencodeDriver(() => this.cfg.defaults.backends)]);
    this.factories = opts.factories ?? PLATFORM_FACTORIES;
    this.updater = opts.updater ?? (opts.localOnly ? { ...processUpdater(), mode: null } : processUpdater());
    // lo mismo que leerá cada recarga, así la primera no ve cambios donde no los hay.
    const { credential, local } = splitConfig(daemonView(cfg));
    this.cfg = local;
    this.legacyCredential = opts.localOnly ? null : credential;
    // el cable duckhunt-42 de la legacy, solo con su credencial (0.49.0).
    if (this.legacyCredential) this.addSupervisor(this.factories[PROTOCOL.duckhunt42]!(LEGACY_PLATFORM_ID, this.legacyCredential, this.platformContext(LEGACY_PLATFORM_ID)));
  }

  // la plataforma legacy (su credencial vive en las claves de siempre de la config); null sin ella (0.49.0).
  private get legacy(): PlatformSupervisor | null {
    return this.supervisors.get(LEGACY_PLATFORM_ID) ?? null;
  }

  // runs en vuelo de todas las plataformas.
  private get leases(): RunLease[] {
    return [...this.supervisors.values()].flatMap((sup) => [...sup.leases]);
  }

  // un supervisor nuevo (sustituye al que hubiera con su id); con el daemon ya en marcha, arranca su poll.
  private addSupervisor(platform: Platform, paused = false): PlatformSupervisor {
    const sup = new PlatformSupervisor(platform.id, platform, paused ? PLATFORM_STATE.paused : PLATFORM_STATE.active, this.hooks);
    this.supervisors.set(sup.id, sup);
    if (this.running) this.serve(sup);
    return sup;
  }

  // slots del daemon (el pool): el tope que fijó la persona en duckhunt (remote_slots, t#670) o, sin él,
  // defaults.maxConcurrent de la config recargada.
  private get slots(): number {
    return concurrency(this.cfg.defaults, this.supervisors.get(LEGACY_PLATFORM_ID)?.lastRunner?.maxSlots ?? null);
  }

  // ¿anuncia self_update? sabe reiniciarse solo y la máquina no lo apagó.
  private get selfUpdates(): boolean {
    return this.updater.mode !== null && this.cfg.defaults.remoteUpdate !== false;
  }

  // cuota de una plataforma dentro del pool: la de su config; sin ella, la legacy todo el pool y una nueva
  // PLATFORM_DEFAULT_SLOTS.
  private quota(sup: PlatformSupervisor): number {
    const slots = this.platformCfg(sup.id)?.slots ?? (sup.id === LEGACY_PLATFORM_ID ? this.slots : PLATFORM_DEFAULT_SLOTS);
    return Math.min(slots, this.slots);
  }

  // lo que una plataforma que manda con toolset_v1 (v0) aplica a sus claims: su techo y su exposición de la config de
  // AHORA (sin config, el techo más bajo y nada expuesto), los tipos de recurso de este daemon y su aws cli.
  private platformContext(id: string): PlatformContext {
    return {
      enforcement: () => ({
        ceiling: this.platformCfg(id)?.ceiling ?? DEFAULT_CEILING,
        expose: this.platformCfg(id)?.expose ?? {},
        resourceTypes: this.registry.types(),
        awsCli: this.hasAws,
        backends: platformBackends(this.drivers.announce(this.hostFacts(), this.pricedOnly(id))),
      }),
      backendInfo: () => this.drivers.primary.backendInfo?.() ?? Promise.resolve(null),
    };
  }

  // lo que la plataforma ve de la máquina (su `expose`; sin config, nada).
  private exposure(sup: PlatformSupervisor): PlatformConfig['expose'] {
    return this.platformCfg(sup.id)?.expose ?? {};
  }

  // la config de una plataforma; la local, con sus valores por defecto aunque no tenga entrada (t#495, M7).
  private platformCfg(id: string): PlatformConfig | undefined {
    return this.platformsCfg[id] ?? (id === LOCAL_PLATFORM_ID ? LOCAL_PLATFORM_DEFAULTS : undefined);
  }

  /**
   * aloja la plataforma local (t#495, M7): su servidor mcp, su supervisor y, con el daemon, local.sock. una vez; la
   * devuelve (null si no se pudo: el daemon sigue sin ella). un `runner run` sin daemon la pide antes de run().
   */
  async hostLocal(): Promise<LocalPlatform | null> {
    if (this.local) return this.local;
    const local = new LocalPlatform(this.platformContext(LOCAL_PLATFORM_ID));
    try {
      await local.start();
    } catch (err) {
      console.warn(`[${LOG_PREFIX}] plataforma local: no arranca su mcp: ${(err as Error).message}`);
      return null;
    }
    // lo que dejó un daemon muerto, solo si ya hay estado suyo en disco (sin él, nada que barrer ni que crear).
    if (fs.existsSync(platformHome(LOCAL_PLATFORM_ID))) this.prepare(LOCAL_PLATFORM_ID);
    const sup = this.addSupervisor(local);
    local.onWork = () => sup.wake();
    this.local = local;
    if (this.opts.localOnly) return local;
    try {
      this.closeLocalSocket = await serveLocal({ platform: local, evaluate: (request) => this.evaluateLocal(request) });
    } catch (err) {
      console.warn(`[${LOG_PREFIX}] plataforma local: sin local.sock (\`runner run\` no llegará a este daemon): ${(err as Error).message}`);
    }
    return local;
  }

  /** una petición de `runner run` contra la plataforma local de AHORA (local/policy.ts); lanza RequestRefusedError. */
  evaluateLocal(request: LocalRequest): LocalEvaluation {
    const platform = this.platformCfg(LOCAL_PLATFORM_ID)!;
    return { toolset: evaluateRequest(request, platform, this.registry.types()).toolset, unattendedEscalation: platform.unattendedEscalation === true };
  }

  /** relee la config (lo que hace cada vuelta del poll), para un `runner run` sin daemon antes de evaluar. */
  async refreshConfig(): Promise<void> {
    await this.reloadConfig();
  }

  /** para el núcleo: cada run en vuelo se corta y run() vuelve en cuanto cierran (un `runner run` sin daemon). */
  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.leases.forEach((lease) => lease.kill('shutdown'));
    this.wakeAll();
  }

  /** mata en el acto el grupo de procesos de cada run en vuelo (la segunda señal de un `runner run`). */
  forceStop(): void {
    void this.prover.stop();
    this.leases.forEach((lease) => lease.forceKill());
  }

  // el loop principal ya arrancó (los supervisores nuevos arrancan su poll al crearse).
  private running = false;

  // la etiqueta que se anuncia, dentro de lo que el server acepta: recortada, sin quedarse vacía y como mucho
  // RUNNER_LABEL_MAX_CHARS. una más larga (o en blanco) tumbaba cada claim con un 400. una plataforma puede tener la
  // suya (M6.5); si no, la de la máquina.
  private label(sup?: PlatformSupervisor): string {
    const own = sup ? this.platformsCfg[sup.id]?.label?.trim() : undefined;
    return clip(own || this.cfg.label?.trim() || os.hostname(), RUNNER_LABEL_MAX_CHARS);
  }

  // el machine id que se anuncia a una plataforma: el de siempre a la legacy (su adopción de la fila sigue igual) y a
  // otra uno derivado de su emisor (machine.ts). sin secreto guardable (config de solo lectura), ninguno.
  private machineIdFor(sup: PlatformSupervisor): string | null {
    if (sup.id === LEGACY_PLATFORM_ID) return this.cfg.machineId ?? null;
    // la local no tiene server al que anunciarse.
    if (sup.id === LOCAL_PLATFORM_ID) return null;
    if (this.machineSecret === undefined) {
      try {
        this.machineSecret = ensureMachineSecret();
      } catch (err) {
        console.warn(`${this.tagOf(sup)} no se pudo guardar el secreto de la máquina en la config: ${(err as Error).message} — reclamo sin machine id`);
        this.machineSecret = null;
      }
    }
    // firma el emisor que guardó su `login --as` (M6.4); una escrita a mano, sin él, la base de su credencial.
    return this.machineSecret === null ? null : derivedMachineId(this.machineSecret, this.platformsCfg[sup.id]?.issuer ?? sup.platform.identity().baseUrl);
  }

  // prefijo del log de una plataforma: el de siempre para la legacy, con su id para las demás.
  private tagOf(sup: PlatformSupervisor): string {
    return sup.id === LEGACY_PLATFORM_ID ? `[${LOG_PREFIX}]` : `[${LOG_PREFIX}:${sup.id}]`;
  }

  // de qué plataforma es un registro de la auditoría, ahora.
  private auditSubject(sup: PlatformSupervisor): AuditSubject {
    return { platform: sup.id, protocol: sup.platform.protocol, at: Date.now() };
  }

  // lo que el daemon sabe de la máquina y de su config, de lo que dependen las capabilities de cada driver.
  private hostFacts(): HostFacts {
    return {
      hasAws: this.hasAws,
      bypassPermissions: canBypassPermissions(),
      remoteRepoEdits: this.cfg.defaults.remoteRepoEdits,
      toolsetRender: this.cfg.defaults.toolsetRender,
      // odysea hallado: solo se busca con alguna sesión de navegador configurada.
      browser: this.odysea?.ok === true,
    };
  }

  // capacidades que se anuncian: las del driver principal (t#440) sobre lo que el daemon sabe de la máquina, y al final
  // `backends` si hay otro driver activo (P4a).
  private capabilities(): string[] {
    const facts = this.hostFacts();
    return [...this.drivers.primary.capabilities(facts), ...(this.drivers.announce(facts) !== null ? [RUNNER_CAPABILITY.backends] : [])];
  }

  /** loop principal: gc → claim → ejecutar en un slot libre → repetir, hasta SIGINT/SIGTERM.
   *  devuelve el exit code tras esperar el cierre de los runs en vuelo. */
  // el flip de toolset_v1 (t#495, M5): los runs de duckhunt-42 que traen `toolset` se lanzan con el render del daemon,
  // salvo el interruptor de la config (defaults.toolsetRender: false = solo en sombra, sin el flip).
  private get toolsetRender(): boolean {
    return this.cfg.defaults.toolsetRender !== false;
  }

  // ¿duckhunt ve la identidad aws por defecto de esta máquina? (`resource add aws default`, expuesta a la legacy).
  private awsDefaultExposed(sup: PlatformSupervisor): boolean {
    return Object.hasOwn(this.cfg.aws, AWS_DEFAULT_KEY) && isExposed(this.exposure(sup), RESOURCE_TYPE.aws, AWS_DEFAULT_KEY);
  }

  // aviso del arranque (una vez): con el flip, un run de duckhunt sin cuenta aws ya no hereda la aws de la máquina;
  // solo si la hay y su identidad por defecto no está expuesta a duckhunt.
  private warnAwsDefault(): void {
    const legacy = this.legacy;
    if (this.opts.localOnly || legacy === null || !this.toolsetRender || this.awsDefaultExposed(legacy) || !machineHasAws(process.env, this.hasAws, os.homedir())) return;
    console.warn(
      `[runner] los runs de duckhunt sin cuenta aws ya no heredan la aws de esta máquina (toolset_v1): para dársela, \`duckhunt-runner resource add aws ${AWS_DEFAULT_KEY} <perfil>\` (o defaults.toolsetRender: false para volver a como era)`,
    );
  }

  async run(): Promise<number> {
    await this.drivers.detect();
    // lo que el driver comprueba y calcula al arrancar (claude: que esté instalado, que cada run-config quepa en una regla
    // de permisos y las reglas de secret_paths); lanza si no puede trabajar.
    this.drivers.drivers.forEach((d) => d.start());
    this.hasAws = await execFileP('aws', ['--version']).then(
      () => true,
      () => false,
    );
    const stale = clearRunMcpConfigs(LEGACY_PLATFORM_ID) + this.registry.sweep(LEGACY_PLATFORM_ID);
    if (stale > 0) console.log(`[runner] ${stale} config(s) de runs anteriores borrada(s)`);
    const legacy = clearLegacyTmpConfigs();
    if (legacy > 0) console.log(`[runner] ${legacy} mcp-config(s) de daemons < 0.10.2 borrado(s) del tmpdir`);
    this.pruneAudit();
    if (!this.opts.localOnly) {
      this.adoptMachineId();
      this.warnAwsDefault();
      this.installSignalHandlers();
      // las plataformas de la config antes de su primer poll: sin duckhunt, son las únicas que reclaman.
      await this.reloadConfig();
      console.log(
        `[runner] duckhunt-runner ${runnerVersion() ?? '?'} · ${this.label()} → ${this.serverTargets()} (${this.drivers.primary.command} ${this.drivers.primary.version}, aws cli ${this.hasAws ? 'sí' : 'no'}, ${Object.keys(this.cfg.repos).length} repos, ${Object.keys(this.cfg.aws).length} cuentas aws, capacidades ${this.capabilities().join(',')}, ${this.slots} slot${this.slots === 1 ? '' : 's'}, poll ${CLAIM_POLL_MS / 1000}s)`,
      );
      await this.refreshRepoHealth();
      this.drivers.keepVerified();
    }
    // la salud de las sesiones de navegador (y odysea) antes del primer claim, también sin daemon (`runner run`).
    await this.refreshBrowserHealth();
    await this.hostLocal();
    this.running = true;
    this.supervisors.forEach((sup) => this.serve(sup));
    while (!this.stopping) {
      await this.idle(CLAIM_POLL_MS);
      if (Date.now() - this.lastAuditPruneAt >= DAY_MS) this.pruneAudit();
    }
    await Promise.all(this.polls);
    // parada: cada run en vuelo recibió kill('shutdown'); se espera a que reporte su cierre.
    while (this.leases.length > 0) await this.idle(CLAIM_POLL_MS);
    await this.prover.stop();
    await this.closeLocalSocket?.();
    await this.local?.close();
    console.log('[runner] detenido');
    return this.exitCode;
  }

  // adónde reclama, para el log del arranque: duckhunt como siempre; sin él, cada plataforma con su server.
  private serverTargets(): string {
    const legacy = this.legacy;
    if (legacy) return legacy.platform.identity().baseUrl;
    const others = [...this.supervisors.values()].filter((sup) => sup.id !== LOCAL_PLATFORM_ID).map((sup) => `${sup.id} ${sup.platform.identity().baseUrl}`);
    return others.join(', ') || '(ninguna plataforma)';
  }

  // arranca el poll de una plataforma y su escucha.
  private serve(sup: PlatformSupervisor): void {
    this.polls.push(this.poll(sup), this.listen(sup));
  }

  // la escucha del despertador (t#934). en pausa sigue: no reclama, pero sus runs se pueden parar.
  private async listen(sup: PlatformSupervisor): Promise<void> {
    const wake = sup.platform.wake?.bind(sup.platform);
    if (!wake) return;
    await listenForWakes(
      {
        wake,
        alive: () => !this.stopping && this.supervisors.get(sup.id) === sup && sup.state !== PLATFORM_STATE.unpaired,
        notify: (signal) => {
          if (signal.stop) sup.leases.forEach((lease) => lease.beat?.());
          if (signal.work) sup.nudge();
        },
        rejected: (err) => this.platformRejected(sup, err),
        failed: (message) => console.warn(`${this.tagOf(sup)} despertador: ${message}; sigo con el poll`),
      },
      this.listening.signal,
    );
  }

  // poll de una plataforma: recargar la config → reservar un slot → gc → claim → ejecutar → repetir, hasta la
  // parada (o hasta que el supervisor deje de ser el de su id).
  private async poll(sup: PlatformSupervisor): Promise<void> {
    while (!this.stopping && this.supervisors.get(sup.id) === sup) {
      // también con los slots llenos: un maxConcurrent más alto vale sin esperar a que acabe un run.
      await this.reloadConfig();
      if (!this.opts.localOnly) void this.refreshRepoHealth();
      void this.refreshBrowserHealth();
      if (this.supervisors.get(sup.id) !== sup) break;
      if (!(await this.pollOnce(sup)) && !this.stopping) await sup.idle(CLAIM_POLL_MS);
    }
  }

  // una vuelta del poll: con un slot reservado (pool y cuota), gc y claim. true = reclamó un run: la siguiente
  // vuelta va en el acto. sin slot, espera a que se libere uno (o al siguiente poll).
  private async pollOnce(sup: PlatformSupervisor): Promise<boolean> {
    sup.blocked = false;
    this.checkBudget(sup);
    // drenando para actualizarse (t#670): solo la legacy pregunta (el server no le da trabajo).
    if (!sup.claiming || (this.draining !== null && sup.id !== LEGACY_PLATFORM_ID)) {
      // un slot que se le guardaba (en pausa, sin cuota, retirada) pasa a la siguiente.
      this.scheduler.withdraw(sup.id);
      this.offerFreeSlots();
      return false;
    }
    if (!this.scheduler.tryReserve(sup.id, this.quota(sup))) {
      sup.blocked = true;
      return false;
    }
    await this.collectWorktrees(sup);
    const claim = this.stopping ? null : await sup.claim();
    if (sup.id === LEGACY_PLATFORM_ID && !this.stopping) this.followServer(claim !== null);
    // el server ya contestó (y la fila de la máquina existe): si no tiene el catálogo de ahora, se le sube aparte. y el
    // índice de ficheros de los repos que toquen (la vuelta entera, los nuevos o los reintentos).
    void this.syncSlashCommands(sup);
    void this.syncRepoFiles(sup, (index, announced) => index.due(announced));
    void this.syncBackendSlash(sup);
    void this.lookAtLocalTrunk(sup);
    if (!claim) {
      this.scheduler.release(sup.id);
      // sin trabajo: el turno pasa en el acto a la siguiente que espera slot.
      this.offerFreeSlots();
      return false;
    }
    this.start(sup, claim);
    return true;
  }

  // lo que pide de la máquina el último bloque runner de la legacy (t#670, ver cabecera): el pool (el getter lo lee; aquí
  // solo se avisa si cambió) y la actualización: empezar a drenar, cancelarla o, sin runs, reiniciarse. `claimed` = este
  // claim trajo un run (cuenta como en curso: aún no está en leases).
  private followServer(claimed: boolean): void {
    if (this.loggedSlots !== this.slots) {
      if (this.loggedSlots !== null) console.log(`[runner] slots: ${this.slots} run(s) a la vez`);
      this.loggedSlots = this.slots;
    }
    const asked = this.legacy?.lastRunner?.update?.version ?? null;
    // el server ya soltó la que falló: se deja de anunciar (y se podría volver a pedir).
    if (this.updateFailed && this.updateFailed.version !== asked) this.updateFailed = null;
    const wanted = asked !== null && this.selfUpdates && this.updateFailed === null && isNewerRunnerVersion(asked, runnerVersion()) ? asked : null;
    if (wanted !== this.draining) {
      const busy = this.leases.length + (claimed ? 1 : 0);
      if (wanted !== null) console.log(`[runner] duckhunt pide actualizar a ${wanted}: no reclamo nada nuevo${busy > 0 ? ` y espero a ${busy} run(s) en curso` : ''}`);
      else if (!this.updateInFlight) console.log(`[runner] actualización a ${this.draining} cancelada: vuelvo a reclamar`);
      this.draining = wanted;
    }
    if (this.draining !== null && !claimed && this.leases.length === 0 && !this.prover.busy && !this.updateInFlight) void this.performUpdate(this.draining);
  }

  // sin runs en vuelo: comprueba la versión y deja listo el arranque en ella (self-update.ts); luego para y sale. si algo
  // falla (o la persona la cancela mientras), sigue como estaba y el fallo viaja en el siguiente claim.
  private async performUpdate(version: string): Promise<void> {
    const { mode } = this.updater;
    if (mode === null) return;
    this.updateInFlight = true;
    try {
      console.log(`[runner] actualizando a ${version}: compruebo que se baja y arranca`);
      await this.updater.verify(version);
      if (this.draining !== version || this.leases.length > 0 || this.stopping) {
        console.log(`[runner] actualización a ${version} interrumpida: sigo en ${runnerVersion() ?? '?'}`);
        return;
      }
      await this.updater.restart(mode, version);
      console.log(`[runner] actualizado a ${version}: este daemon sale y ${mode === UPDATE_MODE.systemd ? 'systemd lo arranca' : 'sigue el relevo'} en la versión nueva`);
      this.stopping = true;
      this.exitCode = 0;
      this.wakeAll();
    } catch (err) {
      const error = err instanceof UpdateError ? err.message : 'no se pudo actualizar (detalles en el log de la máquina)';
      if (!(err instanceof UpdateError)) console.error(`[runner] no se pudo actualizar a ${version}: ${(err as Error).message}`);
      this.updateFailed = { version, error: clip(error, RUNNER_UPDATE_ERROR_MAX_CHARS) };
      this.draining = null;
      console.error(`[runner] no se pudo actualizar a ${version}: ${error}; sigo en ${runnerVersion() ?? '?'} y vuelvo a reclamar`);
      this.legacy?.wake();
    } finally {
      this.updateInFlight = false;
    }
  }

  // los slots libres, uno a uno, a la siguiente plataforma en round-robin de las que esperan (platforms/scheduler.ts),
  // que se despierta para reservarlo.
  private offerFreeSlots(): void {
    const waiting = [...this.supervisors.values()].filter((s) => s.blocked && s.claiming).map((s) => ({ id: s.id, quota: this.quota(s) }));
    const next = this.scheduler.offer([...this.supervisors.keys()], waiting);
    if (next === null) return;
    this.supervisors.get(next)?.wake();
    this.offerFreeSlots();
  }

  // la cuota del día de una plataforma (M6.6, contada en su auditoría): agotada, no reclama hasta medianoche; con
  // cuota otra vez (otro día, o la config se la sube), vuelve.
  private checkBudget(sup: PlatformSupervisor): void {
    const over = this.overBudget(sup);
    if (sup.state === PLATFORM_STATE.active && over !== null) {
      sup.state = PLATFORM_STATE.budget;
      console.log(`${this.tagOf(sup)} plataforma ${sup.id}: cuota del día agotada (${over}): no reclama hasta las ${new Date(nextMidnight(Date.now())).toLocaleString()}`);
    } else if (sup.state === PLATFORM_STATE.budget && over === null) {
      sup.state = PLATFORM_STATE.active;
      console.log(`${this.tagOf(sup)} plataforma ${sup.id}: con cuota otra vez, reclama`);
    }
  }

  // qué cuota del día agotó la plataforma, o null (sin cuota configurada, nunca: ni se lee la auditoría).
  private overBudget(sup: PlatformSupervisor): string | null {
    const cfg = this.platformsCfg[sup.id];
    if (cfg?.budgetUsdPerDay === undefined && cfg?.runsPerDay === undefined && cfg?.tokensPerDay === undefined) return null;
    return quotaExhausted(cfg, this.audit.usageToday(sup.id));
  }

  // poda la auditoría de todas las plataformas (al arrancar y una vez al día). nunca lanza.
  private pruneAudit(): void {
    this.lastAuditPruneAt = Date.now();
    try {
      const removed = pruneAudit(Date.now(), retentionDays(this.cfg.defaults.auditRetentionDays));
      if (removed > 0) console.log(`[${LOG_PREFIX}] auditoría: ${removed} fichero(s) viejo(s) borrado(s)`);
    } catch (err) {
      console.error(`[${LOG_PREFIX}] auditoría: no se pudo podar: ${(err as Error).message}`);
    }
  }

  // el machine id de la config o uno nuevo que se guarda (config de 0.10). una config que no se puede
  // escribir (montada de solo lectura) reclama sin él: duckhunt la reconoce igual por su credencial. solo es de
  // duckhunt (machineIdFor): sin su credencial no se inventa; su `login` lo escribe (0.49.0).
  private adoptMachineId(): void {
    if (this.cfg.machineId || this.legacyCredential === null) return;
    try {
      this.cfg = { ...this.cfg, machineId: ensureMachineId() };
    } catch (err) {
      console.warn(`[runner] no se pudo guardar el machine id en la config: ${(err as Error).message} — reclamo sin él`);
    }
  }

  // la credencial de una plataforma ya no vale: esa plataforma para (sin reintentar) y se cortan sus runs (el
  // server ya los canceló al desvincular; sin credencial no pueden ni latir). si era la última usable, el daemon
  // se detiene y sale con EXIT_CODE_UNPAIRED. la credencial muerta se borra del fichero (wipeRejected).
  private platformRejected(sup: PlatformSupervisor, err: PlatformRejectedError): void {
    if (this.stopping || sup.state === PLATFORM_STATE.unpaired) return;
    // la local no cuenta: no tiene credencial que muera y un daemon solo con ella no reclamaría nada de nadie.
    const last = ![...this.supervisors.values()].some((other) => other !== sup && other.id !== LOCAL_PLATFORM_ID && other.usable);
    console.error(`${this.tagOf(sup)} ${err.message}. ${last ? 'el daemon se detiene' : `la plataforma ${sup.id} deja de reclamar`}`);
    sup.state = PLATFORM_STATE.unpaired;
    sup.recordServerState(CLAIM_OUTCOME.unpaired, null);
    if (err.clientId !== undefined) this.wipeRejected(sup, err.clientId);
    if (last) {
      this.stopping = true;
      this.exitCode = EXIT_CODE_UNPAIRED;
    }
    sup.leases.forEach((lease) => lease.kill('cancel'));
    if (last) this.wakeAll();
    else sup.wake();
  }

  // desvincular la máquina desde la web es su `logout` (t#510): la credencial que el server rechazó se borra del
  // fichero, como haría `duckhunt-runner logout`, para que no quede una muerta en disco ni la recoja un reinicio.
  // solo si el fichero sigue siendo de esa credencial (CredentialStore.clear): un `login` hecho mientras tanto gana.
  // una config que no se puede escribir (montada de solo lectura) se queda como está: se avisa y el daemon sigue
  // parando igual.
  private wipeRejected(sup: PlatformSupervisor, clientId: string): void {
    try {
      if (credentialStore(sup.id).clear(clientId)) {
        console.log(`${this.tagOf(sup)} credencial borrada de ${configPath()}: \`duckhunt-runner login\` para volver a vincularla`);
      }
    } catch (err) {
      console.error(`${this.tagOf(sup)} no se pudo borrar la credencial de ${configPath()}: ${(err as Error).message}`);
    }
  }

  // despierta todos los polls y el loop principal (parada).
  private wakeAll(): void {
    this.listening.abort();
    this.supervisors.forEach((sup) => sup.wake());
    this.wake?.();
  }

  // un slot libre: lo prueba en el acto su plataforma, y se ofrece a la siguiente en round-robin de las que esperaban
  // uno (y la parada, si espera). una retirada de la config que ya no tiene runs se suelta.
  private slotFreed(sup: PlatformSupervisor): void {
    if (sup.state === PLATFORM_STATE.removing) this.retire(sup);
    sup.wake();
    this.offerFreeSlots();
    this.wake?.();
  }

  // espera interrumpible por una señal de parada.
  private idle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  // primera señal: parar tras cerrar los runs en curso (se mata cada grupo y se reporta); segunda
  // señal o margen agotado: salida inmediata matando todos los grupos.
  private installSignalHandlers(): void {
    const onSignal = (signal: NodeJS.Signals, code: number): void => {
      const forceExit = (): never => {
        void this.prover.stop();
        this.leases.forEach((lease) => lease.forceKill());
        process.exit(code);
      };
      if (this.stopping) forceExit();
      this.stopping = true;
      this.exitCode = code;
      const leases = this.leases;
      console.log(`[runner] ${signal}: deteniendo${leases.length > 0 ? ` ${leases.length} run(s) en curso` : ''} (otra señal fuerza la salida)`);
      leases.forEach((lease) => lease.kill('shutdown'));
      this.wakeAll();
      setTimeout(forceExit, SHUTDOWN_GRACE_MS).unref();
    };
    process.on('SIGINT', () => onSignal('SIGINT', EXIT_CODE_SIGINT));
    process.on('SIGTERM', () => onSignal('SIGTERM', EXIT_CODE_SIGTERM));
  }

  // --- claim ---

  // lo que esta máquina anuncia a una plataforma en su claim (platforms/platform.ts::ClaimAnnounce): sus slots
  // son su cuota (nunca los libres del pool, que dirían cuánto trabajo traen las demás), y de los repos y cuentas
  // aws solo los que expone (la legacy, todos). los candidatos de carpeta, solo a la legacy: los comandos de repos son
  // solo suyos. el machine id de una que no es la legacy sale derivado (machineIdFor, M6.5).
  private announce(sup: PlatformSupervisor): ClaimAnnounce {
    const legacy = sup.id === LEGACY_PLATFORM_ID;
    const expose = this.exposure(sup);
    const seen = (type: string) => (key: string): boolean => isExposed(expose, type, key);
    const repos = Object.keys(this.cfg.repos).filter(seen(RESOURCE_TYPE.repo));
    const allRepos = expose[RESOURCE_TYPE.repo] === EXPOSE_ALL;
    return {
      label: this.label(sup),
      machineId: this.machineIdFor(sup),
      // lo que solo hace la legacy (t#670): su tope es el pool y sus actualizaciones, las de la máquina.
      capabilities: legacy
        ? [...this.capabilities(), RUNNER_CAPABILITY.remoteSlots, RUNNER_CAPABILITY.localTrunk, ...(this.selfUpdates ? [RUNNER_CAPABILITY.selfUpdate] : [])]
        : this.capabilities(),
      slots: this.quota(sup),
      version: runnerVersion(),
      claudeVersion: this.drivers.versionOf(V0_BACKEND.claudeCode),
      repos,
      repoIssues: allRepos ? this.repoHealth : (this.repoHealth?.filter((i) => i.repo !== null && repos.includes(i.repo)) ?? null),
      repoCandidates: !legacy ? null : allRepos ? this.repoChoices : (this.repoChoices?.filter((c) => repos.includes(c.repo)) ?? null),
      repoProofs: !legacy ? null : allRepos ? this.repoProofs : (this.repoProofs?.filter((p) => repos.includes(p.repo)) ?? null),
      // solo ids de cuenta: `default` (y cualquier otra clave) no es una cuenta que duckhunt conozca.
      awsAccounts: Object.keys(this.cfg.aws).filter((key) => AWS_ACCOUNT_ID_RE.test(key) && seen(RESOURCE_TYPE.aws)(key)),
      // el cable v0 anuncia recursos por clave: también `default` si el usuario la expone.
      awsKeys: Object.keys(this.cfg.aws).filter(seen(RESOURCE_TYPE.aws)),
      // el legacy, aparte y solo con el flip: con el interruptor, el cable sin el flip.
      awsDefault: this.toolsetRender ? this.awsDefaultExposed(sup) : null,
      browsers: this.browsersFor(sup),
      kept: sup.keptWorktrees,
      updateFailed: legacy ? this.updateFailed : null,
      backends: this.drivers.announce(this.hostFacts(), this.pricedOnly(sup.id)),
    };
  }

  // ¿tiene un tope en usd y ninguno en tokens? entonces un agente que no da su coste no se le ofrece (t#893).
  private pricedOnly(id: string): boolean {
    const cfg = this.platformsCfg[id];
    return cfg?.budgetUsdPerDay !== undefined && cfg.tokensPerDay === undefined;
  }

  // las sesiones de navegador expuestas a una plataforma y su salud (t#495, M7): solo con el flip (el interruptor deja
  // el cable sin el flip, que no las conoce) y alguna expuesta; si no, null y el claim de siempre.
  private browsersFor(sup: PlatformSupervisor): ClaimAnnounce['browsers'] {
    if (!this.toolsetRender) return null;
    const keys = Object.keys(this.browserRefs).filter((key) => isExposed(this.exposure(sup), RESOURCE_TYPE.browser, key));
    if (keys.length === 0) return null;
    return { keys, health: this.browserFindings.filter((f) => keys.includes(f.key)).map(({ key, kind }) => ({ key, kind })) };
  }

  // salud de las sesiones de navegador (t#495, M7, resources/browser/health.ts) cada BROWSER_HEALTH_INTERVAL_MS (o ya,
  // con `force`), con odysea buscado de nuevo; sin ninguna configurada, ni se busca odysea. nunca lanza.
  private refreshBrowserHealth(force = false): Promise<void> {
    if (this.browserHealthRun) return this.browserHealthRun;
    if (!force && this.lastBrowserHealthAt !== 0 && Date.now() - this.lastBrowserHealthAt < BROWSER_HEALTH_INTERVAL_MS) return Promise.resolve();
    this.lastBrowserHealthAt = Date.now();
    this.browserHealthRun = (async () => {
      if (Object.keys(this.browserRefs).length === 0) {
        this.odysea = null;
        this.browserFindings = [];
        return;
      }
      try {
        this.odysea = await detectOdysea(this.providersCfg?.browser?.bin);
        this.browserFindings = await browserHealth({
          entries: this.browserRefs,
          vaultDir: vaultDirOf(this.providersCfg),
          odysea: this.odysea,
          probe: PROBE_MODE.due,
          lastProbe: this.lastProbe,
          nowMs: Date.now(),
        });
      } catch (err) {
        console.error(`[runner] salud de las sesiones de navegador: ${(err as Error).message}`);
      }
    })().finally(() => (this.browserHealthRun = null));
    return this.browserHealthRun;
  }

  // registra el run en el slot que reservó su plataforma y lo ejecuta en segundo plano; al terminar libera el
  // slot y despierta el poll para reclamar el siguiente sin esperar.
  private start(sup: PlatformSupervisor, claim: ClaimResponse): void {
    const lease = new RunLease(claim.run.id);
    sup.leases.add(lease);
    // lo que se estuviera midiendo es del commit de antes de este turno; uno de lectura no cambia ninguno.
    if (claim.run.profile === PROMPT_PROFILE.edit) this.prover.drop(proofKey(sup.id, claim.run.id));
    // la conversación vuelve a trabajar en su worktree («pedir commit» o cualquier mensaje): deja de
    // anunciarse como conservada, o su hilo volvería a enseñar los recuentos viejos hasta el siguiente gc.
    if (sup.keptWorktrees?.some((k) => k.runId === claim.run.id)) sup.keptWorktrees = sup.keptWorktrees.filter((k) => k.runId !== claim.run.id);
    if (this.stopping) lease.kill('shutdown');
    void this.executeRun(sup, claim, lease)
      .catch((err) => console.error(`${this.tagOf(sup)} run ${lease.runId} reventó: ${(err as Error).message}`))
      .finally(() => {
        sup.leases.delete(lease);
        this.scheduler.release(sup.id);
        this.slotFreed(sup);
      });
  }

  // --- salud de los repos (en el loop de claim, throttled y sin esperarla) ---

  // force: tras cambiar el mapa, sin esperar a la cadencia (espera antes al chequeo en curso, que
  // mide el mapa viejo).
  private async refreshRepoHealth(force = false): Promise<void> {
    if (this.repoHealthRun) {
      if (!force) return;
      await this.repoHealthRun;
    }
    if (!force && Date.now() - this.lastRepoHealthAt < REPO_HEALTH_INTERVAL_MS) return;
    this.lastRepoHealthAt = Date.now();
    this.repoHealthRun = this.checkRepos().finally(() => (this.repoHealthRun = null));
    await this.repoHealthRun;
  }

  private async checkRepos(): Promise<void> {
    try {
      const env = scrubEnv(process.env);
      const scan = await scanRepos(this.cfg.repos, env);
      const findings = repoFindings(scan);
      const { choices, paths } = await repoChoices(scan, env);
      this.repoHealth = repoIssues(findings);
      this.repoChoices = choices;
      this.candidatePaths = paths;
      this.queueProofChecks(env);
      this.repoProofs = await repoProofs(this.cfg.repos, (repo) => this.prover.has(proofCheckKey(repo)), env);
      const lines = findings.map((f) => describeFinding(f));
      const print = lines.join('\n');
      if (print !== this.repoHealthPrint) {
        if (lines.length === 0) console.log('[runner] repos: sin avisos');
        else lines.forEach((line) => console.warn(`[runner] repos: ${line}`));
        this.repoHealthPrint = print;
      }
    } catch (err) {
      console.error(`[runner] chequeo de repos falló: ${(err as Error).message}`);
    }
  }

  // prueba los tests de cada repo recién encendido (proof-setup.ts), uno a uno tras lo que mida la máquina.
  private queueProofChecks(env: NodeJS.ProcessEnv): void {
    Object.entries(this.cfg.repos).forEach(([repo, cfg]) => {
      const key = proofCheckKey(repo);
      if (!cfg.prove?.on) return this.prover.drop(key);
      if (cfg.prove.checked || this.prover.has(key) || this.stopping) return;
      const tag = `[runner] prueba de arreglos de ${repo}:`;
      this.prover.enqueue(
        key,
        env,
        async (signal) => {
          if (await hasProveFile(cfg.path, env)) return;
          // si el daemon muere a medias, al volver no la repite sola: podría ser ella quien lo tumbó.
          this.saveProofCheck(repo, interruptedCheck());
          console.log(`${tag} corriendo sus tests una vez`);
          const check = await checkProof(cfg, env, signal);
          this.saveProofCheck(repo, check);
          console.log(`${tag} ${check.failure ? `no sirve (${check.failure}): ${check.detail ?? ''}` : `lista, ${check.tests} tests en ${check.seconds}s`}`);
          // el anuncio nuevo sale cuando este trabajo ya no cuenta como en curso.
          setImmediate(() => void this.refreshRepoHealth(true).then(() => this.supervisors.get(LEGACY_PLATFORM_ID)?.wake()));
        },
        (err) => console.error(`${tag} ${err.message}`),
      );
    });
  }

  // guarda cómo salió la prueba de un repo que siga encendido, sin tocar lo demás del fichero.
  private saveProofCheck(repo: string, checked: ProofCheck): void {
    const repos = saveConfig((current) => {
      const entry = current.repos[repo];
      return entry?.prove?.on ? { repos: { ...current.repos, [repo]: { ...entry, prove: { ...entry.prove, checked } } } } : null;
    }).repos;
    this.cfg = { ...this.cfg, repos };
  }

  // comandos de repos pendientes (los avisa la cabecera del claim): pedir, aplicar en orden sobre el
  // mapa, guardar UNA vez, re-chequear y reportar. con las ediciones remotas apagadas se rechazan.
  private async syncRepoCommands(sup: PlatformSupervisor): Promise<void> {
    if (this.repoCommandsInFlight) return;
    this.repoCommandsInFlight = true;
    try {
      const commands = await sup.platform.commands(this.label(sup));
      if (!commands || commands.length === 0) return;
      const env = scrubEnv(process.env);
      // solo la legacy cambia el mapa de repos de la máquina, y solo si el usuario no lo apagó.
      const disabled = sup.id !== LEGACY_PLATFORM_ID || this.cfg.defaults.remoteRepoEdits === false;
      // i/o secuencial: cada comando se aplica sobre el mapa que dejó el anterior.
      const before = this.cfg.repos;
      let repos = before;
      const results: RepoCommandResult[] = [];
      for (const cmd of commands) {
        if (disabled) {
          results.push({
            id: cmd.id,
            ok: false,
            error: sup.id === LEGACY_PLATFORM_ID ? 'este runner no acepta cambios de repos desde duckhunt (defaults.remoteRepoEdits)' : `este runner solo acepta cambios de repos de ${LEGACY_PLATFORM_ID}`,
          });
          continue;
        }
        const applied = await applyRepoCommand(repos, cmd, this.candidatePaths, env);
        repos = applied.repos;
        results.push(applied.result);
        if (applied.log) console.log(`[runner] repos: ${applied.log}`);
      }
      if (repos !== before) {
        // solo lo que cambiaron los comandos, sobre el mapa del fichero: un `repos add` de la cli
        // hecho mientras tanto se conserva.
        const after = repos;
        this.cfg = { ...this.cfg, repos: saveConfig((current) => ({ repos: mergeEntries(current.repos, before, after) })).repos };
        await this.refreshRepoHealth(true);
      }
      await sup.platform.ackCommands(results);
      sup.wake();
    } catch (err) {
      console.error(`[runner] repos: comandos de duckhunt fallaron: ${(err as Error).message}`);
    } finally {
      this.repoCommandsInFlight = false;
    }
  }

  // --- config en caliente (cada vuelta del loop) ---

  // relee la config y pone al día los supervisores de sus plataformas.
  private async reloadConfig(): Promise<void> {
    await this.readConfig();
    this.syncSupervisors();
  }

  // relee el fichero si su texto cambió: mapas, etiqueta, defaults y plataformas se toman tal cual; un fichero
  // ausente o ilegible deja la config cargada (se avisa una vez por cambio). la credencial no se
  // toca: un `login` de la misma instancia o un refresh sin guardar fuerzan el refresh que lo resuelve.
  private async readConfig(): Promise<void> {
    let text: string | null;
    try {
      text = readConfigText();
    } catch (err) {
      console.error(`[runner] config ilegible: ${(err as Error).message} — sigo con la cargada`);
      return;
    }
    if (text === this.configText) return;
    this.configText = text;
    if (text === null) {
      console.warn('[runner] el fichero de config ya no existe: sigo con la cargada');
      return;
    }
    let credential: RunnerCredential | null;
    let local: LocalConfig;
    let platforms: RunnerConfigV2['platforms'];
    let browser: { refs: Readonly<Record<string, BrowserRef>>; providers: ProvidersConfig | undefined };
    try {
      // sin daemon (`runner run`) la credencial de duckhunt no hace falta: el fichero vale sin ella. con él, tampoco
      // cuando duckhunt ya está fuera (su credencial se rechazó y se borró, o ya faltaba): otra plataforma puede
      // seguir reclamando y la config se sigue recargando; un `login` la devuelve (syncPlatform).
      const view = parseDaemonView(text);
      const legacyOut = this.legacyCredential === null || this.supervisors.get(LEGACY_PLATFORM_ID)?.state === PLATFORM_STATE.unpaired;
      const lenient = this.opts.localOnly || (legacyOut && splitConfig(view).credential === null);
      // (0.49.0) con otra plataforma v0 vinculada, el fichero vale también sin la credencial de duckhunt.
      const split = splitConfig(lenient ? view : parseDaemonConfig(text));
      credential = this.opts.localOnly ? null : split.credential;
      local = split.local;
      const v2 = parseConfigV2(text);
      platforms = v2.platforms;
      browser = { refs: (v2.resources[RESOURCE_TYPE.browser] ?? {}) as Readonly<Record<string, BrowserRef>>, providers: v2.providers };
    } catch (err) {
      console.error(`[runner] ${(err as Error).message} — sigo con la config cargada`);
      return;
    }
    this.legacyCredential = credential;
    this.platformsCfg = platforms;
    // otras sesiones de navegador (o su odysea, su vault): su salud se rehace ya.
    const browserChanged = JSON.stringify(browser) !== JSON.stringify({ refs: this.browserRefs, providers: this.providersCfg });
    this.browserRefs = browser.refs;
    this.providersCfg = browser.providers;
    if (browserChanged) void this.refreshBrowserHealth(true);
    // la credencial del fichero, a cada plataforma que ya corre (las nuevas nacen con ella: syncSupervisors).
    this.supervisors.forEach((sup) => {
      const cred = sup.id === LEGACY_PLATFORM_ID ? credential : platforms[sup.id]?.credential;
      if (cred) sup.platform.observe(cred);
    });
    if (JSON.stringify(local) === JSON.stringify(this.cfg)) return;
    const reposChanged = JSON.stringify(local.repos) !== JSON.stringify(this.cfg.repos);
    this.cfg = local;
    console.log(`[runner] config recargada: ${Object.keys(local.repos).length} repos, ${Object.keys(local.aws).length} cuentas aws, ${this.slots} slot${this.slots === 1 ? '' : 's'}`);
    if (reposChanged) await this.refreshRepoHealth(true);
  }

  // --- plataformas de la config (en cada vuelta de cada poll; idempotente) ---

  // alta de las nuevas, pausa y reanudación, reavivar la que perdió la credencial tras un `login` nuevo,
  // sustituir la que cambió de instancia o protocolo (sin runs en vuelo) y retirar las que ya no están.
  private syncSupervisors(): void {
    // sin daemon solo corre la local; con él, la local la aloja el daemon (hostLocal), no la config.
    if (this.opts.localOnly) return;
    Object.entries(this.platformsCfg)
      .filter(([id]) => id !== LOCAL_PLATFORM_ID)
      .forEach(([id, cfg]) => this.syncPlatform(id, cfg));
    [...this.supervisors.values()].filter((sup) => sup.id !== LOCAL_PLATFORM_ID && !Object.hasOwn(this.platformsCfg, sup.id)).forEach((sup) => this.retire(sup));
    [...this.skipped.keys()].filter((id) => !Object.hasOwn(this.platformsCfg, id)).forEach((id) => this.skipped.delete(id));
  }

  private syncPlatform(id: string, cfg: PlatformConfig): void {
    const legacy = id === LEGACY_PLATFORM_ID;
    const credential = (legacy ? this.legacyCredential : cfg.credential) ?? undefined;
    const protocol = cfg.protocol ?? (legacy ? PROTOCOL.duckhunt42 : undefined);
    const factory = protocol !== undefined && Object.hasOwn(this.factories, protocol) ? this.factories[protocol as Protocol] : undefined;
    const current = this.supervisors.get(id);
    // el cable duckhunt-42 no lleva toolset_v1: el techo de la plataforma no se le puede aplicar y sus runs reciben el
    // kit entero que mande su server, shell incluida. fuera de la legacy, solo en una plataforma trusted.
    const uncapped = !legacy && protocol === PROTOCOL.duckhunt42 && !cfg.trusted;
    const why = !factory
      ? `protocolo ${protocol ?? '(sin protocolo)'} sin soporte en este runner`
      : !credential
        ? 'sin credencial (`login`)'
        : uncapped
          ? `el protocolo ${protocol} no lleva toolset_v1 y su techo no se puede aplicar: solo en una plataforma trusted`
          : null;
    if (!factory || !credential || uncapped) {
      // una máquina que nunca tuvo duckhunt (0.49.0): nada que avisar ni que retirar.
      if (legacy && !current) return;
      if (this.skipped.get(id) !== why) console.warn(`[runner] plataforma ${id}: ${why}: no reclama`);
      this.skipped.set(id, why!);
      // la legacy, si la hubo, se queda (sin credencial, rechazada: ya no reclama); el resto se retira.
      if (current && !legacy) this.retire(current);
      return;
    }
    this.skipped.delete(id);
    // una retirada que vuelve a la config: se suelta al acabar sus runs (retire) y entonces nace otra.
    if (current?.state === PLATFORM_STATE.removing) return;
    // otra plataforma por la misma: tras un `login` nuevo la que perdió la credencial; una que cambió de instancia o
    // de protocolo, sin runs en vuelo. la legacy no cambia de instancia en caliente (oauth.ts): pide reiniciar. sin
    // supervisor (una máquina que no tenía duckhunt, 0.49.0), un `login` la da de alta.
    const identity = current?.platform.identity();
    const replace =
      current !== undefined &&
      current.leases.size === 0 &&
      (current.state === PLATFORM_STATE.unpaired
        ? identity!.clientId !== credential.clientId
        : !legacy && (current.platform.protocol !== protocol || identity!.baseUrl !== credential.baseUrl));
    if (!current || replace) {
      if (!legacy) this.prepare(id);
      this.addSupervisor(factory(id, credential, this.platformContext(id)), cfg.paused === true);
      // el poll de la sustituida termina en cuanto despierta.
      current?.wake();
      console.log(`[runner] plataforma ${id} → ${credential.baseUrl}${cfg.paused ? ' (en pausa)' : ''}`);
      return;
    }
    if ((current.state === PLATFORM_STATE.active || current.state === PLATFORM_STATE.budget) && cfg.paused) {
      current.state = PLATFORM_STATE.paused;
      console.log(`[runner] plataforma ${id} en pausa: no reclama, sus runs siguen`);
    } else if (current.state === PLATFORM_STATE.paused && !cfg.paused) {
      current.state = PLATFORM_STATE.active;
      console.log(`[runner] plataforma ${id} reanudada`);
      current.wake();
    }
  }

  // lo que una plataforma no legacy necesita antes de su primer run: su run-config (0700) ya creado, así el deny
  // de los segmentos de las demás lo cubre desde ya, y sin lo que dejó un daemon muerto (no tiene runs en vuelo).
  private prepare(id: string): void {
    runConfigDir(id);
    const stale = clearRunMcpConfigs(id) + this.registry.sweep(id);
    if (stale > 0) console.log(`[runner] plataforma ${id}: ${stale} config(s) de runs anteriores borrada(s)`);
  }

  // una plataforma que sale de la config (o se queda sin credencial o sin protocolo): no reclama más y, en cuanto
  // no le quedan runs, se suelta (su poll termina).
  private retire(sup: PlatformSupervisor): void {
    if (sup.state !== PLATFORM_STATE.removing) {
      console.log(`[runner] plataforma ${sup.id} fuera de la config${sup.leases.size > 0 ? `: deja de reclamar, ${sup.leases.size} run(s) acaban` : ''}`);
      sup.state = PLATFORM_STATE.removing;
    }
    if (sup.leases.size > 0 || this.supervisors.get(sup.id) !== sup) return;
    this.supervisors.delete(sup.id);
    sup.wake();
  }

  // --- gc de worktrees (en el loop de claim, throttled) ---

  // los worktrees de una plataforma (su espacio en cada checkout), con lo que su server dice abierto.
  private async collectWorktrees(sup: PlatformSupervisor): Promise<void> {
    if (Date.now() - sup.lastGcAt < CONVERSATION_GC_INTERVAL_MS) return;
    sup.lastGcAt = Date.now();
    try {
      const candidates = listWorktreeCandidates(Object.values(this.cfg.repos).map((r) => r.path), sup.id);
      // las carpetas de adjuntos (t#680): una conversación sin repo no tiene worktree, así que se enumeran aparte y se
      // preguntan en la misma consulta.
      const folders = attachmentFolders(sup.id);
      // los homes de los backends que no son claude (t#440 P8, home-gc.ts), igual que los adjuntos.
      const homes = backendHomes(sup.id);
      if (candidates.length === 0 && folders.length === 0 && homes.length === 0) {
        sup.keptWorktrees = [];
        return;
      }
      const conversations = new Set([...candidates.filter((c) => c.kind === 'conversation'), ...folders, ...homes].map((c) => c.runId));
      const open = await sup.platform.openConversations([...conversations]);
      const inFlight = new Set([...sup.leases].map((lease) => lease.runId));
      const dropped = removeAttachmentFolders(selectForRemoval(folders, open, Date.now(), inFlight), this.tagOf(sup));
      if (dropped > 0) console.log(`${this.tagOf(sup)} gc: adjuntos de ${dropped} conversación(es) recogidos`);
      const homesDropped = removeBackendHomes(selectForRemoval(homes, open, Date.now(), inFlight), this.tagOf(sup));
      if (homesDropped > 0) console.log(`${this.tagOf(sup)} gc: ${homesDropped} home(s) de agente recogido(s)`);
      const targets = selectForRemoval(candidates, open, Date.now(), inFlight);
      if (targets.length === 0) {
        sup.keptWorktrees = [];
        return;
      }
      const env = scrubEnv(process.env);
      const byRepo = targets.reduce((acc, c) => acc.set(c.repoPath, [...(acc.get(c.repoPath) ?? []), c]), new Map<string, WorktreeCandidate[]>());
      const collected = await Promise.all(
        [...byRepo].map(([repoPath, group]) => this.gitLocks.run(path.resolve(repoPath), () => removeWorktrees(group, env))),
      );
      const removed = collected.reduce((n, c) => n + c.removed, 0);
      // lo que se anuncia al server: recuentos por conversación, nunca paths (worktree_report).
      sup.keptWorktrees = collected.flatMap((c) => c.kept).sort((a, b) => compareRunIds(a.runId, b.runId));
      if (removed > 0) console.log(`${this.tagOf(sup)} gc: ${removed} worktree(s) recogido(s)`);
    } catch (err) {
      console.error(`${this.tagOf(sup)} gc de worktrees falló: ${(err as Error).message}`);
    }
  }

  // --- recursos del run ---

  // entrada de la config local de un recurso para un run de esa plataforma (null = sin mapear en esta máquina, o
  // no expuesto a ella: el run lo ve igual que uno sin mapear). repo y aws viven en las claves de siempre de la
  // config (config-legacy.ts).
  private refOf(sup: PlatformSupervisor, type: string, key: string | null): unknown {
    const field = Object.hasOwn(LEGACY_RESOURCE_KEYS, type) ? LEGACY_RESOURCE_KEYS[type] : undefined;
    // las sesiones de navegador viven en la config v2 (resources.browser).
    const map: Readonly<Record<string, unknown>> | undefined = field ? this.cfg[field] : type === RESOURCE_TYPE.browser ? this.browserRefs : undefined;
    return key !== null && map && Object.hasOwn(map, key) && isExposed(this.exposure(sup), type, key) ? map[key] : null;
  }

  // las plataformas configuradas (lo privado de las demás se niega a cada run): por segmento, una añadida en caliente
  // queda cubierta en el siguiente. la local solo desde que tiene estado en disco: un daemon que nunca sirvió un
  // `runner run` deja el deny como estaba.
  private configuredPlatforms(): string[] {
    const localOnDisk = fs.existsSync(platformHome(LOCAL_PLATFORM_ID));
    return [...new Set([...Object.keys(this.platformsCfg), ...this.supervisors.keys()])].filter((id) => id !== LOCAL_PLATFORM_ID || localOnDisk);
  }

  // latido del run desde el claim hasta el cierre: transporta el soft-cancel del server (y refresca
  // la presencia del runner). el run muere si ya no es suyo (platforms/platform.ts::heartbeat).
  private startHeartbeat(sup: PlatformSupervisor, lease: RunLease, heartbeatMs: number, seg: RunSegment): NodeJS.Timeout {
    const runId = lease.runId;
    lease.beat = () => {
      void sup.platform
        .heartbeat(runId, seg)
        .then((verdict) => {
          if (!verdict.stop) return;
          console.log(`${this.tagOf(sup)} run ${runId} ${verdict.reason}; deteniéndolo`);
          lease.kill('cancel');
        })
        .catch((err: Error) => {
          // con los slots llenos el loop no reclama: el latido es quien se entera de que la credencial murió.
          if (err instanceof PlatformRejectedError) this.platformRejected(sup, err);
          else console.error(`${this.tagOf(sup)} heartbeat del run ${runId} falló: ${err.message}`);
        });
    };
    return setInterval(lease.beat, Math.max(MIN_HEARTBEAT_MS, heartbeatMs));
  }

  // --- ejecución ---

  private async executeRun(sup: PlatformSupervisor, offered: ClaimResponse, lease: RunLease): Promise<void> {
    const claim = await this.enforceToolset(sup, offered);
    if (claim === null) return;
    const { run } = claim;
    const tag = `run ${run.id}`;
    const log = this.tagOf(sup);
    console.log(
      `${log} ${tag} reclamado (${run.kind}${run.profile ? `, perfil ${run.profile}` : ''}, entry ${run.entryId}${claim.tier ? `, tier ${claim.tier}` : ''}${run.repo ? `, repo ${run.repo}${run.branch ? `@${run.branch}` : ''}` : ''}${run.sessionId ? `, sesión ${run.sessionId}` : ''}${run.model ? `, modelo ${run.model}` : ''}${run.effort ? `, esfuerzo ${run.effort}` : ''})`,
    );
    // env base del run: el del usuario saneado. el perfil aws de su cuenta (o la aws vacía de una cuenta sin
    // mapear, aws_strict) lo pone el recurso aws (resources/aws.ts) y se suelta al cerrar el segmento.
    const env = { ...scrubEnv(process.env), AWS_PAGER: '' };
    // identidad del proceso en cada llamada del run (servers anteriores a los segmentos: nada).
    // mutable (t#636, fase 3): al partir un turno dentro del proceso pasa al segmento nuevo, y el latido, el feed y el buzón
    // lo leen en cada llamada.
    const seg: RunSegment = run.segment !== null ? { segment: run.segment } : {};
    const heartbeat = this.startHeartbeat(sup, lease, claim.heartbeatMs, seg);
    const endHeartbeat = (): void => {
      clearInterval(heartbeat);
      lease.beat = null;
    };
    const feed = claim.events?.enabled ? new EventUploader((events) => sup.platform.events(run.id, events, seg), claim.events, tag) : null;
    // toolset_v1 en sombra: viaja en todo status de este segmento (nada si el claim no lo trajo).
    const shadow = this.toolsetShadow(sup, claim, tag);
    const withShadow = shadow !== null ? { toolsetShadow: shadow } : {};
    // los recursos de un claim que manda con toolset_v1 (v0) son los de sus grants, ya validados contra el techo y
    // la exposición (platforms/claim-v0.ts); los de uno legacy salen de sus campos.
    const requests = claim.resources ?? legacyRequests(run);
    const startedAt = Date.now();
    this.audit.append(claimedRecord(this.auditSubject(sup), claim, { grants: requests, toolset: this.auditToolset(sup, claim), attestations: v0Announce(this.capabilities()).attestations }));
    // el cierre del segmento en la auditoría (sin el texto del status: solo números, nombres y un código).
    const audited = (c: { lockWaitMs: number; materialized: MaterializedRun['resources']; report: StatusReport; toolsByName: Record<string, number>; code: string | null }): void =>
      this.audit.append(closedRecord(this.auditSubject(sup), claim, { startedAt, ...c }));
    // el driver del run (t#440 P4a): sin backend, el principal. uno que esta máquina no tiene o tiene apagado cierra el
    // segmento antes de preparar nada y sin caer en otro.
    const driver = run.backend === null ? this.drivers.primary : this.drivers.find(run.backend);
    if (driver === null) {
      endHeartbeat();
      await feed?.close();
      const failed: StatusReport = { status: 'failed', error: RUN_BACKEND_UNAVAILABLE_ERROR };
      audited({ lockWaitMs: 0, materialized: [], report: failed, toolsByName: {}, code: AUDIT_OUTCOME.backendUnavailable });
      await sup.platform.result(run.id, { ...failed, ...withShadow, ...seg });
      console.log(`${log} ${tag} terminado (failed: ${RUN_BACKEND_UNAVAILABLE_ERROR} ${run.backend})`);
      return;
    }

    let res: MaterializedRun;
    try {
      // un claim toolset_v1 aísla lo que no pide (la aws de la máquina), y uno de cualquier plataforma que no sea la
      // legacy también: sin compatibilidad que guardar, una plataforma nueva no hereda la aws del usuario. uno
      // legacy de duckhunt, nunca.
      const isolate = claim.toolset !== null || sup.id !== LEGACY_PLATFORM_ID;
      const plan = this.registry.plan(requests, (type, key) => this.refOf(sup, type, key), isolate);
      const inFlight = new Set([...sup.leases].map((lease) => lease.runId));
      res = await materializeRun(
        plan,
        { platform: sup.id, runId: run.id, env, gitLocks: this.gitLocks, toolset: claim.toolset !== null, inFlight },
        // la lectura acotada (R1b, claim.ts::scopedRead): el cwd es la carpeta de adjuntos del run, la misma en cada segmento.
        { dir: () => (claim.scopedRead ? attachmentsDir(sup.id, run.id) : scratchDir(sup.id)), exclusive: legacyScratchExclusive(run) },
      );
    } catch (err) {
      endHeartbeat();
      await feed?.close();
      const failed: StatusReport = { status: 'failed', error: legacyResourceError(err) };
      audited({ lockWaitMs: 0, materialized: [], report: failed, toolsByName: {}, code: err instanceof ResourceUnavailableError ? AUDIT_OUTCOME.resourceUnavailable : AUDIT_OUTCOME.runnerError });
      await sup.platform.result(run.id, { ...failed, ...withShadow, ...seg });
      return;
    }
    const subagentEffort = run.subagents?.effort ?? run.effort;
    const ctx: FeedContext = {
      cwd: res.cwd.dir,
      home: os.homedir(),
      bodyMaxChars: claim.events?.bodyMaxChars ?? EVENTS_DEFAULTS.bodyMaxChars,
      toolArgMaxChars: claim.events?.toolArgMaxChars ?? EVENTS_DEFAULTS.toolArgMaxChars,
      platformServer: claim.mcp.serverName,
      ...(subagentEffort ? { subagentEffort } : {}),
      subagentModels: new Map(),
      // t#743: solo si el server sabe del tipo `monitor` (su toolset trajo la clave); si no, sus tareas van como shell.
      ...(claim.toolsetShadow?.toolset.monitor !== undefined ? { monitorToolUses: new Set<string>() } : {}),
    };
    const note = (text: string): void => {
      console.log(`${log} ${tag}: ${text}`);
      feed?.push(systemEvent(text, ctx));
    };
    note(res.note);
    // dónde está cada repo adicional (t#597): su propia línea, la nota del run es la del principal.
    res.extraNotes.forEach((n) => note(`+ ${n}`));
    [...claim.warnings, ...res.warnings].forEach(note);
    // con el interruptor del flip el daemon no anuncia sesiones de navegador: un grant que llegara se queda sin usar.
    if (!this.toolsetRender && claim.toolsetShadow?.toolset.grants.some((g) => g.type === RESOURCE_TYPE.browser)) {
      note('la sesión de navegador del run no se usa: defaults.toolsetRender está en false (solo en sombra)');
    }
    // los adjuntos (t#680, ver cabecera): antes de los turnos del cwd, que no tocan. el driver lanza con este claim.
    const launched = withAgentNotes(await this.withAttachments(sup, claim, lease, note), res.agentNotes);
    // los demás backends en sombra (t#440 P7a): sin esperarlos y sin que su fallo toque el run.
    this.observeInShadow(sup, claim, res, driver);

    const lockStart = Date.now();
    const releaseLocks = await holdLocks(res.locks, this.cwdLocks, lease.killed, note);
    const lockWaitMs = Date.now() - lockStart;
    // volver atrás con los ficheros (t#564, ver cabecera): antes de la foto del turno y con el cwd ya tomado.
    const restoreError = claim.restore ? await this.restoreFiles(claim, res, note) : null;
    // diff del turno (t#514, turn-changes.ts): la foto de antes, ya con el turno del cwd tomado. y su HEAD (t#564): con la
    // foto, el punto al que podrá volver este turno. los de los repos adicionales (t#597), si el claim pide su diff.
    const snapshotStart = async (): Promise<TurnStart> => {
      const changesFrom = claim.changes && res.cwd.checkout ? await startSnapshot(res.cwd.dir, res.env) : null;
      const extraFrom = changesFrom !== null && claim.changes?.extraRepos ? await extraSnapshots(res) : [];
      const start =
        changesFrom !== null && changesFrom.head !== null
          ? {
              startTree: changesFrom.tree,
              startHead: changesFrom.head,
              ...(extraFrom.length > 0 ? { extraStarts: extraFrom.map(({ repo, tree, head }) => ({ repo, tree, head })) } : {}),
            }
          : {};
      return { changesFrom, extraFrom, start };
    };
    // el turno en curso (t#636, fase 3: un proceso vivo puede partir sus turnos): su foto de inicio, las tool calls con las
    // que empezó y lo que contó el `result` que lo cerró, hasta que el siguiente empiece.
    const first: TurnStart = restoreError === null ? await snapshotStart() : { changesFrom: null, extraFrom: [], start: {} };
    const turn: TurnState = {
      ...first,
      // el diff neto (t#642): su base no cambia en todo el proceso.
      runFrom: restoreError === null ? runDiffFrom(claim, res, first) : null,
      at: { toolCalls: 0, compactions: 0 },
      ended: null,
      woken: false,
      chain: Promise.resolve(),
    };
    // lo que el driver deja en disco para el segmento (claude: el mcp-config con el token per-run, 0600 en un directorio
    // 0700); se retira al terminar.
    let prepared: PreparedSegment | null = null;
    let report: StatusReport;
    let outcome: SegmentOutcome | null = null;
    // los servidores mcp de los recursos (t#495, M7), con los turnos ya tomados; null = no se pudieron preparar.
    let resourceMcp: RunMcp | null = null;
    // los límites de turno dentro del proceso (t#636, fase 3): el driver los usa si su cli parte turnos en el mismo proceso.
    const turns: TurnHooks = {
      onTurnEnd: (ended) => {
        turn.ended = ended;
      },
      onTurnStart: (delivered) => {
        // lo del turno que acaba se toma YA: el `result` del siguiente puede llegar antes de que el cambio en fila
        // corra, y lo pisaría. la base del turno nuevo (tool calls y compactaciones), también ya.
        const ended = turn.ended;
        const base = turn.at;
        // el turno que acaba se informa con cómo empezó; el nuevo, sin mensajes que lo abran, es un despertar.
        const woken = turn.woken;
        turn.woken = delivered.length === 0;
        turn.ended = null;
        if (ended !== null) turn.at = ended.totals;
        turn.chain = turn.chain
          .then(() => this.rollTurn(sup, claim, res, seg, turn, snapshotStart, ended, base, delivered, woken))
          .catch((err: Error) => console.error(`${log} ${tag}: cambio de turno: ${err.message}`));
      },
      onDelivered: (ids) => {
        if (seg.segment !== undefined) void sup.platform.delivered?.(run.id, { segment: seg.segment, ids });
      },
    };
    const io: SegmentIo = {
      log,
      feed,
      ctx,
      note,
      progress: (toolCalls, extra) => this.postProgress(sup, run.id, toolCalls, seg, extra),
      serveInbox: (target, waitMs, signal) => void this.pollInbox(sup, run.id, seg, waitMs, target, signal),
      verboseLog: this.opts.verboseLog ? () => path.join(logsDir(sup.id), `${run.id}.jsonl`) : null,
      turnBase: () => turn.at,
      turns,
    };
    try {
      if (restoreError !== null) throw restoreError;
      resourceMcp = await res.mcp();
      const spec: SegmentSpec = {
        claim: launched,
        toolset: this.effectiveToolset(sup, claim),
        res,
        resourceMcp,
        lease,
        platform: { id: sup.id, configured: () => this.configuredPlatforms() },
        defaults: () => {
          const d = this.cfg.defaults;
          return { model: d.model, maxBudgetUsd: d.maxBudgetUsd, claudeTokenChannel: d.claudeTokenChannel, scrubVendorKeys: d.scrubVendorKeys };
        },
      };
      prepared = await driver.prepare(spec);
      outcome = await driver.run(spec, prepared, io);
      report = outcome.report;
      // un cambio de turno en vuelo termina antes del cierre: el informe es del último turno.
      await turn.chain;
      // las tool calls y las compactaciones del último turno (el proceso las cuenta desde que empezó), y si lo abrió un
      // despertar (t#743).
      report = { ...lastTurnOf(report, turn.at), ...(turn.woken ? { woken: true as const } : {}) };
    } catch (err) {
      report = { status: 'failed', error: err === restoreError || resourceMcp !== null ? (err as Error).message : legacyResourceError(err) };
    } finally {
      prepared?.dispose();
      endHeartbeat();
    }
    // los slash commands que cargó el segmento (t#555), con el cwd aún en pie: sus ficheros dan las descripciones. los del
    // proyecto solo cuentan en edición (lectura va con --setting-sources user). una reparación del entorno (t#784) no
    // registra nada: corre en el scratch con solo los settings del usuario y dejaría el repo sin los suyos.
    // nunca lanza: un fallo aquí no puede saltarse la liberación de los recursos ni el informe.
    const edit = run.profile === PROMPT_PROFILE.edit;
    try {
      const commands = run.isolation === RUN_ISOLATION.repair ? null : (outcome?.commands(edit ? res.cwd.dir : null) ?? null);
      if (commands) this.slashCatalogOf(sup.id).record({ edit, repo: run.repo, commands });
    } catch (err) {
      console.error(`${log} ${tag}: slash commands sin registrar: ${(err as Error).message}`);
    }
    // la foto de después y su diff, antes de soltar los recursos (el worktree puede borrarse) y con el cwd aún tomado; los
    // de los repos adicionales detrás, con los topes que queden (t#597).
    const primaryChanges = turn.changesFrom !== null && claim.changes ? await turnChanges(res.cwd.dir, res.env, turn.changesFrom, claim.changes) : null;
    const changes = claim.changes ? await withExtraChanges(primaryChanges, turn.extraFrom, claim.changes, res.env) : primaryChanges;
    // y el diff neto de la conversación (t#642), por lo mismo antes de soltar el worktree.
    const runDiff = turn.runFrom !== null && claim.changes ? await runDiffReport(res.cwd.dir, turn.runFrom, claim.changes, res.env) : null;
    // el commit que deja el turno, por si hay un arreglo que medir (fix-proof.ts).
    const fixHead = edit && res.cwd.checkout && driver.hostShell && sup.platform.proof && run.isolation !== RUN_ISOLATION.repair ? await headOf(res.cwd.dir, res.env) : null;
    // los recursos se sueltan (el worktree se marca o se borra) ANTES de reportar: ver cabecera. y con sus
    // turnos aún tomados: un recurso exclusivo se suelta entero antes de que lo reciba el siguiente run.
    // un recurso que no se pudo preparar: nada se lanzó, se suelta todo como aborted (sin devolver nada al vault).
    await res.release(resourceMcp === null ? RELEASE.aborted : RELEASE_BY_STATUS[report.status]);
    releaseLocks();

    await feed?.close();
    // tras el feed y antes del cierre: con el run aún corriendo, el server lo acepta (ver turn-changes.ts).
    if (changes !== null) await sup.platform.changes?.(run.id, changes, seg);
    if (runDiff !== null) await sup.platform.changes?.(run.id, runDiff, seg);
    const code =
      restoreError !== null ? AUDIT_OUTCOME.runnerError : resourceMcp === null ? AUDIT_OUTCOME.resourceUnavailable : outcomeCode(report.status, outcome?.facts ?? null);
    audited({ lockWaitMs, materialized: res.resources, report, toolsByName: outcome?.toolsByName ?? {}, code });
    await sup.platform.result(run.id, { ...report, ...turn.start, ...withShadow, ...seg });
    // R1b: una plataforma que no dice qué conversaciones siguen abiertas no deja los adjuntos al barrido: el siguiente
    // segmento los vuelve a bajar.
    if (claim.attachments && (await sup.platform.attachmentsPerSegment?.())) {
      removeAttachmentFolders([{ kind: 'conversation', runId: run.id, dir: attachmentsPath(sup.id, run.id), lastUsedAt: Date.now() }], this.tagOf(sup));
    }
    console.log(`${log} ${tag} terminado (${report.status}${report.error ? `: ${report.error}` : ''})`);
    if (fixHead !== null && report.status !== 'canceled') this.queueProof(sup, launched, fixHead, res.env);
    void this.syncSlashCommands(sup);
    void this.syncBackendSlash(sup, driver.id);
    void this.syncRepoFiles(sup, (_, announced) => announced.filter((repo) => run.repo !== null && sameRepoKey(repo, run.repo)));
  }

  // encola la medida del arreglo de un turno ya cerrado (fix-proof.ts); el server dice si hay algo que medir.
  private queueProof(sup: PlatformSupervisor, claim: ClaimResponse, fix: string, env: NodeJS.ProcessEnv): void {
    const { run, tools } = claim;
    const checkout = run.repo === null ? null : (this.refOf(sup, RESOURCE_TYPE.repo, run.repo) as RepoConfig | null);
    if (checkout === null || this.stopping) return;
    this.prover.queue({
      key: proofKey(sup.id, run.id),
      tag: `${this.tagOf(sup)} run ${run.id}:`,
      repo: checkout.path,
      env,
      fix,
      ...(checkout.prove ? { prove: checkout.prove } : {}),
      allowed: proofAllowed(run.autonomy, tools),
      ask: () => sup.platform.proof!(run.id),
      send: (receipt) => sup.platform.sendProof!(run.id, receipt),
    });
  }

  // los adjuntos del claim en la carpeta de su conversación y el prompt con su ruta (t#680, attachments.ts). sin el bloque,
  // el claim tal cual. nunca lanza: una carpeta que no se pudo preparar se anota y el prompt nombra igual su ruta (el
  // agente cae en mcp). un run cancelado mientras baja corta la bajada.
  private async withAttachments(sup: PlatformSupervisor, claim: ClaimResponse, lease: RunLease, note: (text: string) => void): Promise<ClaimResponse> {
    if (!claim.attachments) return claim;
    const { files } = claim.attachments;
    const dir = attachmentsPath(sup.id, claim.run.id);
    const get = sup.platform.attachment?.bind(sup.platform);
    const abort = new AbortController();
    void lease.killed.then(() => abort.abort());
    try {
      const { ready } = await syncAttachments(files, dir, get ? (id, signal) => get(claim.run.id, id, signal) : null, note, abort.signal);
      if (files.length > 0) note(`adjuntos: ${ready} de ${files.length} en la carpeta del run`);
    } catch (err) {
      note(`adjuntos sin carpeta en la máquina (${(err as Error).message}): el agente los lee por mcp`);
    }
    return withAttachmentsDir(claim, dir);
  }

  // el worktree de la conversación a la foto del claim (t#564, rewind-files.ts): null si volvió; si no, el error con el
  // que falla el segmento (sin lanzar claude). parseClaim ya exige worktree; aquí además un cwd que sea un checkout.
  private async restoreFiles(claim: ClaimResponse, res: MaterializedRun, note: (text: string) => void): Promise<Error | null> {
    if (!claim.restore) return null;
    try {
      if (claim.run.isolation !== RUN_ISOLATION.worktree || !res.cwd.checkout) throw new Error('el run no trabaja en un worktree');
      // los repos adicionales (t#597): todo o nada, así que se comprueban todos antes de tocar ninguno.
      const extras = (claim.restore.extras ?? []).map((x) => {
        const dir = res.addDirs.find((a) => a.checkout && sameRepoKey(a.key, x.repo))?.dir;
        if (!dir) throw new Error(`el repo adicional ${x.repo} no está en esta máquina`);
        return { dir, snapshot: x };
      });
      await assertRestorable(res.cwd.dir, res.env, claim.restore);
      // i/o secuencial: git sobre checkouts distintos, uno tras otro.
      for (const x of extras) await assertRestorable(x.dir, res.env, x.snapshot);
      await restoreTree(res.cwd.dir, res.env, claim.restore);
      for (const x of extras) await restoreTree(x.dir, res.env, x.snapshot);
      note(extras.length > 0 ? 'ficheros restaurados a como estaban al empezar ese turno, también en los repos adicionales' : 'ficheros restaurados a como estaban al empezar ese turno');
      return null;
    } catch (err) {
      const error = new Error(`${REWIND_RESTORE_ERROR}: ${(err as Error).message}`);
      note(`no se pudieron restaurar los ficheros (${(err as Error).message}): el turno no se lanza`);
      return error;
    }
  }

  // sube el catálogo de slash commands a la plataforma si no tiene el de ahora (una subida a la vez por plataforma; el
  // catálogo espacia los reintentos de un fallo). nunca lanza.
  private async syncSlashCommands(sup: PlatformSupervisor): Promise<void> {
    const upload = sup.platform.slashCommands?.bind(sup.platform);
    const catalog = upload && !this.slashUploads.has(sup.id) ? this.slashCatalogOf(sup.id) : null;
    const pending = catalog?.pending() ?? null;
    if (!upload || !catalog || !pending) return;
    this.slashUploads.add(sup.id);
    try {
      catalog.settle(pending.hash, await upload(pending.catalog));
    } finally {
      this.slashUploads.delete(sup.id);
    }
  }

  // lee los slash commands de los demás backends (t#893, backend-slash.ts) y sube el catálogo si cambió: si caducó la última
  // lectura, o ya si acaba de correr un run de `ran`. una lectura a la vez por plataforma; nunca lanza.
  private async syncBackendSlash(sup: PlatformSupervisor, ran: string | null = null): Promise<void> {
    if (!sup.platform.slashCommands || !sup.claimedRepos || this.stopping || this.backendSlashReading.has(sup)) return;
    const readAt = this.backendSlashAt.get(sup) ?? new Map<string, number>();
    this.backendSlashAt.set(sup, readAt);
    const now = Date.now();
    const drivers = this.drivers.drivers.filter((d) => d.slashCommands !== undefined && (d.id === ran || now - (readAt.get(d.id) ?? -Infinity) >= SLASH_READ_TTL_MS));
    if (drivers.length === 0) return;
    this.backendSlashReading.add(sup);
    const repos = this.checkoutsOf(sup, sup.claimedRepos);
    const read = async (d: AgentDriver): Promise<void> => {
      try {
        const commands = await d.slashCommands!(repos);
        // uno que ahora no se ofrece (apagado, o midiéndose) deja los de antes y se vuelve a preguntar en el siguiente claim.
        if (commands === null) return;
        this.slashCatalogOf(sup.id).recordBackend(d.id, boundedSlash(commands));
      } catch (err) {
        console.error(`${this.tagOf(sup)} slash commands de ${d.id}: ${(err as Error).message}`);
      }
      readAt.set(d.id, now);
    };
    try {
      await Promise.all(drivers.map(read));
    } finally {
      this.backendSlashReading.delete(sup);
    }
    await this.syncSlashCommands(sup);
  }

  // los checkouts del mapa de unos repos que la plataforma ve.
  private checkoutsOf(sup: PlatformSupervisor, repos: readonly string[]): SlashRepo[] {
    return repos.flatMap((repo) => {
      const ref = this.refOf(sup, RESOURCE_TYPE.repo, repo) as RepoConfig | null;
      return ref ? [{ repo, dir: ref.path }] : [];
    });
  }

  // sube el índice de ficheros (t#678, repo-files.ts) de los repos que `pick` elige entre los que anunció el último claim
  // si tuvo respuesta (los que su server tiene en el mapa), cada uno con su checkout del mapa: nunca el
  // worktree de una conversación. solo las plataformas que lo guardan; nunca lanza.
  private syncRepoFiles(sup: PlatformSupervisor, pick: (index: RepoFilesSync, announced: readonly string[]) => string[]): Promise<void> {
    const upload = sup.platform.repoFiles?.bind(sup.platform);
    if (!upload || !sup.claimedRepos) return Promise.resolve();
    const index = this.repoFiles.get(sup) ?? new RepoFilesSync(upload, scrubEnv(process.env));
    this.repoFiles.set(sup, index);
    return index.sync(this.checkoutsOf(sup, pick(index, sup.claimedRepos)));
  }

  // mira qué runs entraron en el tronco de su checkout (local-trunk.ts), tras un claim con respuesta: hasta entonces el server
  // puede no tener el mapa de esta máquina. solo las plataformas que lo guardan; nunca lanza.
  private lookAtLocalTrunk(sup: PlatformSupervisor): Promise<void> {
    const [ask, send] = [sup.platform.localTrunk?.bind(sup.platform), sup.platform.sendLocalTrunk?.bind(sup.platform)];
    if (!ask || !send || !sup.claimedRepos || this.stopping) return Promise.resolve();
    const watch =
      this.localTrunks.get(sup) ??
      new LocalTrunkWatch(sup.id, { ask, send, checkout: (repo) => (this.refOf(sup, RESOURCE_TYPE.repo, repo) as RepoConfig | null)?.path ?? null, alive: () => !this.stopping }, scrubEnv(process.env));
    this.localTrunks.set(sup, watch);
    return watch.round();
  }

  // el catálogo de la plataforma, cargado de su fichero la primera vez.
  private slashCatalogOf(id: string): SlashCommandCatalog {
    const known = this.slashCatalogs.get(id);
    if (known) return known;
    const fresh = new SlashCommandCatalog(slashCommandsPath(id));
    this.slashCatalogs.set(id, fresh);
    return fresh;
  }

  // el flip de toolset_v1 (t#495, M5): un claim de duckhunt-42 con `toolset` se lanza con el render del daemon
  // (toolset/legacy-render.ts) salvo el interruptor; uno sin toolset (un server anterior) o de v0 (ya aplicado), tal
  // cual. un grant que no se puede cumplir (un tipo que el daemon no sirve, una clave no expuesta) rechaza el claim:
  // se cierra como failed con su código, a la auditoría, y devuelve null.
  private async enforceToolset(sup: PlatformSupervisor, claim: ClaimResponse): Promise<ClaimResponse | null> {
    if (!this.toolsetRender || sup.platform.protocol !== PROTOCOL.duckhunt42 || claim.toolset !== null || claim.toolsetShadow === null) return claim;
    try {
      return renderLegacyClaim(claim, {
        ceiling: this.platformsCfg[sup.id]?.ceiling ?? legacyPlatform().ceiling,
        expose: this.exposure(sup),
        resourceTypes: this.registry.types(),
        awsCli: this.hasAws,
      }).claim;
    } catch (err) {
      if (!(err instanceof ClaimRejectedError)) throw err;
      const error = `claim rechazado por el runner (${err.message})`;
      console.error(`${this.tagOf(sup)} run ${claim.run.id}: ${error}`);
      this.audit.append(rejectedRecord(this.auditSubject(sup), claim.run.id, rejectCode(error)));
      await sup.platform.result(claim.run.id, { status: 'failed', error, ...(claim.run.segment !== null ? { segment: claim.run.segment } : {}) });
      return null;
    }
  }

  // el toolset de un claim para la auditoría: el de un claim v0 tal como se aplicó (platforms/claim-v0.ts); el de uno
  // legacy en sombra, cortado por el techo de la plataforma; sin toolset, null.
  private auditToolset(sup: PlatformSupervisor, claim: ClaimResponse): ClaimedRecord['toolset'] {
    if (claim.policyAudit) return { requested: toolsetSummary(claim.policyAudit.requested), effective: toolsetSummary(claim.policyAudit.effective), narrowed: claim.policyAudit.narrowed };
    if (claim.toolsetShadow === null) return null;
    const { toolset, narrowed } = intersectToolset(claim.toolsetShadow.toolset, this.platformsCfg[sup.id]?.ceiling ?? legacyPlatform().ceiling);
    return { requested: toolsetSummary(claim.toolsetShadow.toolset), effective: toolsetSummary(toolset), narrowed };
  }

  // el toolset efectivo de un claim: el aplicado (v0 o el flip) o, en sombra, el suyo ∩ el techo y el perfil; null = sin él.
  private effectiveToolset(sup: PlatformSupervisor, claim: ClaimResponse): ToolsetV1 | null {
    if (claim.policyAudit) return claim.policyAudit.effective;
    if (claim.toolsetShadow === null) return null;
    const { toolset } = intersectToolset(claim.toolsetShadow.toolset, this.platformsCfg[sup.id]?.ceiling ?? legacyPlatform().ceiling);
    return claim.run.profile === null ? toolset : forProfile(toolset, claim.run.profile).toolset;
  }

  // los drivers con sombra que no ejecutan este segmento le echan un ojo (t#440 P7a, ver cabecera). nunca lanza.
  private observeInShadow(sup: PlatformSupervisor, claim: ClaimResponse, res: MaterializedRun, executing: AgentDriver): void {
    const observers = this.drivers.drivers.filter((d) => d !== executing && d.shadow !== undefined);
    if (observers.length === 0) return;
    const fail = (d: AgentDriver, err: unknown): void => console.error(`${this.tagOf(sup)} run ${claim.run.id}: sombra de ${d.id}: ${(err as Error).message}`);
    let input: ShadowInput;
    try {
      input = {
        claim,
        toolset: this.effectiveToolset(sup, claim),
        platform: sup.id,
        cwd: res.cwd.dir,
        addDirs: res.addDirs.map((a) => ({ dir: a.dir, readOnly: a.readOnly })),
        env: res.env,
        backends: this.cfg.defaults.backends,
      };
    } catch (err) {
      observers.forEach((d) => fail(d, err));
      return;
    }
    observers.forEach((d) => {
      void Promise.resolve()
        .then(() => d.shadow!(input))
        .then((v) => {
          if (v !== null) this.audit.append(shadowRecord(this.auditSubject(sup), claim, v));
        })
        .catch((err: unknown) => fail(d, err));
    });
  }

  // toolset_v1 en sombra de un claim (t#495, M5): su toolset ∩ el techo de la plataforma, renderizado y comparado
  // con las listas que mandan (toolset/shadow.ts). lo que el techo recorta y lo que no casa, al log: aviso si la
  // diferencia no es la buscada. null = el claim no trajo toolset.
  private toolsetShadow(sup: PlatformSupervisor, claim: ClaimResponse, tag: string): ToolsetShadow | null {
    if (claim.toolsetShadow === null) return null;
    const ceiling = this.platformsCfg[sup.id]?.ceiling ?? legacyPlatform().ceiling;
    const { shadow, narrowed } = shadowOf(claim.toolsetShadow, ceiling, { mcpServerName: claim.mcp.serverName, awsCli: this.hasAws });
    if (narrowed.length > 0) console.log(`${this.tagOf(sup)} ${tag}: toolset_v1 acotado por el techo de ${sup.id}: ${narrowed.join(', ')}`);
    if (!shadow.match) {
      const known = shadow.known.length > 0 ? ` (${shadow.known.join(', ')})` : '';
      if (shadow.explained) console.log(`${this.tagOf(sup)} ${tag}: toolset_v1 en sombra: solo la diferencia buscada${known}`);
      else console.warn(`${this.tagOf(sup)} ${tag}: toolset_v1 en sombra no casa con las listas del server${known}`);
    }
    return shadow;
  }

  // parte el turno dentro del proceso vivo (t#636, fase 3): el diff del que acaba con su segmento, la foto del que empieza y
  // POST …/turn; con el segmento nuevo, el latido, el feed y el buzón siguen con él. el server que no lo parte (null) deja
  // todo como estaba: el cierre lo contará como un solo turno.
  private async rollTurn(
    sup: PlatformSupervisor,
    claim: ClaimResponse,
    res: MaterializedRun,
    seg: RunSegment,
    turn: TurnState,
    snapshotStart: () => Promise<TurnStart>,
    ended: TurnEnded | null,
    base: TurnBase,
    delivered: string[],
    woken: boolean,
  ): Promise<void> {
    const runId = claim.run.id;
    const from = seg.segment;
    if (ended === null || from === undefined || !sup.platform.turn) {
      // sin partir, el turno sigue siendo el que era (también cómo empezó, t#743).
      turn.at = base;
      turn.woken = woken;
      if (delivered.length > 0 && from !== undefined) await sup.platform.delivered?.(runId, { segment: from, ids: delivered });
      return;
    }
    if (turn.changesFrom !== null && claim.changes) {
      const primary = await turnChanges(res.cwd.dir, res.env, turn.changesFrom, claim.changes);
      const changes = await withExtraChanges(primary, turn.extraFrom, claim.changes, res.env);
      if (changes !== null) await sup.platform.changes?.(runId, changes, seg);
    }
    if (turn.runFrom !== null && claim.changes) {
      const runDiff = await runDiffReport(res.cwd.dir, turn.runFrom, claim.changes, res.env);
      if (runDiff !== null) await sup.platform.changes?.(runId, runDiff, seg);
    }
    const next = await snapshotStart();
    const out = await sup.platform.turn(runId, { segment: from, report: { ...ended.report, ...turn.start, ...(woken ? { woken: true as const } : {}) }, delivered });
    // sin partir (un server que no lo acepta): todo cuenta como un turno, también sus tool calls y compactaciones.
    if (out === null) {
      turn.at = base;
      turn.woken = woken;
      return;
    }
    seg.segment = out.segment;
    turn.changesFrom = next.changesFrom;
    turn.extraFrom = next.extraFrom;
    turn.start = next.start;
  }

  // el buzón del proceso vivo (t#636, fase 2): long-poll mientras stdin siga abierto; cada orden va al proceso. un fallo de
  // red espera y reintenta; un run que ya no las acepta (null) deja de pedir.
  private async pollInbox(sup: PlatformSupervisor, runId: string, seg: RunSegment, waitMs: number, session: InboxTarget, signal: AbortSignal): Promise<void> {
    const inbox = sup.platform.inbox?.bind(sup.platform);
    if (!inbox) return;
    // i/o secuencial: un long-poll tras otro mientras el proceso viva.
    while (session.open && !signal.aborted) {
      const commands = await inbox(runId, seg, waitMs, signal).catch((err: Error) => {
        if (!signal.aborted) console.error(`${this.tagOf(sup)} buzón del run ${runId}: ${err.message}`);
        return [] as RunInboxCommand[];
      });
      if (commands === null) return;
      commands.forEach((c) => {
        if (!session.command(c)) console.log(`${this.tagOf(sup)} run ${runId}: orden ${c.kind} sin proceso que la atienda`);
      });
      if (commands.length === 0 && !signal.aborted) await abortableSleep(INBOX_RETRY_MS, signal);
    }
  }

  // progreso del segmento: fuego y olvido (el siguiente envío lo corrige).
  private postProgress(sup: PlatformSupervisor, runId: string, toolCalls: number, seg: RunSegment, extra?: RunProgressExtra): void {
    void sup.platform.progress(runId, toolCalls, seg, extra).catch((err) => console.error(`${this.tagOf(sup)} progress falló: ${(err as Error).message}`));
  }
}
