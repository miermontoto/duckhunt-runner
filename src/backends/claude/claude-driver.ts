// claude code detrás del seam (t#440 P1): el driver #0, envuelto EN SU SITIO. todo lo que era de claude en executeRun
// pasa aquí en el mismo orden y con los mismos ficheros: el mcp-config con el token per-run y la tool de permisos
// (run-mcp-config.ts), las tools de los recursos en sus listas, los deny que se espejan de los settings
// (user-permissions.ts), la guarda de la shell de lectura (read-shell-guard.ts), el argv (claude-args.ts), el reintento
// desde cero de una reanudación fallida, la lectura del stream-json (claude.ts), el stdin vivo (live-session.ts), el
// informe (status-report.ts) y el catálogo slash del init (slash-commands.ts).
// decisiones:
// - lo que se calcula al arrancar (las reglas de secret_paths, que el run-config de cada plataforma quepa en una regla
//   de permisos) es de este driver: son reglas de permisos de claude.
// - el deny de lo privado de las demás plataformas se renderiza aquí, por intento, desde las plataformas que le pasa
//   el daemon (las rutas son neutrales; la forma `Read(//…)`, de claude).
// - `info` y `secretDeny` son públicos y mutables: las pruebas los fijan sin detectar (test/daemon-harness.ts).
// t#652: el canal del token per-run (claude-token-channel.ts) se elige por segmento desde `defaults.claudeTokenChannel`.
// con hardened, el mcp-config no lleva token ni tool de permisos, todo intento lleva stdin en stream-json con el prompt
// como primer mensaje y el canal de control (control-channel.ts) atiende el mcp de la plataforma (platform-mcp-proxy.ts) y
// los permisos (askPermission, en este proceso). sin proceso vivo, stdin se cierra con el `result`: el turno único de -p.
// las claves de otros vendors (vendor-keys.ts, `defaults.scrubVendorKeys`) se quitan del env de claude, no del de los
// recursos ni del de git.

import fs from 'node:fs';
import { announcedCapabilities } from '../../announced-capabilities.js';
import type { AttemptFacts } from '../../audit.js';
import { PROMPT_PROFILE, RUN_KIND, type ClaimResponse } from '../../claim.js';
import { buildClaudeArgs, claudeRunEnv } from '../../claude-args.js';
import { CLAUDE_TOKEN_CHANNEL, resolveTokenChannel, type ClaudeTokenChannel } from '../../claude-token-channel.js';
import { ControlChannel, type ControlHandlers } from '../../control-channel.js';
import { askPermission, PERMISSION_TIMING } from '../../permission-server.js';
import { PlatformMcpProxy } from '../../platform-mcp-proxy.js';
import { scrubVendorKeys, vendorKeyScrubOf } from '../../vendor-keys.js';
import { consumeStreamLine, detectClaude, detectClaudeAuth, newStreamState, reportedModel, streamContext, supportsPermissionPromptTool, supportsReadGit, supportsRewind, type ClaudeInfo, type StreamLine, type StreamState } from '../../claude.js';
import { endTurnHooks } from '../../end-turn.js';
import { readGitHooks } from '../../read-git.js';
import { feedEventsFromStream } from '../../feed.js';
import { LiveSession, userMessageLine, type LiveTurnHooks } from '../../live-session.js';
import { allRunConfigDirs, attachmentsPath, backendsRoot } from '../../paths.js';
import { hasReadShell, mergeShellVerdicts, readShellGuard, readShellLog, readShellNote } from '../../read-shell-guard.js';
import type { RunMcp } from '../../resources/lifecycle.js';
import type { RunCwd } from '../../resources/types.js';
import { permissionMcpServers, readDenyRule, readOnlyDirDeny, runConfigDeny, writeRunMcpConfig, writeRunSettings } from '../../run-mcp-config.js';
import { attachmentsDeny, browserVaultDeny, otherPlatformsDeny, otherScratchDeny, secretPathsDeny } from '../../secret-paths.js';
import { maskSecrets } from '../../secret-mask.js';
import { claudeConfigDir, resolveSlashCommands } from '../../slash-commands.js';
import { reportFor, type Attempt } from '../../status-report.js';
import { mirroredDeny, READ_MIRRORED_TOOLS, READ_TOOL, scopedReadDeny, settingsFilesFor, WRITE_TOOLS } from '../../user-permissions.js';
import { V0_BACKEND, type V0BackendInfo } from '../../vendor/runner-protocol/index.js';
import type { AgentDriver, AgentStdin, HostFacts, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec, TurnBase, TurnEnded } from '../agent-driver.js';
import { spawnAgent, type ProcessSession } from '../spawn-agent.js';

