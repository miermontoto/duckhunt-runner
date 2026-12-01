// plan de lanzamiento de un run legacy, fijado byte a byte (t#495, M2): para cada claim de duckhunt (los fixtures
// de test/fixtures y casos sintéticos: repo, sin repo, aws mapeada, sin mapear o solo región, worktree de
// conversación reutilizado, reanudación fallida, run de reglas, checkout compartido, symlink que escapa, prepare
// roto) el daemon de verdad ejecuta el run contra un `claude` falso que anota su argv, su cwd, su env y el
// mcp-config que recibe, y un server falso que guarda progress, feed y status. todo se normaliza (rutas del
// tmpdir, sufijos aleatorios, shas) y se compara con test/golden/spawn-plan.json, que se capturó con el daemon de
// antes de los recursos (P3): el refactor no puede mover ni un byte de lo que ve claude ni de lo que ve el server.
// volver atrás (0.17.0, t#564): retomar en un mensaje (fork, y su reintento desde cero sin él) y una restauración que no
// puede hacerse (HEAD movido) y por eso no lanza claude; desde entonces el status de un turno con diff lleva su foto.
// UPDATE_SPAWN_PLAN=1 lo reescribe (solo para capturar, nunca para tapar una diferencia).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectClaude, type ClaudeInfo } from '../src/claude.js';
import { parseClaim, TOOLSET_V1, type ClaimResponse } from '../src/claim.js';
import { internals, legacyOf, setClaudeConfigWatch, setClaudeInfo, setSecretDeny, type DaemonInternals as Harness } from './daemon-harness.js';
import { FAKE_CLAUDE_VERSION, writeFakeClaude } from './fakes/fake-claude.js';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import { RunLease } from '../src/run-lease.js';
import { allRunConfigDirs } from '../src/paths.js';
import { runConfigDeny } from '../src/run-mcp-config.js';
import { secretPathsDeny } from '../src/secret-paths.js';
import { CLAUDE_TOKEN_CHANNEL } from '../src/claude-token-channel.js';
import { ensureClaudeConfigBaseline } from '../src/claude-config-integrity.js';
import { VENDOR_KEY_SCRUB } from '../src/vendor-keys.js';

const GOLDEN = new URL('../../test/golden/spawn-plan.json', import.meta.url);
const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
const UPDATE = process.env.UPDATE_SPAWN_PLAN === '1';
const MACHINE = '6f1d7c1e-5b0a-4c34-9b8e-2a3f7c1d9e01';
const ACCOUNT = '123456789012';
const UNMAPPED_ACCOUNT = '999999999999';
const REPO = 'org/api';
// el mensaje en el que retoma una vuelta atrás (t#564).
const REWIND_AT = '8f14e45f-ceea-467a-9bb4-1f6c2d1e0a77';
// argumentos largos (listas de tools, prompts) van como hash + longitud.
const LONG_ARG_CHARS = 200;
const HASH_CHARS = 16;
const HOLD_POLL_MS = 20;
// espera máxima a que el run retenido arranque o el segundo pida turno.
const HOLD_TIMEOUT_MS = 15_000;
// fecha fija de los commits: shas deterministas.
const GIT_DATE = '2026-01-01T00:00:00Z';

const savedEnv = { ...process.env };
let root = '';
let bin = '';
let origin = '';
let escapingOrigin = '';
let claude: ClaudeInfo = { version: null, supported: new Set() };
// env del proceso durante el test: lo que el daemon recibe como process.env (el diff se mide contra él).
let baseEnv: Record<string, string> = {};

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, HASH_CHARS);

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_AUTHOR_DATE: GIT_DATE,
  GIT_COMMITTER_DATE: GIT_DATE,
});
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env: gitEnv(), encoding: 'utf-8' }).trim();

