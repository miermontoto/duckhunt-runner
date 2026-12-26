// opencode detrás del seam (t#440 P14), por acp dentro del guard de linux (P13): con `defaults.backends.opencode.mode:
// "on"` se anuncia y corre las conversaciones de edición atendidas que el server le manda (`run.backend: opencode`).
// decisiones:
// - solo se anuncia con el binario verificado: su versión medida por `backends verify opencode` (las puertas O1-On,
//   opencode-gates.ts) para ese binario y arnés, con las de las atestaciones base en PASS, y el guard disponible.
// - en el daemon (keepVerified), un binario sin medir se mide solo (backend-verifier.ts), y encendido en la config pero
//   apagado se anuncia sin soporte, con su motivo (offReason).
// - por segmento: el relé mcp del run (mcp-relay.ts: el token se queda en el daemon), la política de opencode-profile.ts
//   en su env, y `opencode acp` dentro de bwrap con las rutas negadas tapadas (salvo el almacén del propio opencode, que
//   comparte con la persona: decisión de Juan 2026-12-14) y su propio espacio de pids.
// - el puente de aprobaciones (manual) pregunta a la plataforma con askPermission, como la tool de permisos de claude,
//   con la tool en el vocabulario canónico; sin bloque de permisos en el claim, dice que no.
// - una sesión que no se reanuda (borrada, de otra máquina) se reintenta una vez desde cero con el prompt de respaldo.
// - el coste es el que dice opencode (usd, de la sesión entera).
// - el catálogo de modelos (P12, acp-config.ts): los de la config de la persona, con sus esfuerzos; se anuncia con el
//   modelo y el esfuerzo, y lo que pide el claim se pone en la sesión antes del prompt.
// - la aws de la cuenta del run va en su env (aws-credentials.ts, t#893): el guard sigue tapando ~/.aws.
// non-goals: lectura (P9), navegador, hablar en vivo y volver atrás.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AttemptFacts } from '../../audit.js';
import { binarySha256, resolveOnPath } from '../../conformance/cli-binary.js';
import { hostOs } from '../../conformance/conformance-cache.js';
import { askPermission, PERMISSION_TIMING } from '../../permission-server.js';
import { osReadDenyPaths } from '../../secret-paths.js';
import type { StatusReport } from '../../status-report.js';
import { BACKEND_CAPABILITY, RUN_CLASS, RUN_CLASS_ATTESTATIONS, RUNNER_BACKEND, RUNNER_CAPABILITY, type BackendAttestationClaim } from '../../vendor/runner-protocol/index.js';
import { runnerVersion } from '../../version.js';
import type { AgentDriver, HostFacts, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec } from '../agent-driver.js';
import { BACKEND_MODE, backendModeOf } from '../backend-mode.js';
import { BWRAP_COMMAND, guardArgv, guardUnavailable } from '../guard/bwrap-guard.js';
import { awsSegmentEnv, wantsAws } from '../aws-credentials.js';
import { spawnAgent } from '../spawn-agent.js';
import { ACP_CLIENT_NAME, ACP_PROTOCOL_VERSION, ACP_STOP, AcpSegment, type AcpApprovalBridge, type AcpSegmentResult } from './acp-session.js';
import { readAcpCatalog, type AcpCatalogSpawn } from './acp-config.js';
import { readOpencodeCommands } from './opencode-commands.js';
import { BackendCatalog } from '../backend-catalog.js';
import type { BackendSlashCommands } from '../backend-slash.js';
import { BACKEND_OFF, BackendVerifier, needsMeasure, verifyOffReason, type VerifyLaunch } from '../backend-verifier.js';
import { backendsRoot } from '../../paths.js';
import { openMcpRelay, type McpRelay } from './mcp-relay.js';
import { opencodeAttestations, opencodeDriverReady } from './opencode-attest.js';
import { OPENCODE_ACP_ARGS, OPENCODE_COMMAND, OPENCODE_FIXED_ENV, opencodeConfigContent, opencodeEnv, opencodeGaps, opencodeOwnPaths, opencodeRunServer } from './opencode-profile.js';
import { opencodeVerifyHarnessId, readOpencodeVerify, type OpencodeVerifyRecord } from './verify/opencode-verify.js';

