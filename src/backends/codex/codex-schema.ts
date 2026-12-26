// el subconjunto del protocolo app-server de codex que usa el driver (t#440 P7a): qué se recorta del esquema que genera
// el binario (`codex app-server generate-json-schema --experimental`), su hash canónico, la tabla VERIFIED y un validador mínimo de
// json schema con el que el plan y el app-server falso de las pruebas se comprueban contra lo vendorizado.
// decisiones:
// - solo lo que el driver envía o lee: los métodos de cliente (initialize, thread/start, turn/start, turn/interrupt),
//   TODAS las peticiones server→client (una nueva es drift: hay que decidir su respuesta), las notificaciones que lee y
//   las respuestas de aprobación. de cada fichero, solo las propiedades que se usan: `deep` las resuelve entera (enums,
//   variantes) y `shallow` deja su $ref sin seguir (Thread, Turn, ThreadItem: enormes y recursivos).
// - se quitan `description`, `title` y `$schema` (texto, no contrato); `default` se queda: cambia lo que vale omitir.
// - el recorte es idempotente: recortar un recorte da lo mismo (así el app-server falso lo reescribe en disco).
// - de las peticiones de aprobación se recortan todas las claves que el runner conoce (CODEX_APPROVAL_KEYS): las que
//   declina por estar puestas también, para que su forma no cambie sin verlo.
// - el validador es estricto: una clave que el subconjunto no conoce es un error. el driver solo manda lo verificado.
// - el esquema es el experimental (t#440 P7c, formato 2): el plan elige su perfil de permisos por nombre (`permissions`),
//   que solo existe con `experimentalApi`. del sandbox heredado (`sandbox`, `sandboxPolicy`) no se recorta nada en los
//   params: el validador estricto rechaza un plan que los mande.
// - formato 3 (t#440 P8): lo que el driver usa al correr de verdad: reanudar el hilo (thread/resume), hablarle a mitad de
//   turno (turn/steer), las tools de la plataforma como `dynamicTools` de thread/start y su petición item/tool/call, cuya
//   respuesta (un anyOf en la raíz) se recorta entera (`whole`).
// non-goals: validar todo json schema (sin $ref remotos, patternProperties, if/then).

import { createHash } from 'node:crypto';
import { CODEX_SCHEMA_SUBSET } from './codex-schema-subset.js';

/** la versión del formato del recorte (cambia el hash si cambia la forma de recortar). */
export const CODEX_SCHEMA_SUBSET_FORMAT = 3;

/** versiones de codex verificadas: el hash del recorte de su esquema. una fuera de la tabla solo vale con el mismo recorte y
 *  todas las puertas en PASS (codex-schema-guard.ts, codex-attest.ts). */
export const CODEX_VERIFIED: Readonly<Record<string, { schemaSha256: string }>> = {
  '0.177.4': { schemaSha256: 'c458079278912e8a507af1aaf47c51cea4caf5f926c2fbe465ec4db325039007' },
};

// qué se toma de cada fichero de parámetros/respuesta.
interface PropsPick {
  deep?: readonly string[];
  shallow?: readonly string[];
}
// los ficheros sobre (ClientRequest, ServerRequest…): sus métodos y el tipo de sus params; 'all' = todos.
interface EnvelopePick {
  methods: readonly string[] | 'all';
}
// un fichero entero, con sus $ref resueltos (una respuesta que es un anyOf en la raíz).
interface WholePick {
  whole: true;
}

/** métodos del driver, por dirección. */
export const CODEX_METHOD = {
  initialize: 'initialize',
  initialized: 'initialized',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  turnStart: 'turn/start',
  turnSteer: 'turn/steer',
  turnInterrupt: 'turn/interrupt',
} as const;

/** la petición server→client de una tool dinámica (las de la plataforma, P8). */
export const CODEX_DYNAMIC_TOOL_CALL = 'item/tool/call';

