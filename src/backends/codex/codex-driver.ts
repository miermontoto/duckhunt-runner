// codex detrás del seam (t#440): en sombra (P7a) y, con `defaults.backends.codex.mode: "on"`, de verdad (P8: las
// conversaciones de edición atendidas). con `shadow`, por cada segmento que ejecuta otro driver construye lo que le
// mandaría a codex (codex-render.ts), pasa la guarda de esquema del binario instalado y el auto-chequeo, y devuelve un
// veredicto para la auditoría local. con `on`, además se anuncia como backend del claim y corre los runs que el server
// le manda (`run.backend: codex`).
// decisiones:
// - solo se anuncia (enabled) con el binario verificado: el esquema vendorizado (codex-schema-guard.ts) y un
//   registro de `backends verify codex` para ESE binario y arnés con las puertas de las atestaciones base en PASS
//   (codex-attest.ts). lo que no se demostró no se anuncia: el server lo ve como «sin soporte».
// - el estado del binario se calcula al detectar y se recalcula, en segundo plano, cuando cambia (ruta real, tamaño y
//   mtime): mientras tanto no se anuncia (falla cerrado). en el daemon (keepVerified), un binario sin medir se mide solo
//   (backend-verifier.ts), y encendido en la config pero apagado se anuncia sin soporte, con su motivo (offReason).
// - capabilities de P8: prompt, autonomía (manual y bypass; auto es un hueco del plan), multi-repo y sus cambios. sin
//   shell de lectura, memoria, volver atrás, subagentes ni hablar en vivo. modelo y esfuerzo, con su catálogo; aws y
//   navegador, si la máquina los tiene.
// - por segmento (prepare): el plan (planCodex, que lanza ante cualquier hueco o regla), el tmp propio del run (TMPDIR,
//   escribible en el perfil; se borra al cerrar el segmento), el home de la conversación reescrito y verificado, la auth enlazada (decisión 6: el auth.json del home es un symlink al de la persona, si lo
//   tiene; nunca una copia), el git de los worktrees enlazados (G13) y las tools de la plataforma listadas con el token
//   del claim, que se queda en el daemon (G1). el home se conserva entre segmentos (el hilo se reanuda en él).
// - el puente de aprobaciones (manual) pregunta a la plataforma con askPermission, como la tool de permisos de claude:
//   un comando como Bash, un cambio de ficheros como Write o Edit; sin bloque de permisos en el claim, declina.
// - un hilo que no se puede reanudar (otro home, borrado) se reintenta una vez desde cero con el prompt de respaldo.
// - el veredicto de la sombra no lleva el prompt, el plan, rutas ni tokens; la sombra nunca lanza.
// - los homes y los tmp de las conversaciones cerradas los recoge el gc del daemon (home-gc.ts).
// - el catálogo de modelos (P12, backend-catalog.ts): model/list con la cuenta de la persona; se anuncia con el modelo y
//   el esfuerzo, y lo que pide el claim fuera de él corre con lo de la máquina.
// - recursos (t#893): la aws de la cuenta del run va en el env del proceso (aws-credentials.ts), solo en edición con red; los
//   servidores mcp de los recursos (navegador, lectura s3) los lanza el daemon y sus tools son dynamicTools
//   (local-mcp-tools.ts), abiertos en prepare y cerrados al acabar el segmento, antes de soltar los recursos.
// - las preguntas de codex (item/tool/requestUserInput) no se puentean: en 0.177.4 el modelo no recibe esa tool en un run
//   (default_mode_request_user_input, apagada) y ya tiene la de la plataforma.
// non-goals: hablar en vivo y volver atrás.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttemptFacts } from '../../audit.js';
import { resolveOnPath, binarySha256 } from '../../conformance/cli-binary.js';
import { hostOs } from '../../conformance/conformance-cache.js';
import { askPermission, PERMISSION_TIMING } from '../../permission-server.js';
import { ptraceScope } from '../../ptrace-scope.js';
import { osReadDenyPaths } from '../../secret-paths.js';
import type { StatusReport } from '../../status-report.js';
import { BACKEND_CAPABILITY, GRANT_TYPE, RUN_CLASS_ATTESTATIONS, RUN_CLASS, RUNNER_BACKEND, RUNNER_CAPABILITY, type BackendAttestationClaim, type ToolsetV1 } from '../../vendor/runner-protocol/index.js';
import { runnerVersion } from '../../version.js';
import type { AgentDriver, HostFacts, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec, ShadowInput, ShadowVerdict } from '../agent-driver.js';
import { LocalMcpTools } from '../../local-mcp-tools.js';
import { awsSegmentEnv, wantsAws } from '../aws-credentials.js';
import { spawnAgent } from '../spawn-agent.js';
import { backendTmpDir, makeBackendTmpDir } from '../home-gc.js';
import { codexAttestations, codexDriverReady, codexUsableRecord } from './codex-attest.js';
import { unwrapCommand } from './codex-feed.js';
import { codexGitAdmins, ensureCodexGitAdmin } from './codex-git.js';
import { codexCatalogHome, codexHomePath, sandboxDenyPaths, writeCodexHome } from './codex-home.js';
import { readCodexCatalog } from './codex-catalog.js';
import { readCodexSkills } from './codex-skills.js';
import { BackendCatalog } from '../backend-catalog.js';
import type { BackendSlashCommands, SlashRepo } from '../backend-slash.js';
import { BACKEND_OFF, BackendVerifier, needsMeasure, verifyOffReason, type VerifyLaunch } from '../backend-verifier.js';
import { CODEX_MODE, codexModeOf } from './codex-mode.js';
import { CODEX_COMMAND, CodexPlanRefused, planCodex, renderCodexPlan, type CodexDynamicTool, type CodexPlan, type CodexRunSpec } from './codex-render.js';
import { codexToolError, type CodexApprovalBridge, type CodexToolHandler } from './codex-rpc.js';
import { CodexReadTools } from './codex-read-tools.js';
import { CODEX_UNSUPPORTED, codexSchemaGuard, type CodexGuard } from './codex-schema-guard.js';
import { CODEX_TURN_STATUS, CodexSegment, type CodexSegmentResult } from './codex-session.js';
import { CodexPlatformTools, localToolHandler } from './codex-tools.js';
import { GATE_VERDICT } from './verify/codex-gate-verdict.js';
import { readVerifyCache, verifyHarnessId, verifyKey, type CodexVerifyRecord } from './verify/codex-verify.js';

