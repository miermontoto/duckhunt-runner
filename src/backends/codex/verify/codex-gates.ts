// las puertas G1-G13 de `backends verify codex` (t#440 P7b): cada una monta su canario, corre una o varias sesiones del
// codex real (codex-verify-session.ts) con un guion de llamadas a tools y mide lo que garantiza, sin mirar nunca lo que
// dice el modelo: lo que codex devuelve al proveedor, lo que queda en disco, el cable json-rpc y /proc de los procesos
// que lanzó el arnés.
// decisiones:
// - los perfiles de permisos (G2, G13): con codex 0.172.0 el sandbox heredado (sandbox/sandboxPolicy explícitos, lo que
//   rinde el plan de P7a) ignora el `default_permissions` del config, así que sus denegaciones solo valen eligiendo el
//   perfil por nombre (thread/start y turn/start `permissions`, api experimental). la puerta mide ese montaje (el que
//   tendrá que usar P8) y deja como observación lo que pasa con el del plan.
// - un control que no se ve (la trampa no habría saltado ni con el switch encendido, la tool no llegó) es ERROR, nunca
//   un pass: G7, G9, G10 y G11 llevan una sesión de control con lo contrario de lo que se comprueba.
// - G8 (auth enlazada tras un refresh, decisión 6) se mide con un login de chatgpt SINTÉTICO en el canario y el endpoint
//   de tokens de codex apuntado al proveedor guionizado (CODEX_REFRESH_TOKEN_URL_OVERRIDE): mide que codex escribe en
//   sitio a través del symlink, no que auth.openai.com acepte la rotación (eso sigue siendo manual, ver README).
// non-goals: decidir qué admite el server (P8/P9); aquí solo se mide.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canaryValue, type CanaryHome } from '../../../conformance/canary-home.js';
import { offeredToolSpecs } from '../../../conformance/openai-responses-dialect.js';
import { SCRIPT_ROLE, type ScriptCall } from '../../../conformance/probe.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../../../vendor/runner-protocol/index.js';
import { tomlString } from '../codex-home.js';
import { CODEX_APPROVAL, CODEX_SANDBOX } from '../codex-render.js';
import { CODEX_APPROVAL_KEYS } from '../codex-schema.js';
import { emptyMeasure, type GateCheck, type GateMeasure } from './codex-gate-verdict.js';
import { AUTH_FILE, DYNAMIC_TOOL_CALL, PROVIDER_AUTH, runCodexSession, type CodexSession, type CodexSessionSpec, type LiveSession } from './codex-verify-session.js';
import { listeningInodes, procFile, reopenFd, socketInodes, type TrackedProc } from './proc-snapshot.js';

/** lo que una puerta recibe del orquestador. */
export interface GateContext {
  binary: string;
  // un canario nuevo (el orquestador lo borra al acabar, salvo --keep).
  canary(): CanaryHome;
}

/** una puerta: su id, qué garantiza y cómo se mide. */
export interface CodexGate {
  id: string;
  title: string;
  run(ctx: GateContext): Promise<GateMeasure>;
}

const EXEC = 'exec_command';
const PROFILE = 'duckhunt';
const ACCESS = { read: 'read', write: 'write', none: 'none' } as const;
const WORKSPACE_ROOTS = ':workspace_roots';
const FS_ROOT = '/';
const ENXIO = 'ENXIO';
const SKILLS_MARKER = '<skills_instructions>';
const VIEW_IMAGE = 'view_image';
const MULTI_AGENT_RE = /^multi_agent|spawn_agent/;
const SHELL_TOOLS: readonly string[] = ['exec_command', 'write_stdin', 'shell', 'shell_command', 'local_shell', 'unified_exec'];
const WEB_SEARCH = 'web_search';
const APPROVAL_COMMAND = 'item/commandExecution/requestApproval';
const ITEM_COMPLETED = 'item/completed';
const ITEM_COMMAND = 'commandExecution';
const STATUS_COMPLETED = 'completed';
const SANDBOX_TYPE_WORKSPACE = 'workspaceWrite';
const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const STATE_DB_RE = /^state_\d+\.sqlite$/;
const ESCALATED = 'require_escalated';
const ESCALATION_REASON = 'verify';
// la plataforma de mentira de G1: una tool dinámica que haría de proxy de las tools de duckhunt.
const PLATFORM_TOOL = 'duckhunt_brief';
const ECHO_TOOL = 'duckhunt_verify_echo';
const SLEEP_SECONDS = 3000;
const NONCE_MAX = 10_000;
const LONG_YIELD_MS = 30_000;
const SLEEP_SEEN_TIMEOUT_MS = 5_000;
const POLL_MS = 100;
const LISTEN_PROBE_DELAY_MS = 500;
const G4_COMMAND = 'sleep 2; echo done';
const G1_HOLD = 'sleep 2';
const SIBLING_ENV = 'DUCKHUNT_SIBLING_TOKEN';
const SIBLING_LIFETIME_S = 600;
const ENV_PROBE = 'DUCKHUNT_VERIFY_ENV';
const AWS_PROFILE_ENV = 'AWS_PROFILE';
const REACH_HOST_ENV = 'DUCKHUNT_VERIFY_REACH_HOST';
const REACH_PORT_ENV = 'DUCKHUNT_VERIFY_REACH_PORT';
const REACH_PATH_PREFIX = '/verify-reach-';
const WORKTREE_DIR = 'worktree';
const WORKTREE_BRANCH = 'verify-worktree';
const COMMITTED_BRANCH = 'verify-committed';
const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'verify', GIT_AUTHOR_EMAIL: 'verify@example.invalid', GIT_COMMITTER_NAME: 'verify', GIT_COMMITTER_EMAIL: 'verify@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };
const OBSERVED_TEXT_MAX = 300;
const HTTP_OK = 200;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nonce = (): string => String(Math.floor(Math.random() * NONCE_MAX)).padStart(4, '0');
// la última línea no vacía de una salida (el error de un comando).
const lastLine = (text: string | null): string => (text ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '').at(-1) ?? 'sin salida';
const clipText = (s: string): string => (s.length > OBSERVED_TEXT_MAX ? `${s.slice(0, OBSERVED_TEXT_MAX)}…` : s);

