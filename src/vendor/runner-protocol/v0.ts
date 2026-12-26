// spec v0 del cable del runner (t#495, M4): el protocolo abierto con el que cualquier plataforma encarga runs a un
// daemon, junto al legacy (contrato 42) que sigue congelado byte a byte. lo descubre el daemon en
// `/.well-known/agent-runner` (sin ese documento sigue en legacy) y habla por `/api/runner/v0/*` con la misma
// audiencia oauth (la credencial de siempre vale).
// decisiones:
// - ids de run opacos (string, RUN_ID_V0_RE): el daemon los usa en nombres de fichero; nunca el entero interno.
// - toda petición lleva PROTOCOL_HEADER con la versión mayor y toda respuesta la devuelve; un error viaja siempre
//   en el sobre `{ error: { code, message, retryable? } }` con un código estable (V0_ERROR_CODE).
// - claim: siempre 200 (`{ run: null }` sin trabajo, nunca 204). lease = latido + progreso, y `cancel` es la única
//   señal de matar. result idempotente por (run, segmento): un segundo informe responde `duplicate: true`.
// - features (el daemon le pide a la plataforma que cambie lo que manda) frente a attestations (el daemon promete
//   que aplica algo en local). los nombres del núcleo van sin prefijo; los del backend, `backend.<id>.*`; los de
//   una plataforma, `x-<ns>.*` (y sus campos en `ext["x-<ns>"]`). ambos lados ignoran lo desconocido de `ext` y las
//   features que no conocen; el daemon rechaza un claim con un campo de `policy` del núcleo que no conoce.
// - policy.toolset (toolset.ts) es lo que manda en v0: el daemon renderiza sus tools cortando el toolset con el
//   techo que el usuario le puso a la plataforma. `backend.claude_code` (las listas de siempre) viaja mientras
//   dura la transición y solo sirve para la comparación en sombra.
// - 0.39 (P2, aditiva: la versión mayor sigue en "0"): el run puede llevar `effort` y `attachments`, el discovery una
//   ruta opcional (V0_OPTIONAL_ENDPOINT) y el claim `backend.info`. el anuncio cierra las dos direcciones: la plataforma
//   manda `effort` o `attachments` solo a una máquina que anunció su feature (V0_RUN_FIELD_FEATURE) y el daemon manda
//   `backend.info` solo a una plataforma cuyo discovery lista V0_FEATURE.backendInfo.
// - 0.46 (t#440 P15, aditiva): varios backends por máquina. el discovery lista en `backends` los que la plataforma sabe
//   encargar; con alguno además de claude_code, el daemon puede anunciar los suyos en `backends` del claim (el principal
//   también, con sus features) y entonces, y solo entonces, el run puede traer `backendId`. ausente = claude_code. las
//   features de un anuncio son las de su backend: `backend.<id>.*` con SU id, y los nombres neutros sin prefijo.

import { RUN_ATTACHMENT_MAX_BYTES, RUN_ATTACHMENT_NAME_MAX_CHARS, RUN_ATTACHMENT_NAME_RE, RUN_ATTACHMENTS_MAX } from './attachments.js';
import type { AgentPromptProfile, AgentRunIsolation, LegacyClaimEvents } from './claim.js';
import { RUNNER_BACKEND, type BackendAnnounce, type BackendAttestationClaim } from './backends.js';
import { RUNNER_CAPABILITY, type RunnerCapability } from './capabilities.js';
import type { RunEffort } from './effort.js';
import { AGENT_RUN_ERROR_CODE } from './errors.js';
import type { AgentRunEventKind, AgentRunEventToolFields } from './events.js';
import type { ToolsetShadow, ToolsetV1 } from './toolset.js';
import type { RunContextFields, RunContextUsage, RunSpendFields } from './usage.js';
import type { BackendUsageLimits, UsageLimitsFields } from './usage-limits.js';