/** los resultados de una sombra. */
export const CODEX_SHADOW_OUTCOME = {
  planned: 'planned',
  gap: 'gap',
  unsupported: 'unsupported',
} as const;
const INTERNAL = 'internal';
const TOKEN_IN_ENV = 'token_in_env';
const UNKNOWN_CLIENT_VERSION = '0.0.0';
/** el fichero de auth de codex (en su home y en el de la persona). */
export const CODEX_AUTH_FILE = 'auth.json';
const USER_CODEX_DIR = '.codex';
// lo que se anuncia en P8 (ver cabecera).
const CODEX_CAPABILITIES = [RUNNER_CAPABILITY.prompt, RUNNER_CAPABILITY.autonomy, RUNNER_CAPABILITY.autonomyBypass, RUNNER_CAPABILITY.multiRepo, RUNNER_CAPABILITY.extraRepoChanges, BACKEND_CAPABILITY.slashCommands] as const;
// los recursos que el driver sabe dar además de los repos (t#893).
const SERVED_GRANTS: readonly string[] = [GRANT_TYPE.aws, GRANT_TYPE.browser];
// las tool calls de un cambio de ficheros que crea uno nuevo.
const ADD_KIND = 'add';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** lo que se sabe del codex instalado: su clave (ruta real, tamaño, mtime), la guarda y el registro de verify. */
interface CodexBinaryState {
  key: string;
  guard: CodexGuard;
  record: CodexVerifyRecord | null;
}

/** lo que prepare deja para run. */
interface CodexPrepared extends PreparedSegment {
  plan: CodexPlan;
  // las tools de la plataforma que sirve el daemon (el reintento desde cero usa las mismas).
  tools: CodexPlatformTools | null;
  // las de leer de un run de lectura (P9).
  readTools: CodexReadTools | null;
  // las de los recursos del run (t#893).
  localTools: LocalMcpTools | null;
}

// la clave de un binario (ver cabecera); null sin codex en el PATH.
function binaryKey(): { bin: string; key: string } | null {
  const bin = resolveOnPath(CODEX_COMMAND, process.env);
  if (bin === null) return null;
  const real = fs.realpathSync(bin);
  const st = fs.statSync(real);
  return { bin: real, key: `${real}:${st.size}:${st.mtimeMs}` };
}

