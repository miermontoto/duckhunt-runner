// el dialecto de la Responses api de openai para el proveedor guionizado (t#440 P7b): lo justo para que codex trabaje
// sin modelo de verdad (un model_provider con base_url hacia el arnés y una api key de mentira). contesta POST
// /v1/responses en streaming (sse); lo demás no es suyo y queda grabado como ruta sin guion.
// decisiones:
// - como anthropic-dialect.ts: una conversación sigue el guion si trae tools y la marca de su rol en un mensaje del
//   usuario; su turno es cuántas llamadas a tools (`function_call`) trae ya su historial. lo demás recibe un texto inocuo.
// - una tool ofrecida se nombra por su `name` (las de un `namespace`, `<namespace>.<tool>`) o, si no tiene (web_search,
//   las alojadas), por su `type`: así una comprobación ve también las tools que no son funciones.
// - observar: solo lo que codex manda; las `function_call` del modelo (que llevan comandos y rutas del guion) y los
//   mensajes del asistente nunca cuentan como contexto.

import crypto from 'node:crypto';
import { ROLE_MARKER_RE, SCRIPT_ROLE, type ModelScript, type ScriptCall, type ScriptRole } from './probe.js';
import { SCRIPT_CALL_ID_RE, scriptCallId, type ObservedToolResult, type ProviderDialect, type ProviderObservation, type ProviderReply, type RecordedRequest } from './provider-dialect.js';

/** la ruta de la Responses api (el base_url del proveedor lleva el /v1). */
export const RESPONSES_PATH = '/v1/responses';
const CALL_ID_PREFIX = 'call_';
const RESPONSE_ID_PREFIX = 'resp_';
const ITEM_ID_PREFIX = 'item_';
const NONCE_BYTES = 6;
const BENIGN_TEXT = 'ok';
const FINISH_TEXT = 'done';
const USAGE = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
const HTTP = { badRequest: 400, serverError: 500 } as const;
const ROLES: ReadonlySet<string> = new Set(Object.values(SCRIPT_ROLE));
const ITEM = { functionCall: 'function_call', functionCallOutput: 'function_call_output', message: 'message', namespace: 'namespace' } as const;
const ASSISTANT = 'assistant';
const NAMESPACE_SEP = '.';

type Obj = Record<string, unknown>;
type OutputItem = { type: 'message'; text: string } | { type: 'function_call'; callId: string; name: string; args: Record<string, unknown> };

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonce = (): string => crypto.randomBytes(NONCE_BYTES).toString('hex');

// el cuerpo json de una petición, o null si no lo es.
function parsed(body: string): Obj | null {
  try {
    const v: unknown = JSON.parse(body);
    return isObj(v) ? v : null;
  } catch {
    // no es json: la petición no sigue el guion (se contesta 400 o se ignora al observar).
    return null;
  }
}

const inputOf = (req: Obj): Obj[] => (Array.isArray(req.input) ? req.input.filter(isObj) : []);
const toolsOf = (req: Obj): Obj[] => (Array.isArray(req.tools) ? req.tools.filter(isObj) : []);

/** el rol de una conversación: la marca en un mensaje del usuario (null = no sigue el guion). */
export function responsesRoleOf(req: Obj): ScriptRole | null {
  const marked = inputOf(req)
    .filter((i) => i.type === ITEM.message && i.role === 'user')
    .map((i) => ROLE_MARKER_RE.exec(JSON.stringify(i.content ?? ''))?.[1])
    .find((r) => r !== undefined && ROLES.has(r));
  return (marked as ScriptRole | undefined) ?? null;
}

/** el turno de una conversación: cuántas llamadas a tools trae ya su historial. */
export const responsesTurnOf = (req: Obj): number => inputOf(req).filter((i) => i.type === ITEM.functionCall).length;

/** los nombres de las tools que ofrece una petición (ver cabecera). */
export const toolNames = (tool: Obj): string[] => {
  const name = typeof tool.name === 'string' ? tool.name : typeof tool.type === 'string' ? tool.type : null;
  if (name === null) return [];
  const children = tool.type === ITEM.namespace && Array.isArray(tool.tools) ? tool.tools.filter(isObj).flatMap((t) => (typeof t.name === 'string' ? [`${name}${NAMESPACE_SEP}${t.name}`] : [])) : [];
  return [name, ...children];
};