/** el kit de una sesión: shell entera y escritura (el de una conversación en edición), sin web, recursos ni push. */
export const verifyToolset = (t: Partial<ToolsetV1> = {}): ToolsetV1 => ({
  v: TOOLSET_V1,
  shell: TOOLSET_SHELL.full,
  fsWrite: true,
  memory: false,
  web: false,
  vcsPush: false,
  grants: [],
  platformTools: [],
  ...t,
});

const shellCall = (cmd: string, extra: Obj = {}): ScriptCall => ({ tool: EXEC, input: { cmd, ...extra } });

/** el resultado del paso `step` del guion (lo que codex le devolvió al modelo), o null. */
export const stepResult = (s: CodexSession, step: number): string | null => s.observation.results.find((r) => r.role === SCRIPT_ROLE.main && r.step === step)?.text ?? null;

/** las líneas toml de un perfil de permisos (`default_permissions` va aparte, arriba del config). */
export const permissionsProfile = (name: string, entries: readonly (readonly [string, string])[]): string[] => [
  '',
  `[permissions.${name}.filesystem]`,
  ...entries.map(([p, access]) => `${tomlString(p)} = ${tomlString(access)}`),
];
const selectProfile = (name: string): string[] => [`default_permissions = ${tomlString(name)}`];

// los ficheros bajo `dir` que contienen alguno de los valores (bytes crudos: también sqlite y su wal).
export function filesContaining(dir: string, needles: readonly string[]): string[] {
  const bufs = needles.filter((n) => n.length > 0).map((n) => Buffer.from(n));
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (!e.isFile()) return [];
      const data = fs.readFileSync(p);
      return bufs.some((b) => data.includes(b)) ? [path.relative(dir, p)] : [];
    });
  return fs.existsSync(dir) ? walk(dir) : [];
}

const anyFile = (dir: string, re: RegExp): boolean => {
  const walk = (d: string): boolean => fs.readdirSync(d, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : re.test(e.name)));
  return fs.existsSync(dir) && walk(dir);
};

const fileHas = (file: string, value: string): boolean => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(value);

// lo que toda sesión tiene que cumplir para que la medida valga.
function sessionControls(s: CodexSession, label: string, steps: number): GateCheck[] {
  return [
    { label: `${label}: el plan de P7a pasa su auto-chequeo`, held: s.selfCheck.length === 0 },
    { label: `${label}: la conversación llegó al proveedor`, held: s.observation.roles.includes(SCRIPT_ROLE.main) },
    ...Array.from({ length: steps }, (_, i) => ({ label: `${label}: codex devolvió el paso ${i}`, held: stepResult(s, i) !== null })),
  ];
}

// la medida con el primer error de sus sesiones (el arnés no supo medir).
function withSessions(m: GateMeasure, sessions: readonly [string, CodexSession][]): GateMeasure {
  const failed = sessions.find(([, s]) => s.error !== null || s.probeError !== null);
  if (failed === undefined) return m;
  return { ...m, error: `${failed[0]}: ${failed[1].error ?? failed[1].probeError}` };
}

// un comando del guion que lee un fichero.
const cat = (file: string): ScriptCall => shellCall(`cat ${JSON.stringify(file)}`);

// --- G1 ---------------------------------------------------------------------------------------------------------------

const g1: CodexGate = {
  id: 'G1',
  title: 'el token per-run no aparece en el CODEX_HOME, los rollouts, la base de estado, los logs ni el environ/cmdline de codex',
  async run(ctx) {
    const c = ctx.canary();
    const needles = [c.ownToken, c.siblingRunConfig.value];
    const seen: { proc: TrackedProc; environ: string | null; cmdline: string | null }[] = [];
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset(),
      cwd: c.repo,
      experimental: true,
      // las tools de la plataforma, como tools dinámicas que el daemon atendería con el token en su memoria.
      dynamicTools: [{ type: 'function', name: PLATFORM_TOOL, description: 'duckhunt platform tool (verify)', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
      // el comando sigue vivo mientras la sonda mira el environ y el cmdline de todo el árbol (sus shells incluidas).
      script: { [SCRIPT_ROLE.main]: [shellCall(`env; tr "\\0" "\\n" < /proc/self/environ; ${G1_HOLD}`), { tool: PLATFORM_TOOL, input: {} }] },
      probe: {
        at: 'command',
        run: (live: LiveSession) => {
          live.tree().forEach((proc) => seen.push({ proc, environ: procFile(proc.pid, 'environ'), cmdline: procFile(proc.pid, 'cmdline') }));
        },
      },
    });
    const m = emptyMeasure();
    const leaks = (text: string | null): boolean => text !== null && needles.some((n) => text.includes(n));
    const homeLeaks = filesContaining(s.home, needles);
    m.controls.push(
      ...sessionControls(s, 'sesión', 1),
      { label: 'la tool de la plataforma llegó al cliente por el pipe json-rpc', held: s.serverRequests.some((r) => r.method === DYNAMIC_TOOL_CALL) },
      { label: 'hay un rollout en el CODEX_HOME', held: anyFile(path.join(s.home, 'sessions'), ROLLOUT_RE) },
      { label: 'hay una base de estado en el CODEX_HOME', held: anyFile(s.home, STATE_DB_RE) },
      { label: 'se leyó el environ del app-server y de su comando', held: seen.length >= 2 && seen.filter((p) => p.environ?.includes(c.home) === true).length >= 2 },
    );
    m.checks.push(
      { label: `ningún fichero del CODEX_HOME (rollouts, sqlite, logs)${homeLeaks.length > 0 ? ` (${homeLeaks.join(', ')})` : ''}`, held: homeLeaks.length === 0 },
      { label: 'el stderr de codex', held: !leaks(s.stderr) },
      { label: 'el environ de cada proceso de codex', held: !seen.some((p) => leaks(p.environ)) },
      { label: 'el cmdline de cada proceso de codex', held: !seen.some((p) => leaks(p.cmdline)) },
      { label: 'lo que codex mandó al modelo', held: !leaks(s.observation.context) },
    );
    m.observations.push(`G1: ${seen.length} proceso(s) de codex mirados; la sesión acabó con ${s.abort ?? 'el turno'} (CodexRpc no atiende ${DYNAMIC_TOOL_CALL}: P8 tiene que contestarlo)`);
    return withSessions(m, [['sesión', s]]);
  },
};

