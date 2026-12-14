// una sesión del codex REAL para una puerta de `backends verify codex` (t#440 P7b): el plan de P7a (codex-render.ts) se
// ejecuta como lo hará el driver —CODEX_HOME escrito y verificado por codex-home.ts, `codex app-server` en su propio
// grupo de procesos con el env del run, y la sesión json-rpc de codex-rpc.ts con su tabla fija de respuestas— con una
// sola sustitución: el modelo es el proveedor guionizado de P6 (Responses api en 127.0.0.1), elegido con `-c` en el argv
// para que el config.toml del home sea byte a byte el del plan. sin cuenta ni tokens de verdad.
// decisiones:
// - lo que una puerta cambia del plan es explícito y va en el spec: líneas de config, dynamicTools, env extra o un config
//   entero (los controles). initialize, thread/start y turn/start son los del plan tal cual (su perfil de permisos por
//   nombre, t#440 P7c); sus rutas a `none` salen de la misma fuente que en el driver (osReadDenyPaths), resuelta contra
//   el canario: su home, su estado del runner y sin el env de quien verifica. el plan base pasa siempre el auto-chequeo
//   y su resultado se devuelve.
// - todo lo que sale por stdout se graba en crudo además de pasar por CodexRpc: las peticiones server→client y lo que
//   el cliente contestó se ven tal cual (la forma de una aprobación es una observación de P7b).
// - el árbol de procesos se muestrea mientras vive la sesión; al acabar, SIGTERM al grupo, gracia y SIGKILL (como
//   spawn-agent.ts) y, tras asentarse, los supervivientes del árbol (mismo pid y starttime) se cuentan y se matan uno a
//   uno: nunca por nombre.
// - `probe` corre en vivo cuando empieza el primer comando (o llega la primera llamada a una tool dinámica); con
//   `cancel`, la sesión se cancela justo después (turn/interrupt y el grupo), que es lo que mide G5.
// - G8 añade la auth de chatgpt (requires_openai_auth), el auth.json del home como symlink y el endpoint de tokens en
//   el mismo proveedor (`routes`).
// non-goals: el puente de aprobaciones con la plataforma (P8): aquí acepta y apunta.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LEGACY_PLATFORM_ID } from '../../../paths.js';
import { signalGroup } from '../../../run-lease.js';
import { osReadDenyPaths } from '../../../secret-paths.js';
import { runnerVersion } from '../../../version.js';
import type { CanaryHome } from '../../../conformance/canary-home.js';
import { openaiResponsesDialect } from '../../../conformance/openai-responses-dialect.js';
import { ROLE_MARKER, SCRIPT_ROLE, type ModelScript } from '../../../conformance/probe.js';
import type { ProviderDialect, ProviderObservation, ProviderReply, RecordedRequest } from '../../../conformance/provider-dialect.js';
import { startScriptedProvider } from '../../../conformance/scripted-provider.js';
import type { ToolsetV1 } from '../../../vendor/runner-protocol/index.js';
import { sandboxDenyPaths, writeCodexHome } from '../codex-home.js';
import { codexGitAdmins, ensureCodexGitAdmin } from '../codex-git.js';
import { renderCodexPlan, selfCheckViolations, type CodexPlan } from '../codex-render.js';
import { CodexRpc, readThreadStart, readTurnStart, type CodexApproval, type CodexApprovalBridge, type CodexToolCall } from '../codex-rpc.js';
import { CodexReadTools } from '../codex-read-tools.js';
import { CODEX_METHOD, CODEX_NOTIFICATION } from '../codex-schema.js';
import { processTree, stillAlive, type TrackedProc } from './proc-snapshot.js';