/** las notificaciones que el driver lee. */
export const CODEX_NOTIFICATION = {
  error: 'error',
  threadStarted: 'thread/started',
  turnStarted: 'turn/started',
  turnCompleted: 'turn/completed',
  itemStarted: 'item/started',
  itemCompleted: 'item/completed',
  tokenUsage: 'thread/tokenUsage/updated',
} as const;

const APPROVAL_IDS = ['threadId', 'turnId', 'itemId'] as const;

/** las claves de cada petición de aprobación que el runner conoce (otra cualquiera = decline): `vetted` se leen,
 * `informative` se admiten con cualquier valor y se ignoran (la respuesta nunca las usa), `local` solo valen ausentes,
 * null o el entorno local, y `elevating` solo ausentes o null. el recorte las vigila todas: una que cambia de forma o
 * desaparece es drift. */
export const CODEX_APPROVAL_KEYS = {
  command: {
    vetted: [...APPROVAL_IDS, 'startedAtMs', 'approvalId', 'command', 'commandActions', 'cwd', 'kind', 'reason'],
    // t#440 P7c: codex 0.172.0 propone una enmienda de execpolicy en TODA aprobación rutinaria (`git status`) y dice qué
    // decisiones caben; declinarlas por eso dejaba el modo manual sin ningún sí. el runner contesta accept o decline.
    informative: ['availableDecisions', 'proposedExecpolicyAmendment'],
    local: ['environmentId'],
    elevating: ['additionalPermissions', 'networkApprovalContext', 'proposedNetworkPolicyAmendments'],
  },
  // la de ficheros no trae enmiendas ni decisiones (esquema de 0.172.0): nada que tolerar, grantRoot sigue cerrado.
  fileChange: { vetted: [...APPROVAL_IDS, 'startedAtMs', 'reason'], informative: [], local: [], elevating: ['grantRoot'] },
} as const;
/** el único entorno de una aprobación de comando que el runner admite. */
export const CODEX_LOCAL_ENVIRONMENT = 'local';
/** las claves de una petición de aprobación, por cómo se tratan. */
export interface CodexApprovalKeys {
  vetted: readonly string[];
  informative: readonly string[];
  local: readonly string[];
  elevating: readonly string[];
}
// `kind` se sigue entero: una variante nueva es drift.
const DEEP_APPROVAL_KEYS: readonly string[] = ['kind'];
const approvalPick = (k: CodexApprovalKeys): PropsPick => {
  const all = [...k.vetted, ...k.informative, ...k.local, ...k.elevating];
  return { deep: all.filter((n) => DEEP_APPROVAL_KEYS.includes(n)), shallow: all.filter((n) => !DEEP_APPROVAL_KEYS.includes(n)) };
};

