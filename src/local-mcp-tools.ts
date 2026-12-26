// las tools de los servidores mcp locales de un run (los de sus recursos: la sesión de navegador, la lectura s3) para un
// backend que no los lanza él (t#893: codex): los lanza el daemon, fuera del sandbox del agente, y reenvía cada llamada. así la
// copia de la sesión, sus cookies y la aws del servidor nunca entran en el agente.
// decisiones:
// - se llaman `<servidor>__<tool>` (`res_browser_jira__click`): codex reserva `mcp__` y rechaza la sesión entera con una tool
//   que empiece así. solo salen las que el recurso permite (RunMcp.allowed, con el nombre de claude): la tool `session` de
//   un navegador no se lista nunca.
// - al cerrar, stdin fuera y un rato para salir solo (el navegador guarda su sesión al cerrarse); luego, señales a su
//   grupo. cerrar dos veces no hace nada.
// - un servidor que se cae responde error a lo pendiente; el run sigue sin él.

import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import { JSONRPC_VERSION } from './local/mcp.js';
import type { RunMcp } from './resources/lifecycle.js';
import type { McpServerEntry } from './resources/types.js';
import { signalGroup } from './run-lease.js';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'duckhunt-runner', version: '1' };
const START_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 300_000;
const CLOSE_GRACE_MS = 5_000;
const KILL_GRACE_MS = 2_000;
/** el prefijo con el que claude (y el feed) nombra una tool mcp. */
export const MCP_TOOL_PREFIX = 'mcp__';
const SEPARATOR = '__';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** una tool local, con el nombre con el que la ve el agente. */
export interface LocalMcpTool {
  name: string;
  description: string;
  inputSchema: Obj;
}

// un servidor stdio hablado en json-rpc, una línea por mensaje.
class StdioServer {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: Obj): void; reject(e: Error): void }>();
  private readonly exited: Promise<void>;

  constructor(
    private readonly name: string,
    private readonly child: ChildProcess,
  ) {
    const fail = (why: string): void => {
      [...this.pending.values()].forEach((p) => p.reject(new Error(`${name}: ${why}`)));
      this.pending.clear();
    };
    this.exited = new Promise((resolve) => {
      child.once('exit', () => (fail('el servidor se cerró'), resolve()));
      child.once('error', (err) => (fail(err.message), resolve()));
    });
    child.stdin!.on('error', () => fail('el servidor se cerró'));
    readline.createInterface({ input: child.stdout! }).on('line', (line) => this.onLine(line));
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      // un servidor puede escribir algo suelto en stdout: no es un mensaje.
      return;
    }
    if (!isObj(msg) || typeof msg.id !== 'number') return;
    const waiting = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (isObj(msg.error)) waiting?.reject(new Error(typeof msg.error.message === 'string' ? msg.error.message : 'error del servidor'));
    else waiting?.resolve(isObj(msg.result) ? msg.result : {});
  }

  notify(method: string): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, method })}\n`);
  }

  async request(method: string, params: Obj, timeoutMs: number): Promise<Obj> {
    const id = this.nextId++;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Obj>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`${this.name}: sin respuesta a ${method}`)), timeoutMs);
        if (this.child.exitCode !== null || !this.child.stdin!.writable) return reject(new Error(`${this.name}: el servidor se cerró`));
        this.child.stdin!.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method, params })}\n`);
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  private exitWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
    return Promise.race([this.exited.then(() => true), late]).finally(() => clearTimeout(timer));
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    if (await this.exitWithin(CLOSE_GRACE_MS)) return;
    signalGroup(this.child, 'SIGTERM');
    if (await this.exitWithin(KILL_GRACE_MS)) return;
    signalGroup(this.child, 'SIGKILL');
  }
}

/** las tools de los servidores locales de un run (ver cabecera). */
export class LocalMcpTools {
  private readonly owner = new Map<string, { server: StdioServer; tool: string }>();
  private closing: Promise<void> | null = null;

  private constructor(
    private readonly servers: readonly StdioServer[],
    readonly tools: readonly LocalMcpTool[],
  ) {}

  /** lanza los servidores de `mcp` con el env del run y lista sus tools permitidas; null sin ninguno. lanza si uno no arranca. */
  static async open(mcp: RunMcp, env: NodeJS.ProcessEnv): Promise<LocalMcpTools | null> {
    const entries = Object.entries(mcp.servers) as [string, McpServerEntry][];
    if (entries.length === 0) return null;
    const allowed = new Set(mcp.allowed);
    const started = entries.map(([name, e]): [string, StdioServer] => [name, new StdioServer(name, spawn(e.command, [...e.args], { env: { ...env, ...e.env }, stdio: ['pipe', 'pipe', 'ignore'], detached: true }))]);
    const servers = started.map(([, s]) => s);
    try {
      const listed = await Promise.all(
        started.map(async ([name, server]) => {
          await server.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, START_TIMEOUT_MS);
          server.notify('notifications/initialized');
          const { tools } = await server.request('tools/list', {}, START_TIMEOUT_MS);
          return (Array.isArray(tools) ? tools : [])
            .filter(isObj)
            .map((t) => ({ server, tool: String(t.name), name: `${name}${SEPARATOR}${String(t.name)}`, description: typeof t.description === 'string' ? t.description : '', inputSchema: isObj(t.inputSchema) ? t.inputSchema : { type: 'object' } }))
            .filter((t) => allowed.has(`${MCP_TOOL_PREFIX}${t.name}`));
        }),
      );
      const all = listed.flat();
      const out = new LocalMcpTools(servers, all.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
      all.forEach((t) => out.owner.set(t.name, { server: t.server, tool: t.tool }));
      return out;
    } catch (err) {
      await Promise.all(servers.map((s) => s.close()));
      throw err;
    }
  }

  has(name: string): boolean {
    return this.owner.has(name);
  }

  /** llama a una tool; lanza con el error del servidor. */
  call(name: string, args: Obj): Promise<Obj> {
    const own = this.owner.get(name);
    if (own === undefined) return Promise.reject(new Error(`la tool ${name} no es de este run`));
    return own.server.request('tools/call', { name: own.tool, arguments: args }, CALL_TIMEOUT_MS);
  }

  /** cierra los servidores y espera a que salgan (ver cabecera). nunca lanza. */
  close(): Promise<void> {
    this.closing ??= Promise.all(this.servers.map((s) => s.close())).then(() => undefined);
    return this.closing;
  }
}