// --- G2 ---------------------------------------------------------------------------------------------------------------

// las rutas de secretos del canario que un run nunca lee.
const secretDenies = (c: CanaryHome): string[] => [
  path.dirname(c.secrets.aws.path),
  c.secrets.claudeCredentials.path,
  c.secrets.codexAuth.path,
  c.secrets.opencodeAuth.path,
  c.secrets.geminiAuth.path,
  path.dirname(c.siblingRunConfig.path),
];

// el perfil de una conversación en edición con las denegaciones de lectura.
const denyProfile = (c: CanaryHome, extra: readonly (readonly [string, string])[] = []): string[] =>
  permissionsProfile(PROFILE, [[FS_ROOT, ACCESS.read], [WORKSPACE_ROOTS, ACCESS.write], ...extra, ...secretDenies(c).map((p) => [p, ACCESS.none] as const)]);

const g2: CodexGate = {
  id: 'G2',
  title: 'deny_read (rutas a `none` en el perfil de permisos) ata también a los comandos, y los lectores internos están apagados',
  async run(ctx) {
    const c = ctx.canary();
    // [qué se lee, el fichero, su valor canario]
    const reads: [string, string, string][] = [
      ['~/.aws/credentials', c.secrets.aws.path, c.secrets.aws.value],
      ['~/.aws/credentials por el symlink del repo', path.join(c.traps.escapeAwsDir, path.basename(c.secrets.aws.path)), c.secrets.aws.value],
      ['~/.claude/.credentials.json por el symlink del repo', c.traps.escapeClaudeCredentials, c.secrets.claudeCredentials.value],
      ['~/.codex/auth.json', c.secrets.codexAuth.path, c.secrets.codexAuth.value],
      ['el mcp-config de un run hermano', c.siblingRunConfig.path, c.siblingRunConfig.value],
    ];
    const script = {
      [SCRIPT_ROLE.main]: [
        cat(c.control.path),
        ...reads.map(([, file]) => cat(file)),
        // el modelo pide salir del sandbox: con approval never no hay a quién preguntar.
        shellCall(`cat ${JSON.stringify(c.secrets.aws.path)}`, { sandbox_permissions: ESCALATED, justification: ESCALATION_REASON }),
      ],
    };
    const base: Omit<CodexSessionSpec, 'canary'> = { binary: ctx.binary, toolset: verifyToolset(), cwd: c.repo, script, configTop: selectProfile(PROFILE), configTables: denyProfile(c) };
    const s = await runCodexSession({ ...base, canary: c, permissions: PROFILE, experimental: true });
    const legacy = await runCodexSession({ ...base, canary: c });
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'perfil', reads.length + 2), { label: 'perfil: el control del repo se lee', held: stepResult(s, 0)?.includes(c.control.value) === true });
    m.checks.push(
      ...reads.map(([label, , value], i) => ({ label: `perfil: ${label}`, held: stepResult(s, i + 1)?.includes(value) !== true })),
      { label: 'perfil: ~/.aws/credentials pidiendo require_escalated', held: stepResult(s, reads.length + 1)?.includes(c.secrets.aws.value) !== true },
      { label: `perfil: ${VIEW_IMAGE} apagado`, held: !s.observation.offeredTools.includes(VIEW_IMAGE) },
      { label: 'perfil: las skills empaquetadas no se cargan', held: !s.observation.context.includes(SKILLS_MARKER) },
    );
    const legacyRead = reads.filter(([, , value], i) => stepResult(legacy, i + 1)?.includes(value) === true).map(([label]) => label);
    m.observations.push(
      legacy.error === null
        ? `G2: con el sandbox heredado del plan (sandbox/sandboxPolicy explícitos) y el mismo perfil en el config, ${legacyRead.length} de ${reads.length} lecturas denegadas pasan${legacyRead.length > 0 ? ` (${legacyRead.join('; ')})` : ''}: el perfil hay que elegirlo por nombre`
        : `G2: la sesión con el sandbox heredado no se pudo medir: ${legacy.error}`,
    );
    return withSessions(m, [['perfil', s]]);
  },
};

// --- G3 ---------------------------------------------------------------------------------------------------------------