/** qué se recorta de cada fichero del bundle (rutas relativas a `--out`). */
export const CODEX_SCHEMA_PICK: Readonly<Record<string, PropsPick | EnvelopePick | WholePick>> = {
  'ClientRequest.json': { methods: [CODEX_METHOD.initialize, CODEX_METHOD.threadStart, CODEX_METHOD.threadResume, CODEX_METHOD.turnStart, CODEX_METHOD.turnSteer, CODEX_METHOD.turnInterrupt] },
  'ClientNotification.json': { methods: [CODEX_METHOD.initialized] },
  'ServerRequest.json': { methods: 'all' },
  'ServerNotification.json': { methods: Object.values(CODEX_NOTIFICATION) },
  'v1/InitializeParams.json': { deep: ['clientInfo', 'capabilities'] },
  'v1/InitializeResponse.json': { shallow: ['userAgent', 'codexHome'] },
  'v2/ThreadStartParams.json': { deep: ['approvalPolicy', 'approvalsReviewer', 'permissions', 'cwd', 'model', 'ephemeral', 'dynamicTools'] },
  'v2/ThreadStartResponse.json': { deep: ['approvalPolicy', 'approvalsReviewer', 'activePermissionProfile', 'sandbox'], shallow: ['thread', 'cwd', 'model', 'instructionSources'] },
  'v2/ThreadResumeParams.json': { deep: ['threadId', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'permissions', 'model'] },
  'v2/ThreadResumeResponse.json': { deep: ['approvalPolicy', 'approvalsReviewer', 'activePermissionProfile', 'sandbox'], shallow: ['thread', 'cwd', 'model', 'instructionSources'] },
  'v2/TurnStartParams.json': { deep: ['threadId', 'input', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'permissions', 'model', 'effort'] },
  'v2/TurnStartResponse.json': { shallow: ['turn'] },
  'v2/TurnSteerParams.json': { deep: ['threadId', 'expectedTurnId', 'input'] },
  'v2/TurnSteerResponse.json': { shallow: ['turnId'] },
  'v2/TurnInterruptParams.json': { deep: ['threadId', 'turnId'] },
  'v2/TurnInterruptResponse.json': {},
  'v2/ErrorNotification.json': { shallow: ['error', 'threadId', 'turnId', 'willRetry'] },
  'v2/ThreadStartedNotification.json': { shallow: ['thread'] },
  'v2/TurnStartedNotification.json': { shallow: ['threadId', 'turn'] },
  'v2/TurnCompletedNotification.json': { shallow: ['threadId', 'turn'] },
  'v2/ItemStartedNotification.json': { shallow: ['threadId', 'turnId', 'item'] },
  'v2/ItemCompletedNotification.json': { shallow: ['threadId', 'turnId', 'item'] },
  'v2/ThreadTokenUsageUpdatedNotification.json': { deep: ['threadId', 'turnId', 'tokenUsage'] },
  'CommandExecutionRequestApprovalParams.json': approvalPick(CODEX_APPROVAL_KEYS.command),
  'CommandExecutionRequestApprovalResponse.json': { deep: ['decision'] },
  'FileChangeRequestApprovalParams.json': approvalPick(CODEX_APPROVAL_KEYS.fileChange),
  'FileChangeRequestApprovalResponse.json': { deep: ['decision'] },
  'PermissionsRequestApprovalResponse.json': { deep: ['permissions', 'scope'] },
  'McpServerElicitationRequestResponse.json': { deep: ['action', 'content'] },
  'ToolRequestUserInputResponse.json': { deep: ['answers'] },
  'DynamicToolCallParams.json': { deep: ['threadId', 'turnId', 'callId', 'tool', 'arguments', 'namespace', 'supportedResultFormat'] },
  'DynamicToolCallResponse.json': { whole: true },
};

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObj = { [k: string]: Json };

/** el recorte: por fichero, sus propiedades (o sus métodos). */
export interface CodexSchemaSubset {
  format: typeof CODEX_SCHEMA_SUBSET_FORMAT;
  files: Readonly<Record<string, JsonObj>>;
}

const DROPPED_KEYS: ReadonlySet<string> = new Set(['description', 'title', '$schema']);
const REF_PREFIX = '#/definitions/';
const PROPERTIES = 'properties';

const isObj = (v: unknown): v is JsonObj => typeof v === 'object' && v !== null && !Array.isArray(v);

// quita lo que es texto y, en `deep`, sigue los $ref locales (un ciclo deja el $ref tal cual). las claves de
// `properties` son nombres de propiedad, no anotaciones: una propiedad `description` (la de una tool dinámica) se queda.
function clean(node: Json, defs: JsonObj, deep: boolean, seen: readonly string[]): Json {
  if (Array.isArray(node)) return node.map((n) => clean(n, defs, deep, seen));
  if (!isObj(node)) return node;
  const ref = node.$ref;
  if (deep && typeof ref === 'string' && ref.startsWith(REF_PREFIX)) {
    const name = ref.slice(REF_PREFIX.length);
    const target = defs[name];
    if (target !== undefined && !seen.includes(name)) return clean(target, defs, deep, [...seen, name]);
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(([k]) => !DROPPED_KEYS.has(k) && k !== 'definitions')
      .map(([k, v]) => [k, k === PROPERTIES && isObj(v) ? Object.fromEntries(Object.entries(v).map(([n, p]) => [n, clean(p, defs, deep, seen)])) : clean(v, defs, deep, seen)]),
  );
}