const CLAUDE_COMMAND = 'claude';
// cada cuánto se vuelve a mirar la cuenta del cli (un login nuevo o una api key cambian lo que se anuncia).
const BACKEND_INFO_TTL_MS = 10 * 60_000;
// el tope del texto final de un turno (el mismo que el del status en el server).
const TURN_RESULT_MAX_CHARS = 20_000;

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * lo que un `result` cuenta de su turno (t#636, fase 3): el total de la sesión, sus vueltas, las tool calls desde
 * `at.toolCalls` y el contexto con las compactaciones desde `at.compactions` (t#682). `stream` ya consumió el `result`.
 */
export function turnEndedOf(ev: StreamLine, stream: StreamState, at: TurnBase): TurnEnded {
  const cost = finite(ev.total_cost_usd);
  const turns = finite(ev.num_turns);
  const model = reportedModel(stream.initModel, ev.modelUsage);
  const context = streamContext(stream, model, at.compactions);
  return {
    totals: { toolCalls: stream.toolCalls, compactions: stream.compactions },
    report: {
      ...(cost !== undefined ? { costUsd: cost } : {}),
      ...(turns !== undefined ? { numTurns: turns } : {}),
      toolCalls: Math.max(0, stream.toolCalls - at.toolCalls),
      ...(stream.sessionId ? { sessionId: stream.sessionId } : {}),
      ...(model ? { model } : {}),
      // enmascarado como el status (clampReport): el texto de un turno también sale de la máquina.
      ...(typeof ev.result === 'string' ? { result: maskSecrets(ev.result).slice(0, TURN_RESULT_MAX_CHARS) } : {}),
      ...(stream.lastAssistantUuid ? { lastMessageUuid: stream.lastAssistantUuid } : {}),
      ...(context ? { context } : {}),
      ...(stream.usageLimits ? { limits: stream.usageLimits } : {}),
    },
  };
}

// lo que la auditoría sabe del intento que cerró un segmento: cómo acabó, nunca su salida.
const attemptFacts = (a: Attempt): AttemptFacts => ({ killedBy: a.killedBy, exitCode: a.exitCode, isError: a.stream.result?.isError ?? false, subtype: a.stream.result?.subtype ?? null });

// las tools de los recursos del run (mcp__res_<tipo>_<clave>__*, t#495 M7) en las listas con que se lanza: al allow
// las suyas, al deny las que se le niegan. sin recursos mcp, el claim tal cual (el argv de siempre).
const withResourceTools = (claim: ClaimResponse, mcp: RunMcp): ClaimResponse =>
  mcp.allowed.length === 0 && mcp.deny.length === 0
    ? claim
    : { ...claim, tools: { allowed: [...claim.tools.allowed, ...mcp.allowed], disallowed: [...claim.tools.disallowed, ...mcp.deny] } };

/** los settings del segmento (--settings): el hook que cierra el turno (t#690) y el de ramas en lectura (t#738), este solo en
 *  el worktree de la conversación, con la shell de lectura y un cli que lo cumple. null = ninguno. */
export function segmentSettings(claim: ClaimResponse, cwd: RunCwd, version: string | null): object | null {
  const endTurn = claim.endTurn ? endTurnHooks(claim.endTurn.tools) : {};
  const readGit = claim.readGit && cwd.conversationWorktree && hasReadShell(claim.tools) && supportsReadGit(version) ? readGitHooks(cwd.dir) : {};
  const hooks = { ...endTurn, ...readGit };
  return Object.keys(hooks).length > 0 ? { hooks } : null;
}

// el mcp-config del segmento (0600 en el run-config 0700 de su plataforma) y, con `endTurn` (t#690), sus settings con el
// hook que cierra el turno: se borran al cerrarlo.
interface ClaudePrepared extends PreparedSegment {
  readonly mcpFile: string;
  readonly settingsFile: string | null;
  // el canal del token del segmento (t#652): el mcp-config se escribió para él.
  readonly channel: ClaudeTokenChannel;
}

// un proceso vivo (t#636): el prompt por stdin, cuánto espera el buzón y si parte turnos en el mismo proceso.
interface LiveLaunch {
  prompt: string;
  waitMs: number;
  turns: boolean;
}

// lo que necesita un intento además del argv: su env, el prompt (por stdin con el canal endurecido), el proceso vivo y el
// canal de control (null = legacy).
interface Launch {
  env: NodeJS.ProcessEnv;
  prompt: string;
  live: LiveLaunch | null;
  control: ControlHandlers | null;
}

/** claude code (`claude -p` con stream-json) como driver del daemon. */
export class ClaudeDriver implements AgentDriver {
  readonly id = V0_BACKEND.claudeCode;
  readonly command = CLAUDE_COMMAND;
  readonly hostShell = true;
  info: ClaudeInfo = { version: null, supported: new Set() };
  // las reglas de secret_paths de esta máquina (0.11.0), calculadas al arrancar.
  secretDeny: string[] = [];
  // avisos de la config ya dichos (uno por motivo, no uno por segmento).
  private readonly warned = new Set<string>();
  // la última consulta de la cuenta del cli (backendInfo): una a la vez y como mucho una por BACKEND_INFO_TTL_MS.
  private auth: { at: number; info: Promise<V0BackendInfo | null> } | null = null;

  get version(): string | null {
    return this.info.version;
  }

  async detect(): Promise<void> {
    this.info = await detectClaude();
  }

  // solo la pide una plataforma cuyo discovery lista backend_info (platforms/v0.ts).
  backendInfo(): Promise<V0BackendInfo | null> {
    if (this.auth === null || Date.now() - this.auth.at > BACKEND_INFO_TTL_MS) this.auth = { at: Date.now(), info: detectClaudeAuth() };
    return this.auth.info;
  }

  start(): void {
    if (!this.info.version) {
      throw new Error('no se encuentra `claude` en el PATH: instala claude code y haz login antes de arrancar el daemon');
    }
    // lanza si la ruta no cabe en una regla de permisos: sin ese deny el daemon no arranca. cubre el run-config de cada
    // plataforma con estado en disco; cada segmento lo recalcula (platformDeny).
    allRunConfigDirs().forEach(runConfigDeny);
    const secrets = secretPathsDeny(process.env);
    this.secretDeny = secrets.rules;
    secrets.skipped.forEach((p) => console.warn(`[runner] secret_paths: ${p} no cabe en una regla de permisos de claude: queda solo la lista genérica del server`));
  }

  // prompt solo si el cli puede cumplir su perfil (permission mode explícito, sin mcp del repo, deny list y settings solo
  // del usuario en lectura), model solo con --model y effort solo con --effort.
  capabilities(facts: HostFacts): string[] {
    return announcedCapabilities({ ...facts, supported: this.info.supported, claudeVersion: this.info.version });
  }

  prepare(spec: SegmentSpec): ClaudePrepared {
    const { claim, resourceMcp } = spec;
    const channel = this.channelOf(spec);
    // la tool de permisos (t#527) junto a los de los recursos: res_<tipo>_<clave> nunca choca con su nombre. con el canal
    // endurecido no hay tool: los permisos van por el canal de control.
    const permissionTool = channel === CLAUDE_TOKEN_CHANNEL.legacy ? permissionMcpServers(claim) : {};
    const mcpFile = writeRunMcpConfig(claim.run.id, claim.mcp, spec.platform.id, claim.extraMcp, { ...permissionTool, ...resourceMcp.servers }, channel);
    // t#690 y t#738: solo con un cli que carga settings por flag (sin él tampoco se anuncian end_turn ni read_git).
    const settings = this.info.supported.has('--settings') ? segmentSettings(claim, spec.res.cwd, this.info.version) : null;
    const settingsFile = settings !== null ? writeRunSettings(claim.run.id, spec.platform.id, settings) : null;
    return { mcpFile, settingsFile, channel, dispose: () => [mcpFile, settingsFile].forEach((f) => f !== null && fs.rmSync(f, { force: true })) };
  }

  // el canal del token del segmento (t#652): el de la config si este cli lo cumple.
  private channelOf(spec: SegmentSpec): ClaudeTokenChannel {
    const choice = resolveTokenChannel(spec.defaults().claudeTokenChannel, this.info.version, this.info.supported);
    if (choice.warning !== null) this.warnOnce(choice.warning);
    return choice.channel;
  }

  private warnOnce(text: string): void {
    if (this.warned.has(text)) return;
    this.warned.add(text);
    console.warn(`[runner] ${text}`);
  }

  // uno o dos intentos: reanudación fallida antes de que el asistente hablara (sesión inexistente en esta máquina,
  // borrada, de otro daemon) → un solo reintento desde cero con el prompt de respaldo.
  async run(spec: SegmentSpec, prepared: PreparedSegment, io: SegmentIo): Promise<SegmentOutcome> {
    const { res } = spec;
    const claim = withResourceTools(spec.claim, spec.resourceMcp);
    const { run } = claim;
    const { mcpFile, settingsFile, channel } = prepared as ClaudePrepared;
    // settings leídos por run (pueden cambiar con el daemon vivo): lectura solo carga los de usuario y espeja su shell y
    // su escritura; un run de reglas carga todos y espeja su escritura; edición, nada.
    const readPrompt = run.kind === RUN_KIND.prompt && run.profile === PROMPT_PROFILE.read;
    const deny = readPrompt
      ? mirroredDeny(settingsFilesFor(res.cwd.dir, true), READ_MIRRORED_TOOLS)
      : run.kind !== RUN_KIND.prompt
        ? mirroredDeny(settingsFilesFor(res.cwd.dir, false), WRITE_TOOLS)
        : [];
    // la lectura acotada (R1b, claim.ts::scopedRead): solo con el cwd en la carpeta de adjuntos del run y sin otro
    // directorio, y si los settings de usuario se dejan espejar (user-permissions.ts); si no, Read sigue negada.
    const scoped =
      claim.scopedRead && readPrompt && res.cwd.dir === attachmentsPath(spec.platform.id, run.id) && res.addDirs.length === 0
        ? scopedReadDeny(settingsFilesFor(res.cwd.dir, true))
        : null;
    if (claim.scopedRead && scoped === null) io.note('los adjuntos no se leen de su carpeta en este segmento (los settings de usuario amplían Read sin forma de acotarlo): solo por la plataforma');
    const launchedClaim = scoped === null ? claim : { ...claim, tools: { ...claim.tools, disallowed: claim.tools.disallowed.filter((t) => t !== READ_TOOL) } };
    // shell de lectura solo en un checkout del que una lectura recursiva no pueda salir (el scratch no es un checkout:
    // no se revisa). una vez por segmento: el reintento desde cero usa el mismo cwd. con repos adicionales (t#597) se
    // revisa también cada uno: una lectura recursiva tampoco puede salir de ellos.
    const guarded = [res.cwd.checkout ? res.cwd.dir : null, ...res.addDirs.filter((a) => a.checkout).map((a) => a.dir)];
    const shell = mergeShellVerdicts(await Promise.all(guarded.map((dir) => readShellGuard(dir, claim.tools, deny, res.env))));
    if (shell.dropShell) {
      console.warn(`${io.log} run ${run.id}: shell de lectura fuera en este segmento: ${readShellLog(shell)}`);
      io.note(readShellNote(shell)!);
    }
    const readOnlyDeny = res.addDirs.filter((a) => a.readOnly).flatMap((a) => readOnlyDirDeny(a.dir));
    const supported = this.info.supported;
    // el buzón del proceso vivo (t#636, fase 2): solo si el claim lo trae y el cli tiene stdin en stream-json. los límites
    // de turno dentro del proceso (fase 3): con `live.turns` y un cli que acusa los mensajes de stdin.
    const live = claim.live && supported.has('--input-format') ? claim.live : null;
    const liveTurns = claim.live?.turns === true && supported.has('--input-format') && supported.has('--replay-user-messages');
    const args = (prompt: string, resumeSessionId: string | null): string[] => {
      const defaults = spec.defaults();
      return buildClaudeArgs({
        claim: launchedClaim,
        prompt,
        mcpConfigFile: mcpFile,
        settingsFile,
        supported,
        resumeSessionId,
        // el que pide duckhunt para esta conversación; si no pide ninguno, el default de la máquina.
        model: run.model ?? defaults.model,
        // el que pide duckhunt para este segmento (r#563); sin él, el de la máquina (sus settings o el default del cli).
        effort: run.effort,
        configBudgetUsd: defaults.maxBudgetUsd,
        skipPermissions: res.cwd.skipPermissions,
        payingWithApiKey: !!process.env.ANTHROPIC_API_KEY,
        mirroredDeny: scoped === null ? deny : [...deny, ...scoped],
        runConfigDeny: this.platformDeny(spec.platform, run.id),
        secretPathsDeny: this.secretDeny,
        withoutShell: shell.dropShell,
        permissionPromptTool: supportsPermissionPromptTool(this.info.version),
        // volver atrás (t#564): solo con --resume; el reintento desde cero (resumeSessionId null) no lo lleva.
        resumeAt: run.resumeAt,
        rewind: supportsRewind(this.info.version),
        // los repos adicionales (t#597) y el deny de los de solo lectura.
        addDirs: res.addDirs.map((a) => a.dir),
        readOnlyDirsDeny: readOnlyDeny,
        liveInput: live !== null,
        liveTurns: live !== null && liveTurns,
        tokenChannel: channel,
      });
    };
    // reanudar o no lo decide el server: manda sessionId solo cuando hay sesión que retomar.
    const resume = run.sessionId;
    const env = this.runEnv(spec, claim, channel, readPrompt, io.log);
    const control = channel === CLAUDE_TOKEN_CHANNEL.hardened ? this.controlHandlers(claim) : null;
    const launchOf = (prompt: string): Launch => ({ env, prompt, live: live ? { prompt, waitMs: live.waitMs, turns: liveTurns } : null, control });
    let attempt = await this.attempt(spec, claim, io, args(claim.prompt, resume), launchOf(claim.prompt));
    let resumed: boolean | undefined = resume ? true : undefined;
    if (resume && attempt.killedBy === null && attempt.exitCode !== 0 && !attempt.stream.sawAssistant && claim.fallbackPrompt) {
      console.log(`${io.log} run ${run.id}: la sesión ${resume} no se pudo reanudar`);
      io.note('la sesión anterior no se pudo reanudar en este runner: reintento desde cero');
      attempt = await this.attempt(spec, claim, io, args(claim.fallbackPrompt, null), launchOf(claim.fallbackPrompt));
      resumed = false;
    }
    const last = attempt;
    return {
      report: reportFor(last, resumed),
      facts: attemptFacts(last),
      toolsByName: last.stream.toolsByName,
      commands: (projectCwd) => {
        const init = last.stream.initCatalog;
        return init ? resolveSlashCommands(init, { configDir: claudeConfigDir(), projectCwd }) : null;
      },
    };
  }

  // el run-config de todas las plataformas, el scratch y lo privado de las demás, el vault de las sesiones de
  // navegador (t#495, M7) y los adjuntos de las demás conversaciones (t#680) a todo kit, no solo a los de lectura: una
  // edición tampoco lo lee. con una sola plataforma y sin adjuntos ajenos, lo de las demás es vacío: el deny de siempre.
  /** el deny de todo kit de un segmento de `platform` (por intento: una plataforma añadida en caliente queda cubierta).
   *  `runId` = la conversación del segmento: sus adjuntos son los únicos que no se niegan. */
  platformDeny(platform: SegmentSpec['platform'], runId: string | null): string[] {
    const configured = platform.configured();
    // los homes de agente por conversación (t#440, <runnerHome>/backends/): aún no existen; se niegan desde ya para que
    // un run de lectura no lea la auth/sesión de los futuros backends. dir, puede no existir (readDenyRule no toca fs).
    // constante de la máquina (como el run-config), va DELANTE: lo que crece al añadir una plataforma se añade detrás.
    const backendsDeny = [readDenyRule(backendsRoot(), true)].filter((r): r is string => r !== null);
    return [
      ...backendsDeny,
      ...allRunConfigDirs().flatMap(runConfigDeny),
      ...otherScratchDeny(platform.id, configured),
      ...otherPlatformsDeny(platform.id, configured),
      ...browserVaultDeny(),
      // lo último: crece con cada conversación con adjuntos.
      ...attachmentsDeny(platform.id, runId, configured),
    ];
  }

  // un intento: claude en su grupo de procesos, con su stream-json → contadores + feed y, con `live` (t#636, fase 2), el
  // prompt por stdin, que sigue abierto mientras haga falta (live-session.ts), y el buzón del run mientras vive.
  private async attempt(spec: SegmentSpec, claim: ClaimResponse, io: SegmentIo, args: string[], launch: Launch): Promise<Attempt> {
    const { res } = spec;
    const stream = newStreamState();
    const exit = await spawnAgent(
      { command: this.command, args, cwd: res.cwd.dir, env: launch.env, stdin: launch.live !== null || launch.control !== null, timeoutMs: claim.timeoutMs },
      spec.lease,
      { log: io.log, runId: claim.run.id, verboseLog: io.verboseLog, workdir: res.note, progress: (n, extra) => io.progress(n, extra), toolCallsAt: () => io.turnBase().toolCalls },
      (stdin) => this.session(stream, stdin, launch, io, claim.run.id),
    );
    return { ...exit, stream };
  }

  // el env de claude en un segmento: el de sus recursos sin las claves de otros vendors que diga la config (t#652 b) y lo
  // que el run añade (claudeRunEnv). en sombra solo se dice qué se quitaría.
  private runEnv(spec: SegmentSpec, claim: ClaimResponse, channel: ClaudeTokenChannel, readRun: boolean, log: string): NodeJS.ProcessEnv {
    const { mode, warning } = vendorKeyScrubOf(spec.defaults().scrubVendorKeys);
    if (warning !== null) this.warnOnce(warning);
    const scrub = scrubVendorKeys(spec.res.env, mode, readRun);
    if (scrub.shadow.length > 0) console.log(`${log} run ${claim.run.id}: scrubVendorKeys en sombra: quitaría ${scrub.shadow.join(', ')}`);
    if (scrub.dropped.length > 0) console.log(`${log} run ${claim.run.id}: sin ${scrub.dropped.join(', ')} (scrubVendorKeys)`);
    return { ...scrub.env, ...claudeRunEnv(spec.res.env, claim, channel) };
  }

  // lo que atiende el canal de control de un segmento endurecido (t#652): el mcp de cada servidor de la plataforma por su
  // relé y, si el run pregunta, los permisos contra la plataforma, ambos con el token del claim que no sale de aquí.
  private controlHandlers(claim: ClaimResponse): ControlHandlers {
    const p = claim.permissions;
    const segment = claim.run.segment;
    return {
      permission:
        p && segment !== null
          ? (call, signal) => askPermission(call, { url: p.url, token: claim.mcp.token, segment, ttlMs: p.ttlMs, waitMs: p.waitMs }, PERMISSION_TIMING, signal)
          : null,
      mcp: new Map([claim.mcp, ...(claim.extraMcp ?? [])].map((m) => [m.serverName, new PlatformMcpProxy(m)])),
    };
  }

  // lo que se hace con el proceso mientras vive: su stdout al stream (y al feed) y, vivo, su stdin y el buzón. con el canal
  // endurecido (t#652), además el canal de control; sin proceso vivo, el prompt va por stdin y se cierra con el `result`.
  private session(stream: StreamState, stdin: AgentStdin, launch: Launch, io: SegmentIo, runId: string): ProcessSession {
    const { live } = launch;
    const session = live && stdin ? new LiveSession(stdin, undefined, live.turns ? this.turnHooks(stream, io) : null) : null;
    // lo que escribe el canal de control: nada tras cerrar stdin (el proceso acaba o ya acabó).
    const control = launch.control && stdin ? new ControlChannel((line) => stdin.writable && stdin.write(line), launch.control, `${io.log} run ${runId}:`) : null;
    const oneTurn = control !== null && session === null ? stdin : null;
    const inboxAbort = new AbortController();
    if (session && live) {
      session.start(live.prompt);
      io.serveInbox(session, live.waitMs, inboxAbort.signal);
    }
    if (oneTurn) {
      oneTurn.on('error', (err: Error) => {
        // EPIPE: el proceso ya cerró su stdin; lo que quedaba por escribir ya no tiene a quién.
        console.warn(`${io.log} run ${runId}: stdin de claude cerrado (${err.message})`);
      });
      oneTurn.write(userMessageLine(launch.prompt));
    }
    return {
      line: (line) => {
        const ev = consumeStreamLine(stream, line);
        if (ev === null || control?.observe(ev as Record<string, unknown>)) return;
        if (session) session.observe(ev);
        // el turno único de -p: con su `result` ya no queda nada que decirle.
        if (oneTurn && ev.type === 'result' && oneTurn.writable) oneTurn.end();
        if (io.feed) feedEventsFromStream(ev, io.ctx).forEach((e) => io.feed!.push(e));
      },
      toolCalls: () => stream.toolCalls,
      // el del bucle principal (el modelo del init): su ventana, la que dijo el `result` de un turno anterior (t#682).
      context: () => streamContext(stream, stream.initModel, io.turnBase().compactions),
      limits: () => stream.usageLimits ?? undefined,
      closed: () => {
        inboxAbort.abort();
        session?.end();
        control?.close();
      },
    };
  }

  // los límites de turno de live-session.ts traducidos a los del daemon: el `result` que cierra un turno, a TurnEnded.
  private turnHooks(stream: StreamState, io: SegmentIo): LiveTurnHooks {
    return {
      onTurnEnd: (ev) => io.turns.onTurnEnd(turnEndedOf(ev, stream, io.turnBase())),
      onTurnStart: (delivered) => io.turns.onTurnStart(delivered),
      onDelivered: (ids) => io.turns.onDelivered(ids),
    };
  }
}
