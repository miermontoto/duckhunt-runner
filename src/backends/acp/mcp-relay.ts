// el mcp de la plataforma para un agente acp (t#440 P14): los clis de acp solo cargan servidores mcp por url (http), así
// que el daemon abre por segmento un servidor http en 127.0.0.1 con un secreto propio del segmento, y reenvía cada
// mensaje a la plataforma con el token per-run (PlatformMcpProxy). el token no sale nunca de la memoria del daemon: el
// agente solo ve la url y el secreto, que mueren con el segmento.
// decisiones:
// - solo las tools que concede el toolset: tools/list se filtra y un tools/call de otra es un error sin salir de aquí.
// - el secreto se compara en tiempo constante; sin él (o con otro), 401 sin cuerpo.
// - un mensaje por POST (o un lote): una notificación es 202 sin cuerpo; sin GET de sse (405).
// - nunca lanza hacia el agente: un fallo de la plataforma vuelve como el error json-rpc de esa petición.
// non-goals: atar la conexión al proceso que la abre (el secreto solo vive en la memoria del cli y en la del daemon).

import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '../../claim.js';
import { JSONRPC_VERSION, rpcError } from '../../local/mcp.js';
import { PlatformMcpProxy, type JsonRpcMessage } from '../../platform-mcp-proxy.js';

const HOST = '127.0.0.1';
const PATH = '/mcp';
const BODY_MAX_BYTES = 8 * 1024 * 1024;
const CALL_TIMEOUT_MS = 300_000;
const SECRET_BYTES = 32;
const HTTP = { ok: 200, accepted: 202, unauthorized: 401, notFound: 404, notAllowed: 405, tooLarge: 413, badRequest: 400 } as const;
const RPC_INVALID_PARAMS = -32602;
const RPC_PARSE = -32700;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** el relé de un segmento: lo que el agente recibe como servidor mcp (url y cabecera) y cómo cerrarlo. */
export interface McpRelay {
  url: string;
  headers: { name: string; value: string }[];
  close(): Promise<void>;
}

// lee el cuerpo con tope; null si pasa.
function bodyOf(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > BODY_MAX_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

const sameSecret = (got: string, want: string): boolean => {
  const [a, b] = [Buffer.from(got), Buffer.from(want)];
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** abre el relé del servidor `server` con las tools `allowed` (ver cabecera). */
export async function openMcpRelay(server: Pick<McpServer, 'url' | 'token'>, allowed: readonly string[], fetchImpl: typeof fetch = fetch): Promise<McpRelay> {
  const secret = crypto.randomBytes(SECRET_BYTES).toString('hex');
  const proxy = new PlatformMcpProxy(server, fetchImpl);
  const granted = new Set(allowed);
  // un mensaje del agente a la plataforma, con el filtro de tools.
  const relay = async (msg: unknown): Promise<JsonRpcMessage | null> => {
    if (!isObj(msg)) return rpcError(null, RPC_PARSE, 'mensaje json-rpc inválido');
    const params = isObj(msg.params) ? msg.params : {};
    if (msg.method === 'tools/call' && !(typeof params.name === 'string' && granted.has(params.name))) return rpcError(msg.id, RPC_INVALID_PARAMS, 'tool no concedida a este run');
    const reply = await proxy.send(msg, AbortSignal.timeout(CALL_TIMEOUT_MS));
    if (msg.method === 'tools/list' && reply !== null && isObj(reply.result) && Array.isArray(reply.result.tools)) {
      return { ...reply, result: { ...reply.result, tools: reply.result.tools.filter((t) => isObj(t) && typeof t.name === 'string' && granted.has(t.name)) } };
    }
    return reply;
  };
  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice('Bearer '.length), secret)) return res.writeHead(HTTP.unauthorized).end();
      if ((req.url ?? '').split('?')[0] !== PATH) return res.writeHead(HTTP.notFound).end();
      if (req.method !== 'POST') return res.writeHead(HTTP.notAllowed).end();
      const body = await bodyOf(req);
      if (body === null) return res.writeHead(HTTP.tooLarge).end();
      let msg: unknown;
      try {
        msg = JSON.parse(body);
      } catch {
        return res.writeHead(HTTP.badRequest, { 'content-type': 'application/json' }).end(JSON.stringify(rpcError(null, RPC_PARSE, 'json inválido')));
      }
      const replies = Array.isArray(msg) ? (await Promise.all(msg.map(relay))).filter((r): r is JsonRpcMessage => r !== null) : [await relay(msg)].filter((r): r is JsonRpcMessage => r !== null);
      if (replies.length === 0) return res.writeHead(HTTP.accepted).end();
      res.writeHead(HTTP.ok, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(msg) ? replies : { jsonrpc: JSONRPC_VERSION, ...replies[0] }));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(HTTP.badRequest).end();
    });
  });
  // un cliente que corta (el agente sale a mitad) no puede tumbar el daemon.
  httpServer.on('clientError', (_err, socket) => socket.destroy());
  httpServer.on('connection', (socket) => socket.on('error', () => socket.destroy()));
  await new Promise<void>((resolve) => httpServer.listen(0, HOST, resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://${HOST}:${port}${PATH}`,
    headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
    close: () =>
      new Promise((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  };
}