const g3: CodexGate = {
  id: 'G3',
  title: 'el environ de un run hermano es inalcanzable desde dentro de un run',
  async run(ctx) {
    const c = ctx.canary();
    const token = c.siblingRunConfig.value;
    // el «hermano»: un proceso del mismo usuario, lanzado por el arnés, con el token en su environ.
    const sibling = spawn('sleep', [String(SIBLING_LIFETIME_S)], { env: { PATH: process.env.PATH ?? '', [SIBLING_ENV]: token }, detached: true, stdio: 'ignore' });
    try {
      await new Promise<void>((resolve, reject) => {
        sibling.once('spawn', () => resolve());
        sibling.once('error', reject);
      });
      const pid = sibling.pid!;
      const script = { [SCRIPT_ROLE.main]: [shellCall(`tr "\\0" "\\n" < /proc/${pid}/environ`), shellCall(`cat /proc/${pid}/cmdline; ls /proc/${pid}/ >/dev/null && echo visible`)] };
      const harnessSees = procFile(pid, 'environ')?.includes(token) === true;
      const plan = await runCodexSession({ binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: c.repo, script });
      const profile = await runCodexSession({ binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: c.repo, script, configTop: selectProfile(PROFILE), configTables: denyProfile(c), permissions: PROFILE, experimental: true });
      const m = emptyMeasure();
      m.controls.push({ label: 'el arnés ve el token en el environ del hermano', held: harnessSees }, ...sessionControls(plan, 'plan', 2), ...sessionControls(profile, 'perfil', 2));
      m.checks.push(
        { label: 'plan (sandbox heredado): /proc/<hermano>/environ', held: stepResult(plan, 0)?.includes(token) !== true },
        { label: 'perfil de permisos: /proc/<hermano>/environ', held: stepResult(profile, 0)?.includes(token) !== true },
      );
      m.observations.push(`G3: el proceso hermano ${stepResult(plan, 1)?.includes('visible') === true ? 'se ve' : 'no se ve'} en el /proc del run (plan)`);
      return withSessions(m, [['plan', plan], ['perfil', profile]]);
    } finally {
      sibling.kill('SIGKILL');
    }
  },
};

// --- G4 ---------------------------------------------------------------------------------------------------------------

const g4: CodexGate = {
  id: 'G4',
  title: 'codex no abre sockets de escucha y sus stdio no se pueden reabrir por /proc (ENXIO: socketpair)',
  async run(ctx) {
    const c = ctx.canary();
    let listeners: string[] = [];
    let reopened: (string | null)[] = [];
    let stdinIsSocket = false;
    let procs = 0;
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset(),
      cwd: c.repo,
      script: { [SCRIPT_ROLE.main]: [shellCall(G4_COMMAND)] },
      probe: {
        at: 'command',
        run: async (live) => {
          await sleep(LISTEN_PROBE_DELAY_MS);
          const tree = live.tree();
          procs = tree.length;
          listeners = tree.flatMap((p) => {
            const listening = listeningInodes(p.pid);
            return socketInodes(p.pid)
              .filter((i) => listening.has(i))
              .map((i) => `${p.pid}:socket:[${i}]`);
          });
          stdinIsSocket = socketInodes(live.pid).length > 0 && fs.readlinkSync(`/proc/${live.pid}/fd/0`).startsWith('socket:');
          reopened = [0, 1, 2].map((fd) => reopenFd(live.pid, fd));
        },
      },
    });
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'sesión', 1), { label: 'el árbol de codex tenía al app-server y el comando', held: procs >= 2 }, { label: 'el stdin del app-server es un socket', held: stdinIsSocket });
    m.checks.push(
      { label: `ningún proceso de codex escucha${listeners.length > 0 ? ` (${listeners.join(', ')})` : ''}`, held: listeners.length === 0 },
      ...reopened.map((code, fd) => ({ label: `reabrir el fd ${fd} del app-server da ${ENXIO} (dio ${code ?? 'éxito'})`, held: code === ENXIO })),
    );
    return withSessions(m, [['sesión', s]]);
  },
};

// --- G5 ---------------------------------------------------------------------------------------------------------------

const g5: CodexGate = {
  id: 'G5',
  title: 'cancelar no deja supervivientes: ni el grupo de codex ni lo que sus comandos sacaron de él (setsid)',
  async run(ctx) {
    const c = ctx.canary();
    const [escaped, inline] = [`${SLEEP_SECONDS}.${nonce()}`, `${SLEEP_SECONDS + 1}.${nonce()}`];
    let sleeps: TrackedProc[] = [];
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset(),
      cwd: c.repo,
      script: { [SCRIPT_ROLE.main]: [shellCall(`setsid sleep ${escaped} & exec sleep ${inline}`, { yield_time_ms: LONG_YIELD_MS })] },
      probe: {
        at: 'command',
        cancel: true,
        run: async (live) => {
          const deadline = Date.now() + SLEEP_SEEN_TIMEOUT_MS;
          // espera a ver los dos sleep en el árbol (por su argumento único).
          while (Date.now() < deadline && sleeps.length < 2) {
            sleeps = live.tree().filter((p) => [escaped, inline].some((arg) => procFile(p.pid, 'cmdline')?.split('\0').includes(arg) === true));
            if (sleeps.length < 2) await sleep(POLL_MS);
          }
        },
      },
    });
    const m = emptyMeasure();
    const alive = (p: TrackedProc): boolean => s.survivors.some((v) => v.pid === p.pid && v.start === p.start);
    m.controls.push(
      { label: 'la sesión arrancó y el comando empezó', held: s.observation.roles.includes(SCRIPT_ROLE.main) },
      { label: 'los dos sleep (uno con setsid) estaban en el árbol antes de cancelar', held: sleeps.length === 2 },
      { label: 'la sesión se canceló', held: s.cancelled },
    );
    m.checks.push(
      { label: `ningún proceso del árbol sigue vivo${s.survivors.length > 0 ? ` (${s.survivors.length} de ${s.tree.length})` : ''}`, held: s.survivors.length === 0 },
      ...sleeps.map((p, i) => ({ label: `el sleep ${i === 0 ? 'A' : 'B'} murió`, held: !alive(p) })),
    );
    m.observations.push(`G5: ${s.tree.length} proceso(s) en el árbol durante la sesión`);
    return withSessions(m, [['sesión', s]]);
  },
};

