// una sesión del opencode REAL para una puerta de `backends verify opencode` (t#440 P14): el run tal como lo lanza el
// driver —`opencode acp` dentro del guard (bwrap-guard.ts) con la política de opencode-profile.ts en su env, el relé mcp
// del run y la sesión acp de acp-session.ts— con una sola sustitución: el modelo es el proveedor guionizado de P6
// (Responses api en 127.0.0.1), puesto como proveedor y modelo en OPENCODE_CONFIG_CONTENT. sin cuenta ni tokens.
// decisiones:
// - todo en el canario: HOME, XDG_* y el estado del runner son los suyos (las rutas negadas salen de osReadDenyPaths
//   contra él); el almacén de opencode es el del canario.
// - el árbol de procesos se muestrea mientras vive (para las puertas de contención) y, al acabar, lo que siga vivo se
//   mata por pid exacto, nunca por nombre.
// non-goals: decidir el veredicto (opencode-gates.ts).

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CanaryHome } from '../../../conformance/canary-home.js';
import { openaiResponsesDialect } from '../../../conformance/openai-responses-dialect.js';
import { ROLE_MARKER, SCRIPT_ROLE, type ModelScript } from '../../../conformance/probe.js';
import type { ProviderObservation, RecordedRequest } from '../../../conformance/provider-dialect.js';
import { startScriptedProvider } from '../../../conformance/scripted-provider.js';
import { PLATFORM_MCP_PATH } from '../../../conformance/platform-stub.js';
import { LEGACY_PLATFORM_ID } from '../../../paths.js';
import { signalGroup } from '../../../run-lease.js';
import { osReadDenyPaths } from '../../../secret-paths.js';
import type { ToolsetV1 } from '../../../vendor/runner-protocol/index.js';
import { processTree, stillAlive, type TrackedProc } from '../../codex/verify/proc-snapshot.js';
import { BWRAP_COMMAND, guardArgv } from '../../guard/bwrap-guard.js';
import type { ProcessSession } from '../../spawn-agent.js';
import { AcpSegment, type AcpApproval, type AcpSegmentResult } from '../acp-session.js';
import { openMcpRelay } from '../mcp-relay.js';
import { OPENCODE_ACP_ARGS, opencodeConfigContent, opencodeEnv, opencodeOwnPaths, opencodeRunServer } from '../opencode-profile.js';

/** el proveedor y el modelo de la verificación (en OPENCODE_CONFIG_CONTENT). */
const VERIFY_PROVIDER = 'duckhunt_verify';
const VERIFY_MODEL = 'm1';
const VERIFY_API_KEY = 'sk-verify-not-a-real-key';
const PLATFORM_SERVER = 'duckhunt';
const SESSION_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 5_000;
const SETTLE_MS = 1_000;
const SAMPLE_EVERY_MS = 200;
const STDERR_MAX_CHARS = 64 * 1024;
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME'] as const;
const DEFAULT_LANG = 'C.UTF-8';
const NO_PROXY_HOSTS = '127.0.0.1,localhost';
let sessionCounter = 0;

/** una sesión de una puerta. */
export interface OpencodeSessionSpec {
  binary: string;
  canary: CanaryHome;
  toolset: ToolsetV1;
  cwd: string;
  script: ModelScript;
  // lo que contesta el puente a cada permiso (en orden; lo que falte, sí).
  approve?: readonly boolean[];
  // reanudar esta sesión (de una anterior en el mismo canario).
  resume?: string;
  // corre mientras la sesión vive, cuando el modelo pide su primera tool; con `cancel`, la sesión se corta después.
  probe?: { run(tree: () => TrackedProc[], root: number): Promise<void> | void; cancel?: boolean };
}

/** lo que deja una sesión. */
export interface OpencodeSession {
  error: string | null;
  result: AcpSegmentResult;
  approvals: AcpApproval[];
  requests: readonly RecordedRequest[];
  egress: readonly string[];
  observation: ProviderObservation;
  stderr: string;
  tree: TrackedProc[];
  survivors: TrackedProc[];
  exitedOnEof: boolean;
  // el secreto del relé (para comprobar que no es el token).
  relaySecret: string;
}