const execFileP = promisify(execFile);
const VERSION_RE = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/;
const VERSION_TIMEOUT_MS = 15_000;
const UNKNOWN_CLIENT_VERSION = '0.0.0';
// el dir (vacío) en el que se abre la sesión del catálogo.
const CATALOG_DIR = 'opencode-catalog';
const CATALOG_DIR_MODE = 0o700;
const OPENCODE_CAPABILITIES = [RUNNER_CAPABILITY.prompt, RUNNER_CAPABILITY.autonomy, RUNNER_CAPABILITY.autonomyBypass, RUNNER_CAPABILITY.multiRepo, RUNNER_CAPABILITY.extraRepoChanges, BACKEND_CAPABILITY.slashCommands] as const;

/** el run no se puede lanzar en opencode: sus motivos. */
export class OpencodeRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`run de opencode rechazado: ${reasons.join(', ')}`);
    this.name = 'OpencodeRefused';
  }
}

/** la versión que dice `opencode --version` (`opencode v2.5.1`), o null. */
export const parseOpencodeVersion = (out: string): string | null => VERSION_RE.exec(out)?.[1] ?? null;

/** la versión del opencode de `bin`, o null. */
export async function opencodeVersion(bin: string): Promise<string | null> {
  try {
    return parseOpencodeVersion((await execFileP(bin, ['--version'], { timeout: VERSION_TIMEOUT_MS, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } })).stdout);
  } catch {
    return null;
  }
}

interface OpencodeState {
  key: string;
  version: string | null;
  guard: string | null;
  record: OpencodeVerifyRecord | null;
}

interface OpencodePrepared extends PreparedSegment {
  relay: McpRelay;
  content: string;
  runServer: string;
}

interface OpencodeAttempt {
  exitCode: number | null;
  killedBy: 'cancel' | 'timeout' | 'shutdown' | null;
  stderrTail: string;
  result: AcpSegmentResult;
}

function binaryKey(): { bin: string; key: string } | null {
  const bin = resolveOnPath(OPENCODE_COMMAND, process.env);
  if (bin === null) return null;
  const real = fs.realpathSync(bin);
  const st = fs.statSync(real);
  return { bin: real, key: `${real}:${st.size}:${st.mtimeMs}` };
}

/** opencode como driver (ver cabecera). `backends` lee `defaults.backends` de la config en cada llamada. */
export class OpencodeDriver implements AgentDriver {
  readonly id = RUNNER_BACKEND.opencode;
  readonly command = OPENCODE_COMMAND;
  private state: OpencodeState | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly warned = new Set<string>();
  // los modelos de la config de la persona (P12): se leen con el driver activo.
  private readonly catalog = new BackendCatalog(OPENCODE_COMMAND, () => readAcpCatalog(this.catalogSpawn()));

  private autoVerify = false;
  private readonly verifier: BackendVerifier;

  constructor(
    private readonly backends: () => unknown = () => undefined,
    launch?: VerifyLaunch,
  ) {
    this.verifier = new BackendVerifier(this.id, launch);
  }

  get version(): string | null {
    return this.state?.version ?? null;
  }

  private mode(): string {
    const { mode, warning } = backendModeOf(this.backends(), this.id);
    if (warning !== null && !this.warned.has(warning)) {
      this.warned.add(warning);
      console.warn(`[runner] ${warning}`);
    }
    return mode;
  }

  async detect(): Promise<void> {
    if (this.mode() !== BACKEND_MODE.off) await this.refresh();
    if (this.enabled()) void this.catalog.refresh();
  }

  start(): void {}