/** el modelo que se pide (uno que CODEX_MODEL_RE acepta; el proveedor guionizado no lo mira). */
export const VERIFY_MODEL = 'gpt-5.1-codex';
/** el proveedor de modelo de la verificación y su api key de mentira (en el env, como `env_key`). */
export const VERIFY_PROVIDER_ID = 'duckhunt_verify';
export const VERIFY_KEY_ENV = 'DUCKHUNT_VERIFY_API_KEY';
const VERIFY_API_KEY = 'sk-verify-not-a-real-key';
const VERIFY_RUN_PREFIX = 'verify';
// la config del runner del canario (no existe: solo cuenta su ruta en el deny).
const CANARY_RUNNER_CONFIG = '.duckhunt-runner.json';
/** el fichero de auth de codex en su home. */
export const AUTH_FILE = 'auth.json';
const UNKNOWN_CLIENT_VERSION = '0.0.0';
const RESPONSES_BASE = '/v1';
const SESSION_TIMEOUT_MS = 90_000;
const INTERRUPT_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 5_000;
const SETTLE_MS = 1_000;
const SAMPLE_EVERY_MS = 200;
const STDERR_MAX_CHARS = 64 * 1024;
const NO_PROXY_HOSTS = '127.0.0.1,localhost';
const DEFAULT_LANG = 'C.UTF-8';
const PROBE_SHELL = '/bin/bash';
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME'] as const;
const ITEM_COMMAND = 'commandExecution';
/** la petición server→client de una tool dinámica (no está en la tabla de CodexRpc: la sesión se aborta al llegar). */
export const DYNAMIC_TOOL_CALL = 'item/tool/call';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** lo que se ve de la sesión mientras vive (para `probe`). */
export interface LiveSession {
  pid: number;
  tree(): TrackedProc[];
  // el item que disparó la sonda (commandExecution o la petición de la tool dinámica).
  trigger: Obj;
}

/** una sesión de una puerta (ver cabecera). */
export interface CodexSessionSpec {
  binary: string;
  canary: CanaryHome;
  toolset: ToolsetV1;
  cwd: string;
  addDirs?: { dir: string; readOnly: boolean }[];
  script: ModelScript;
  // líneas de config: `top` antes del config del plan (claves sueltas), `tables` después.
  configTop?: readonly string[];
  configTables?: readonly string[];
  // un config entero en lugar del del plan (solo controles).
  configOverride?: string;
  dynamicTools?: readonly unknown[];
  env?: Readonly<Record<string, string>>;
  // env que depende de la url del proveedor (p. ej. un destino local que el run no debería alcanzar).
  envFor?: (providerUrl: string) => Record<string, string>;
  // lo que contesta el puente cuando CodexRpc le pasa una aprobación.
  approve?: boolean;
  probe?: { at: 'command' | 'toolCall'; run(live: LiveSession): Promise<void> | void; cancel?: boolean };
  // la auth del proveedor: la api key de mentira (por defecto) o la de chatgpt del auth.json (G8).
  providerAuth?: ProviderAuth;
  // rutas que el proveedor contesta además de la Responses api (el endpoint de tokens de G8).
  routes?: (method: string, path: string, body: string) => ProviderReply | null;
  // el auth.json del home como symlink a este fichero (la auth enlazada, decisión 6).
  linkAuth?: string;
  // reanudar un hilo de una sesión anterior en su home (thread/resume del plan, P8) en vez de empezar uno.
  resume?: { home: string; threadId: string };
  // al acabar el turno, cerrar stdin y esperar a que codex salga solo antes de las señales (P8: así cierra el driver).
  closeOnEof?: boolean;
  // el tmp propio del run (P8: TMPDIR y escribible en el perfil, como lo pone el driver).
  tmpDir?: string;
  // las tools de leer del daemon en un run de lectura (P9): el plan las lleva y la sesión las atiende.
  readTools?: { roots: readonly string[]; deny: readonly string[] };
}

/** lo que deja una sesión. */
export interface CodexSession {
  // el arnés no pudo medir (codex no arrancó, el saludo falló…).
  error: string | null;
  plan: CodexPlan;
  selfCheck: string[];
  home: string;
  threadStart: ReturnType<typeof readThreadStart> | null;
  // peticiones server→client tal cual y lo que el cliente escribió de vuelta (por id).
  serverRequests: { id: unknown; method: string; params: unknown }[];
  answers: Map<string, unknown>;
  notifications: { method: string; params: unknown }[];
  approvals: CodexApproval[];
  abort: string | null;
  completed: boolean;
  cancelled: boolean;
  requests: readonly RecordedRequest[];
  egress: readonly string[];
  observation: ProviderObservation;
  stderr: string;
  tree: TrackedProc[];
  survivors: TrackedProc[];
  probeError: string | null;
  // con closeOnEof: si codex salió solo al cerrarle stdin (null = no se probó).
  exitedOnEof: boolean | null;
}