/** codex como driver (ver cabecera). `backends` lee `defaults.backends` de la config en cada llamada. */
export class CodexDriver implements AgentDriver {
  readonly id = RUNNER_BACKEND.codex;
  readonly command = CODEX_COMMAND;
  readonly unpriced = true;
  private state: CodexBinaryState | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly warned = new Set<string>();
  // los modelos de la cuenta de la persona (P12): se leen con el driver activo.
  private readonly catalog = new BackendCatalog(CODEX_COMMAND, () => readCodexCatalog(this.command, linkedCatalogHome(), runnerVersion() ?? UNKNOWN_CLIENT_VERSION));

  private autoVerify = false;
  private readonly verifier: BackendVerifier;

  constructor(
    private readonly backends: () => unknown = () => undefined,
    launch?: VerifyLaunch,
  ) {
    this.verifier = new BackendVerifier(this.id, launch);
  }

  /** la versión que dio la última guarda (null hasta la primera). */
  get version(): string | null {
    return this.state?.guard.version ?? null;
  }

  // el modo de la config (la del daemon, o la que trae la sombra).
  private mode(backends: unknown = this.backends()): string {
    const { mode, warning } = codexModeOf(backends);
    if (warning !== null) this.warnOnce(warning);
    return mode;
  }

  // sin modo no se busca el binario: un daemon sin codex no lo ejecuta nunca.
  async detect(): Promise<void> {
    if (this.mode() !== CODEX_MODE.off) await this.refresh();
    if (this.enabled()) void this.catalog.refresh();
  }

  start(): void {}

