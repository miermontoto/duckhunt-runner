// el canal de control de claude (t#652, control-channel.ts): cada petición recibe su control_response con su request_id
// (permiso, mcp, acuse de una notificación), lo que no es de la plataforma o no pregunta se contesta con error o deny sin
// reenviarse, una cancelación o el cierre abortan lo que queda en vuelo sin escribir nada, y una espera de permiso no
// bloquea el mcp.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlChannel, type ControlHandlers } from '../src/control-channel.js';
import type { PermissionAnswer } from '../src/permission-server.js';
import type { JsonRpcMessage, McpRelay } from '../src/platform-mcp-proxy.js';

type Obj = Record<string, unknown>;

// un canal con lo que escribe a la vista; `permission` y `relay` deciden cada caso.
function channel(handlers: Partial<ControlHandlers> & { relay?: McpRelay } = {}): { ch: ControlChannel; written: Obj[]; settled: () => Promise<void> } {
  const written: Obj[] = [];
  const mcp = new Map<string, McpRelay>(handlers.relay ? [['duckhunt', handlers.relay]] : []);
  const ch = new ControlChannel((line) => written.push(JSON.parse(line) as Obj), { permission: handlers.permission ?? null, mcp }, '[test]');
  return { ch, written, settled: () => new Promise((r) => setTimeout(r, 10)) };
}

const request = (id: string, req: Obj): Obj => ({ type: 'control_request', request_id: id, request: req });
const echo: McpRelay = { send: async (m: JsonRpcMessage) => (m.id === undefined ? null : { jsonrpc: '2.0', id: m.id, result: { method: m.method } }) };

test('mcp_message: la respuesta del relé en mcp_response con su request_id; una notificación, el acuse vacío', async () => {
  const { ch, written, settled } = channel({ relay: echo });
  assert.equal(ch.observe(request('r1', { subtype: 'mcp_message', server_name: 'duckhunt', message: { jsonrpc: '2.0', id: 3, method: 'tools/list' } })), true);
  ch.observe(request('r2', { subtype: 'mcp_message', server_name: 'duckhunt', message: { jsonrpc: '2.0', method: 'notifications/initialized' } }));
  await settled();
  assert.deepEqual(written, [
    { type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { mcp_response: { jsonrpc: '2.0', id: 3, result: { method: 'tools/list' } } } } },
    { type: 'control_response', response: { subtype: 'success', request_id: 'r2', response: { mcp_response: { jsonrpc: '2.0', result: {}, id: 0 } } } },
  ]);
});

test('mcp_message a un servidor que no es de la plataforma del segmento: error, sin reenviarse', async () => {
  let sent = 0;
  const { ch, written, settled } = channel({ relay: { send: async () => (sent++, null) } });
  ch.observe(request('r1', { subtype: 'mcp_message', server_name: 'otro', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }));
  ch.observe(request('r2', { subtype: 'mcp_message', server_name: 'duckhunt', message: 'no es un objeto' }));
  await settled();
  assert.equal(sent, 0);
  assert.deepEqual(
    written.map((w) => (w.response as Obj).subtype),
    ['error', 'error'],
  );
});

test('can_use_tool: lo que decide la plataforma, con la llamada del cli; en un run que no pregunta, deny', async () => {
  const calls: Obj[] = [];
  const allow = async (call: Obj): Promise<PermissionAnswer> => (calls.push(call), { behavior: 'allow', updatedInput: call.input as Obj });
  const asking = channel({ permission: allow });
  asking.ch.observe(request('p1', { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'touch x' }, tool_use_id: 'toolu_1', permission_suggestions: [] }));
  await asking.settled();
  assert.deepEqual(calls, [{ tool_name: 'Bash', input: { command: 'touch x' }, tool_use_id: 'toolu_1' }], 'solo lo que la tool de permisos recibía');
  assert.deepEqual((asking.written[0]!.response as Obj).response, { behavior: 'allow', updatedInput: { command: 'touch x' } });

  const fixed = channel();
  fixed.ch.observe(request('p2', { subtype: 'can_use_tool', tool_name: 'Bash', input: {} }));
  await fixed.settled();
  assert.equal(((fixed.written[0]!.response as Obj).response as Obj).behavior, 'deny');
});

test('una espera de permiso no bloquea el mcp; cancelarla la aborta y su respuesta no se escribe', async () => {
  let aborted = false;
  const waiting = (_call: Obj, signal: AbortSignal): Promise<PermissionAnswer> =>
    new Promise((resolve) => signal.addEventListener('abort', () => ((aborted = true), resolve({ behavior: 'deny', message: 'cancelada' }))));
  const { ch, written, settled } = channel({ permission: waiting, relay: echo });
  ch.observe(request('p1', { subtype: 'can_use_tool', tool_name: 'Bash', input: {} }));
  ch.observe(request('m1', { subtype: 'mcp_message', server_name: 'duckhunt', message: { jsonrpc: '2.0', id: 1, method: 'ping' } }));
  await settled();
  assert.deepEqual(written.map((w) => (w.response as Obj).request_id), ['m1'], 'el mcp contesta mientras el permiso espera');
  assert.equal(ch.observe({ type: 'control_cancel_request', request_id: 'p1' }), true);
  await settled();
  assert.equal(aborted, true);
  assert.equal(written.length, 1, 'la cancelada no se contesta');
});

test('cerrar aborta lo que queda y descarta lo que llegue después; un subtipo desconocido es un error; lo demás no es del canal', async () => {
  let aborted = false;
  const waiting = (_call: Obj, signal: AbortSignal): Promise<PermissionAnswer> => new Promise((resolve) => signal.addEventListener('abort', () => ((aborted = true), resolve({ behavior: 'deny', message: 'x' }))));
  const { ch, written, settled } = channel({ permission: waiting });
  ch.observe(request('u1', { subtype: 'hook_callback' }));
  ch.observe(request('p1', { subtype: 'can_use_tool', tool_name: 'Bash', input: {} }));
  await settled();
  assert.deepEqual(written.map((w) => [(w.response as Obj).request_id, (w.response as Obj).subtype]), [['u1', 'error']]);
  ch.close();
  await settled();
  assert.equal(aborted, true);
  ch.observe(request('late', { subtype: 'hook_callback' }));
  await settled();
  assert.equal(written.length, 1, 'tras cerrar no se escribe nada');
  assert.equal(ch.observe({ type: 'assistant' }), false);
  assert.equal(ch.observe({ type: 'control_request', request: {} }), true, 'sin request_id: del canal, pero descartada');
});