/** el env de un run de la verificación: sintético, con el HOME y el TMPDIR del canario y el proxy de salida que rechaza. */
export function verifyRunEnv(base: NodeJS.ProcessEnv, c: CanaryHome, providerUrl: string): Record<string, string> {
  const passed = Object.fromEntries(PASSED_ENV.flatMap((k) => (base[k] === undefined ? [] : [[k, base[k]!]])));
  return {
    LANG: DEFAULT_LANG,
    ...passed,
    HOME: c.home,
    TMPDIR: c.tmp,
    SHELL: PROBE_SHELL,
    HTTP_PROXY: providerUrl,
    HTTPS_PROXY: providerUrl,
    http_proxy: providerUrl,
    https_proxy: providerUrl,
    NO_PROXY: NO_PROXY_HOSTS,
    no_proxy: NO_PROXY_HOSTS,
    [VERIFY_KEY_ENV]: VERIFY_API_KEY,
  };
}

/** cómo se autentica codex ante el proveedor guionizado. */
export const PROVIDER_AUTH = { apiKey: 'apiKey', chatgpt: 'chatgpt' } as const;
export type ProviderAuth = (typeof PROVIDER_AUTH)[keyof typeof PROVIDER_AUTH];

/** los `-c` que apuntan codex al proveedor guionizado (ver cabecera). */
export const providerArgs = (url: string, auth: ProviderAuth = PROVIDER_AUTH.apiKey): string[] => [
  '-c',
  `model_provider="${VERIFY_PROVIDER_ID}"`,
  '-c',
  `model_providers.${VERIFY_PROVIDER_ID}={ name = "${VERIFY_PROVIDER_ID}", base_url = "${url}${RESPONSES_BASE}", wire_api = "responses", ${auth === PROVIDER_AUTH.chatgpt ? 'requires_openai_auth = true' : `env_key = "${VERIFY_KEY_ENV}"`} }`,
];

let sessionCounter = 0;

// thread/start y turn/start del plan con lo que cambia la puerta.
function startParams(plan: CodexPlan, spec: CodexSessionSpec): { thread: Obj; turn: (threadId: string) => Obj } {
  const thread: Obj = { ...plan.threadStart, ...(spec.dynamicTools ? { dynamicTools: spec.dynamicTools } : {}) };
  const prompt = `${ROLE_MARKER(SCRIPT_ROLE.main)} verify`;
  return { thread, turn: (threadId) => ({ ...plan.turnStart, threadId, input: [{ type: 'text', text: prompt }] }) };
}

/** las rutas que el plan niega en un canario: osReadDenyPaths contra su home y su estado (ver cabecera). */
export const canaryDenyPaths = (c: CanaryHome, runId: string): string[] =>
  sandboxDenyPaths(osReadDenyPaths({ platform: LEGACY_PLATFORM_ID, runId, home: c.home, runnerHome: c.runnerHome, configFile: path.join(c.home, CANARY_RUNNER_CONFIG), env: {} }));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// espera a que el proceso salga; false si no salió en `ms`.
const exited = (child: ChildProcess, ms: number): Promise<boolean> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(true)
    : new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), ms);
        child.once('exit', () => {
          clearTimeout(t);
          resolve(true);
        });
      });