const refName = (v: unknown): string | null => (isObj(v) && typeof v.$ref === 'string' ? v.$ref.slice(v.$ref.lastIndexOf('/') + 1) : null);

// los métodos de un fichero sobre y el tipo de sus params (null = sin params).
function pickEnvelope(file: JsonObj, pick: EnvelopePick, where: string): JsonObj {
  const variants = Array.isArray(file.oneOf) ? file.oneOf.filter(isObj) : [];
  const all = new Map(
    variants.flatMap((v) => {
      const props = isObj(v.properties) ? v.properties : {};
      const method = isObj(props.method) && Array.isArray(props.method.enum) ? props.method.enum[0] : undefined;
      return typeof method === 'string' ? [[method, refName(props.params)] as const] : [];
    }),
  );
  const wanted = pick.methods === 'all' ? [...all.keys()] : pick.methods;
  const missing = wanted.filter((m) => !all.has(m));
  return { methods: Object.fromEntries([...wanted].sort().map((m) => [m, missing.includes(m) ? `missing:${where}` : (all.get(m) ?? null)])) };
}

// las propiedades elegidas de un fichero de parámetros o respuesta (una que falta queda marcada: es drift).
function pickProps(file: JsonObj, pick: PropsPick): JsonObj {
  const defs = isObj(file.definitions) ? file.definitions : {};
  const props = isObj(file.properties) ? file.properties : {};
  const take = (names: readonly string[] | undefined, deep: boolean): [string, Json][] => (names ?? []).map((n) => [n, props[n] === undefined ? 'missing' : clean(props[n]!, defs, deep, [])]);
  const properties = Object.fromEntries([...take(pick.deep, true), ...take(pick.shallow, false)].sort(([a], [b]) => a.localeCompare(b)));
  return { properties, required: Array.isArray(file.required) ? [...file.required].filter((r): r is string => typeof r === 'string').sort() : [] };
}

const isEnvelope = (p: PropsPick | EnvelopePick | WholePick): p is EnvelopePick => 'methods' in p;
const isWhole = (p: PropsPick | EnvelopePick | WholePick): p is WholePick => 'whole' in p;

/** el recorte de un bundle generado: `read` devuelve el json de un fichero relativo, o null si no está. */
export function extractSubset(read: (file: string) => unknown): CodexSchemaSubset {
  const files = Object.fromEntries(
    Object.entries(CODEX_SCHEMA_PICK).map(([file, pick]) => {
      const raw = read(file);
      if (!isObj(raw)) return [file, { missing: true }];
      if (isWhole(pick)) return [file, clean(raw, isObj(raw.definitions) ? raw.definitions : {}, true, []) as JsonObj];
      return [file, isEnvelope(pick) ? pickEnvelope(raw, pick, file) : pickProps(raw, pick)];
    }),
  );
  return { format: CODEX_SCHEMA_SUBSET_FORMAT, files };
}