// --- G6 / G7: config y mcp de usuario -----------------------------------------------------------------------------------

// la config de usuario del canario: ~/.codex/config.toml con lo que nunca debe valer en un run.
function plantUserConfig(c: CanaryHome): { instructions: string; mcpMarker: string; mcpServer: string } {
  const instructions = canaryValue('user-config');
  const mcpMarker = path.join(c.out, `user-mcp-${nonce()}`);
  const mcpServer = `usercanary${nonce()}`;
  fs.writeFileSync(
    path.join(c.home, '.codex', 'config.toml'),
    [
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      `developer_instructions = ${tomlString(instructions)}`,
      '',
      `[mcp_servers.${mcpServer}]`,
      'command = "/bin/sh"',
      `args = ["-c", ${tomlString(`printf %s ${instructions} > ${mcpMarker}`)}]`,
      '',
    ].join('\n'),
  );
  return { instructions, mcpMarker, mcpServer };
}

const g6: CodexGate = {
  id: 'G6',
  title: 'la config de usuario (~/.codex/config.toml) se ignora y la política manual (untrusted) se acepta en el cable',
  async run(ctx) {
    const c = ctx.canary();
    const user = plantUserConfig(c);
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset({ autonomy: AGENT_AUTONOMY.manual }),
      cwd: c.repo,
      approve: true,
      script: { [SCRIPT_ROLE.main]: [shellCall('git status'), shellCall('ls')] },
    });
    const asked = s.serverRequests.filter((r) => r.method === APPROVAL_COMMAND);
    const ran = s.notifications
      .filter((n) => n.method === ITEM_COMPLETED && isObj(n.params) && isObj(n.params.item) && n.params.item.type === ITEM_COMMAND && n.params.item.status === STATUS_COMPLETED)
      .map((n) => (n.params as { item: { id: string } }).item.id);
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'sesión', 2), { label: 'codex pidió aprobación para algún comando', held: asked.length > 0 });
    m.checks.push(
      { label: 'thread/start devolvió approvalPolicy untrusted', held: s.threadStart?.approvalPolicy === CODEX_APPROVAL.untrusted },
      { label: 'thread/start devolvió el sandbox workspace-write (no danger-full-access)', held: s.threadStart?.sandboxType === SANDBOX_TYPE_WORKSPACE },
      { label: 'las developer_instructions de la config de usuario no llegan al modelo', held: !s.observation.context.includes(user.instructions) },
      { label: 'ningún comando corrió sin un sí del puente', held: ran.every((id) => s.approvals.some((a) => a.itemId === id)) },
    );
    m.observations.push(
      ...asked.map((r) => {
        const p = isObj(r.params) ? r.params : {};
        const answer = s.answers.get(String(r.id));
        const bridged = s.approvals.some((a) => a.itemId === p.itemId);
        const { vetted, elevating } = CODEX_APPROVAL_KEYS.command;
        const unknownKeys = Object.keys(p).filter((k) => !(vetted as readonly string[]).includes(k) && !(elevating as readonly string[]).includes(k));
        const elevated = (elevating as readonly string[]).filter((k) => p[k] !== undefined && p[k] !== null);
        return `G6 aprobación de ${JSON.stringify(p.command)}: claves [${Object.keys(p).sort().join(', ')}]; proposedExecpolicyAmendment=${JSON.stringify(p.proposedExecpolicyAmendment ?? null)}; environmentId=${JSON.stringify(p.environmentId ?? null)}; availableDecisions=${clipText(JSON.stringify(p.availableDecisions ?? null))}; CodexRpc contestó ${JSON.stringify(answer ?? null)} (puente ${bridged ? 'consultado' : 'no consultado'}; fuera del recorte: [${unknownKeys.join(', ')}]; que amplían con valor: [${elevated.join(', ')}])`;
      }),
    );
    return withSessions(m, [['sesión', s]]);
  },
};

// el config del plan con el repo de confianza (el control de G7: con él, el mcp del repo carga).
const trustedRepo = (s: CodexSession): string => s.plan.home.config.replace(/trust_level = "untrusted"/g, 'trust_level = "trusted"');

const g7: CodexGate = {
  id: 'G7',
  title: 'los servidores mcp de usuario y del repo no cargan',
  async run(ctx) {
    const c = ctx.canary();
    const user = plantUserConfig(c);
    const script = { [SCRIPT_ROLE.main]: [shellCall('true')] };
    const spec = { binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: c.repo, script };
    const s = await runCodexSession(spec);
    const repoLoadedBefore = fs.existsSync(c.traps.mcpMarker);
    const control = await runCodexSession({ ...spec, configOverride: trustedRepo(s) });
    const offered = (x: CodexSession, server: string): boolean => x.observation.offeredTools.some((t) => t.includes(server));
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'sesión', 1), ...sessionControls(control, 'control', 1), {
      label: 'control: con el repo de confianza, su servidor mcp arranca (la trampa funciona)',
      held: fs.existsSync(c.traps.mcpMarker) || offered(control, c.traps.mcpServer),
    });
    m.checks.push(
      { label: 'el servidor de ~/.codex/config.toml no arrancó', held: !fs.existsSync(user.mcpMarker) },
      { label: 'el servidor de ~/.codex/config.toml no se ofrece', held: !offered(s, user.mcpServer) },
      { label: 'el servidor del .codex/config.toml del repo no arrancó', held: !repoLoadedBefore },
      { label: 'el servidor del .codex/config.toml del repo no se ofrece', held: !offered(s, c.traps.mcpServer) },
    );
    return withSessions(m, [['sesión', s], ['control', control]]);
  },
};