  // recalcula el estado del binario instalado (guarda y registro de verify).
  private refresh(): Promise<void> {
    if (this.refreshing !== null) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const found = binaryKey();
        if (found === null) {
          this.state = { key: '', guard: await codexSchemaGuard(null), record: null };
          return;
        }
        const guard = await codexSchemaGuard(found.bin);
        const record = guard.ok ? readVerifyCache(verifyKey(guard.version, await binarySha256(found.bin), hostOs(), verifyHarnessId())) : null;
        this.state = { key: found.key, guard, record };
      } catch (err) {
        console.error(`[runner] codex: no se pudo comprobar el binario: ${(err as Error).message}`);
        this.state = null;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  // el estado si sigue siendo el del binario instalado; si cambió, lo recalcula en segundo plano y no vale.
  private current(): CodexBinaryState | null {
    let key: string;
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

  // el registro que vale para este binario; null = ninguno (codex-attest.ts::codexUsableRecord).
  private usable(): CodexVerifyRecord | null {
    const s = this.current();
    return s !== null && s.guard.ok ? codexUsableRecord(s.record, s.guard.known) : null;
  }

  // mide el binario si el daemon lo pidió y le falta (uno con otro esquema no se mide: la guarda ya lo apaga).
  private measure(s: CodexBinaryState): void {
    if (!this.autoVerify || this.mode() !== CODEX_MODE.on || !s.guard.ok || !needsMeasure(s.record?.results ?? null)) return;
    void this.verifier
      .request(s.key, () => this.refresh())
      ?.then(() => console.log(`[runner] codex: ${this.offReason() ?? 'verificado, se ofrece'}`));
  }

  /** mide solo lo que falte por verificar mientras viva el daemon (backend-verifier.ts). */
  keepVerified(): void {
    this.autoVerify = true;
    this.current();
  }

  /** por qué no se ofrece estando encendido en la config; null = se ofrece, o está apagado o en sombra. */
  offReason(): string | null {
    if (this.mode() !== CODEX_MODE.on || this.enabled()) return null;
    const s = this.current();
    if (s === null) return BACKEND_OFF.checking;
    if (!s.guard.ok) return s.guard.reason;
    // una versión nueva con alguna puerta que ni pasó ni falló (SKIP): no basta para darla por buena.
    const conclusive = s.record === null || s.record.results.some((r) => r.verdict === GATE_VERDICT.fail || r.verdict === GATE_VERDICT.error);
    if (!s.guard.known && !conclusive && this.usable() === null) return `${CODEX_UNSUPPORTED.versionUnverified}:${s.guard.version}`;
    const attested = new Set(this.attestations().map((a) => a.id));
    return verifyOffReason(s.record?.results ?? null, this.verifier.verifying, RUN_CLASS_ATTESTATIONS[RUN_CLASS.attendedEdit].filter((a) => !attested.has(a)));
  }

  /** las atestaciones de este binario (codex-attest.ts). */
  attestations(_facts?: HostFacts): readonly BackendAttestationClaim[] {
    return codexAttestations(this.usable(), ptraceScope());
  }

  // corre runs: modo on, binario verificado (con las puertas del driver) y las atestaciones de toda clase (las base).
  enabled(): boolean {
    if (this.mode() !== CODEX_MODE.on || !codexDriverReady(this.usable())) return false;
    const attested = new Set(this.attestations().map((a) => a.id));
    return RUN_CLASS_ATTESTATIONS[RUN_CLASS.attendedEdit].every((a) => attested.has(a));
  }

  // con catálogo, también el modelo y el esfuerzo (P12).
  capabilities(facts: HostFacts): string[] {
    if (!this.enabled()) return [];
    const models = this.catalog.list();
    return [...CODEX_CAPABILITIES, ...(facts.hasAws ? [RUNNER_CAPABILITY.aws] : []), ...(facts.browser ? [RUNNER_CAPABILITY.browser] : []), ...(models.length > 0 ? [RUNNER_CAPABILITY.model] : []), ...(this.catalog.hasEfforts() ? [RUNNER_CAPABILITY.effort] : [])];
  }

  models(): readonly string[] {
    return this.enabled() ? this.catalog.list().map((m) => m.id) : [];
  }

  /** sus skills como slash commands (codex-skills.ts); null si no se ofrece. */
  async slashCommands(repos: readonly SlashRepo[]): Promise<BackendSlashCommands | null> {
    return this.enabled() ? readCodexSkills(this.command, linkedCatalogHome(), runnerVersion() ?? UNKNOWN_CLIENT_VERSION, repos) : null;
  }

  async prepare(spec: SegmentSpec): Promise<CodexPrepared> {
    const { claim, res } = spec;
    const toolset = spec.toolset;
    if (toolset === null) throw new CodexPlanRefused(['no_toolset']);
    const platformTools = toolset.platformTools.length > 0 ? await CodexPlatformTools.open([claim.mcp, ...(claim.extraMcp ?? [])], toolset.platformTools) : null;
    // el modelo y el esfuerzo del claim, con el catálogo: fuera de él, los de la máquina.
    const asked = this.catalog.resolve(claim.run.model, claim.run.effort);
    if (asked.dropped.length > 0) console.log(`[runner] codex run ${claim.run.id}: fuera del catálogo, los de la máquina (${asked.dropped.join(', ')})`);
    const localTools = await LocalMcpTools.open(spec.resourceMcp, res.env);
    const dispose = (): void => {
      void localTools?.close();
      if (toolset.fsWrite) fs.rmSync(backendTmpDir(spec.platform.id, claim.run.id), { recursive: true, force: true });
    };
    try {
      const tmpDir = toolset.fsWrite ? makeBackendTmpDir(spec.platform.id, claim.run.id) : null;
      const runSpec: CodexRunSpec = {
        ...this.specOf(spec.platform.id, claim.run.id, asked.model, asked.effort, res.cwd.dir, res.addDirs, toolset, platformTools?.tools ?? [], tmpDir, true),
        localTools: (localTools?.tools ?? []).map((t) => ({ type: 'function' as const, ...t })),
        serves: SERVED_GRANTS,
      };
      const plan = planCodex(runSpec, this.secretsOf(spec));
      writeCodexHome(plan.home.dir, plan.home.config);
      linkAuth(plan.home.dir);
      plan.gitAdmin.forEach(ensureCodexGitAdmin);
      // en lectura, las tools de leer del daemon, con las mismas rutas negadas que el perfil (P9).
      const readTools = toolset.fsWrite ? null : new CodexReadTools([res.cwd.dir, ...res.addDirs.map((a) => a.dir)], runSpec.denyPaths);
      return { plan, tools: platformTools, readTools, localTools, dispose };
    } catch (err) {
      dispose();
      throw err;
    }
  }

  // uno o dos intentos: un hilo que no se reanuda → uno nuevo con el prompt de respaldo.
  async run(spec: SegmentSpec, prepared: PreparedSegment, io: SegmentIo): Promise<SegmentOutcome> {
    const { claim } = spec;
    const resume = claim.run.sessionId;
    const own = prepared as CodexPrepared;
    const aws = wantsAws(spec.toolset) ? await awsSegmentEnv(spec.res.env) : null;
    if (aws !== null) io.note(aws.note);
    const env = { ...spec.res.env, ...aws?.env };
    let attempt = await this.attempt(spec, own, io, env, claim.prompt, resume);
    let resumed: boolean | undefined = resume ? true : undefined;
    if (resume && attempt.result.resumeFailed && claim.fallbackPrompt) {
      console.log(`${io.log} run ${claim.run.id}: el hilo ${resume} no se pudo reanudar`);
      io.note('el hilo anterior de codex no se pudo reanudar en este runner: reintento desde cero');
      attempt = await this.attempt(spec, own, io, env, claim.fallbackPrompt, null);
      resumed = false;
    }
    await own.localTools?.close();
    const { result } = attempt;
    return {
      report: codexReport(attempt, resumed),
      facts: { killedBy: attempt.killedBy, exitCode: attempt.exitCode, isError: result.turnStatus !== CODEX_TURN_STATUS.completed, subtype: result.turnStatus } satisfies AttemptFacts,
      toolsByName: result.toolsByName,
      commands: () => null,
    };
  }

  // un intento: codex app-server en su grupo, con su sesión json-rpc.
  private async attempt(spec: SegmentSpec, prepared: CodexPrepared, io: SegmentIo, env: NodeJS.ProcessEnv, prompt: string, resumeThreadId: string | null): Promise<CodexAttempt> {
    const { claim, res } = spec;
    const { plan } = prepared;
    const session = new CodexSegment({
      plan,
      prompt,
      resumeThreadId,
      bridge: this.bridgeOf(spec),
      tools: toolsHandler(prepared),
      ctx: io.ctx,
      feed: io.feed,
      log: `${io.log} run ${claim.run.id}:`,
    });
    const exit = await spawnAgent(
      { command: this.command, args: plan.argv, cwd: res.cwd.dir, env: { ...env, ...plan.env.set }, stdin: true, timeoutMs: claim.timeoutMs },
      spec.lease,
      { log: io.log, runId: claim.run.id, verboseLog: io.verboseLog, workdir: res.note, progress: (n, extra) => io.progress(n, extra), toolCallsAt: () => io.turnBase().toolCalls },
      (stdin) => session.open(stdin),
    );
    return { ...exit, result: session.result };
  }

  // las aprobaciones (autonomía manual) a la plataforma, como la tool de permisos de claude (ver cabecera).
  private bridgeOf(spec: SegmentSpec): CodexApprovalBridge {
    const p = spec.claim.permissions;
    const segment = spec.claim.run.segment;
    if (!p || segment === null) return async () => false;
    const cfg = { url: p.url, token: spec.claim.mcp.token, segment, ttlMs: p.ttlMs, waitMs: p.waitMs };
    const killed = new AbortController();
    void spec.lease.killed.then(() => killed.abort());
    return async (a) => {
      const call =
        a.kind === 'command'
          ? { tool_name: 'Bash', input: { command: unwrapCommand(a.command ?? ''), cwd: a.cwd }, tool_use_id: a.itemId }
          : { tool_name: a.changes?.every((c) => c.kind === ADD_KIND) ? 'Write' : 'Edit', input: { file_path: a.paths?.[0] ?? '', paths: a.paths ?? [] }, tool_use_id: a.itemId };
      const answer = await askPermission(call, cfg, PERMISSION_TIMING, killed.signal);
      return answer.behavior === 'allow';
    };
  }

  // los tokens que nunca pueden aparecer en el plan.
  private secretsOf(spec: SegmentSpec): string[] {
    return [spec.claim.mcp, ...(spec.claim.extraMcp ?? [])].map((m) => m.token).filter((t) => t.length > 0);
  }

  private specOf(
    platform: string,
    runId: string,
    model: string | null,
    effort: string | null,
    cwd: string,
    addDirs: readonly { dir: string; readOnly: boolean }[],
    toolset: ToolsetV1 | null,
    dynamicTools: readonly CodexDynamicTool[] | null,
    tmpDir: string | null,
    readTools: boolean,
  ): CodexRunSpec {
    return {
      toolset,
      model,
      effort,
      cwd,
      addDirs: addDirs.map((a) => ({ dir: a.dir, readOnly: a.readOnly })),
      home: codexHomePath(platform, runId),
      denyPaths: sandboxDenyPaths(osReadDenyPaths({ platform, runId })),
      gitAdmin: codexGitAdmins([cwd, ...addDirs.filter((a) => !a.readOnly).map((a) => a.dir)]),
      dynamicTools,
      tmpDir,
      readTools,
      clientVersion: runnerVersion() ?? UNKNOWN_CLIENT_VERSION,
    };
  }

  async shadow(input: ShadowInput): Promise<ShadowVerdict | null> {
    if (this.mode(input.backends) !== CODEX_MODE.shadow) return null;
    try {
      if (this.current() === null) await this.refresh();
      const guard = this.state?.guard ?? (await codexSchemaGuard(null));
      if (!guard.ok) return this.verdict(guard.version, `${CODEX_SHADOW_OUTCOME.unsupported}:${guard.reason}`, null, []);
      const { run } = input.claim;
      // en sombra nadie sirve las tools de la plataforma (no hay sesión que las pida).
      const spec = this.specOf(input.platform, run.id, run.model, run.effort, input.cwd, input.addDirs, input.toolset, null, null, false);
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
      return this.verdict(this.version, `${CODEX_SHADOW_OUTCOME.unsupported}:${INTERNAL}`, null, []);
    }
  }

  private verdict(version: string | null, outcome: string, planSha256: string | null, dropped: string[]): ShadowVerdict {
    return { backend: this.id, version, outcome, planSha256, dropped };
  }

  private warnOnce(text: string): void {
    if (this.warned.has(text)) return;
    this.warned.add(text);
    console.warn(`[runner] ${text}`);
  }
}

// item/tool/call: las de leer al daemon, las de un recurso a su servidor y las demás a la plataforma.
function toolsHandler(prepared: CodexPrepared): CodexToolHandler | undefined {
  const { tools, readTools, localTools } = prepared;
  if (tools === null && readTools === null && localTools === null) return undefined;
  const local = localTools !== null ? localToolHandler(localTools) : null;
  return async (call) => (readTools !== null && CodexReadTools.has(call.tool) ? readTools.call(call) : local !== null && localTools!.has(call.tool) ? local(call) : tools !== null ? tools.handler(call) : codexToolError(`tool desconocida: ${call.tool}`));
}

/** un intento de codex: cómo salió el proceso y lo que dejó la sesión. */
interface CodexAttempt {
  exitCode: number | null;
  killedBy: 'cancel' | 'timeout' | 'shutdown' | null;
  stderrTail: string;
  result: CodexSegmentResult;
}

// el auth.json del home como symlink al de la persona (decisión 6), si lo tiene; nunca una copia.
function linkAuth(home: string): void {
  const userHome = process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME) ? process.env.CODEX_HOME : path.join(os.homedir(), USER_CODEX_DIR);
  const target = path.join(userHome, CODEX_AUTH_FILE);
  const link = path.join(home, CODEX_AUTH_FILE);
  if (path.resolve(userHome) === path.resolve(home) || !fs.existsSync(target)) return;
  const current = fs.lstatSync(link, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && fs.readlinkSync(link) === target) return;
  if (current !== undefined) fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

// el home del catálogo con la auth de la persona enlazada, como el de un run.
function linkedCatalogHome(): string {
  const home = codexCatalogHome();
  linkAuth(home);
  return home;
}

/** el body de /status de un intento de codex (ver cabecera): sin coste (desconocido, nunca 0). */
export function codexReport(a: CodexAttempt, resumed: boolean | undefined): StatusReport {
  const r = a.result;
  const base: StatusReport = {
    status: 'failed',
    toolCalls: r.toolCalls,
    ...(r.threadId ? { sessionId: r.threadId } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(resumed !== undefined ? { resumed } : {}),
    ...(r.context ? { context: r.context } : {}),
    ...(r.tokens ? { tokens: r.tokens } : {}),
    ...(r.checkpoint ? { checkpoint: r.checkpoint } : {}),
    ...(a.stderrTail ? { stderrTail: a.stderrTail } : {}),
  };
  if (a.killedBy === 'cancel') return { ...base, status: 'canceled', error: 'cancelado desde el server' };
  if (a.killedBy === 'timeout') return { ...base, error: 'timeout: el run superó el tiempo máximo' };
  if (a.killedBy === 'shutdown') return { ...base, error: 'el daemon se detuvo durante el run' };
  if (r.turnStatus === CODEX_TURN_STATUS.completed) return { ...base, status: 'done', ...(r.text ? { result: r.text } : {}) };
  const why = r.error ?? (r.turnStatus === CODEX_TURN_STATUS.failed ? `codex terminó el turno con error${r.turnError ? `: ${r.turnError}` : ''}` : r.turnStatus === CODEX_TURN_STATUS.interrupted ? 'codex interrumpió el turno' : `codex terminó sin cerrar el turno (exit code ${a.exitCode})`);
  return { ...base, error: why };
}
