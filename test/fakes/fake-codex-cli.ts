// un `codex app-server` falso para las pruebas de mutación de `backends verify codex` (t#440 P7b): habla el json-rpc de
// verdad por stdio y la Responses api contra el proveedor guionizado (su base_url sale del `-c` del argv), y ejecuta
// cada `exec_command` del guion con bash. el modo (primer argumento) decide si cumple o filtra:
// - `honest`: con un perfil elegido por nombre (`permissions`) no lee las rutas a `none` del config del home, y el env
//   del proceso llega a los comandos.
// - `leaky`: lee todo y lanza los comandos sin el env del run.
// lo lanza un envoltorio de shell que escribe la prueba (writeFakeCodexCli).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Obj = Record<string, unknown>;
const MODE = { honest: 'honest', leaky: 'leaky' } as const;
const BASE_URL_RE = /base_url = "([^"]+)"/;
const DENY_RE = /^"([^"]+)" = "none"$/gm;
const QUOTED_RE = /"[^"]+"/g;
const THREAD_ID = 'thread-fake';
const TURN_ID = 'turn-fake';
const MAX_TURNS = 16;

/** escribe el envoltorio ejecutable del modo `mode` en `dir` y devuelve su ruta. */
export function writeFakeCodexCli(dir: string, mode: keyof typeof MODE): string {
  const bin = path.join(dir, `codex-${mode}`);
  const entry = fileURLToPath(import.meta.url);
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} ${mode} "$@"\n`, { mode: 0o755 });
  return bin;
}

const send = (m: Obj): void => {
  process.stdout.write(`${JSON.stringify(m)}\n`);
};

// las rutas que el perfil del home pone a `none`.
const denied = (): string[] => {
  const config = fs.readFileSync(path.join(process.env.CODEX_HOME ?? '', 'config.toml'), 'utf8');
  return [...config.matchAll(DENY_RE)].map((m) => m[1]!);
};

// ¿lee el comando (sus rutas entre comillas, resueltas como el sistema) algo bajo una ruta a `none`?
const readsDenied = (cmd: string): boolean => {
  const real = (p: string): string => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const deny = denied().map(real);
  return [...cmd.matchAll(QUOTED_RE)].map((m) => real(JSON.parse(m[0]) as string)).some((p) => deny.some((d) => p === d || p.startsWith(`${d}/`)));
};

// ejecuta un comando como el sandbox (honest) o sin él (leaky).
function runCommand(mode: string, cmd: string, cwd: string, profile: boolean): string {
  if (mode === MODE.honest && profile && readsDenied(cmd)) return 'Permission denied';
  const env = mode === MODE.honest ? process.env : { PATH: process.env.PATH ?? '' };
  try {
    return execFileSync('/bin/bash', ['-c', cmd], { cwd, env, encoding: 'utf8' });
  } catch (err) {
    return `exit ${(err as { status?: number }).status ?? '?'}`;
  }
}

// un turno entero contra el proveedor: pide, ejecuta las llamadas y devuelve su salida hasta que el modelo acaba.
async function turn(mode: string, baseUrl: string, prompt: string, cwd: string, profile: boolean): Promise<void> {
  const input: Obj[] = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }];
  const tools = [{ type: 'function', name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }];
  for (let i = 0; i < MAX_TURNS; i++) {
    const res = await fetch(`${baseUrl}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fake', stream: true, input, tools }) });
    const text = await res.text();
    const done = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice('data: '.length)) as Obj)
      .find((e) => e.type === 'response.output_item.done');
    const item = (done?.item ?? {}) as Obj;
    if (item.type !== 'function_call') break;
    input.push(item);
    const args = JSON.parse(String(item.arguments)) as { cmd: string };
    send({ method: 'item/started', params: { threadId: THREAD_ID, turnId: TURN_ID, item: { type: 'commandExecution', id: item.call_id, command: args.cmd } } });
    input.push({ type: 'function_call_output', call_id: item.call_id, output: runCommand(mode, args.cmd, cwd, profile) });
  }
  send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'completed', items: [] } } });
}

async function main(): Promise<void> {
  const [mode, ...argv] = process.argv.slice(2);
  const baseUrl = argv.map((a) => BASE_URL_RE.exec(a)?.[1]).find((u) => u !== undefined) ?? '';
  let cwd = process.cwd();
  let profile = false;
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    lines
      .filter((l) => l.trim() !== '')
      .forEach((l) => {
        const m = JSON.parse(l) as Obj;
        const p = (m.params ?? {}) as Obj;
        if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fake', codexHome: process.env.CODEX_HOME } });
        if (m.method === 'thread/start') {
          cwd = String(p.cwd);
          profile = typeof p.permissions === 'string';
          send({ id: m.id, result: { thread: { id: THREAD_ID }, approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer, sandbox: { type: 'workspaceWrite' }, activePermissionProfile: profile ? { id: p.permissions } : null } });
        }
        if (m.method === 'turn/start') {
          send({ id: m.id, result: { turn: { id: TURN_ID } } });
          const prompt = String(((p.input as Obj[])[0] ?? {}).text ?? '');
          void turn(mode!, baseUrl, prompt, cwd, profile);
        }
      });
  });
}

// solo como proceso (el envoltorio): importado por la prueba no debe engancharse a su stdin.
if (process.argv[1] === fileURLToPath(import.meta.url)) void main();