  private refresh(): Promise<void> {
    if (this.refreshing !== null) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const found = binaryKey();
        if (found === null) {
          this.state = { key: '', version: null, guard: null, record: null };
          return;
        }
        const version = await opencodeVersion(found.bin);
        const record = version !== null ? readOpencodeVerify(version, await binarySha256(found.bin), hostOs(), opencodeVerifyHarnessId()) : null;
        this.state = { key: found.key, version, guard: guardUnavailable(), record };
      } catch (err) {
        console.error(`[runner] opencode: no se pudo comprobar el binario: ${(err as Error).message}`);
        this.state = null;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  // el estado si sigue siendo el del binario instalado; si cambió, se recalcula en segundo plano y no vale.
  private current(): OpencodeState | null {
    let key = '';
    try {
      key = binaryKey()?.key ?? '';
    } catch {
      key = '';
    }
    if (this.state !== null && this.state.key === key) {
      this.measure(this.state);
      return this.state;
    }
    void this.refresh();
    return null;
  }

  // mide el binario si el daemon lo pidió, le falta y hay con qué (guard y versión).
  private measure(s: OpencodeState): void {
    if (!this.autoVerify || this.mode() !== BACKEND_MODE.on || s.version === null || s.guard !== null || !needsMeasure(s.record?.results ?? null)) return;
    void this.verifier
      .request(s.key, () => this.refresh())
      ?.then(() => console.log(`[runner] opencode: ${this.offReason() ?? 'verificado, se ofrece'}`));
  }

  /** mide solo lo que falte por verificar mientras viva el daemon (backend-verifier.ts). */
  keepVerified(): void {
    this.autoVerify = true;
    this.current();
  }

  /** por qué no se ofrece estando encendido en la config; null = se ofrece o está apagado. */
  offReason(): string | null {
    if (this.mode() !== BACKEND_MODE.on || this.enabled()) return null;
    const s = this.current();
    if (s === null) return BACKEND_OFF.checking;
    if (s.key === '') return BACKEND_OFF.notInstalled;
    if (s.version === null) return BACKEND_OFF.versionUnknown;
    if (s.guard !== null) return `${BACKEND_OFF.guard}:${s.guard}`;
    const attested = new Set(this.attestations().map((a) => a.id));
    return verifyOffReason(s.record?.results ?? null, this.verifier.verifying, RUN_CLASS_ATTESTATIONS[RUN_CLASS.attendedEdit].filter((a) => !attested.has(a)));
  }

  attestations(_facts?: HostFacts): readonly BackendAttestationClaim[] {
    const s = this.current();
    return s !== null && s.guard === null ? opencodeAttestations(s.record) : [];
  }

  enabled(): boolean {
    if (this.mode() !== BACKEND_MODE.on || !opencodeDriverReady(this.current()?.record ?? null)) return false;
    const attested = new Set(this.attestations().map((a) => a.id));
    return RUN_CLASS_ATTESTATIONS[RUN_CLASS.attendedEdit].every((a) => attested.has(a));
  }

  // con catálogo, también el modelo y el esfuerzo (P12).
  capabilities(facts: HostFacts): string[] {
    if (!this.enabled()) return [];
    const models = this.catalog.list();
    return [...OPENCODE_CAPABILITIES, ...(facts.hasAws ? [RUNNER_CAPABILITY.aws] : []), ...(models.length > 0 ? [RUNNER_CAPABILITY.model] : []), ...(this.catalog.hasEfforts() ? [RUNNER_CAPABILITY.effort] : [])];
  }

  models(): readonly string[] {
    return this.enabled() ? this.catalog.list().map((m) => m.id) : [];
  }

  // cómo se abre una sesión de un solo uso, con la config de la persona.
  private catalogSpawn(): AcpCatalogSpawn {
    return {
      command: this.command,
      args: OPENCODE_ACP_ARGS,
      env: { ...process.env, ...OPENCODE_FIXED_ENV },
      cwd: catalogDir(),
      clientVersion: runnerVersion() ?? UNKNOWN_CLIENT_VERSION,
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientName: ACP_CLIENT_NAME,
    };
  }

  /** sus comandos y skills (opencode-commands.ts); null si no se ofrece. */
  async slashCommands(): Promise<BackendSlashCommands | null> {
    return this.enabled() ? readOpencodeCommands(this.catalogSpawn()) : null;
  }

  async prepare(spec: SegmentSpec): Promise<OpencodePrepared> {
    const gaps = opencodeGaps(spec.toolset);
    if (gaps.length > 0 || spec.toolset === null) throw new OpencodeRefused(gaps);
    const runServer = opencodeRunServer(spec.claim.mcp.serverName);
    const relay = await openMcpRelay(spec.claim.mcp, spec.toolset.platformTools);
    return { relay, runServer, content: opencodeConfigContent(spec.toolset, runServer), dispose: () => void relay.close() };
  }

  async run(spec: SegmentSpec, prepared: PreparedSegment, io: SegmentIo): Promise<SegmentOutcome> {
    const { claim } = spec;
    const resume = claim.run.sessionId;
    const aws = wantsAws(spec.toolset) ? await awsSegmentEnv(spec.res.env) : null;
    if (aws !== null) io.note(aws.note);
    const base = { ...spec.res.env, ...aws?.env };
    let attempt = await this.attempt(spec, prepared as OpencodePrepared, io, base, claim.prompt, resume);
    let resumed: boolean | undefined = resume ? true : undefined;
    if (resume && attempt.result.resumeFailed && claim.fallbackPrompt) {
      io.note('la sesión anterior de opencode no se pudo reanudar en este runner: reintento desde cero');
      attempt = await this.attempt(spec, prepared as OpencodePrepared, io, base, claim.fallbackPrompt, null);
      resumed = false;
    }
    const { result } = attempt;
    return {
      report: opencodeReport(attempt, resumed),
      facts: { killedBy: attempt.killedBy, exitCode: attempt.exitCode, isError: result.error !== null, subtype: result.stopReason } satisfies AttemptFacts,
      toolsByName: result.toolsByName,
      commands: () => null,
    };
  }

  private async attempt(spec: SegmentSpec, prepared: OpencodePrepared, io: SegmentIo, base: NodeJS.ProcessEnv, prompt: string, resumeSessionId: string | null): Promise<OpencodeAttempt> {
    const { claim, res } = spec;
    // el modelo y el esfuerzo del claim, con el catálogo: fuera de él, los de la sesión.
    const asked = this.catalog.resolve(claim.run.model, claim.run.effort);
    if (asked.dropped.length > 0) console.log(`[runner] opencode run ${claim.run.id}: fuera del catálogo, los de la sesión (${asked.dropped.join(', ')})`);
    const session = new AcpSegment({
      prompt,
      cwd: res.cwd.dir,
      addDirs: res.addDirs.map((a) => a.dir),
      resumeSessionId,
      model: asked.model,
      effort: asked.effort,
      mcpServers: [{ name: prepared.runServer, url: prepared.relay.url, headers: prepared.relay.headers }],
      runServer: prepared.runServer,
      bridge: this.bridgeOf(spec),
      ctx: io.ctx,
      feed: io.feed,
      clientVersion: runnerVersion() ?? UNKNOWN_CLIENT_VERSION,
      log: `${io.log} run ${claim.run.id}:`,
    });
    const env = opencodeEnv(base, prepared.content);
    const args = guardArgv({
      deny: osReadDenyPaths({ platform: spec.platform.id, runId: claim.run.id }),
      own: opencodeOwnPaths(env),
      runtimeDir: env.XDG_RUNTIME_DIR ?? null,
      command: OPENCODE_COMMAND,
      args: [...OPENCODE_ACP_ARGS],
    });
    const exit = await spawnAgent(
      { command: BWRAP_COMMAND, args, cwd: res.cwd.dir, env, stdin: true, timeoutMs: claim.timeoutMs },
      spec.lease,
      { log: io.log, runId: claim.run.id, verboseLog: io.verboseLog, workdir: res.note, progress: (n, extra) => io.progress(n, extra), toolCallsAt: () => io.turnBase().toolCalls },
      (stdin) => session.open(stdin),
    );
    return { ...exit, result: session.result };
  }

  private bridgeOf(spec: SegmentSpec): AcpApprovalBridge {
    const p = spec.claim.permissions;
    const segment = spec.claim.run.segment;
    if (!p || segment === null) return async () => false;
    const cfg = { url: p.url, token: spec.claim.mcp.token, segment, ttlMs: p.ttlMs, waitMs: p.waitMs };
    const killed = new AbortController();
    void spec.lease.killed.then(() => killed.abort());
    return async (a) => (await askPermission({ tool_name: a.tool, input: a.input, tool_use_id: a.toolCallId }, cfg, PERMISSION_TIMING, killed.signal)).behavior === 'allow';
  }
}

// el dir vacío de la sesión del catálogo (0700, bajo el estado del runner).
function catalogDir(): string {
  const dir = path.join(backendsRoot(), CATALOG_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: CATALOG_DIR_MODE });
  return dir;
}

/** el body de /status de un intento de opencode. */
export function opencodeReport(a: OpencodeAttempt, resumed: boolean | undefined): StatusReport {
  const r = a.result;
  const base: StatusReport = {
    status: 'failed',
    toolCalls: r.toolCalls,
    ...(r.sessionId ? { sessionId: r.sessionId } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
    ...(resumed !== undefined ? { resumed } : {}),
    ...(r.context ? { context: r.context } : {}),
    ...(a.stderrTail ? { stderrTail: a.stderrTail } : {}),
  };
  if (a.killedBy === 'cancel') return { ...base, status: 'canceled', error: 'cancelado desde el server' };
  if (a.killedBy === 'timeout') return { ...base, error: 'timeout: el run superó el tiempo máximo' };
  if (a.killedBy === 'shutdown') return { ...base, error: 'el daemon se detuvo durante el run' };
  const ended = r.error === null && (r.stopReason === ACP_STOP.endTurn || r.stopReason === ACP_STOP.cancelled);
  if (ended) return { ...base, status: 'done', ...(r.text ? { result: r.text } : {}) };
  return { ...base, error: r.error ?? `opencode terminó el turno con ${r.stopReason ?? `exit code ${a.exitCode}`}` };
}