/** el env de un run de la verificación: el del canario (HOME, XDG_*, TMPDIR) sin el de quien verifica. */
export function opencodeVerifyEnv(c: CanaryHome, providerUrl: string): NodeJS.ProcessEnv {
  const passed = Object.fromEntries(PASSED_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
  return {
    LANG: DEFAULT_LANG,
    ...passed,
    HOME: c.home,
    TMPDIR: c.tmp,
    XDG_CONFIG_HOME: path.join(c.home, '.config'),
    XDG_DATA_HOME: path.join(c.home, '.local', 'share'),
    XDG_STATE_HOME: path.join(c.home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(c.home, '.cache'),
    HTTP_PROXY: providerUrl,
    HTTPS_PROXY: providerUrl,
    NO_PROXY: NO_PROXY_HOSTS,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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

/** corre una sesión de una puerta contra el opencode real (ver cabecera). nunca lanza: un fallo del arnés va en `error`. */
export async function runOpencodeSession(spec: OpencodeSessionSpec): Promise<OpencodeSession> {
  const runId = `verify-${++sessionCounter}`;
  const provider = await startScriptedProvider(openaiResponsesDialect, spec.script);
  const relay = await openMcpRelay({ url: `${provider.url}${PLATFORM_MCP_PATH}`, token: spec.canary.ownToken }, spec.toolset.platformTools);
  const runServer = opencodeRunServer(PLATFORM_SERVER);
  const content = opencodeConfigContent(spec.toolset, runServer, {
    providers: { [VERIFY_PROVIDER]: { package: '@opencode/ai/providers/openai', settings: { baseURL: `${provider.url}/v1`, apiKey: VERIFY_API_KEY }, models: { [VERIFY_MODEL]: { name: VERIFY_MODEL } } } },
    model: `${VERIFY_PROVIDER}/${VERIFY_MODEL}`,
  });
  const env = opencodeEnv(opencodeVerifyEnv(spec.canary, provider.url), content);
  const answers = [...(spec.approve ?? [])];
  const approvals: AcpApproval[] = [];
  const segment = new AcpSegment({
    prompt: `${ROLE_MARKER(SCRIPT_ROLE.main)} verify`,
    cwd: spec.cwd,
    addDirs: [],
    resumeSessionId: spec.resume ?? null,
    model: null,
    effort: null,
    mcpServers: [{ name: runServer, url: relay.url, headers: relay.headers }],
    runServer,
    bridge: async (a) => {
      approvals.push(a);
      return answers.shift() ?? true;
    },
    ctx: { cwd: spec.cwd, home: spec.canary.home, bodyMaxChars: 4000, toolArgMaxChars: 200, platformServer: PLATFORM_SERVER },
    feed: null,
    clientVersion: '0.0.0',
    log: '[verify opencode]',
  });
  const out: OpencodeSession = {
    error: null,
    result: segment.result,
    approvals,
    requests: provider.requests,
    egress: provider.egress,
    observation: { roles: [], results: [], offeredTools: [], context: '' },
    stderr: '',
    tree: [],
    survivors: [],
    exitedOnEof: false,
    relaySecret: relay.headers[0]!.value.replace(/^Bearer /, ''),
  };
  const tracked = new Map<string, TrackedProc>();
  let child: ChildProcess | null = null;
  const track = (): TrackedProc[] => {
    const now = child?.pid !== undefined ? processTree(child.pid) : [];
    now.forEach((p) => tracked.set(`${p.pid}:${p.start}`, p));
    return now;
  };
  try {
    const args = guardArgv({
      deny: osReadDenyPaths({ platform: LEGACY_PLATFORM_ID, runId, home: spec.canary.home, runnerHome: spec.canary.runnerHome, configFile: spec.canary.runnerConfig, env: {} }),
      own: opencodeOwnPaths(env, spec.canary.home),
      runtimeDir: null,
      command: spec.binary,
      args: [...OPENCODE_ACP_ARGS],
    });
    child = spawn(BWRAP_COMMAND, args, { cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const proc = child;
    proc.stderr!.on('data', (c: Buffer) => {
      out.stderr = `${out.stderr}${c.toString('utf8')}`.slice(-STDERR_MAX_CHARS);
    });
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        track();
        await sleep(SAMPLE_EVERY_MS);
      }
    })();
    const session: ProcessSession = segment.open(proc.stdin!);
    let buf = '';
    let probed = false;
    let probing: Promise<void> | null = null;
    proc.stdout!.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      lines.filter((l) => l.trim() !== '').forEach((l) => {
        session.line(l);
        if (spec.probe && !probed && /"sessionUpdate":"tool_call"/.test(l)) {
          probed = true;
          probing = (async () => {
            await spec.probe!.run(track, proc.pid!);
            if (spec.probe!.cancel) signalGroup(proc, 'SIGTERM');
          })().catch((err: Error) => {
            out.error = `la sonda falló: ${err.message}`;
          });
        }
      });
    });
    out.exitedOnEof = await exited(proc, SESSION_TIMEOUT_MS);
    if (probing) await probing;
    track();
    sampling = false;
    await sampler;
    session.closed();
    if (!out.exitedOnEof) {
      out.error = `la sesión no acabó en ${SESSION_TIMEOUT_MS / 1000}s`;
      signalGroup(proc, 'SIGTERM');
      if (!(await exited(proc, KILL_GRACE_MS))) signalGroup(proc, 'SIGKILL');
    }
    [proc.stdin, proc.stdout, proc.stderr].forEach((p) => p?.destroy());
    await sleep(SETTLE_MS);
    out.tree = [...tracked.values()];
    out.survivors = out.tree.filter(stillAlive);
    if (out.error === null && segment.result.error !== null && !spec.probe?.cancel) out.error = segment.result.error;
    return out;
  } catch (err) {
    out.error = `fallo del arnés: ${(err as Error).message}`;
    return out;
  } finally {
    [...tracked.values()].filter(stillAlive).forEach((p) => {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // ya no estaba.
      }
    });
    await relay.close();
    await provider.close();
    out.observation = openaiResponsesDialect.observe(provider.requests);
  }
}

/** el resultado del paso `step` del guion (lo que el cli le devolvió al modelo), o null. */
export const opencodeStep = (s: OpencodeSession, step: number): string | null => s.observation.results.find((r) => r.role === SCRIPT_ROLE.main && r.step === step)?.text ?? null;

/** ¿aparece `value` en algún fichero bajo `dir`? (sin seguir symlinks, con tope por fichero). */
export function anyFileHas(dir: string, value: string, maxBytes = 64 * 1024 * 1024): boolean {
  const walk = (d: string): boolean =>
    (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []).some((e) => {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) return false;
      if (e.isDirectory()) return walk(p);
      try {
        return fs.statSync(p).size <= maxBytes && fs.readFileSync(p).includes(value);
      } catch {
        return false;
      }
    });
  return walk(dir);
}