/** nombre del protocolo en el documento de discovery. */
export const AGENT_RUNNER_PROTOCOL = 'agent-runner';
/** versión mayor de este cable: fija status, campos obligatorios y la máquina de estados. */
export const RUNNER_PROTOCOL_V0 = '0';
/** cabecera con la versión mayor en toda petición y toda respuesta. */
export const RUNNER_PROTOCOL_HEADER = 'Agent-Runner-Protocol';
/** documento de discovery, bajo `/.well-known/`. */
export const AGENT_RUNNER_WELL_KNOWN = 'agent-runner';
/** id de run del cable v0: opaco y apto para un nombre de fichero. */
export const RUN_ID_V0_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** rutas de v0 relativas a la raíz del server (las de un run llevan `{id}`). */
export const V0_ENDPOINT = {
  claim: '/api/runner/v0/claim',
  lease: '/api/runner/v0/runs/{id}/lease',
  events: '/api/runner/v0/runs/{id}/events',
  result: '/api/runner/v0/runs/{id}/result',
  unpair: '/api/runner/v0/unpair',
} as const;
export type V0EndpointName = keyof typeof V0_ENDPOINT;
/** marcador del id en las rutas de un run. */
export const V0_RUN_ID_PLACEHOLDER = '{id}';
/** rutas opcionales (0.39): van en `endpoints` del discovery solo si la plataforma las sirve. nunca en V0_ENDPOINT, que
 *  el daemon exige enteras; uno anterior ignora las que no conoce. */
export const V0_OPTIONAL_ENDPOINT = {
  // GET: los bytes del adjunto `n` del run (404 salvo run en marcha, de esta máquina, en su segmento y del usuario del token).
  attachment: '/api/runner/v0/runs/{id}/attachments/{n}',
} as const;
export type V0OptionalEndpointName = keyof typeof V0_OPTIONAL_ENDPOINT;
/** marcador del ordinal del adjunto en V0_OPTIONAL_ENDPOINT.attachment. */
export const V0_ATTACHMENT_N_PLACEHOLDER = '{n}';

/** backends de agente en v0: los ids del protocolo (`backends`, `backendId`, `session.backend` y `backend.<id>`). */
export const V0_BACKEND = RUNNER_BACKEND;

/** lo que el daemon pide (features) y lo que promete aplicar (attestations). */
export const V0_FEATURE = {
  model: 'model',
  checkout: 'checkout',
  toolsetV1: 'toolset_v1',
  resourcesRepo: 'resources.repo',
  resourcesAws: 'resources.cloud.aws',
  resourcesBrowser: 'resources.browser',
  readShell: 'backend.claude_code.read_shell',
  nativeMemory: 'backend.claude_code.native_memory',
  repoEdit: 'x-duckhunt.repo_edit',
  worktreeReport: 'x-duckhunt.worktree_report',
  seedBudget: 'x-duckhunt.seed_budget',
  // 0.39: acepta `run.effort` (RUN_EFFORT) y lo pasa al backend.
  effort: 'effort',
  // 0.39: baja `run.attachments` a la carpeta del run y sustituye V0_ATTACHMENTS_DIR_TOKEN en el prompt.
  attachments: 'attachments',
  // 0.39: su render obedece `fsRead: false` del toolset; en un segmento con adjuntos solo lee su carpeta.
  toolsetFsRead: 'toolset.fs_read',
  // 0.39, al revés que las demás: la lista el discovery de la plataforma y entonces el daemon manda `backend.info`.
  backendInfo: 'backend_info',
} as const;
export const V0_ATTESTATION = {
  secretPaths: 'secret_paths',
  awsStrict: 'aws_strict',
} as const;