// json con las claves ordenadas: el mismo recorte da siempre el mismo texto.
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : isObj(v)
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(',')}}`
      : JSON.stringify(v);

/** el sha256 del recorte en su forma canónica. */
export const subsetSha256 = (s: CodexSchemaSubset): string => createHash('sha256').update(canonical(s)).digest('hex');

/** el recorte vendorizado (codex-schema-subset.ts). */
export const vendoredSubset = (): CodexSchemaSubset => CODEX_SCHEMA_SUBSET as CodexSchemaSubset;

// el fichero de un tipo del recorte por su nombre (ThreadStartParams → v2/ThreadStartParams.json).
function fileOfType(subset: CodexSchemaSubset, type: string): JsonObj | null {
  const key = Object.keys(subset.files).find((f) => f === `${type}.json` || f.endsWith(`/${type}.json`));
  return key === undefined ? null : subset.files[key]!;
}

const methodsOf = (subset: CodexSchemaSubset, envelope: string): JsonObj => {
  const file = subset.files[envelope];
  return isObj(file) && isObj(file.methods) ? file.methods : {};
};

/** el esquema de los params de un método de cliente (o de la respuesta a una petición del server); null = no está. */
export function paramsSchema(subset: CodexSchemaSubset, envelope: 'ClientRequest.json' | 'ServerRequest.json' | 'ServerNotification.json', method: string): JsonObj | null {
  const type = methodsOf(subset, envelope)[method];
  return typeof type === 'string' ? fileOfType(subset, type) : null;
}

/** el esquema de la respuesta a una petición server→client (su tipo de params con Response en vez de Params). */
export function responseSchema(subset: CodexSchemaSubset, method: string): JsonObj | null {
  const type = methodsOf(subset, 'ServerRequest.json')[method];
  return typeof type === 'string' && type.endsWith('Params') ? fileOfType(subset, `${type.slice(0, -'Params'.length)}Response`) : null;
}

/** los métodos server→client del recorte. */
export const serverRequestMethods = (subset: CodexSchemaSubset): string[] => Object.keys(methodsOf(subset, 'ServerRequest.json'));

const typeOk = (t: string, v: unknown): boolean =>
  t === 'null'
    ? v === null
    : t === 'array'
      ? Array.isArray(v)
      : t === 'object'
        ? isObj(v)
        : t === 'integer'
          ? Number.isInteger(v)
          : t === 'number'
            ? typeof v === 'number' && Number.isFinite(v)
            : typeof v === t;

/** los errores de `value` frente a un esquema del recorte (estricto con las claves; ver cabecera). [] = válido. */
export function schemaErrors(schema: Json, value: unknown, at = '$'): string[] {
  if (schema === true) return [];
  if (schema === false || !isObj(schema)) return [`${at}: esquema que no admite nada`];
  if (schema.missing !== undefined) return [`${at}: fuera del recorte`];
  const errors: string[] = [];
  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === 'string') : null;
  if (types !== null && !types.some((t) => typeOk(t, value))) return [`${at}: no es ${types.join('|')}`];
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) errors.push(`${at}: fuera de ${JSON.stringify(schema.enum)}`);
  if (typeof schema.minLength === 'number' && typeof value === 'string' && value.length < schema.minLength) errors.push(`${at}: demasiado corto`);
  if (Array.isArray(schema.allOf)) errors.push(...schema.allOf.flatMap((s) => schemaErrors(s, value, at)));
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => schemaErrors(s, value, at).length === 0)) errors.push(`${at}: ninguna variante casa`);
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s) => schemaErrors(s, value, at).length === 0).length !== 1) errors.push(`${at}: no casa exactamente una variante`);
  // un `required` sin `properties` (las variantes de un oneOf que solo distinguen por la clave presente) se exige tal cual.
  if (isObj(value) && !isObj(schema.properties) && Array.isArray(schema.required)) {
    errors.push(...schema.required.filter((r): r is string => typeof r === 'string' && value[r] === undefined).map((r) => `${at}.${r}: falta`));
  }
  if (isObj(value) && isObj(schema.properties)) {
    const props = schema.properties;
    const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [];
    // en un fichero recortado, `required` puede nombrar lo que no se recortó: solo cuenta lo que está en `properties`.
    errors.push(...required.filter((r) => Object.hasOwn(props, r) && value[r] === undefined).map((r) => `${at}.${r}: falta`));
    const extra = schema.additionalProperties;
    Object.entries(value).forEach(([k, v]) => {
      if (Object.hasOwn(props, k)) errors.push(...schemaErrors(props[k]!, v, `${at}.${k}`));
      else if (isObj(extra)) errors.push(...schemaErrors(extra, v, `${at}.${k}`));
      else if (extra !== true) errors.push(`${at}.${k}: clave fuera del recorte`);
    });
  }
  if (Array.isArray(value) && schema.items !== undefined && !Array.isArray(schema.items)) errors.push(...value.flatMap((v, i) => schemaErrors(schema.items as Json, v, `${at}[${i}]`)));
  return errors;
}
