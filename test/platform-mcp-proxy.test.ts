// el mcp de la plataforma a través del daemon (t#652, platform-mcp-proxy.ts): cada mensaje es un POST con el token en
// la cabecera, la sesión que devuelve la plataforma se reenvía y la versión del protocolo sale del initialize; la
// respuesta llega en json o en sse; una notificación no espera nada; y todo fallo (http, red, redirección, cuerpo que
// no la trae) vuelve como el error json-rpc de esa petición, sin el cuerpo de la respuesta.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlatformMcpProxy } from '../src/platform-mcp-proxy.js';

const TOKEN = 'dho_run_token';
const URL_MCP = 'http://duckhunt.test/mcp';
const signal = new AbortController().signal;

interface Seen {
  headers: Headers;
  body: Record<string, unknown>;
  redirect: RequestRedirect | undefined;
}

// un fetch falso que contesta `reply(n)` a la petición n y guarda lo que vio.
function fakeFetch(reply: (n: number, body: Record<string, unknown>) => Response | Error): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    seen.push({ headers: new Headers(init?.headers), body, redirect: init?.redirect });
    const r = reply(seen.length - 1, body);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return { fetch: f, seen };
}

const rpc = (id: number, result: unknown): Response => Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'mcp-session-id': 'sess-1' } });

test('POST con el token, la sesión adoptada y la versión del initialize en las siguientes; sin seguir redirecciones', async () => {
  const { fetch, seen } = fakeFetch((n, body) => (n === 0 ? rpc(0, { protocolVersion: '2025-06-18' }) : n === 1 ? new Response(null, { status: 202 }) : rpc(body.id as number, { tools: [] })));
  const proxy = new PlatformMcpProxy({ url: URL_MCP, token: TOKEN }, fetch);
  assert.deepEqual(await proxy.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }, signal), { jsonrpc: '2.0', id: 0, result: { protocolVersion: '2025-06-18' } });
  assert.equal(await proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal), null, 'una notificación no espera respuesta');
  assert.deepEqual(await proxy.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, signal), { jsonrpc: '2.0', id: 1, result: { tools: [] } });
  assert.equal(seen[0]!.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(seen[0]!.headers.get('mcp-session-id'), null);
  assert.equal(seen[0]!.headers.get('mcp-protocol-version'), null);
  assert.match(seen[0]!.headers.get('accept') ?? '', /application\/json.*text\/event-stream/);
  assert.equal(seen[2]!.headers.get('mcp-session-id'), 'sess-1');
  assert.equal(seen[2]!.headers.get('mcp-protocol-version'), '2025-06-18');
  assert.ok(seen.every((s) => s.redirect === 'manual'));
});

test('respuesta en sse: la de su id, entre notificaciones y comentarios', async () => {
  const sse = [': keep-alive', '', 'event: message', 'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}', '', 'data: {"jsonrpc":"2.0","id":5,', 'data: "result":{"ok":true}}', '', ''].join('\n');
  const { fetch } = fakeFetch(() => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  const proxy = new PlatformMcpProxy({ url: URL_MCP, token: TOKEN }, fetch);
  assert.deepEqual(await proxy.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} }, signal), { jsonrpc: '2.0', id: 5, result: { ok: true } });
});

test('cada fallo vuelve como error json-rpc de esa petición, con el status y sin el cuerpo', async () => {
  const cases: [string, Response | Error][] = [
    ['HTTP 401', new Response(`{"error":"invalid_token ${TOKEN}"}`, { status: 401 })],
    ['HTTP 302', new Response(null, { status: 302, headers: { location: 'http://evil.test/' } })],
    ['red caída', new Error('ECONNREFUSED')],
    ['sin la respuesta', Response.json({ jsonrpc: '2.0', id: 99, result: {} })],
    ['cuerpo roto', new Response('no es json', { headers: { 'content-type': 'application/json' } })],
    ['202 a una petición', new Response(null, { status: 202 })],
  ];
  // i/o secuencial: un proxy por caso.
  for (const [label, reply] of cases) {
    const { fetch } = fakeFetch(() => reply);
    const out = await new PlatformMcpProxy({ url: URL_MCP, token: TOKEN }, fetch).send({ jsonrpc: '2.0', id: 7, method: 'tools/call' }, signal);
    const error = (out as { error?: { code: number; message: string } } | null)?.error;
    assert.equal(out?.id, 7, label);
    assert.equal(error?.code, -32603, label);
    assert.ok(!error?.message.includes(TOKEN), `${label}: sin el cuerpo ni el token`);
  }
  const { fetch } = fakeFetch(() => new Error('ECONNREFUSED'));
  assert.equal(await new PlatformMcpProxy({ url: URL_MCP, token: TOKEN }, fetch).send({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal), null, 'una notificación que falla no contesta nada');
});

test('una sesión o una versión que no cabe en una cabecera no se adopta (no rompe las peticiones siguientes)', async () => {
  const { fetch, seen } = fakeFetch((n, body) =>
    n === 0
      ? Response.json({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 'x\ny' } }, { headers: { 'mcp-session-id': 'a'.repeat(300) } })
      : rpc(body.id as number, {}),
  );
  const proxy = new PlatformMcpProxy({ url: URL_MCP, token: TOKEN }, fetch);
  await proxy.send({ jsonrpc: '2.0', id: 0, method: 'initialize' }, signal);
  await proxy.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, signal);
  assert.equal(seen[1]!.headers.get('mcp-protocol-version'), null);
  assert.equal(seen[1]!.headers.get('mcp-session-id'), null);
});