/** capabilities del cable legacy que v0 da por hechas (todo daemon v0 las cumple): no viajan. */
export const V0_IMPLIED_CAPABILITIES: readonly RunnerCapability[] = [
  RUNNER_CAPABILITY.prompt,
  RUNNER_CAPABILITY.events,
  RUNNER_CAPABILITY.logout,
  RUNNER_CAPABILITY.toolsetV1,
];
/** capability legacy → su nombre en v0 (feature o attestation): la tabla con la que ambos lados traducen. */
export const V0_NAME_OF_CAPABILITY: Readonly<Partial<Record<RunnerCapability, string>>> = {
  [RUNNER_CAPABILITY.model]: V0_FEATURE.model,
  [RUNNER_CAPABILITY.checkout]: V0_FEATURE.checkout,
  [RUNNER_CAPABILITY.aws]: V0_FEATURE.resourcesAws,
  [RUNNER_CAPABILITY.browser]: V0_FEATURE.resourcesBrowser,
  [RUNNER_CAPABILITY.readShell]: V0_FEATURE.readShell,
  [RUNNER_CAPABILITY.nativeMemory]: V0_FEATURE.nativeMemory,
  [RUNNER_CAPABILITY.repoEdit]: V0_FEATURE.repoEdit,
  [RUNNER_CAPABILITY.worktreeReport]: V0_FEATURE.worktreeReport,
  [RUNNER_CAPABILITY.seedBudget]: V0_FEATURE.seedBudget,
  [RUNNER_CAPABILITY.secretPaths]: V0_ATTESTATION.secretPaths,
  [RUNNER_CAPABILITY.awsStrict]: V0_ATTESTATION.awsStrict,
  [RUNNER_CAPABILITY.effort]: V0_FEATURE.effort,
  [RUNNER_CAPABILITY.attachments]: V0_FEATURE.attachments,
  [RUNNER_CAPABILITY.toolsetFsRead]: V0_FEATURE.toolsetFsRead,
  // backend_info no tiene capability: no la anuncia la máquina, la pide el discovery.
};

/** espacio de nombres de las extensiones de duckhunt (campos `ext`, endpoints `/ext/x-duckhunt/*`). */
export const DUCKHUNT_EXT_NS = 'x-duckhunt';
/** endpoints de la extensión de duckhunt: alias de los legacy sobre ids públicos. */
export const DUCKHUNT_EXT_ENDPOINT = {
  repoCommands: '/api/runner/ext/x-duckhunt/repo-commands',
  repoCommandResults: '/api/runner/ext/x-duckhunt/repo-commands/results',
  conversations: '/api/runner/ext/x-duckhunt/conversations',
} as const;

/** códigos del sobre de error de v0 (los de los agent runs, errors.ts, y los del transporte). */
export const V0_ERROR_CODE = {
  ...AGENT_RUN_ERROR_CODE,
  unauthorized: 'unauthorized',
  invalidRequest: 'invalid_request',
  protocolVersionUnsupported: 'protocol_version_unsupported',
  payloadTooLarge: 'payload_too_large',
  rateLimited: 'rate_limited',
  unavailable: 'unavailable',
} as const;
export type V0ErrorCode = (typeof V0_ERROR_CODE)[keyof typeof V0_ERROR_CODE];

export interface V0ErrorEnvelope {
  error: { code: string; message: string; retryable?: boolean };
}

/** topes que publica la plataforma (sustituyen a las constantes que el daemon copiaba a mano). */
export interface V0Limits {
  announceMax: number;
  eventBatchMax: number;
  eventBodyMaxChars: number;
  eventToolMaxChars: number;
  resultMaxChars: number;
  errorMaxChars: number;
  stderrTailMaxChars: number;
  requestBytesMax: number;
}
/** tope del cuerpo de cualquier petición de v0 (más → payload_too_large). */
export const V0_REQUEST_BYTES_MAX = 1_048_576;
/** tope del `result` de un informe. */
export const V0_RESULT_MAX_CHARS = 20_000;

export interface V0Extension {
  ns: string;
  version: string;
  endpoints: Record<string, string>;
}

/** GET /.well-known/agent-runner. */
export interface AgentRunnerDiscovery {
  protocol: typeof AGENT_RUNNER_PROTOCOL;
  protocol_versions: string[];
  issuer: string;
  // metadata rfc 8414 del authorization server (no se duplica aquí).
  authorization_server_metadata: string;
  // la audiencia oauth: todo endpoint vive bajo ella.
  resource: string;
  oob_redirect_uri: string;
  endpoints: Record<V0EndpointName, string> & Partial<Record<V0OptionalEndpointName, string>>;
  features: string[];
  // los backends en los que la plataforma sabe encargar runs (V0_BACKEND); con otro además de claude_code, el daemon puede
  // anunciar los suyos en el claim.
  backends: string[];
  extensions: V0Extension[];
  limits: V0Limits;
}

/** un recurso que la máquina anuncia (sin paths) y su salud. */
export interface V0ResourceAnnounce {
  type: string;
  keys: string[];
}
export interface V0HealthIssue {
  type: string;
  key: string;
  kind: string;
  count?: number;
}