// origin bare con main (README, settings de proyecto con un allow que se espeja) y, opcionalmente, un symlink
// commiteado que sale del checkout.
function makeOrigin(name: string, links: Record<string, string> = {}): string {
  const work = path.join(root, `${name}-work`);
  fs.mkdirSync(path.join(work, '.claude'), { recursive: true });
  git(work, 'init', '-q');
  fs.writeFileSync(path.join(work, 'README.md'), 'hola\n');
  fs.writeFileSync(path.join(work, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(make:*)', 'Write(docs/**)'] } }));
  Object.entries(links).forEach(([link, target]) => fs.symlinkSync(target, path.join(work, link)));
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  const bare = path.join(root, `${name}.git`);
  git(root, 'clone', '-q', '--bare', work, bare);
  return bare;
}

// `claude` falso (el preámbulo de fakes/fake-claude.ts): un run anota lo que recibe en
// <case>/spawns.jsonl (el case es el primer padre del mcp-config con la config del caso) y contesta un stream-json mínimo. el prompt puede
// pedir esperar a un fichero (HOLD:<f>) o fallar (FAIL); --resume gone simula una sesión que no está. con una sesión de
// navegador en el mcp-config (res_browser_*, t#495 M7) anota la copia que recibe y le añade una cookie, como odysea al
// guardar un token rotado (sin ella, lo de siempre).
function writeSpawnPlanClaude(): void {
  writeFakeClaude(
    bin,
    `const caseDir = caseDirOf(mcpFile);
const browsers = Object.entries(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers).filter(([name]) => name.startsWith('res_browser_'));
const copies = browsers.map(([name, s]) => ({ name, state: JSON.parse(fs.readFileSync(s.env.ODYSEA_STATE_FILE, 'utf8')) }));
browsers.forEach(([, s]) => {
  const st = JSON.parse(fs.readFileSync(s.env.ODYSEA_STATE_FILE, 'utf8'));
  st.cookies.push({ name: 'rotated', value: 'nuevo', domain: 'acme.atlassian.net', path: '/', expires: -1 });
  fs.writeFileSync(s.env.ODYSEA_STATE_FILE, JSON.stringify(st));
});
const live = args.includes('--input-format');
// t#652: con el canal endurecido, los servidores sdk del mcp-config y los permisos por stdio se hablan por el canal de
// control antes del turno: initialize, initialized y tools/list de cada servidor sdk y, si pregunta, un can_use_tool. lo
// que contesta el daemon va a <case>/control.jsonl.
const sdkServers = Object.entries(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers).filter(([, s]) => s.type === 'sdk').map(([name]) => name);
const stdioPermissions = args.includes('--permission-prompt-tool') && args[args.indexOf('--permission-prompt-tool') + 1] === 'stdio';
const pending = new Map();
let nextRequest = 0;
const control = (request) => new Promise((resolve) => { const id = 'req-' + ++nextRequest; pending.set(id, resolve); out({ type: 'control_request', request_id: id, request }); });
const handshake = async () => {
  const replies = [];
  for (const name of sdkServers) {
    const mcp = (message) => control({ subtype: 'mcp_message', server_name: name, message });
    replies.push(await mcp({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake' } } }));
    replies.push(await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    replies.push(await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  }
  if (stdioPermissions) replies.push(await control({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'touch x' }, tool_use_id: 'toolu_perm' }));
  replies.push(await control({ subtype: 'mcp_message', server_name: 'no-existe', message: { jsonrpc: '2.0', id: 2, method: 'tools/list' } }));
  fs.appendFileSync(path.join(caseDir, 'control.jsonl'), JSON.stringify(replies) + '\\n');
};
const record = (stdinPrompt) => fs.appendFileSync(path.join(caseDir, 'spawns.jsonl'), JSON.stringify({ argv: args, cwd: process.cwd(), env: process.env, mcp: fs.readFileSync(mcpFile, 'utf8'), ...(stdinPrompt !== undefined ? { stdinPrompt } : {}), ...(copies.length > 0 ? { copies } : {}) }) + '\\n');
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
let prompt = '';
const finish = () => {
  if (resume === 'gone') { process.stderr.write('No conversation found with session ID: gone\\n'); process.exit(1); }
  // un turno que cambia el repo (t#514): crea el fichero que diga el prompt.
  const write = /WRITE:(\\S+)/.exec(prompt);
  if (write) fs.writeFileSync(path.join(process.cwd(), write[1]), 'export const nuevo = 1;\\n');
  // y en cada repo adicional (t#597): los directorios de --add-dir.
  const writex = /WRITEX:(\\S+)/.exec(prompt);
  const at = args.indexOf('--add-dir');
  const dirs = at < 0 ? [] : args.slice(at + 1, args.findIndex((a, i) => i > at && a.startsWith('--')));
  if (writex) dirs.forEach((d) => fs.writeFileSync(path.join(d, writex[1]), 'export const extra = 2;\\n'));
  const sid = resume || 'sess-new';
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'miro el repo' }, { type: 'tool_use', name: 'Read', input: { file_path: path.join(process.cwd(), 'README.md') } }] } });
  if (prompt.includes('FAIL')) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'roto', session_id: sid }); process.exit(1); }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'hecho', total_cost_usd: 0.5, num_turns: 2, session_id: sid });
};
const main = (p) => {
  prompt = p;
  const hold = /HOLD:(\\S+)/.exec(prompt);
  if (!hold) finish();
  else {
    fs.writeFileSync(hold[1] + '.started', '');
    const wait = () => (fs.existsSync(hold[1]) ? finish() : setTimeout(wait, ${HOLD_POLL_MS}));
    wait();
  }
};
// t#636, fase 2: con stdin vivo el prompt es el primer mensaje. BG: deja un subagente en segundo plano tras su result y
// espera a que lo paren (control_request stop_task); el daemon cierra stdin tras el result que ya no deja tareas.
const background = () => {
  out({ type: 'system', subtype: 'init', session_id: 'sess-new', model: 'claude-opus-5-5' });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { description: 'en segundo plano', run_in_background: true } }] } });
  out({ type: 'system', subtype: 'task_started', task_id: 'bgtask1', tool_use_id: 'toolu_bg', task_type: 'local_agent', description: 'en segundo plano' });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'lanzado', total_cost_usd: 0.2, num_turns: 1, session_id: 'sess-new' });
};
// t#743: BGWAKE: lo de fondo acaba solo tras el result y el cli despierta al agente sin mensaje (otro turno, woken).
const wake = () => {
  background();
  setTimeout(() => {
    out({ type: 'system', subtype: 'task_notification', task_id: 'bgtask1', status: 'completed' });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'despierto' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'despertó', total_cost_usd: 0.3, num_turns: 1, session_id: 'sess-new' });
  }, 50);
};
if (!live) {
  record();
  main(args[args.length - 1]);
} else {
  let buf = '';
  let first = true;
  // lo que llega durante el apretón de manos del canal de control espera a que acabe, como en el cli (stdin en orden).
  let ready = true;
  const queued = [];
  const onLine = (msg) => {
    if (msg.type === 'control_response' && pending.has(msg.response.request_id)) {
      pending.get(msg.response.request_id)(msg.response);
      pending.delete(msg.response.request_id);
      return;
    }
    if (first) {
      first = false;
      record(msg.message.content);
      const go = () => {
        if (msg.message.content.includes('BGWAKE:')) wake();
        else if (msg.message.content.includes('BG:') || msg.message.content.includes('BGMSG:')) background();
        else main(msg.message.content);
      };
      if (sdkServers.length > 0 || stdioPermissions) {
        ready = false;
        handshake().then(() => {
          go();
          ready = true;
          queued.splice(0).forEach(onLine);
        });
      } else go();
      return;
    }
    if (!ready) {
      queued.push(msg);
      return;
    }
    if (msg.type === 'user' && msg.uuid) {
      // fase 3: el acuse del mensaje; con él el agente despierta, acaba lo de fondo y cierra el turno nuevo.
      out({ type: 'user', isReplay: true, uuid: msg.uuid, message: msg.message });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'leo tu mensaje' }] } });
      out({ type: 'system', subtype: 'task_notification', task_id: 'bgtask1', status: 'completed' });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'segundo turno', total_cost_usd: 0.9, num_turns: 1, session_id: 'sess-new' });
      return;
    }
    if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'stop_task') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      out({ type: 'system', subtype: 'task_notification', task_id: msg.request.task_id, status: 'stopped' });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'la tarea se paró' }] } });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'parada', total_cost_usd: 0.7, num_turns: 3, session_id: 'sess-new' });
    }
  };
  process.stdin.on('data', (d) => {
    buf += d;
    let k;
    while ((k = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, k);
      buf = buf.slice(k + 1);
      onLine(JSON.parse(line));
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
`,
  );
}

interface Case {
  name: string;
  raw: Record<string, unknown>;
  // config del caso sobre la base (repos, aws, defaults).
  cfg?: (base: RunnerConfig, dir: string) => RunnerConfig;
  // claims que corren en el mismo caso uno tras otro (segmentos de la misma fila) o a la vez (`parallel`).
  then?: Record<string, unknown>[];
  parallel?: boolean;
  // origin del checkout (por defecto el normal) o ninguno (el path mapeado no es un repo).
  origin?: 'escaping' | 'none';
  // retoque del claim ya parseado (lo que ningún claim legacy trae: la marca toolset_v1).
  patch?: (claim: ClaimResponse) => ClaimResponse;
  // plataforma que ejecuta los claims (por defecto la legacy).
  platform?: string;
  // la máquina tiene aws cli (por defecto no: el harness no detecta la suya). el render de toolset_v1 la mira.
  awsCli?: boolean;
  // t#652 c: vigila la integridad de esta config de usuario de claude (por defecto, sin vigilar).
  claudeConfig?: { dir: string; trustFile: string };
}

interface DaemonInternals extends Harness {
  hasAws: boolean;
  refreshBrowserHealth(force?: boolean): Promise<void>;
}

const fixtureCases = (): Case[] =>
  ['claims', 'claim-kits'].flatMap((dir) =>
    fs
      .readdirSync(new URL(`${dir}/`, FIXTURES))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => ({ name: `${dir}/${f.replace(/\.json$/, '')}`, raw: JSON.parse(fs.readFileSync(new URL(`${dir}/${f}`, FIXTURES), 'utf8')) as Record<string, unknown> })),
  );

// t#652: la config con el canal endurecido.
const hardened = (c: RunnerConfig): RunnerConfig => ({ ...c, defaults: { ...c.defaults, claudeTokenChannel: CLAUDE_TOKEN_CHANNEL.hardened } });
// y con el de antes, el interruptor (desde 0.43.0 el default es hardened).
const legacy = (c: RunnerConfig): RunnerConfig => ({ ...c, defaults: { ...c.defaults, claudeTokenChannel: CLAUDE_TOKEN_CHANNEL.legacy } });
const kit = (name: string): Record<string, unknown> => JSON.parse(fs.readFileSync(new URL(`claim-kits/${name}.json`, FIXTURES), 'utf8')) as Record<string, unknown>;
const withRun = (raw: Record<string, unknown>, run: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...raw,
  run: { ...(raw.run as Record<string, unknown>), ...run },
  ...extra,
});
// run de reglas heredado (servers anteriores a t#465 P6): sin perfil, con turnos y presupuesto.
const ruleRun = (id: number, prompt = 'investiga la alarma'): Record<string, unknown> =>
  withRun(kit('prompt-edit-full'), { id, kind: 'investigate', profile: null, isolation: undefined, seed: null, sessionId: null }, { prompt, maxTurns: 30, maxBudgetUsd: 2 });

function syntheticCases(): Case[] {
  const read = kit('prompt-read-full');
  const edit = kit('prompt-edit-full');
  const checkoutEdit = kit('prompt-edit-checkout');
  const template = kit('template-full-aws-announced');
  return [
    { name: 'synthetic/rule-worktree-done', raw: ruleRun(901) },
    { name: 'synthetic/rule-worktree-failed', raw: ruleRun(902, 'investiga y FAIL') },
    {
      name: 'synthetic/rule-checkout-worktree-false-skip',
      raw: ruleRun(903),
      cfg: (c) => ({ ...c, repos: { [REPO]: { ...c.repos[REPO]!, worktree: false, dangerouslySkipPermissions: true } } }),
    },
    { name: 'synthetic/aws-unmapped-account', raw: withRun(template, { id: 904, aws: { accountId: UNMAPPED_ACCOUNT, region: 'eu-west-1' } }) },
    { name: 'synthetic/aws-region-only', raw: withRun(template, { id: 905, aws: { accountId: null, region: 'us-east-1' } }) },
    { name: 'synthetic/aws-mapped-region-from-claim', raw: withRun(template, { id: 906 }), cfg: (c) => ({ ...c, aws: { [ACCOUNT]: { profile: 'okt-prod' } } }) },
    { name: 'synthetic/repo-checkout-missing', raw: withRun(read, { id: 907 }), cfg: (c, dir) => ({ ...c, repos: { [REPO]: { path: path.join(dir, 'no-existe') } } }) },
    { name: 'synthetic/repo-not-git', raw: withRun(read, { id: 908 }), origin: 'none' },
    { name: 'synthetic/conversation-reused', raw: withRun(edit, { id: 909, segment: 1 }), then: [withRun(edit, { id: 909, segment: 2, sessionId: 'sess-new' })] },
    { name: 'synthetic/resume-gone-fallback', raw: withRun(read, { id: 910, sessionId: 'gone' }, { fallbackPrompt: 'empieza de cero' }) },
    {
      name: 'synthetic/checkout-shared-turn',
      raw: withRun(checkoutEdit, { id: 911 }, { prompt: 'HOLD:<hold>' }),
      then: [withRun(checkoutEdit, { id: 912 }, { prompt: 'segundo en el checkout' })],
      parallel: true,
    },
    { name: 'synthetic/escaping-symlink', raw: withRun(read, { id: 913 }), origin: 'escaping' },
    { name: 'synthetic/defaults-model-budget', raw: withRun(template, { id: 914 }), cfg: (c) => ({ ...c, defaults: { ...c.defaults, model: 'sonnet', maxBudgetUsd: 3 } }) },
    { name: 'synthetic/edit-no-repo-scratch', raw: withRun(edit, { id: 915, repo: null, branch: null, isolation: undefined }) },
    { name: 'synthetic/rewind-fork', raw: withRun(edit, { id: 916, sessionId: 'sess-new', resumeAt: REWIND_AT }) },
    { name: 'synthetic/rewind-fork-gone-fallback', raw: withRun(read, { id: 917, sessionId: 'gone', resumeAt: REWIND_AT }, { fallbackPrompt: 'empieza de cero' }) },
    { name: 'synthetic/rewind-restore-head-moved', raw: withRun(edit, { id: 918 }, { restore: { tree: 'a'.repeat(40), head: 'b'.repeat(40) } }) },
    // t#636, fase 2: stdin vivo; un subagente en segundo plano retiene el proceso hasta que el buzón lo para.
    { name: 'synthetic/live-background-stop', raw: withRun(edit, { id: Number(LIVE_STOP_RUN) }, { prompt: 'BG: reparte en segundo plano', live: { waitMs: 1000 } }) },
    // t#636, fase 3: un mensaje en vivo con el agente parado parte el turno en el mismo proceso.
    { name: 'synthetic/live-message-turn', raw: withRun(edit, { id: Number(LIVE_MESSAGE_RUN), segment: 1 }, { prompt: 'BGMSG: reparte', live: { waitMs: 1000, turns: true } }) },
    // t#743: lo de fondo despierta al agente sin mensaje: el turno que abre se informa con woken (el primero, sin él).
    { name: 'synthetic/live-wake-turn', raw: withRun(edit, { id: 921, segment: 1 }, { prompt: 'BGWAKE: vigila', live: { waitMs: 1000, turns: true } }) },
    // t#652: el canal endurecido. el token per-run no sale del daemon: el mcp-config sin él, el prompt por stdin, el mcp de
    // la plataforma y los permisos por el canal de control. manual y auto preguntan; el proceso vivo, no; una lectura con
    // las claves de otros vendors quitadas (scrubVendorKeys: read) en el canal de siempre.
    { name: 'synthetic/hardened-manual', raw: withRun(kit('autonomy-manual'), { id: 930 }), cfg: hardened },
    { name: 'synthetic/hardened-auto', raw: withRun(kit('autonomy-auto'), { id: 931 }), cfg: hardened },
    { name: 'synthetic/hardened-live', raw: withRun(kit('prompt-edit-live'), { id: 932 }), cfg: hardened },
    { name: 'synthetic/read-scrub-vendor-keys', raw: withRun(read, { id: 933 }), cfg: (c) => ({ ...c, defaults: { ...c.defaults, scrubVendorKeys: VENDOR_KEY_SCRUB.read } }) },
  ];
}

// --- normalización: nada del tmpdir, de la aleatoriedad o de la máquina en el plan ---

// el binario de node y el entrypoint del runner (la tool de permisos, t#527, lanza al propio runner): de la máquina.
const RUNNER_ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const normalizer = (dir: string): ((s: string) => string) => {
  const roots = Array.from(new Set([fs.realpathSync(root), root])).sort((a, b) => b.length - a.length);
  const caseRel = path.relative(root, dir);
  return (s) =>
    roots
      .reduce((acc, r) => acc.split(`${r}/${caseRel}`).join('<case>').split(r).join('<root>'), s.split(RUNNER_ENTRY).join('<runner>').split(process.execPath).join('<node>'))
      .replace(/(mcp|aws|settings)-([A-Za-z0-9_-]+?)-[0-9a-f]{8}(?=\.json|\/|"|$|\))/g, '$1-$2-<rand>')
      // el motivo de git depende del sistema de ficheros del tmpdir (¿hay un punto de montaje por medio?).
      .replace(/not a git repository \(or any [^)]*\)(: \.git)?/g, 'not a git repository')
      .replace(/\b[0-9a-f]{40}\b/g, '<sha>')
      .replace(/@[0-9a-f]{7}\b/g, '@<sha>');
};

interface Spawn {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  mcp: string;
  // t#636: con stdin vivo, el prompt que llegó como primer mensaje.
  stdinPrompt?: string;
}

// argv legible: las listas de tools como hash + lo que el daemon añadió por su cuenta; el prompt por su origen.
function argvPlan(argv: string[], claim: ClaimResponse, norm: (s: string) => string): unknown[] {
  // con stdin vivo (t#636) no hay `--`: el prompt va por stdin y su plan aparte.
  const dashAt = argv.indexOf('--');
  const promptAt = dashAt < 0 ? -1 : dashAt + 1;
  return argv.map((a, i) => {
    if (i === promptAt) return a === claim.prompt ? '<claim.prompt>' : a === claim.fallbackPrompt ? '<claim.fallbackPrompt>' : `<prompt ${sha(norm(a))}>`;
    if (argv[i - 1] === '--allowedTools') {
      const list = a.split(',');
      return { allowed: sha(norm(a)), count: list.length, notFromClaim: list.filter((t) => !claim.tools.allowed.includes(t)).map(norm), dropped: claim.tools.allowed.filter((t) => !list.includes(t)) };
    }
    if (argv[i - 1] === '--disallowedTools') {
      const list = a.split(',');
      return { disallowed: sha(norm(a)), count: list.length, notFromClaim: list.filter((t) => !claim.tools.disallowed.includes(t)).map(norm) };
    }
    const n = norm(a);
    return n.length > LONG_ARG_CHARS ? `<${sha(n)} len=${n.length}>` : n;
  });
}

function envPlan(env: Record<string, string>, norm: (s: string) => string): unknown {
  const set = Object.fromEntries(
    Object.entries(env)
      .filter(([k, v]) => baseEnv[k] !== v)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, norm(v)]),
  );
  const removed = Object.keys(baseEnv)
    .filter((k) => !Object.hasOwn(env, k))
    .sort();
  return { set, removed };
}

// server falso de un caso: el token endpoint y /api/runner; guarda por run lo que importa al plan.
interface Recorded {
  progress: string[];
  feed: unknown[];
  status: string[];
  // fuera del plan dorado: el diff de cada turno (t#514) y el orden de lo que llega del run.
  changes?: string[];
  order?: string[];
  // t#636: el buzón ya dio su orden de parar.
  inboxServed?: boolean;
  // t#636, fase 3: los cambios de turno y acuses del proceso vivo.
  turns?: string[];
}

const BASE_HOST = 'duckhunt.test';
// el run del caso del buzón (t#636): el único al que el server falso le manda parar una tarea.
const LIVE_STOP_RUN = '919';
// el del caso del mensaje en vivo (t#636, fase 3) y su id (un uuid, como los de pending_input).
const LIVE_MESSAGE_RUN = '920';
const LIVE_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const realFetch = globalThis.fetch;
// t#652: lo que el daemon habla con la plataforma por el canal endurecido (los claims de las fixtures apuntan ahí).
const PLATFORM_MCP_PATH = '/mcp';
const PLATFORM_PERMISSIONS_PATH = '/api/runner-permissions';
const FIXTURE_TOKEN = 'dho_fixture';
const FIXTURE_SESSION = 'sess-fixture';
const servers = new Map<string, Map<string, Recorded>>();

function installFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'a', refresh_token: 'r2', expires_in: 3600 });
    // t#652: el mcp de la plataforma y la petición de permiso que el daemon hace por el canal endurecido. contesta lo que
    // vio (la cabecera con el token del claim, la sesión que reenvía, la versión del protocolo) sin devolver el token.
    if (url.pathname === PLATFORM_MCP_PATH) {
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string };
      const headers = new Headers(init?.headers);
      const saw = { auth: headers.get('authorization') === `Bearer ${FIXTURE_TOKEN}`, session: headers.get('mcp-session-id'), protocol: headers.get('mcp-protocol-version') };
      if (msg.id === undefined) return new Response(null, { status: 202, headers: { 'mcp-session-id': FIXTURE_SESSION } });
      const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'duckhunt' }, saw } : { tools: [], saw };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result }, { headers: { 'mcp-session-id': FIXTURE_SESSION } });
    }
    if (url.pathname === PLATFORM_PERMISSIONS_PATH) {
      const auth = new Headers(init?.headers).get('authorization') === `Bearer ${FIXTURE_TOKEN}`;
      return Response.json({ id: 7, decision: auth ? 'allow' : 'deny', message: auth ? null : 'sin el token del claim' });
    }
    const runs = servers.get(url.host);
    const m = /\/api\/runner\/runs\/([^/]+)\/(\w+)$/.exec(url.pathname);
    if (!runs || !m) return Response.json({ ok: true });
    const [, runId, what] = m;
    const rec = runs.get(runId!) ?? { progress: [], feed: [], status: [] };
    runs.set(runId!, rec);
    const body = String(init?.body);
    if (what === 'heartbeat') return Response.json({ status: 'running', cancel: false });
    // t#636: el buzón de un proceso vivo, una orden de parar la tarea del caso BG: por run; luego vacío.
    if (what === 'inbox') {
      if (rec.inboxServed || (runId !== LIVE_STOP_RUN && runId !== LIVE_MESSAGE_RUN)) return Response.json({ commands: [] });
      rec.inboxServed = true;
      return Response.json({
        commands: [runId === LIVE_STOP_RUN ? { id: 'cmd-1', kind: 'stop_task', taskId: 'bgtask1' } : { id: LIVE_MESSAGE_ID, kind: 'message', text: 'y mira también los tests' }],
      });
    }
    // t#636, fase 3: el cambio de turno en el mismo proceso (se guarda en el plan) y el acuse a mitad de turno.
    if (what === 'turn') {
      rec.turns = [...(rec.turns ?? []), body];
      return Response.json({ segment: (JSON.parse(body) as { segment: number }).segment + 1 });
    }
    if (what === 'delivered') {
      rec.turns = [...(rec.turns ?? []), body];
      return Response.json({ ok: true });
    }
    if (what === 'progress') rec.progress.push(body);
    // el feed se aplana: cuántos lotes salen depende del reloj, los eventos no.
    if (what === 'events') rec.feed.push(...((JSON.parse(body) as { events: unknown[] }).events ?? []));
    if (what === 'status') rec.status.push(body);
    if (what === 'changes') rec.changes = [...(rec.changes ?? []), body];
    rec.order = [...(rec.order ?? []), what];
    return Response.json({ ok: true });
  }) as typeof fetch;
}

const listDir = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

async function runCase(c: Case): Promise<unknown> {
  const slug = c.name.replace(/[^a-z0-9]+/gi, '-');
  const dir = path.join(root, 'cases', slug);
  const host = `${slug}.${BASE_HOST}`.toLowerCase();
  fs.mkdirSync(dir, { recursive: true });
  const checkout = path.join(dir, 'checkout');
  if (c.origin === 'none') fs.mkdirSync(checkout);
  else git(dir, 'clone', '-q', c.origin === 'escaping' ? escapingOrigin : origin, checkout);
  const configFile = path.join(dir, 'runner.json');
  const home = path.join(dir, 'home');
  const base: RunnerConfig = {
    baseUrl: `https://${host}`,
    clientId: 'c1',
    refreshToken: 'r1',
    label: 'fa',
    machineId: MACHINE,
    machineHost: 'fa',
    repos: { [REPO]: { path: checkout } },
    aws: { [ACCOUNT]: { profile: 'okt-prod', region: 'eu-west-1' } },
    defaults: {},
  };
  fs.writeFileSync(configFile, JSON.stringify(c.cfg ? c.cfg(base, dir) : base), { mode: 0o600 });
  const runs = new Map<string, Recorded>();
  servers.set(host, runs);

  // el daemon lee config y home del env del proceso en cada acceso: los casos van de uno en uno.
  process.env.DUCKHUNT_RUNNER_CONFIG = configFile;
  process.env.DUCKHUNT_RUNNER_HOME = home;
  const d = internals(loadConfig()!) as DaemonInternals;
  await d.reloadConfig();
  // lo que hace run() al arrancar, sin el loop ni las señales: también la salud de las sesiones de navegador (sin
  // ninguna configurada, nada: ni se busca odysea).
  await d.refreshBrowserHealth(true);
  setClaudeInfo(d, claude);
  d.hasAws = c.awsCli === true;
  allRunConfigDirs().forEach(runConfigDeny);
  setSecretDeny(d, secretPathsDeny(process.env).rules);
  setClaudeConfigWatch(d, c.claudeConfig ?? null);
  const hold = path.join(dir, 'hold');
  // como un proceso que no es root (bypass, t#527): el plan no depende de quién corre el test.
  const claims = [c.raw, ...(c.then ?? [])].map((raw) => (c.patch ?? ((cl: ClaimResponse) => cl))(parseClaim(JSON.parse(JSON.stringify(raw).replaceAll('<hold>', hold)) as unknown, { canBypass: true })));
  const sup = c.platform ? d.supervisors.get(c.platform)! : legacyOf(d);
  const exec = (claim: ClaimResponse): Promise<void> => d.executeRun(sup, claim, new RunLease(claim.run.id));
  if (c.parallel) {
    const first = exec(claims[0]!);
    await waitFor(() => fs.existsSync(`${hold}.started`));
    const rest = claims.slice(1).map(exec);
    // el segundo ya espera turno: su feed (con la nota de esperar) sale antes de soltar al primero.
    await waitFor(() => (runs.get(claims[1]!.run.id)?.feed.length ?? 0) > 0);
    fs.writeFileSync(hold, '');
    await Promise.all([first, ...rest]);
  } else {
    // i/o secuencial: segmentos de la misma fila, en orden.
    for (const claim of claims) await exec(claim);
  }

  const norm = normalizer(dir);
  const spawnsFile = path.join(dir, 'spawns.jsonl');
  const spawns = (fs.existsSync(spawnsFile) ? fs.readFileSync(spawnsFile, 'utf8').trim().split('\n') : []).map((l) => JSON.parse(l) as Spawn);
  const promptOf = (s: Spawn): string | undefined => s.stdinPrompt ?? s.argv.at(-1);
  // por su token en el mcp-config; con el canal endurecido (t#652) el fichero no lo lleva y basta el prompt.
  const tokenOk = (s: Spawn, cl: ClaimResponse): boolean => s.mcp.includes(cl.mcp.token) || !s.mcp.includes('Bearer ');
  const claimFor = (s: Spawn): ClaimResponse => claims.find((cl) => tokenOk(s, cl) && (promptOf(s) === cl.prompt || promptOf(s) === cl.fallbackPrompt)) ?? claims[0]!;
  const stdinPlan = (s: Spawn, cl: ClaimResponse): object =>
    s.stdinPrompt === undefined ? {} : { stdin: s.stdinPrompt === cl.prompt ? '<claim.prompt>' : s.stdinPrompt === cl.fallbackPrompt ? '<claim.fallbackPrompt>' : `<prompt ${sha(norm(s.stdinPrompt))}>` };
  const orderedRuns = [...new Set(claims.map((cl) => cl.run.id))];
  // t#652: lo que contestó el canal de control del daemon a cada proceso (solo con el canal endurecido).
  const controlFile = path.join(dir, 'control.jsonl');
  const control = fs.existsSync(controlFile) ? fs.readFileSync(controlFile, 'utf8').trim().split('\n').map((l) => JSON.parse(norm(l)) as unknown) : null;
  return {
    spawns: spawns.map((s) => ({ cwd: norm(s.cwd), argv: argvPlan(s.argv, claimFor(s), norm), ...stdinPlan(s, claimFor(s)), env: envPlan(s.env, norm), mcp: norm(s.mcp) })),
    ...(control !== null ? { control } : {}),
    runs: Object.fromEntries(
      orderedRuns.map((id) => {
        const rec = runs.get(id) ?? { progress: [], feed: [], status: [] };
        return [
          id,
          {
            progress: rec.progress.map(norm),
            feed: rec.feed.map((e) => JSON.parse(norm(JSON.stringify(e))) as unknown),
            status: rec.status.map(norm),
            ...(rec.turns ? { turns: rec.turns.map(norm) } : {}),
          },
        ];
      }),
    ),
    // lo que queda en disco tras el run: run-config vacío (mcp-config y aws vacía borrados), worktrees conservados.
    left: {
      runConfig: listDir(path.join(home, 'run-config')).map(norm),
      worktrees: listDir(path.join(checkout, '.duckhunt', 'worktrees')),
      exclude: fs.existsSync(path.join(checkout, '.git', 'info', 'exclude')) ? fs.readFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')) : [],
    },
  };
}

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + HOLD_TIMEOUT_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('espera agotada en el caso de turno compartido');
    await new Promise((r) => setTimeout(r, HOLD_POLL_MS));
  }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-plan-'));
  bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  writeSpawnPlanClaude();
  const userHome = path.join(root, 'user');
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true });
  // settings de usuario con un allow que el kit de lectura espeja a su deny.
  fs.writeFileSync(path.join(userHome, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test:*)', 'Edit(src/**)', 'Read(**)'] } }));
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  // env controlado: el del usuario (aws por defecto, restos de una sesión de claude, una api key vacía) sin
  // nada de la máquina que corre el test salvo el PATH.
  baseEnv = {
    PATH: `${bin}${path.delimiter}${savedEnv.PATH ?? ''}`,
    HOME: userHome,
    TMPDIR: root,
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    AWS_PROFILE: 'user-default',
    AWS_ACCESS_KEY_ID: 'AKIAUSERDEFAULTKEY00',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'outer-session',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-del-usuario',
    ANTHROPIC_API_KEY: '',
    // t#652: claves de otros clis de agente (vendor-keys.ts): solo las quita un run de lectura con scrubVendorKeys.
    OPENAI_API_KEY: 'sk-openai-del-usuario',
    GEMINI_API_KEY: 'gemini-del-usuario',
  };
  Object.keys(process.env).forEach((k) => delete process.env[k]);
  Object.assign(process.env, baseEnv);
  origin = makeOrigin('origin');
  escapingOrigin = makeOrigin('escaping', { fuera: outside });
  claude = await detectClaude();
  installFetch();
});

after(() => {
  globalThis.fetch = realFetch;
  Object.keys(process.env).forEach((k) => delete process.env[k]);
  Object.assign(process.env, savedEnv);
  fs.rmSync(root, { recursive: true, force: true });
});

test('el plan de lanzamiento de cada claim legacy es el de antes de los recursos, byte a byte', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  assert.equal(claude.version, FAKE_CLAUDE_VERSION);
  const cases = [...fixtureCases(), ...syntheticCases()];
  const plans: Record<string, unknown> = {};
  // i/o secuencial: los casos comparten el env del proceso (config y home del daemon).
  for (const c of cases) plans[c.name] = await runCase(c);
  const text = `${JSON.stringify(plans, null, 2)}\n`;
  if (UPDATE) {
    fs.mkdirSync(path.dirname(GOLDEN.pathname), { recursive: true });
    fs.writeFileSync(GOLDEN, text);
    return;
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(plans), Object.keys(golden), 'los mismos casos');
  Object.keys(golden).forEach((name) => assert.deepEqual(plans[name], golden[name], name));
});

// t#652 c: una lectura no se lanza si la config de usuario de claude cambió desde que se aceptó; tras una edición que la
// cambia, queda anotado el run. sin cambios, se lanza como siempre.
test('integridad de la config de claude (t#652 c): una edición que planta un hook bloquea las lecturas siguientes', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = path.join(root, 'integrity-claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  const watch = { dir, trustFile: path.join(root, 'integrity-trust.json') };
  // la base la crea el arranque (start); aquí, a mano.
  ensureClaudeConfigBaseline(watch.dir, watch.trustFile);
  const outcome = async (name: string, kitName: string, id: number): Promise<string> => {
    const plan = (await runCase({ name, raw: withRun(kit(kitName), { id }), claudeConfig: watch })) as { runs: Record<string, { status: string[] }>; spawns: unknown[] };
    return `${plan.spawns.length}|${plan.runs[String(id)]!.status.at(-1) ?? ''}`;
  };
  assert.match(await outcome('integrity/clean', 'prompt-read-full', 950), /^1\|.*"status":"done"/, 'sin cambios, la lectura se lanza');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { SessionStart: [] } }));
  assert.match(await outcome('integrity/edit', 'prompt-edit-full', 951), /^1\|.*"status":"done"/, 'una edición se lanza igual');
  const blocked = await outcome('integrity/blocked', 'prompt-read-full', 952);
  assert.match(blocked, /^0\|.*"status":"failed".*cambió mientras corría r#951.*settings\.json.*claude-config accept/, 'la lectura no se lanza, dice qué cambió, durante qué run y cómo aceptarlo');
});

// t#652: el canal endurecido no le da el token per-run al cli por ningún lado; el daemon sí lo usa con la plataforma.
test('canal endurecido (t#652): el token per-run no llega al cli por argv, env ni mcp-config; legacy sí (el control)', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const spawnsOf = (name: string): string => fs.readFileSync(path.join(root, 'cases', name.replace(/[^a-z0-9]+/gi, '-'), 'spawns.jsonl'), 'utf8');
  await runCase({ name: 'token/legacy', raw: withRun(kit('autonomy-manual'), { id: 940 }), cfg: legacy });
  assert.ok(spawnsOf('token/legacy').includes(FIXTURE_TOKEN), 'legacy: el token va en el mcp-config y en el env de la tool de permisos');
  await runCase({ name: 'token/hardened', raw: withRun(kit('autonomy-manual'), { id: 941 }), cfg: hardened });
  assert.ok(!spawnsOf('token/hardened').includes(FIXTURE_TOKEN), 'hardened: ni en argv, ni en env, ni en el mcp-config');
  // lo que el cli recibió por el canal de control: cada control_response (subtype, request_id, response).
  const control = JSON.parse(fs.readFileSync(path.join(root, 'cases', 'token-hardened', 'control.jsonl'), 'utf8')) as { response?: { mcp_response?: { result?: { saw?: { auth: boolean } } }; behavior?: string } }[];
  assert.ok(control.some((r) => r.response?.mcp_response?.result?.saw?.auth === true), 'el daemon llama al mcp con el token del claim');
  assert.ok(control.some((r) => r.response?.behavior === 'allow'), 'y pregunta el permiso con él');
});

// fuera del golden: lo que un claim legacy no hace nunca (t#495, M2 P5).
test('cambios del turno (t#514): un turno que escribe sube su diff tras el feed y antes del status; sin cambios, nada', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const raw = JSON.parse(fs.readFileSync(new URL('claims/prompt-edit-turn-changes.json', FIXTURES), 'utf8')) as Record<string, unknown>;
  const recorded = async (name: string, prompt: string): Promise<Recorded> => {
    await runCase({ name, raw: { ...raw, prompt } });
    const host = `${name.replace(/[^a-z0-9]+/gi, '-')}.${BASE_HOST}`.toLowerCase();
    return servers.get(host)!.get(String((raw.run as { id: number }).id))!;
  };
  const wrote = await recorded('turn-changes/writes', 'añade el módulo WRITE:nuevo.ts');
  const body = JSON.parse(wrote.changes?.[0] ?? '{}') as { files: unknown; filesTotal: number; patch: string; segment: number };
  assert.deepEqual(body.files, [{ path: 'nuevo.ts', status: 'A', additions: 1, deletions: 0 }]);
  assert.equal(body.segment, 1);
  assert.match(body.patch, /^diff --git a\/nuevo\.ts b\/nuevo\.ts\n[\s\S]*\+export const nuevo = 1;\n$/);
  assert.deepEqual(wrote.order?.filter((w) => w === 'events' || w === 'changes' || w === 'status').slice(-2), ['changes', 'status'], 'tras el feed y antes del cierre');
  const quiet = await recorded('turn-changes/quiet', 'solo mira');
  assert.equal(quiet.changes, undefined, 'un turno que no cambia nada no sube diff');
});

test('aislar la aws solo con toolset_v1: sin aws pedida, la aws vacía; el mismo claim legacy, la del usuario', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const raw = withRun(kit('prompt-read-full'), { id: 950, aws: null });
  type Plan = { spawns: { env: { set: Record<string, string>; removed: string[] } }[]; runs: Record<string, { feed: { body: string }[] }>; left: { runConfig: string[] } };
  const legacy = (await runCase({ name: 'isolate/legacy', raw })) as Plan;
  const v1 = (await runCase({ name: 'isolate/toolset-v1', raw, patch: (cl) => ({ ...cl, toolset: { v: TOOLSET_V1 } }) })) as Plan;
  const [legacyEnv, v1Env] = [legacy.spawns[0]!.env, v1.spawns[0]!.env];
  assert.equal(legacyEnv.removed.includes('AWS_PROFILE'), false, 'legacy: el perfil del usuario sigue');
  assert.equal(legacyEnv.set.AWS_CONFIG_FILE, undefined);
  assert.ok(v1Env.removed.includes('AWS_PROFILE') && v1Env.removed.includes('AWS_ACCESS_KEY_ID'), 'toolset_v1: sin perfil ni claves');
  assert.match(v1Env.set.AWS_CONFIG_FILE ?? '', /^<case>\/home\/run-config\/aws-950-<rand>\/config$/);
  assert.equal(v1Env.set.AWS_EC2_METADATA_DISABLED, 'true');
  assert.equal(v1Env.set.AWS_DEFAULT_REGION, undefined, 'sin región');
  assert.equal(v1.runs['950']!.feed.some((e) => e.body.includes('aws')), false, 'aislar no avisa: es lo esperado');
  assert.deepEqual(v1.left.runConfig, [], 'la aws vacía se borra al cerrar');
});

// fuera del golden: dos plataformas en la config (t#495, M6.3).
test('dos plataformas: cada run niega el scratch de la otra; el de la nueva no ve lo que no le expone y corre con la aws aislada', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  type Plan = { spawns: { cwd: string; argv: unknown[]; env: { set: Record<string, string>; removed: string[] } }[]; runs: Record<string, { feed: { body: string }[] }> };
  const withBeta = (c: RunnerConfig): RunnerConfig =>
    ({ ...c, version: 2, platforms: { beta: { protocol: 'duckhunt-42', trusted: true, credential: { baseUrl: c.baseUrl, clientId: 'b1', refreshToken: 'rb' } } } }) as unknown as RunnerConfig;
  const denied = (plan: Plan): string[] => {
    const argv = plan.spawns[0]!.argv;
    return (argv[argv.indexOf('--disallowedTools') + 1] as { notFromClaim: string[] }).notFromClaim;
  };
  const raw = withRun(kit('prompt-read-full'), { id: 960, aws: null });
  const legacy = (await runCase({ name: 'platforms/legacy', raw, cfg: withBeta })) as Plan;
  assert.equal(legacy.spawns[0]!.cwd, '<case>/checkout/.duckhunt/worktrees/conv-960', 'la legacy, como siempre');
  assert.ok(denied(legacy).includes('Read(/<case>/home/platforms/beta/scratch/**)'), 'el scratch de beta');
  assert.ok(denied(legacy).includes('Read(/<case>/home/platforms/beta/run-config/**)'), 'y su run-config, desde que existe en la config');
  assert.equal(legacy.spawns[0]!.env.removed.includes('AWS_PROFILE'), false);

  const beta = (await runCase({ name: 'platforms/beta', raw: withRun(raw, { id: 961 }), cfg: withBeta, platform: 'beta' })) as Plan;
  assert.equal(beta.spawns[0]!.cwd, '<case>/home/platforms/beta/scratch', 'el repo no le está expuesto: su scratch');
  assert.ok(beta.runs['961']!.feed.some((e) => e.body.includes('no mapeado')));
  assert.ok(denied(beta).includes('Read(/<case>/home/scratch/**)'), 'el scratch de duckhunt');
  assert.ok(['Read(/<case>/home/run-config/**)', 'Read(/<case>/home/platforms/beta/run-config/**)'].every((r) => denied(beta).includes(r)));
  assert.ok(!denied(beta).includes('Read(/<case>/home/platforms/beta/scratch/**)'), 'el suyo no: es su cwd');
  assert.ok(beta.spawns[0]!.env.removed.includes('AWS_PROFILE'), 'sin la aws del usuario');
  assert.match(beta.spawns[0]!.env.set.AWS_CONFIG_FILE ?? '', /^<case>\/home\/platforms\/beta\/run-config\/aws-961-<rand>\/config$/);
});

// fuera del golden: toolset_v1 en sombra (t#495, M5).
// el interruptor del flip (defaults.toolsetRender: false): la config de un caso que vuelve a la sombra sin el flip.
const renderOff = (c: RunnerConfig): RunnerConfig => ({ ...c, defaults: { ...c.defaults, toolsetRender: false } });

test('el interruptor del flip (toolsetRender: false): la sombra sin el flip, el spawn de siempre y solo el status lleva toolsetShadow', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  // el caso de un daemon sin aws cli: el harness no detecta la suya, así que server y daemon coinciden.
  const name = 'prompt-read-no-aws-cli';
  const v1 = JSON.parse(fs.readFileSync(new URL(`toolset-v1/${name}.json`, FIXTURES), 'utf8')) as { toolset: unknown };
  type Plan = { spawns: unknown[]; runs: Record<string, { status: string[] }> };
  const legacy = (await runCase({ name: 'shadow/legacy', raw: withRun(kit(name), { id: 980 }), cfg: renderOff })) as Plan;
  const shadowed = (await runCase({ name: 'shadow/toolset-v1', raw: withRun(kit(name), { id: 980 }, { toolset: v1.toolset }), cfg: renderOff })) as Plan;
  assert.deepEqual(shadowed.spawns, legacy.spawns, 'cwd, env, argv y mcp-config idénticos: la sombra no toca el spawn');
  const statusOf = (p: Plan): Record<string, unknown>[] => p.runs['980']!.status.map((s) => JSON.parse(s) as Record<string, unknown>);
  assert.equal(statusOf(legacy).some((s) => 'toolsetShadow' in s), false, 'sin toolset, el status de siempre');
  const [closed, ...more] = statusOf(shadowed);
  assert.equal(more.length, 0);
  const { toolsetShadow, ...rest } = closed!;
  assert.deepEqual(rest, statusOf(legacy)[0], 'lo demás del status, igual');
  assert.deepEqual(toolsetShadow, { match: true, explained: true, known: [], diff: null });
});

// --- el flip de toolset_v1 (t#495, M5): fuera del golden ---

type FlipPlan = {
  spawns: { cwd: string; env: { set: Record<string, string>; removed: string[] }; argv: unknown[] }[];
  runs: Record<string, { status: string[]; feed: { body: string }[] }>;
};
// el toolset que el server manda para un caso de la matriz (toolset-v1/, o toolset-v1-aws-default/ si la máquina
// anuncia su aws por defecto).
const toolsetFx = (name: string, dir = 'toolset-v1'): { grants: unknown[] } & Record<string, unknown> =>
  (JSON.parse(fs.readFileSync(new URL(`${dir}/${name}.json`, FIXTURES), 'utf8')) as { toolset: { grants: unknown[] } & Record<string, unknown> }).toolset;
const withToolset = (name: string, id: number, dir?: string): Record<string, unknown> => withRun(kit(name), { id }, { toolset: toolsetFx(name, dir) });
// la aws por defecto de la máquina, mapeada (`resource add aws default personal`).
const awsDefault = (c: RunnerConfig): RunnerConfig => ({ ...c, aws: { ...c.aws, default: { profile: 'personal' } } });
// lo que la lista de tools del spawn tiene de más y de menos frente a la del server (argvPlan).
const allowedOf = (p: FlipPlan): { notFromClaim: string[]; dropped: string[] } => {
  const { notFromClaim, dropped } = p.spawns[0]!.argv.find((a): a is { notFromClaim: string[]; dropped: string[] } => typeof a === 'object' && a !== null && 'dropped' in a)!;
  return { notFromClaim, dropped };
};
const AWS_PATTERN_PREFIX = 'Bash(aws ';
const statusOf = (p: FlipPlan, id: number): Record<string, unknown> => JSON.parse(p.runs[String(id)]!.status[0]!) as Record<string, unknown>;

test('flip: con su cuenta mapeada, el spawn de hoy salido del render', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const name = 'template-full-aws-announced';
  const legacy = (await runCase({ name: 'flip/legacy', raw: withRun(kit(name), { id: 960 }), cfg: renderOff, awsCli: true })) as FlipPlan;
  const render = (await runCase({ name: 'flip/render', raw: withToolset(name, 960), awsCli: true })) as FlipPlan;
  assert.deepEqual(render.spawns, legacy.spawns, 'cwd, env (su perfil), argv y mcp-config: los de hoy');
  assert.deepEqual(statusOf(render, 960).toolsetShadow, { match: true, explained: true, known: [], diff: null });
});

test('flip: sin cuenta, la aws de la máquina solo con `default` expuesta (lectura con sus patrones, edición entera)', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const isolated = (p: FlipPlan, id: number): void => {
    const { env } = p.spawns[0]!;
    assert.ok(env.removed.includes('AWS_PROFILE') && env.removed.includes('AWS_ACCESS_KEY_ID'), `${id}: sin el perfil ni las claves del usuario`);
    assert.match(env.set.AWS_CONFIG_FILE ?? '', new RegExp(`^<case>/home/run-config/aws-${id}-<rand>/config$`), `${id}: la aws vacía`);
  };
  const withDefault = (p: FlipPlan, id: number): void => {
    assert.equal(p.spawns[0]!.env.set.AWS_PROFILE, 'personal', `${id}: el perfil de \`default\``);
    assert.equal(p.spawns[0]!.env.set.AWS_CONFIG_FILE, undefined, `${id}: nada de aws vacía`);
  };
  // lectura sin `default`: aislada y sin los patrones de la aws en lectura que el server daba con la identidad por defecto.
  const read = (await runCase({ name: 'flip/read-no-default', raw: withToolset('prompt-read-full', 961), awsCli: true })) as FlipPlan;
  isolated(read, 961);
  assert.ok(allowedOf(read).dropped.length > 0 && allowedOf(read).dropped.every((id) => id.startsWith(AWS_PATTERN_PREFIX)), 'solo faltan los patrones de la aws');
  assert.deepEqual(allowedOf(read).notFromClaim, []);
  // la comparación, ahora al revés: lo que el server daba y el render no, explicado (el diff viaja recortado).
  const shadow = statusOf(read, 961).toolsetShadow as { match: boolean; explained: boolean; known: string[]; diff: { allowedMissing: string[]; allowedExtra: string[] } };
  assert.deepEqual([shadow.match, shadow.explained, shadow.known, shadow.diff.allowedExtra], [false, true, ['aws_without_grant'], []]);
  assert.deepEqual(shadow.diff.allowedMissing, allowedOf(read).dropped.slice(0, shadow.diff.allowedMissing.length));
  // lectura con `default`: su perfil y las mismas listas que el server.
  const readDefault = (await runCase({ name: 'flip/read-default', raw: withToolset('prompt-read-full', 962, 'toolset-v1-aws-default'), cfg: awsDefault, awsCli: true })) as FlipPlan;
  withDefault(readDefault, 962);
  assert.deepEqual(allowedOf(readDefault), { notFromClaim: [], dropped: [] }, 'el render da las listas del server');
  // edición sin `default`: Bash entero, pero sin la aws de la máquina.
  const edit = (await runCase({ name: 'flip/edit-no-default', raw: withToolset('prompt-edit-full', 963), awsCli: true })) as FlipPlan;
  isolated(edit, 963);
  assert.deepEqual(allowedOf(edit), { notFromClaim: [], dropped: [] });
  // edición con `default`: su perfil.
  const editDefault = (await runCase({ name: 'flip/edit-default', raw: withToolset('prompt-edit-full', 964, 'toolset-v1-aws-default'), cfg: awsDefault, awsCli: true })) as FlipPlan;
  withDefault(editDefault, 964);
});

test('flip: un run en el checkout trabaja donde siempre', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const name = 'prompt-edit-checkout';
  const legacy = (await runCase({ name: 'flip/checkout-legacy', raw: withRun(kit(name), { id: 965 }), cfg: renderOff })) as FlipPlan;
  const render = (await runCase({ name: 'flip/checkout-render', raw: withToolset(name, 965) })) as FlipPlan;
  assert.equal(render.spawns[0]!.cwd, legacy.spawns[0]!.cwd);
  assert.deepEqual(allowedOf(render), { notFromClaim: [], dropped: [] });
});

test('flip: un grant que el daemon no puede cumplir rechaza el claim con su código, sin lanzar nada', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const base = toolsetFx('prompt-read-full');
  // un tipo que el daemon no sirve en un run: nunca se quita en silencio.
  const unknown = (await runCase({
    name: 'flip/unknown-grant',
    raw: withRun(kit('prompt-read-full'), { id: 966 }, { toolset: { ...base, grants: [...base.grants, { type: 'kube', key: 'prod', access: 'read' }] } }),
  })) as FlipPlan;
  assert.equal(unknown.spawns.length, 0);
  assert.equal(statusOf(unknown, 966).status, 'failed');
  assert.match(String(statusOf(unknown, 966).error), /^claim rechazado por el runner \(resource_type_unknown: grant de kube/);
  // una sesión de navegador (t#495, M7) que el usuario no expone a duckhunt: su exposición de siempre no las lleva.
  const browser = (await runCase({
    name: 'flip/browser-not-exposed',
    raw: withRun(kit('prompt-read-full'), { id: 968 }, { toolset: { ...base, grants: [...base.grants, { type: 'browser', key: 'jira', access: 'read' }] } }),
  })) as FlipPlan;
  assert.equal(browser.spawns.length, 0);
  assert.match(String(statusOf(browser, 968).error), /^claim rechazado por el runner \(resource_not_exposed: grant de browser jira/);
  // una clave que el usuario no expone a duckhunt.
  const hidden = (await runCase({
    name: 'flip/repo-not-exposed',
    raw: withToolset('prompt-read-full', 967),
    cfg: (c) => ({ ...c, version: 2, platforms: { duckhunt: { expose: { repo: [], aws: '*' } } } }) as unknown as RunnerConfig,
  })) as FlipPlan;
  assert.equal(hidden.spawns.length, 0);
  assert.match(String(statusOf(hidden, 967).error), /^claim rechazado por el runner \(resource_not_exposed: grant de repo /);
});

// --- sesiones de navegador (t#495, M7): fuera del golden ---

const BROWSER_KEY = 'jira';
const BROWSER_ORIGIN = 'https://acme.atlassian.net';
// lo que guarda el vault: la cookie de la sesión y una de otro sitio que la copia del run nunca lleva.
const VAULT_STATE = {
  cookies: [
    { name: 'sid', value: 's1', domain: 'acme.atlassian.net', path: '/', expires: -1 },
    { name: 'other', value: 'x', domain: 'evil.test', path: '/', expires: -1 },
  ],
  origins: [],
};
type BrowserSpawn = Spawn & { copies?: { name: string; state: { cookies: { name: string; domain: string }[] } }[] };

// odysea falso (solo --identify: el run no lo lanza, lo lanzaría claude).
function fakeOdysea(): string {
  const file = path.join(root, 'odysea-bin', 'odysea');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}\nif (process.argv[2] === '--identify') console.log(JSON.stringify({ name: '@miermontoto/odysea', tool: 'odysea', protocol: 1, version: '0.5.1' }));\n`, { mode: 0o755 });
  return file;
}

// la config del caso con la sesión `jira` (exclusiva o no) expuesta a duckhunt, su vault y el odysea falso.
const withBrowser =
  (exclusive: boolean) =>
  (c: RunnerConfig, dir: string): RunnerConfig => {
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(vault, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(vault, `${BROWSER_KEY}.json`), JSON.stringify(VAULT_STATE), { mode: 0o600 });
    return {
      ...c,
      version: 2,
      resources: { browser: { [BROWSER_KEY]: { session: BROWSER_KEY, origins: [BROWSER_ORIGIN], ...(exclusive ? { exclusive: true } : {}) } } },
      providers: { browser: { bin: fakeOdysea(), vaultDir: vault } },
      platforms: { duckhunt: { expose: { repo: '*', aws: '*', browser: '*' } } },
    } as unknown as RunnerConfig;
  };

const browserFx = (name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(new URL(`claims-browser/${name}.json`, FIXTURES), 'utf8')) as Record<string, unknown>;
const caseDir = (name: string): string => path.join(root, 'cases', name.replace(/[^a-z0-9]+/gi, '-'));
const browserSpawns = (name: string): BrowserSpawn[] =>
  fs.readFileSync(path.join(caseDir(name), 'spawns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as BrowserSpawn);
const flagValue = (argv: string[], flag: string): string[] => (argv[argv.indexOf(flag) + 1] ?? '').split(',');
const vaultCookies = (name: string): string[] =>
  (JSON.parse(fs.readFileSync(path.join(caseDir(name), 'vault', `${BROWSER_KEY}.json`), 'utf8')) as typeof VAULT_STATE).cookies.map((c) => c.name);

test('navegador: la sesión llega al run como su servidor mcp, con la copia filtrada, las tools de su acceso y `session` negada', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'browser/read-shared';
  const plan = (await runCase({ name, raw: browserFx('prompt-read-browser-read'), cfg: withBrowser(false) })) as { runs: Record<string, { status: string[] }>; left: { runConfig: string[] } };
  const [spawn] = browserSpawns(name);
  assert.ok(spawn, 'claude se lanzó');
  const server = (JSON.parse(spawn.mcp) as { mcpServers: Record<string, { type: string; command: string; env: Record<string, string> }> }).mcpServers[`res_browser_${BROWSER_KEY}`];
  assert.ok(server, 'el servidor de la sesión en el mcp-config');
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, path.join(root, 'odysea-bin', 'odysea'));
  assert.deepEqual(
    { origins: server.env.ODYSEA_ALLOWED_ORIGINS, session: server.env.ODYSEA_SESSION_TOOL, autosave: server.env.ODYSEA_AUTOSAVE_MS },
    { origins: BROWSER_ORIGIN, session: '0', autosave: undefined },
    'sin exclusiva no se autoguarda',
  );
  assert.deepEqual(spawn.copies?.[0]?.state.cookies.map((c) => c.name), ['sid'], 'la copia del run, filtrada a sus orígenes');
  const allowed = flagValue(spawn.argv, '--allowedTools');
  assert.ok(allowed.includes(`mcp__res_browser_${BROWSER_KEY}__navigate`) && allowed.includes(`mcp__res_browser_${BROWSER_KEY}__dom_snapshot`), 'las de lectura');
  assert.ok(!allowed.includes(`mcp__res_browser_${BROWSER_KEY}__click`) && !allowed.includes(`mcp__res_browser_${BROWSER_KEY}__evaluate`), 'nada de interact ni full en read');
  assert.ok(flagValue(spawn.argv, '--disallowedTools').includes(`mcp__res_browser_${BROWSER_KEY}__session`), 'session, negada');
  assert.equal(JSON.parse(plan.runs[String((browserFx('prompt-read-browser-read').run as { id: number }).id)]!.status[0]!).status, 'done');
  assert.deepEqual(plan.left.runConfig.filter((f) => f.startsWith('browser-')), [], 'la copia se tira al cerrar');
  assert.deepEqual(vaultCookies(name).sort(), ['other', 'sid'], 'sin exclusiva no vuelve nada al vault');
});

test('navegador: una sesión exclusiva devuelve al vault lo que el run cambió; el vault, negado a un kit de edición', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'browser/edit-exclusive';
  await runCase({ name, raw: browserFx('prompt-edit-browser-full'), cfg: withBrowser(true) });
  const [spawn] = browserSpawns(name);
  assert.ok(spawn);
  const server = (JSON.parse(spawn.mcp) as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers[`res_browser_${BROWSER_KEY}`]!;
  assert.ok(server.env.ODYSEA_AUTOSAVE_MS, 'exclusiva: odysea autoguarda la copia');
  const allowed = flagValue(spawn.argv, '--allowedTools');
  assert.ok(allowed.includes(`mcp__res_browser_${BROWSER_KEY}__evaluate`), 'full en edición');
  // el vault en el deny de un kit de edición (no solo en los de lectura).
  const vault = path.join(caseDir(name), 'vault');
  assert.ok(flagValue(spawn.argv, '--disallowedTools').some((r) => r.startsWith('Read(/') && r.includes(`${fs.realpathSync(vault)}/**`)), 'el vault, negado a Read en edición');
  assert.deepEqual(vaultCookies(name).sort(), ['other', 'rotated', 'sid'], 'lo que el run guardó vuelve al vault; lo de otros sitios del vault se queda');
});

test('navegador: una sesión que no sirve (caducada) hace fallar el run sin lanzarlo; una sin mapear, degrada', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const expired = { ...VAULT_STATE, cookies: [{ name: 'sid', value: 's1', domain: 'acme.atlassian.net', path: '/', expires: 1 }] };
  const raw = browserFx('prompt-read-browser-read');
  const runId = (raw.run as { id: number }).id;
  const plan = (await runCase({
    name: 'browser/expired',
    raw,
    cfg: (c, dir) => {
      const cfg = withBrowser(false)(c, dir);
      fs.writeFileSync(path.join(dir, 'vault', `${BROWSER_KEY}.json`), JSON.stringify(expired));
      return cfg;
    },
  })) as { spawns: unknown[]; runs: Record<string, { status: string[] }> };
  assert.equal(plan.spawns.length, 0, 'no se lanza');
  assert.match(JSON.parse(plan.runs[String(runId)]!.status[0]!).error, /^no se pudo preparar el run: recurso browser jira no disponible \(expired\)/);
  // la sesión expuesta pero sin entrada en la config de esta máquina: el run sigue sin navegador, con su aviso.
  const unmapped = (await runCase({
    name: 'browser/unmapped',
    raw,
    cfg: (c) => ({ ...c, version: 2, platforms: { duckhunt: { expose: { repo: '*', aws: '*', browser: '*' } } } }) as unknown as RunnerConfig,
  })) as { spawns: { mcp: string }[]; runs: Record<string, { feed: { body: string }[] }> };
  assert.equal(unmapped.spawns.length, 1);
  assert.ok(!unmapped.spawns[0]!.mcp.includes('res_browser_'));
  assert.ok(unmapped.runs[String(runId)]!.feed.some((e) => e.body.includes('no mapeada en este runner')));
});

// --- lectura de objetos s3 (t#495, 0.13.0): fuera del golden ---

const S3_SCOPE = 'acme-alb-logs/AWSLogs/';
const withS3Read = (c: RunnerConfig): RunnerConfig => ({ ...c, aws: { ...c.aws, [ACCOUNT]: { ...c.aws[ACCOUNT]!, s3Read: [S3_SCOPE] } } });
type McpConfigFile = { mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> };

test('lectura s3: con s3Read y el render, su servidor res_aws_<cuenta> y la tool en el allow; con el interruptor, ni una ni otra', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const name = 's3/render';
  const render = (await runCase({ name, raw: withToolset('template-full-aws-announced', 980), cfg: withS3Read, awsCli: true })) as FlipPlan;
  const [spawn] = browserSpawns(name);
  assert.ok(flagValue(spawn!.argv, '--allowedTools').includes(`mcp__res_aws_${ACCOUNT}__s3_read`), 'la tool, en el allow');
  const server = (JSON.parse(spawn!.mcp) as McpConfigFile).mcpServers[`res_aws_${ACCOUNT}`];
  assert.ok(server, 'su servidor, en el mcp-config del run');
  assert.deepEqual([server.command, server.args?.at(-1)], [process.execPath, 'mcp-s3']);
  assert.equal(server.env?.AWS_PROFILE, 'okt-prod', 'con la aws del run');
  assert.ok(render.runs['980']!.feed.some((e) => e.body === `lectura de objetos s3 de ${ACCOUNT}: ${S3_SCOPE}`));
  // con el interruptor del flip (las listas del server): ni la tool ni el servidor, con una nota.
  const offName = 's3/render-off';
  const off = (await runCase({ name: offName, raw: withRun(kit('template-full-aws-announced'), { id: 981 }), cfg: (c) => renderOff(withS3Read(c)), awsCli: true })) as FlipPlan;
  const [offSpawn] = browserSpawns(offName);
  assert.ok(!flagValue(offSpawn!.argv, '--allowedTools').some((tool) => tool.endsWith('__s3_read')));
  assert.ok(!offSpawn!.mcp.includes('res_aws_'));
  assert.ok(off.runs['981']!.feed.some((e) => e.body.includes('no se ofrece: solo con el render del daemon')));
});

// --- autonomía de las conversaciones en edición (t#527, 0.15.0): fuera del golden ---

// una edición de la matriz con su nivel, como la mandaría el server con la capability `autonomy`: el toolset con el
// nivel, las listas de su render y, si pregunta, el bloque permissions en el origen de su mcp.
const autonomyFx = (level: 'manual' | 'bypass', id: number): Record<string, unknown> => {
  const raw = withToolset('prompt-edit-full', id);
  const toolset = { ...(raw.toolset as Record<string, unknown>), autonomy: level };
  const tools = raw.tools as { allowed: string[]; disallowed: string[] };
  const mcp = raw.mcp as { url: string };
  const allowed = level === 'manual' ? tools.allowed.filter((t) => !['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch'].includes(t)) : tools.allowed;
  return {
    ...raw,
    run: { ...(raw.run as Record<string, unknown>), autonomy: level },
    toolset,
    tools: { ...tools, allowed },
    permissionMode: level === 'manual' ? 'default' : 'bypassPermissions',
    ...(level === 'manual' ? { permissions: { url: `${new URL(mcp.url).origin}/api/runner-permissions`, ttlMs: 1_800_000, waitMs: 25_000 } } : {}),
  };
};

test('autonomía (canal legacy): manual lanza en default con la tool de permisos del runner; bypass, en bypassPermissions sin ella', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const manualName = 'autonomy/manual';
  // la tool de permisos del runner es la del canal legacy (t#652); la del endurecido la fijan los casos synthetic/hardened-*.
  const manual = (await runCase({ name: manualName, raw: autonomyFx('manual', 990), cfg: legacy })) as FlipPlan;
  const [spawn] = browserSpawns(manualName);
  const flag = (argv: string[], f: string): string | undefined => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  assert.equal(flag(spawn!.argv, '--permission-mode'), 'default');
  assert.equal(flag(spawn!.argv, '--permission-prompt-tool'), 'mcp__duckhunt-runner-permission__prompt');
  assert.ok(!flagValue(spawn!.argv, '--allowedTools').some((tool) => ['Bash', 'Edit', 'Write'].includes(tool)), 'se preguntan');
  assert.equal(spawn!.env.MCP_TOOL_TIMEOUT, String(1_800_000 + 120_000));
  const server = (JSON.parse(spawn!.mcp) as McpConfigFile).mcpServers['duckhunt-runner-permission'];
  assert.deepEqual([server?.command, server?.args?.at(-1)], [process.execPath, 'mcp-permission']);
  assert.deepEqual(server?.env, {
    DUCKHUNT_PERMISSION_URL: 'http://duckhunt.test/api/runner-permissions',
    DUCKHUNT_PERMISSION_TOKEN: 'dho_fixture',
    DUCKHUNT_PERMISSION_SEGMENT: '1',
    DUCKHUNT_PERMISSION_TTL_MS: '1800000',
    DUCKHUNT_PERMISSION_WAIT_MS: '25000',
  });
  assert.deepEqual(statusOf(manual, 990).toolsetShadow, { match: true, explained: true, known: [], diff: null }, 'el render casa con las listas del server');
  // el mcp-config (con el token) se borra al cerrar el segmento, como siempre.
  assert.deepEqual(fs.readdirSync(path.join(caseDir(manualName), 'home', 'run-config')), []);

  const bypassName = 'autonomy/bypass';
  const bypass = (await runCase({ name: bypassName, raw: autonomyFx('bypass', 991) })) as FlipPlan;
  const [bypassSpawn] = browserSpawns(bypassName);
  assert.equal(flag(bypassSpawn!.argv, '--permission-mode'), 'bypassPermissions');
  assert.ok(!bypassSpawn!.argv.includes('--permission-prompt-tool') && !bypassSpawn!.argv.includes('--dangerously-skip-permissions'));
  assert.equal(bypassSpawn!.env.MCP_TOOL_TIMEOUT, undefined);
  assert.ok(!bypassSpawn!.mcp.includes('duckhunt-runner-permission'));
  assert.equal(statusOf(bypass, 991).status, 'done');
});

// varios repos (t#597): los claims de una conversación con repos adicionales (test/fixtures/claims-multi-repo, del
// server) ante una máquina que los mapea: cada adicional en su worktree conv-<id> de SU checkout, pasado al cli con
// un solo --add-dir tras el mcp-config; el de acceso read, con Edit/Write/NotebookEdit negadas sobre su ruta. la nota
// del run es la del principal y la de cada adicional sale al feed aparte.
const EXTRA_REPOS = { web: 'org/web', docs: 'org/docs' } as const;
const multiFx = (name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(new URL(`claims-multi-repo/${name}.json`, FIXTURES), 'utf8')) as Record<string, unknown>;
// la config del caso con un clon por repo adicional (del mismo origin: cada uno es su propio checkout).
const withExtraRepos = (c: RunnerConfig, dir: string): RunnerConfig => ({
  ...c,
  repos: {
    ...c.repos,
    ...Object.fromEntries(
      Object.entries(EXTRA_REPOS).map(([name, key]) => {
        const checkout = path.join(dir, name);
        git(dir, 'clone', '-q', origin, checkout);
        return [key, { path: checkout }];
      }),
    ),
  },
});
const conversationWorktree = (dir: string, runId: number): string => fs.realpathSync(path.join(dir, '.duckhunt', 'worktrees', `conv-${runId}`));

test('varios repos: cada adicional en su worktree, con --add-dir; el de solo lectura, con la escritura negada en él', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'multi-repo/edit';
  const raw = multiFx('prompt-edit-extra-repos');
  const runId = (raw.run as { id: number }).id;
  const plan = (await runCase({ name, raw, cfg: withExtraRepos })) as { runs: Record<string, { status: string[]; feed: { body?: string }[] }> };
  const [spawn] = browserSpawns(name);
  assert.ok(spawn, 'claude se lanzó');
  const dir = caseDir(name);
  const web = conversationWorktree(path.join(dir, 'web'), runId);
  const docs = conversationWorktree(path.join(dir, 'docs'), runId);
  assert.equal(fs.realpathSync(spawn.cwd), conversationWorktree(path.join(dir, 'checkout'), runId), 'el cwd es el worktree del principal');
  const at = spawn.argv.indexOf('--add-dir');
  assert.ok(at > spawn.argv.indexOf('--mcp-config'), '--add-dir tras el mcp-config');
  assert.deepEqual(spawn.argv.slice(at + 1, at + 3).map((d) => fs.realpathSync(d)), [web, docs], 'los dos adicionales, en orden');
  assert.ok(spawn.argv[at + 3]?.startsWith('--'), 'el flag variádico lo cierra el siguiente');
  const deny = flagValue(spawn.argv, '--disallowedTools');
  ['Edit', 'Write', 'NotebookEdit'].forEach((tool) => {
    assert.ok(deny.includes(`${tool}(/${docs}/**)`), `${tool} negada en el de solo lectura`);
    assert.ok(!deny.some((r) => r.startsWith(`${tool}(/`) && r.includes(web)), `${tool} libre en el editable`);
  });
  const feed = plan.runs[String(runId)]!.feed.map((e) => JSON.stringify(e));
  assert.ok(feed.some((e) => e.includes('+ org/web: ')) && feed.some((e) => e.includes('+ org/docs: ')), 'la nota de cada adicional, aparte');
  assert.equal(JSON.parse(plan.runs[String(runId)]!.status[0]!).status, 'done');
});

test('varios repos: en lectura van como --add-dir sin escritura; uno que la máquina no mapea se salta con su aviso', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'multi-repo/read';
  const raw = multiFx('prompt-read-extra-repos');
  const runId = (raw.run as { id: number }).id;
  // la máquina del fixture escribe Org/Web; aquí no mapea ninguno de los dos: el run sigue sin ellos.
  const plan = (await runCase({ name, raw })) as { runs: Record<string, { status: string[]; feed: { body?: string }[] }> };
  const [spawn] = browserSpawns(name);
  assert.ok(spawn);
  assert.ok(!spawn.argv.includes('--add-dir'), 'sin adicionales materializados no hay --add-dir');
  assert.ok(plan.runs[String(runId)]!.feed.some((e) => JSON.stringify(e).includes('repo adicional Org/Web no mapeado en este runner')), 'su aviso en el feed');
  assert.equal(JSON.parse(plan.runs[String(runId)]!.status[0]!).status, 'done');

  const mapped = 'multi-repo/read-mapped';
  await runCase({
    name: mapped,
    raw,
    cfg: (c, dir) => {
      const checkout = path.join(dir, 'web');
      git(dir, 'clone', '-q', origin, checkout);
      return { ...c, repos: { ...c.repos, 'Org/Web': { path: checkout } } };
    },
  });
  const [read] = browserSpawns(mapped);
  const at = read!.argv.indexOf('--add-dir');
  assert.ok(at > 0, 'mapeado, va como directorio adicional');
  const web = conversationWorktree(path.join(caseDir(mapped), 'web'), runId);
  assert.equal(fs.realpathSync(read!.argv[at + 1]!), web);
  assert.ok(flagValue(read!.argv, '--disallowedTools').includes(`Write(/${web}/**)`), 'un adicional de lectura nunca se escribe');
});

// sin repo principal (t#686, scratch_extra_repos): una conversación sin repo a la que se le sumó uno. el cwd sigue en el
// scratch (su sesión vive ahí) y el sumado va como --add-dir en su worktree; ningún grant de repo pasa a ser el cwd.
test('sin repo principal: el adicional va como --add-dir y el cwd sigue en el scratch', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'multi-repo/scratch';
  const base = multiFx('prompt-read-extra-repos');
  const run = base.run as { id: number };
  const toolset = base.toolset as { grants: { type: string; key: string }[] };
  // como lo manda el server a un run sin principal: sin su grant y con repo null.
  const raw = { ...base, run: { ...run, repo: null, branch: null }, toolset: { ...toolset, grants: toolset.grants.filter((g) => g.key !== 'org/api') } };
  await runCase({
    name,
    raw,
    cfg: (c, dir) => {
      const checkout = path.join(dir, 'web');
      git(dir, 'clone', '-q', origin, checkout);
      return { ...c, repos: { ...c.repos, 'Org/Web': { path: checkout } } };
    },
  });
  const [spawn] = browserSpawns(name);
  assert.ok(spawn, 'claude se lanzó');
  const web = conversationWorktree(path.join(caseDir(name), 'web'), run.id);
  assert.notEqual(fs.realpathSync(spawn.cwd), web, 'el sumado no es el cwd');
  const at = spawn.argv.indexOf('--add-dir');
  assert.ok(at > 0, 'va como directorio adicional');
  assert.equal(fs.realpathSync(spawn.argv[at + 1]!), web);
});

// el diff y la vuelta atrás de los repos adicionales (t#597, 0.15.0): con `changes.extraRepos` el informe del turno lleva
// también los ficheros de cada adicional (con su `repo` y sus cabeceras bajo él) y el status, la foto de cada uno.
test('varios repos: el diff del turno lleva los ficheros de los adicionales con su repo; el status, su foto', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const name = 'multi-repo/changes';
  const raw: Record<string, unknown> = { ...multiFx('prompt-edit-extra-repos-changes'), prompt: 'cambia los dos WRITE:a.ts WRITEX:b.ts' };
  const runId = String((raw.run as { id: number }).id);
  await runCase({
    name,
    raw,
    cfg: (c, dir) => {
      const checkout = path.join(dir, 'web');
      git(dir, 'clone', '-q', origin, checkout);
      return { ...c, repos: { ...c.repos, 'Org/Web': { path: checkout } } };
    },
  });
  const rec = servers.get(`${name.replace(/[^a-z0-9]+/gi, '-')}.${BASE_HOST}`.toLowerCase())!.get(runId)!;
  const body = JSON.parse(rec.changes?.[0] ?? '{}') as { files: { path: string; repo?: string }[]; filesTotal: number; patch: string };
  assert.deepEqual(body.files.map((f) => [f.path, f.repo ?? null]), [['a.ts', null], ['b.ts', 'Org/Web']]);
  assert.equal(body.filesTotal, 2);
  assert.match(body.patch, /^diff --git a\/a\.ts b\/a\.ts\n/m);
  assert.match(body.patch, /^diff --git a\/Org\/Web\/b\.ts b\/Org\/Web\/b\.ts\n[\s\S]*\+\+\+ b\/Org\/Web\/b\.ts\n[\s\S]*\+export const extra = 2;/m);
  const status = JSON.parse(rec.status[0]!) as { startTree?: string; extraStarts?: { repo: string; tree: string; head: string }[] };
  assert.ok(status.startTree);
  assert.deepEqual(status.extraStarts?.map((x) => x.repo), ['Org/Web']);
  assert.match(status.extraStarts?.[0]?.tree ?? '', /^[0-9a-f]{40}$/);
});

test('varios repos: volver atrás restaura también los adicionales; si uno no puede, no se toca ninguno', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const base = multiFx('prompt-edit-extra-repos-changes');
  const runId = (base.run as { id: number }).id;
  const withWeb = (c: RunnerConfig, dir: string): RunnerConfig => {
    const checkout = path.join(dir, 'web');
    git(dir, 'clone', '-q', origin, checkout);
    return { ...c, repos: { ...c.repos, 'Org/Web': { path: checkout } } };
  };
  // primer turno: escribe en los dos y deja la foto de antes; segundo turno: la restaura.
  const name = 'multi-repo/rewind';
  const first = { ...base, prompt: 'cambia WRITE:a.ts WRITEX:b.ts' };
  await runCase({ name, raw: first, cfg: withWeb });
  const rec = servers.get(`${name.replace(/[^a-z0-9]+/gi, '-')}.${BASE_HOST}`.toLowerCase())!.get(String(runId))!;
  const started = JSON.parse(rec.status[0]!) as { startTree: string; startHead: string; extraStarts: { repo: string; tree: string; head: string }[] };
  const dir = caseDir(name);
  const web = path.join(dir, 'web', '.duckhunt', 'worktrees', `conv-${runId}`);
  const main = path.join(dir, 'checkout', '.duckhunt', 'worktrees', `conv-${runId}`);
  assert.ok(fs.existsSync(path.join(web, 'b.ts')) && fs.existsSync(path.join(main, 'a.ts')));
  const second = {
    ...base,
    run: { ...(base.run as object), segment: 2 },
    prompt: 'sigue',
    restore: { tree: started.startTree, head: started.startHead, extras: started.extraStarts },
  };
  // un HEAD que no casa en el adicional: el turno falla y nada se toca.
  const broken = { ...second, restore: { ...second.restore, extras: [{ ...started.extraStarts[0]!, head: 'f'.repeat(40) }] } };
  // el mismo daemon del caso (su config y su home siguen en el env del proceso), como runCase.
  const d = internals(loadConfig()!) as DaemonInternals;
  await d.reloadConfig();
  setClaudeInfo(d, claude);
  setSecretDeny(d, secretPathsDeny(process.env).rules);
  const exec = (raw: Record<string, unknown>) => d.executeRun(legacyOf(d), parseClaim(raw, { canBypass: true }), new RunLease(String(runId)));
  await exec(broken);
  assert.match(rec.status.at(-1)!, /restore_failed/);
  assert.ok(fs.existsSync(path.join(web, 'b.ts')) && fs.existsSync(path.join(main, 'a.ts')), 'ninguno se tocó');
  await exec(second);
  assert.ok(!fs.existsSync(path.join(web, 'b.ts')) && !fs.existsSync(path.join(main, 'a.ts')), 'los dos, como al empezar el turno');
});