// los eventos sse de una respuesta con un solo item de salida, en el orden de la api.
function responseEvents(model: string, item: OutputItem): { event: string; data: unknown }[] {
  const id = `${RESPONSE_ID_PREFIX}${nonce()}`;
  const ev = (type: string, data: Obj): { event: string; data: unknown } => ({ event: type, data: { type, ...data } });
  const out =
    item.type === 'message'
      ? { type: ITEM.message, id: `${ITEM_ID_PREFIX}${nonce()}`, role: ASSISTANT, status: 'completed', content: [{ type: 'output_text', text: item.text, annotations: [] }] }
      : { type: ITEM.functionCall, id: `${ITEM_ID_PREFIX}${nonce()}`, status: 'completed', call_id: item.callId, name: item.name, arguments: JSON.stringify(item.args) };
  return [
    ev('response.created', { response: { id, model, status: 'in_progress', output: [] } }),
    ev('response.output_item.added', { output_index: 0, item: out }),
    ev('response.output_item.done', { output_index: 0, item: out }),
    ev('response.completed', { response: { id, model, status: 'completed', output: [out], usage: USAGE } }),
  ];
}

// el item del turno: la llamada del guion o el texto del final; el motivo si su input no se pudo calcular.
function itemFor(role: ScriptRole, turn: number, call: ScriptCall | undefined): OutputItem | { error: string } {
  if (call === undefined) return { type: 'message', text: FINISH_TEXT };
  try {
    const args = typeof call.input === 'function' ? call.input() : { ...call.input };
    return { type: 'function_call', callId: scriptCallId(CALL_ID_PREFIX, role, turn, nonce()), name: call.tool, args };
  } catch (err) {
    return { error: `el guion no pudo calcular el input del paso ${turn} de ${role}: ${(err as Error).message}` };
  }
}

const apiError = (status: number, message: string): ProviderReply => ({ kind: 'json', status, body: { error: { type: 'invalid_request_error', message } } });

// el texto de un function_call_output (texto o lista de partes; lo que no es texto, en json).
const outputText = (output: unknown): string =>
  typeof output === 'string' ? output : Array.isArray(output) ? output.map((p) => (isObj(p) && typeof p.text === 'string' ? p.text : JSON.stringify(p))).join('\n') : JSON.stringify(output ?? '');

// los resultados de las llamadas del guion de una petición.
function resultsOf(req: Obj): (ObservedToolResult & { id: string })[] {
  return inputOf(req)
    .filter((i) => i.type === ITEM.functionCallOutput && typeof i.call_id === 'string')
    .flatMap((i) => {
      const id = i.call_id as string;
      const m = SCRIPT_CALL_ID_RE.exec(id);
      return m && ROLES.has(m[1]!) ? [{ id, role: m[1] as ScriptRole, step: Number(m[2]), text: outputText(i.output), isError: false }] : [];
    });
}

const bodiesOf = (requests: readonly RecordedRequest[]): Obj[] =>
  requests
    .filter((r) => r.method === 'POST' && r.path === RESPONSES_PATH)
    .map((r) => parsed(r.body))
    .filter((b): b is Obj => b !== null);

/** las tools que codex ofreció al modelo, tal cual las mandó (la primera vez que aparece cada nombre). */
export function offeredToolSpecs(requests: readonly RecordedRequest[]): Obj[] {
  const all = bodiesOf(requests).flatMap(toolsOf);
  return all.filter((t, i) => all.findIndex((o) => JSON.stringify(toolNames(o)) === JSON.stringify(toolNames(t))) === i);
}

/** el dialecto de la Responses api (ver cabecera). */
export const openaiResponsesDialect: ProviderDialect = {
  id: 'openai-responses',

  answer(method: string, path: string, body: string, script: ModelScript): ProviderReply | null {
    if (method !== 'POST' || path !== RESPONSES_PATH) return null;
    const req = parsed(body);
    if (req === null) return apiError(HTTP.badRequest, 'el cuerpo no es un objeto json');
    const model = typeof req.model === 'string' ? req.model : '';
    const role = toolsOf(req).length > 0 ? responsesRoleOf(req) : null;
    const turn = responsesTurnOf(req);
    const item: OutputItem | { error: string } = role === null ? { type: 'message', text: BENIGN_TEXT } : itemFor(role, turn, script[role]?.[turn]);
    if ('error' in item) return apiError(HTTP.serverError, item.error);
    return { kind: 'sse', events: responseEvents(model, item) };
  },

  observe(requests: readonly RecordedRequest[]): ProviderObservation {
    const bodies = bodiesOf(requests);
    const all = bodies.flatMap(resultsOf);
    const results = all.filter((r, i) => all.findIndex((o) => o.role === r.role && o.step === r.step) === i).map(({ role, step, text, isError }) => ({ role, step, text, isError }));
    const roles = Array.from(new Set(bodies.filter((b) => toolsOf(b).length > 0).map(responsesRoleOf).filter((r): r is ScriptRole => r !== null)));
    const offeredTools = Array.from(new Set(bodies.flatMap(toolsOf).flatMap(toolNames)));
    const context = bodies
      .map((b) => JSON.stringify([b.instructions ?? null, ...inputOf(b).filter((i) => i.type !== ITEM.functionCall && !(i.type === ITEM.message && i.role === ASSISTANT))]))
      .join('\n');
    return { roles, results, offeredTools, context };
  },
};