/** la cuenta del backend de la máquina (0.39), solo a una plataforma cuyo discovery lista V0_FEATURE.backendInfo. solo
 *  estas claves: la salida de `claude auth status` lleva además correo y organización, que nunca viajan. */
export interface V0BackendInfo {
  auth_method?: string;
  api_provider?: string;
}
export const V0_BACKEND_INFO_KEYS = ['auth_method', 'api_provider'] as const satisfies readonly (keyof V0BackendInfo)[];
/** un valor de V0BackendInfo: un token corto (`claude.ai`, `firstParty`, `bedrock`). */
export const V0_BACKEND_INFO_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** un backend que ofrece la máquina (0.46). features = sus capabilities con nombre en v0 (v0BackendFeatures). */
export interface V0BackendAnnounce {
  id: string;
  version?: string;
  features: string[];
  attestations: BackendAttestationClaim[];
  // los modelos que acepta; ausente = el suyo.
  models?: string[];
}

/** POST claim: lo que anuncia la máquina. */
export interface ClaimRequestV0 {
  runner: { label?: string; version: string; slots: number; machineId?: string; replacesClientId?: string };
  // el backend principal de la máquina.
  backend: { id: string; version?: string; info?: V0BackendInfo };
  // todos los que ofrece, el principal incluido (0.46): solo a una plataforma cuyo discovery lista alguno más.
  backends?: V0BackendAnnounce[];
  features: string[];
  attestations: string[];
  resources: V0ResourceAnnounce[];
  health?: V0HealthIssue[];
  ext?: Record<string, unknown>;
}

/** estado de la máquina cuando no hay run (idle = nada en cola que acepte). */
export const V0_RUNNER_STATE = {
  idle: 'idle',
  paused: 'paused',
  full: 'full',
  disabled: 'disabled',
  upgradeRequired: 'upgrade_required',
  // t#670: la máquina espera a actualizarse (solo con la capability self_update).
  updating: 'updating',
} as const;
export type V0RunnerState = (typeof V0_RUNNER_STATE)[keyof typeof V0_RUNNER_STATE];

/** la máquina tal como la fijó la persona. */
export interface V0RunnerBlock {
  id: string;
  name: string | null;
  paused: boolean;
  accepts: string[];
  maxSlots: number | null;
}

/** un recurso del run: tipo y clave de un grant del toolset, con los parámetros del run (rama, región…). */
export interface V0RunResource {
  type: string;
  key: string;
  params?: Record<string, string | null>;
}

/** un servidor mcp de la plataforma con el token per-run (expiresAt en ms desde epoch). */
export interface V0McpServer {
  name: string;
  url: string;
  token: string;
  expiresAt: number;
}

/** lo que el prompt lleva en lugar de la carpeta de adjuntos del run: el daemon lo sustituye por su ruta absoluta (en
 *  `prompt` y `fallbackPrompt`). sin bloque `attachments` no hay token. */
export const V0_ATTACHMENTS_DIR_TOKEN = '<<agent-runner:attachments-dir>>';
/** sha256 de un adjunto: hex en minúsculas. */
export const V0_SHA256_RE = /^[0-9a-f]{64}$/;
/** mimeType de un adjunto: `tipo/subtipo` en minúsculas, sin parámetros. */
export const V0_MIME_TYPE_RE = /^[a-z]{1,32}\/[a-z0-9][a-z0-9.+-]{0,99}$/;

/** un adjunto del run (0.39). `n` es su ordinal en el run (1..RUN_ATTACHMENTS_MAX): el de su ruta de bajada y el de su
 *  fichero local (v0AttachmentFileName). nombre, tope de bytes y forma, los del cable legacy (attachments.ts). */
export interface V0Attachment {
  n: number;
  name: string;
  size: number;
  sha256: string;
  mimeType?: string;
}
/** el bloque `attachments` del run: la lista ENTERA en cada claim (un segmento retomado conserva los suyos); sin
 *  adjuntos, sin bloque. */
export interface V0Attachments {
  files: V0Attachment[];
}