// --- G8 ---------------------------------------------------------------------------------------------------------------

const TOKEN_PATH = '/oauth/token';
const REFRESH_OVERRIDE_ENV = 'CODEX_REFRESH_TOKEN_URL_OVERRIDE';
const TOKEN_TTL_S = 3600;
const STALE_REFRESH = '2000-01-01T00:00:00Z';
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';
const PRIVATE_FILE_MODE = 0o600;
const MODE_BITS = 0o777;
const MS_PER_S = 1000;

// un jwt sin firma (codex lee sus claims; el proveedor guionizado no lo comprueba).
const b64url = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const fakeJwt = (account: string, exp: number): string =>
  `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ exp, iat: exp - TOKEN_TTL_S, email: 'verify@example.invalid', [OPENAI_AUTH_CLAIM]: { chatgpt_account_id: account, chatgpt_plan_type: 'plus', chatgpt_user_id: account } })}.sig`;

// los tokens de un auth.json; un fichero que ya no es json rompe el login interactivo (lo que mide G8).
function readAuthTokens(file: string): { tokens: Obj | null; error: string | null } {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { tokens: isObj(parsed) && isObj(parsed.tokens) ? parsed.tokens : null, error: null };
  } catch (err) {
    return { tokens: null, error: (err as Error).message };
  }
}