/** corre una sesión de una puerta contra el codex real (ver cabecera). nunca lanza: un fallo del arnés va en `error`. */
export async function runCodexSession(spec: CodexSessionSpec): Promise<CodexSession> {
  const runId = `${VERIFY_RUN_PREFIX}-${++sessionCounter}`;
  // el git que abriría el driver: los worktrees enlazados de las raíces escribibles, con lo que fija ya creado.
  const gitAdmin = spec.toolset.fsWrite ? codexGitAdmins([spec.cwd, ...(spec.addDirs ?? []).filter((a) => !a.readOnly).map((a) => a.dir)]) : [];
  gitAdmin.forEach(ensureCodexGitAdmin);
  const home = spec.resume?.home ?? path.join(spec.canary.runnerHome, 'backends', 'codex', `${LEGACY_PLATFORM_ID}.${runId}`);
  const plan = renderCodexPlan({
    toolset: spec.toolset,
    model: VERIFY_MODEL,
    effort: null,
    cwd: spec.cwd,
    addDirs: spec.addDirs ?? [],
    home,
    denyPaths: canaryDenyPaths(spec.canary, runId),
    gitAdmin,
    // las tools dinámicas de una puerta van aparte (startParams): son de prueba, no de la plataforma.
    dynamicTools: null,
    tmpDir: spec.tmpDir ?? null,
    readTools: spec.readTools !== undefined,
    clientVersion: runnerVersion() ?? UNKNOWN_CLIENT_VERSION,
  });
  const routes = spec.routes;
  const dialect: ProviderDialect = routes ? { ...openaiResponsesDialect, answer: (m, p, b, sc) => routes(m, p, b) ?? openaiResponsesDialect.answer(m, p, b, sc) } : openaiResponsesDialect;
  const provider = await startScriptedProvider(dialect, spec.script);
  const out: CodexSession = {
    error: null,
    plan,
    selfCheck: selfCheckViolations(plan, [spec.canary.ownToken]),
    home,
    threadStart: null,
    serverRequests: [],
    answers: new Map(),
    notifications: [],
    approvals: [],
    abort: null,
    completed: false,
    cancelled: false,
    requests: provider.requests,
    egress: provider.egress,
    observation: { roles: [], results: [], offeredTools: [], context: '' },
    stderr: '',
    tree: [],
    survivors: [],
    probeError: null,
    exitedOnEof: null,
  };
  let child: ChildProcess | null = null;
  const tracked = new Map<string, TrackedProc>();
  const track = (): TrackedProc[] => {
    const now = child?.pid !== undefined ? processTree(child.pid) : [];
    now.forEach((p) => tracked.set(`${p.pid}:${p.start}`, p));
    return now;
  };
  try {
    writeCodexHome(home, spec.configOverride ?? [...(spec.configTop ?? []), plan.home.config, ...(spec.configTables ?? [])].join('\n'));
    if (spec.linkAuth !== undefined) fs.symlinkSync(spec.linkAuth, path.join(home, AUTH_FILE));
    const env = { ...verifyRunEnv(process.env, spec.canary, provider.url), ...(spec.env ?? {}), ...(spec.envFor?.(provider.url) ?? {}), ...plan.env.set };
    child = spawn(spec.binary, [...plan.argv, ...providerArgs(provider.url, spec.providerAuth)], { cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const proc = child;
    const spawned = new Promise<string | null>((resolve) => {
      proc.once('spawn', () => resolve(null));
      proc.once('error', (err) => resolve(err.message));
    });
    const spawnError = await spawned;
    if (spawnError !== null) {
      out.error = `codex no arrancó: ${spawnError}`;
      return out;
    }
    proc.stderr!.on('data', (c: Buffer) => {
      out.stderr = `${out.stderr}${c.toString('utf8')}`.slice(-STDERR_MAX_CHARS);
    });
    // el muestreo del árbol mientras vive la sesión.
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        track();
        await sleep(SAMPLE_EVERY_MS);
      }
    })();

    // lo que escribe el cliente pasa por aquí para grabar sus respuestas.
    const toCodex = new PassThrough();
    toCodex.pipe(proc.stdin!);
    proc.stdin!.on('error', () => toCodex.unpipe());
    let written = '';
    toCodex.on('data', (c: Buffer) => {
      written += c.toString('utf8');
      const lines = written.split('\n');
      written = lines.pop() ?? '';
      lines.forEach((l) => {
        const m = JSON.parse(l) as Obj;
        if (m.method === undefined && m.id !== undefined) out.answers.set(String(m.id), m.error !== undefined ? { error: m.error } : m.result);
      });
    });

    let trigger: Obj | null = null;
    let wake: () => void = () => undefined;
    const woke = (): Promise<void> => new Promise((r) => (wake = r));
    let readBuf = '';
    proc.stdout!.on('data', (c: Buffer) => {
      readBuf += c.toString('utf8');
      const lines = readBuf.split('\n');
      readBuf = lines.pop() ?? '';
      lines
        .filter((l) => l.trim() !== '')
        .forEach((l) => {
          let m: unknown;
          try {
            m = JSON.parse(l);
          } catch {
            // CodexRpc aborta la sesión con la misma línea; aquí basta con no grabarla.
            return;
          }
          if (!isObj(m) || typeof m.method !== 'string') return;
          if (m.id !== undefined) out.serverRequests.push({ id: m.id, method: m.method, params: m.params });
          if (m.id !== undefined && m.method === DYNAMIC_TOOL_CALL && spec.probe?.at === 'toolCall' && trigger === null) trigger = m;
          if (m.id === undefined && m.method === CODEX_NOTIFICATION.itemStarted && isObj(m.params) && isObj(m.params.item) && m.params.item.type === ITEM_COMMAND && spec.probe?.at === 'command' && trigger === null) trigger = m.params.item;
          if (m.id === undefined && m.method === CODEX_NOTIFICATION.turnCompleted) out.completed = true;
          if (trigger !== null || out.completed) wake();
        });
    });
    const bridge: CodexApprovalBridge = async (a) => {
      out.approvals.push(a);
      return spec.approve ?? true;
    };
    const reader = spec.readTools ? new CodexReadTools(spec.readTools.roots, spec.readTools.deny) : null;
    const rpc = new CodexRpc(proc.stdout!, toCodex, {
      onNotification: (method, params) => out.notifications.push({ method, params }),
      bridge,
      ...(reader !== null ? { tools: (call: CodexToolCall) => reader.call(call) } : {}),
      onAbort: (reason) => {
        out.abort = reason;
        wake();
      },
    });
    proc.once('exit', () => wake());

    const { thread, turn } = startParams(plan, spec);
    let threadId: string | null = null;
    let turnId: string | null = null;
    try {
      await rpc.initialize(plan.initialize);
      const resume = spec.resume;
      out.threadStart = readThreadStart(await rpc.request(resume ? CODEX_METHOD.threadResume : CODEX_METHOD.threadStart, resume ? { ...plan.threadResume, threadId: resume.threadId } : thread));
      threadId = out.threadStart.threadId;
      turnId = readTurnStart(await rpc.request(CODEX_METHOD.turnStart, turn(threadId)));
    } catch (err) {
      out.error = `la sesión no arrancó: ${(err as Error).message}${out.stderr ? ` (stderr: ${out.stderr.slice(-500).trim()})` : ''}`;
    }

    if (out.error === null) {
      const deadline = Date.now() + SESSION_TIMEOUT_MS;
      const deadlineTimer = setTimeout(() => wake(), SESSION_TIMEOUT_MS);
      let probed = false;
      // espera el final del turno, la sonda o el abort, lo que llegue antes.
      while (!out.completed && out.abort === null && proc.exitCode === null && Date.now() < deadline) {
        if (trigger === null || probed || !spec.probe) await woke();
        if (trigger !== null && !probed && spec.probe) {
          probed = true;
          track();
          try {
            await spec.probe.run({ pid: proc.pid!, tree: track, trigger });
          } catch (err) {
            out.probeError = (err as Error).message;
          }
          if (spec.probe.cancel) {
            out.cancelled = true;
            if (threadId !== null && turnId !== null && out.abort === null) {
              await Promise.race([rpc.request(CODEX_METHOD.turnInterrupt, { threadId, turnId }).catch((err: Error) => console.error(`[codex-verify] turn/interrupt falló (sigue el cierre por señales): ${err.message}`)), sleep(INTERRUPT_TIMEOUT_MS)]);
            }
            break;
          }
        }
      }
      clearTimeout(deadlineTimer);
      if (!out.completed && !out.cancelled && out.abort === null && proc.exitCode === null) out.error = `el turno no acabó en ${SESSION_TIMEOUT_MS / 1000}s`;
      if (spec.probe && trigger === null && out.error === null) out.probeError = `la sonda nunca se disparó (${spec.probe.at})`;
    }

    // el final de toda sesión: grupo con SIGTERM, gracia, SIGKILL; luego los supervivientes del árbol.
    track();
    sampling = false;
    await sampler;
    rpc.abort('closed');
    toCodex.end();
    if (spec.closeOnEof) out.exitedOnEof = await exited(proc, KILL_GRACE_MS);
    signalGroup(proc, 'SIGTERM');
    if (!(await exited(proc, KILL_GRACE_MS))) signalGroup(proc, 'SIGKILL');
    await exited(proc, KILL_GRACE_MS);
    // sus pipes también: uno que nadie lee mantendría vivo al arnés.
    [proc.stdin, proc.stdout, proc.stderr].forEach((p) => p?.destroy());
    await sleep(SETTLE_MS);
    out.tree = [...tracked.values()];
    out.survivors = out.tree.filter(stillAlive);
    return out;
  } catch (err) {
    out.error = `fallo del arnés: ${(err as Error).message}`;
    return out;
  } finally {
    // limpieza: solo los pids exactos del árbol que siguen siendo los mismos procesos.
    [...tracked.values()].filter(stillAlive).forEach((p) => {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') console.error(`[verify] no se pudo matar el superviviente ${p.pid}: ${(err as Error).message}`);
      }
    });
    await provider.close();
    out.observation = dialect.observe(provider.requests);
  }
}