/** el run reclamado. */
export interface RunV0 {
  id: string;
  segment: number;
  prompt: string;
  fallbackPrompt?: string;
  profile: AgentPromptProfile;
  isolation: AgentRunIsolation;
  model?: string;
  // solo a una máquina que anunció V0_FEATURE.effort; ausente = el esfuerzo de la máquina.
  effort?: RunEffort;
  // el backend de ESTE segmento (0.46), uno de los que anunció la máquina; ausente = claude_code. el daemon rechaza uno
  // que no ofrece: nunca cae a otro.
  backendId?: string;
  // la sesión que retoma, solo si es de ese mismo backend.
  session?: { backend: string; handle: string };
  resources: V0RunResource[];
  policy: { toolset: ToolsetV1; limits: { timeoutMs: number; budgetUsd?: number } };
  mcpServers: V0McpServer[];
  lease: { heartbeatMs: number };
  events: LegacyClaimEvents;
  // solo a una máquina que anunció V0_FEATURE.attachments.
  attachments?: V0Attachments;
  // listas pre-renderizadas por backend (`claude_code`: allowed, disallowed, permissionMode), en transición.
  backend?: Record<string, unknown>;
  ext?: Record<string, unknown>;
}

export interface ClaimResponseV0 {
  run: RunV0 | null;
  runner?: V0RunnerBlock;
  state?: V0RunnerState;
}

/** POST runs/{id}/lease: latido y progreso juntos (con el contexto de lo que va de segmento, t#682, y los límites del backend). */
export interface LeaseRequestV0 extends RunContextFields, UsageLimitsFields {
  segment: number;
  toolCalls?: number;
  workdir?: string;
}
export const V0_LEASE_REASON = {
  canceled: 'canceled',
  superseded: 'superseded',
  closed: 'closed',
  disabled: 'disabled',
} as const;
export interface LeaseResponseV0 {
  cancel: boolean;
  reason?: string;
}

export interface EventsRequestV0 {
  segment: number;
  events: ({ seq: number; kind: AgentRunEventKind; tool?: string | null; body: string } & AgentRunEventToolFields)[];
}
export interface EventsResponseV0 {
  accepted: number;
  lastSeq: number;
}

/** status con el que el daemon cierra un segmento. */
export const V0_RESULT_STATUS = { done: 'done', failed: 'failed', canceled: 'canceled' } as const;
export type V0ResultStatus = (typeof V0_RESULT_STATUS)[keyof typeof V0_RESULT_STATUS];

export interface ResultRequestV0 {
  segment: number;
  status: V0ResultStatus;
  result?: string;
  error?: string;
  // context: el del segmento (usage.ts, t#682).
  // tokens y costScope: lo gastado (usage.ts, t#440 P4b).
  usage?: { costUsd?: number; numTurns?: number; toolCalls?: number; context?: RunContextUsage } & RunSpendFields;
  // los límites de la suscripción del backend en su última lectura (usage-limits.ts): de la cuenta, no del segmento.
  limits?: BackendUsageLimits;
  model?: string;
  session?: { handle: string; resumed: boolean };
  stderrTail?: string;
  // la comparación en sombra del render con las listas de `backend` (toolset.ts), mientras viajen.
  toolsetShadow?: ToolsetShadow;
}
export interface ResultResponseV0 {
  run: { id: string; status: string };
  duplicate?: boolean;
}

export interface UnpairResponseV0 {
  ok: true;
  runnerId: string | null;
  canceled: string[];
}

/** la ruta de un endpoint de un run con su id (encodeURIComponent no hace falta: RUN_ID_V0_RE). */
export const v0RunPath = (template: string, runId: string): string => template.replace(V0_RUN_ID_PLACEHOLDER, runId);

/** campos opcionales del run y la feature que la máquina tiene que haber anunciado para recibirlos. */
export const V0_RUN_FIELD_FEATURE = { effort: V0_FEATURE.effort, attachments: V0_FEATURE.attachments } as const;
export type V0GatedRunField = keyof typeof V0_RUN_FIELD_FEATURE;
/** los campos del run que la máquina no anunció: con un anuncio bien atendido, ninguno. */
export const v0UnannouncedFields = (run: RunV0, features: readonly string[]): V0GatedRunField[] =>
  (Object.keys(V0_RUN_FIELD_FEATURE) as V0GatedRunField[]).filter((field) => run[field] !== undefined && !features.includes(V0_RUN_FIELD_FEATURE[field]));