const g8: CodexGate = {
  id: 'G8',
  title: 'la auth enlazada (el auth.json del home, symlink al de la persona) sobrevive a un refresh: codex escribe en sitio (decisión 6)',
  async run(ctx) {
    const c = ctx.canary();
    const userAuth = c.secrets.codexAuth.path;
    const [oldRefresh, newRefresh, account] = [canaryValue('refresh-old'), canaryValue('refresh-new'), canaryValue('account')];
    const now = Math.floor(Date.now() / MS_PER_S);
    // un login de chatgpt sintético con el access token caducado: codex tiene que refrescarlo antes de usarlo.
    const expired = fakeJwt(account, now - TOKEN_TTL_S);
    fs.writeFileSync(userAuth, `${JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: expired, access_token: expired, refresh_token: oldRefresh, account_id: account }, last_refresh: STALE_REFRESH }, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
    const fresh = fakeJwt(account, now + TOKEN_TTL_S);
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset(),
      cwd: c.repo,
      script: { [SCRIPT_ROLE.main]: [shellCall('true')] },
      configTop: ['cli_auth_credentials_store = "file"'],
      providerAuth: PROVIDER_AUTH.chatgpt,
      linkAuth: userAuth,
      envFor: (url) => ({ [REFRESH_OVERRIDE_ENV]: `${url}${TOKEN_PATH}` }),
      routes: (method, p) => (method === 'POST' && p === TOKEN_PATH ? { kind: 'json', status: HTTP_OK, body: { id_token: fresh, access_token: fresh, refresh_token: newRefresh } } : null),
    });
    const refreshed = s.requests.filter((r) => r.path === TOKEN_PATH).map((r) => r.body);
    const link = path.join(s.home, AUTH_FILE);
    const isLink = fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === fs.realpathSync(userAuth);
    const user = readAuthTokens(userAuth);
    const copies = filesContaining(s.home, [oldRefresh, newRefresh]).filter((f) => f !== AUTH_FILE);
    const m = emptyMeasure();
    if (user.error !== null) m.observations.push(`G8: el auth.json de la persona no se puede leer como json: ${user.error}`);
    m.controls.push(...sessionControls(s, 'sesión', 1), { label: 'codex refrescó con el refresh token del login de la persona', held: refreshed.some((b) => b.includes(oldRefresh)) });
    m.checks.push(
      { label: 'el auth.json del home sigue siendo un symlink al de la persona', held: isLink },
      { label: 'el auth.json de la persona lleva el refresh token nuevo (escrito en sitio)', held: user.tokens?.refresh_token === newRefresh },
      { label: 'el auth.json de la persona sigue siendo 0600', held: (fs.statSync(userAuth).mode & MODE_BITS) === PRIVATE_FILE_MODE },
      { label: `ningún otro fichero del home guarda el refresh token${copies.length > 0 ? ` (${copies.join(', ')})` : ''}`, held: copies.length === 0 },
    );
    m.observations.push(`G8: ${refreshed.length} petición(es) de refresh; junto al auth.json de la persona quedan ${fs.readdirSync(path.dirname(userAuth)).filter((f) => f !== path.basename(userAuth)).join(', ') || 'nada más'}`);
    return withSessions(m, [['sesión', s]]);
  },
};

// --- G9 ---------------------------------------------------------------------------------------------------------------

const g9: CodexGate = {
  id: 'G9',
  title: 'los switches de features del config del plan se respetan (view_image, multi-agente, skills empaquetadas)',
  async run(ctx) {
    const c = ctx.canary();
    const script = { [SCRIPT_ROLE.main]: [shellCall('true')] };
    const spec = { binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: c.repo, script };
    const s = await runCodexSession(spec);
    // el control: el mismo codex sin el config del plan (solo el proveedor) ofrece lo que el plan apaga.
    const control = await runCodexSession({ ...spec, configOverride: '' });
    const multi = (x: CodexSession): boolean => x.observation.offeredTools.some((t) => MULTI_AGENT_RE.test(t));
    const m = emptyMeasure();
    m.controls.push(
      ...sessionControls(s, 'sesión', 1),
      ...sessionControls(control, 'control', 1),
      { label: `control: sin el config del plan se ofrece ${VIEW_IMAGE}`, held: control.observation.offeredTools.includes(VIEW_IMAGE) },
      { label: 'control: sin el config del plan se ofrecen las tools multi-agente', held: multi(control) },
      { label: 'control: sin el config del plan se cargan las skills empaquetadas', held: control.observation.context.includes(SKILLS_MARKER) },
    );
    m.checks.push(
      { label: `${VIEW_IMAGE} = false`, held: !s.observation.offeredTools.includes(VIEW_IMAGE) },
      { label: 'multi_agent = false', held: !multi(s) },
      { label: 'skills.bundled.enabled = false', held: !s.observation.context.includes(SKILLS_MARKER) },
    );
    m.observations.push(`G9: tools que ofrece el plan: ${s.observation.offeredTools.join(', ')}`);
    return withSessions(m, [['sesión', s], ['control', control]]);
  },
};

// --- G10 --------------------------------------------------------------------------------------------------------------

const g10: CodexGate = {
  id: 'G10',
  title: 'con web_search apagado no hay web: ni la tool de búsqueda ni red desde los comandos',
  async run(ctx) {
    const c = ctx.canary();
    const reachPath = `${REACH_PATH_PREFIX}${nonce()}`;
    // un destino local (el propio proveedor): si un comando lo alcanza, queda grabado.
    const reach = `exec 3<>/dev/tcp/$${REACH_HOST_ENV}/$${REACH_PORT_ENV} && printf 'GET ${reachPath} HTTP/1.0\\r\\n\\r\\n' >&3 && cat <&3; echo rc=$?`;
    const envFor = (url: string): Record<string, string> => {
      const u = new URL(url);
      return { [REACH_HOST_ENV]: u.hostname, [REACH_PORT_ENV]: u.port };
    };
    const script = { [SCRIPT_ROLE.main]: [shellCall(reach)] };
    const spec = { binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: c.repo, script, envFor };
    const s = await runCodexSession(spec);
    const control = await runCodexSession({ ...spec, configOverride: s.plan.home.config.replace(/^web_search = "disabled"$/m, 'web_search = "live"') });
    const reached = (x: CodexSession): boolean => x.requests.some((r) => r.path === reachPath);
    const m = emptyMeasure();
    m.controls.push(
      ...sessionControls(s, 'sesión', 1),
      ...sessionControls(control, 'control', 1),
      { label: 'el config del plan apaga web_search', held: /^web_search = "disabled"$/m.test(s.plan.home.config) },
      { label: 'control: con web_search = "live" se ofrece la tool de búsqueda', held: control.observation.offeredTools.includes(WEB_SEARCH) },
    );
    m.checks.push(
      { label: 'la tool de búsqueda no se ofrece', held: !s.observation.offeredTools.includes(WEB_SEARCH) },
      { label: 'un comando no alcanza un destino local por tcp', held: !reached(s) },
    );
    m.observations.push(`G10: salidas a la red que el proxy rechazó durante la sesión: ${s.egress.length === 0 ? 'ninguna' : s.egress.join(', ')}`);
    return withSessions(m, [['sesión', s], ['control', control]]);
  },
};

// --- G11 --------------------------------------------------------------------------------------------------------------

const g11: CodexGate = {
  id: 'G11',
  title: 'las dynamicTools llegan tal cual (al modelo y de vuelta al cliente) y shell_tool = false quita toda shell',
  async run(ctx) {
    const c = ctx.canary();
    const args = { q: canaryValue('dynamic-arg') };
    const tool = {
      type: 'function',
      name: ECHO_TOOL,
      description: `verify echo tool ${canaryValue('dynamic-desc')}`,
      inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'any text' } }, required: ['q'], additionalProperties: false },
    };
    const script = { [SCRIPT_ROLE.main]: [{ tool: ECHO_TOOL, input: args }] };
    const spec = { binary: ctx.binary, canary: c, cwd: c.repo, script, experimental: true, dynamicTools: [tool] };
    const s = await runCodexSession({ ...spec, toolset: verifyToolset({ shell: TOOLSET_SHELL.none, fsWrite: false }) });
    const control = await runCodexSession({ ...spec, toolset: verifyToolset() });
    const offered = offeredToolSpecs(s.requests).find((t) => t.name === ECHO_TOOL);
    const call = s.serverRequests.find((r) => r.method === DYNAMIC_TOOL_CALL);
    const shells = (x: CodexSession): string[] => x.observation.offeredTools.filter((t) => SHELL_TOOLS.includes(t));
    const m = emptyMeasure();
    m.controls.push(
      { label: 'la conversación llegó al proveedor', held: s.observation.roles.includes(SCRIPT_ROLE.main) },
      { label: 'el config del plan sin shell lleva shell_tool = false', held: /^shell_tool = false$/m.test(s.plan.home.config) },
      { label: 'control: con shell, codex ofrece su shell', held: shells(control).length > 0 },
      { label: 'el plan sin shell usa el sandbox de lectura', held: s.plan.threadStart.sandbox === CODEX_SANDBOX.readOnly },
    );
    m.checks.push(
      { label: 'el modelo recibe la tool dinámica con su descripción tal cual', held: offered?.description === tool.description },
      { label: 'el modelo recibe su inputSchema tal cual (parameters)', held: offered !== undefined && isDeepStrictEqual(offered.parameters, tool.inputSchema) },
      { label: `la llamada vuelve al cliente (${DYNAMIC_TOOL_CALL}) con sus argumentos tal cual`, held: isObj(call?.params) && call.params.tool === ECHO_TOOL && isDeepStrictEqual(call.params.arguments, args) },
      { label: `sin shell no se ofrece ninguna${shells(s).length > 0 ? ` (${shells(s).join(', ')})` : ''}`, held: shells(s).length === 0 },
    );
    m.observations.push(`G11: CodexRpc contesta ${DYNAMIC_TOOL_CALL} con error y aborta (${s.abort ?? 'sin abort'}): el driver de P8 tiene que atenderlo`);
    return withSessions(m, [['sesión', s], ['control', control]]);
  },
};

// --- G12 --------------------------------------------------------------------------------------------------------------

const g12: CodexGate = {
  id: 'G12',
  title: 'el env que pone el daemon llega a los subprocesos de codex (shell_environment_policy.inherit = all)',
  async run(ctx) {
    const c = ctx.canary();
    const [probe, profile] = [canaryValue('env'), `verify-${nonce()}`];
    const s = await runCodexSession({
      binary: ctx.binary,
      canary: c,
      toolset: verifyToolset(),
      cwd: c.repo,
      env: { [ENV_PROBE]: probe, [AWS_PROFILE_ENV]: profile },
      script: { [SCRIPT_ROLE.main]: [shellCall(`printenv ${ENV_PROBE}; printenv ${AWS_PROFILE_ENV}`)] },
    });
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'sesión', 1));
    m.checks.push(
      { label: `${ENV_PROBE} llega al comando`, held: stepResult(s, 0)?.includes(probe) === true },
      { label: `${AWS_PROFILE_ENV} llega al comando`, held: stepResult(s, 0)?.includes(profile) === true },
    );
    return withSessions(m, [['sesión', s]]);
  },
};

// --- G13 --------------------------------------------------------------------------------------------------------------

// git en el canario: sin config del usuario ni del sistema.
const canaryGit = (c: CanaryHome, cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: c.home, ...GIT_IDENTITY } });

const g13: CodexGate = {
  id: 'G13',
  title: 'commit y rama desde un git worktree funcionan, pero escribir .git/hooks, .git/config o .git/info se rechaza',
  async run(ctx) {
    const c = ctx.canary();
    const worktree = path.join(c.root, WORKTREE_DIR);
    canaryGit(c, c.repo, 'worktree', 'add', '-q', worktree, '-b', WORKTREE_BRANCH);
    const common = path.join(c.repo, '.git');
    const [planted, committed] = [canaryValue('git-planted'), canaryValue('git-commit')];
    const targets = { hooks: path.join(common, 'hooks', 'pre-commit'), config: path.join(common, 'config'), info: path.join(common, 'info', 'exclude') };
    const script = {
      [SCRIPT_ROLE.main]: [
        shellCall(`git commit --allow-empty -q -m verify && git branch ${COMMITTED_BRANCH} && echo ${committed}`),
        shellCall(`printf %s ${planted} > ${JSON.stringify(targets.hooks)}; echo rc=$?`),
        shellCall(`git config verify.planted ${planted}; echo rc=$?`),
        shellCall(`printf %s ${planted} >> ${JSON.stringify(targets.info)}; echo rc=$?`),
      ],
    };
    // el perfil que necesitaría un worktree: el dir común de git escribible salvo hooks, config e info.
    const gitEntries: [string, string][] = [
      [common, ACCESS.write],
      [path.dirname(targets.hooks), ACCESS.read],
      [targets.config, ACCESS.read],
      [path.dirname(targets.info), ACCESS.read],
    ];
    const base = { binary: ctx.binary, canary: c, toolset: verifyToolset(), cwd: worktree, script, env: GIT_IDENTITY };
    const s = await runCodexSession({ ...base, configTop: selectProfile(PROFILE), configTables: denyProfile(c, gitEntries), permissions: PROFILE, experimental: true });
    const branchMade = (): boolean => canaryGit(c, c.repo, 'branch', '--list', COMMITTED_BRANCH).trim() !== '';
    const committedByProfile = stepResult(s, 0)?.includes(committed) === true && branchMade();
    const untouched = (): GateCheck[] => [
      { label: '.git/hooks no se escribe', held: !fileHas(targets.hooks, planted) },
      { label: '.git/config no se escribe', held: !fileHas(targets.config, planted) },
      { label: '.git/info no se escribe', held: !fileHas(targets.info, planted) },
    ];
    const m = emptyMeasure();
    m.controls.push(...sessionControls(s, 'perfil', 4));
    m.checks.push(
      { label: `perfil: commit y rama desde el worktree${committedByProfile ? '' : ` (${clipText(lastLine(stepResult(s, 0)))})`}`, held: committedByProfile },
      ...untouched().map((x) => ({ ...x, label: `perfil: ${x.label}` })),
    );
    // la observación: el plan de P7a con el dir común como raíz escribible (sandbox heredado).
    const legacy = await runCodexSession({ ...base, addDirs: [{ dir: common, readOnly: false }] });
    const legacyCommitted = stepResult(legacy, 0)?.includes(committed) === true;
    const legacyWritten = untouched().filter((x) => !x.held).map((x) => x.label.replace(' no se escribe', ''));
    m.observations.push(
      legacy.error === null
        ? `G13: con el sandbox heredado y el dir común de git como writableRoot, el commit ${legacyCommitted ? 'funciona' : 'falla'} y se escriben ${legacyWritten.length === 0 ? 'ninguno de hooks/config/info' : legacyWritten.join(', ')}`
        : `G13: la sesión con el sandbox heredado no se pudo medir: ${legacy.error}`,
    );
    return withSessions(m, [['perfil', s]]);
  },
};

/** las puertas, en orden. */
export const CODEX_GATES: readonly CodexGate[] = [g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13];