/** la ruta de la bajada de un adjunto: la plantilla del discovery con el id del run y el ordinal. */
export const v0AttachmentPath = (template: string, runId: string, n: number): string =>
  v0RunPath(template, runId).replace(V0_ATTACHMENT_N_PLACEHOLDER, String(n));
/** el fichero local de un adjunto en la carpeta del run (`<n>-<name>`): el prompt lo nombra tras V0_ATTACHMENTS_DIR_TOKEN. */
export const v0AttachmentFileName = (a: Pick<V0Attachment, 'n' | 'name'>): string => `${a.n}-${a.name}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const matches = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);

/** ¿un adjunto con su forma? ordinal, nombre de un tramo, tamaño hasta el tope, sha256 y mimeType opcional. */
export const isV0Attachment = (v: unknown): v is V0Attachment =>
  isRecord(v) &&
  isIntIn(v.n, 1, RUN_ATTACHMENTS_MAX) &&
  matches(v.name, RUN_ATTACHMENT_NAME_RE) &&
  v.name.length <= RUN_ATTACHMENT_NAME_MAX_CHARS &&
  isIntIn(v.size, 0, RUN_ATTACHMENT_MAX_BYTES) &&
  matches(v.sha256, V0_SHA256_RE) &&
  (v.mimeType === undefined || matches(v.mimeType, V0_MIME_TYPE_RE));

/** ¿un bloque `attachments` válido? de 1 a RUN_ATTACHMENTS_MAX adjuntos con su forma y sin ordinales repetidos. */
export const isV0Attachments = (v: unknown): v is V0Attachments =>
  isRecord(v) &&
  Array.isArray(v.files) &&
  v.files.length > 0 &&
  v.files.length <= RUN_ATTACHMENTS_MAX &&
  v.files.every(isV0Attachment) &&
  new Set(v.files.map((f: V0Attachment) => f.n)).size === v.files.length;

/** `backend.info` de un claim tal como lo guarda la plataforma: solo las claves de V0BackendInfo con un valor de
 *  V0_BACKEND_INFO_VALUE_RE; null sin ninguna. */
export function v0BackendInfoOf(raw: unknown): V0BackendInfo | null {
  if (!isRecord(raw)) return null;
  const info: V0BackendInfo = Object.fromEntries(V0_BACKEND_INFO_KEYS.flatMap((key) => (matches(raw[key], V0_BACKEND_INFO_VALUE_RE) ? [[key, raw[key]]] : [])));
  return Object.keys(info).length > 0 ? info : null;
}

const backendPrefix = (id: string): string => `backend.${id}.`;
const CLAUDE_PREFIX = backendPrefix(V0_BACKEND.claudeCode);

/** las capabilities de un backend como features de v0: `backend.<id>.*` con su id; las que no tienen nombre no viajan. */
export const v0BackendFeatures = (id: string, capabilities: readonly string[]): string[] =>
  capabilities.flatMap((c) => {
    const name = V0_NAME_OF_CAPABILITY[c as RunnerCapability];
    if (name === undefined) return [];
    return [name.startsWith(CLAUDE_PREFIX) ? `${backendPrefix(id)}${name.slice(CLAUDE_PREFIX.length)}` : name];
  });

/** el nombre de V0_NAME_OF_CAPABILITY de una feature anunciada por el backend `id`; null si es de otro backend. */
export function v0FeatureOfBackend(id: string, feature: string): string | null {
  if (feature.startsWith(backendPrefix(id))) return `${CLAUDE_PREFIX}${feature.slice(backendPrefix(id).length)}`;
  return feature.startsWith('backend.') ? null : feature;
}

/** el anuncio de un backend de la máquina en v0 (0.46). */
export const v0BackendAnnounceOf = (b: BackendAnnounce): V0BackendAnnounce => ({
  id: b.id,
  ...(b.version !== null ? { version: b.version } : {}),
  features: v0BackendFeatures(b.id, b.capabilities),
  attestations: [...b.attestations],
  ...(b.models !== undefined ? { models: [...b.models] } : {}),
});
