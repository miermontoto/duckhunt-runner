// toolset_v1 del claim (t#495, M5): validación estricta de lo que manda la plataforma. un campo desconocido, un tipo
// que no toca o un valor fuera de catálogo rechazan el toolset entero: lo que acabará en argv (ids de tools) o en
// recursos de la máquina (claves) no se interpreta a medias. en la fase en sombra un toolset rechazado no tumba el
// claim (claim.ts lo ignora con un aviso en el log): las listas del claim siguen mandando.
// autonomía (t#527): `autonomy` (un nivel del protocolo) y `approvals` (solo con ella: reglas «siempre aquí» de la
// conversación, con los topes del protocolo). que cada approval sea un id pasable por argv lo decide la criba del
// claim (claim.ts::vetTools), la misma para las listas del server y las del render.

import {
  AGENT_AUTONOMY_LEVELS,
  AGENT_PERMISSION_APPROVAL_MAX_CHARS,
  AGENT_PERMISSION_APPROVALS_MAX,
  GRANT_ACCESS,
  TOOLSET_SHELL,
  TOOLSET_V1,
  type AgentAutonomy,
  type GrantAccess,
  type ToolsetGrant,
  type ToolsetShell,
  type ToolsetV1,
} from '../vendor/runner-protocol/index.js';

// claves del toolset y de cada grant: ni una más.
const TOOLSET_KEYS: ReadonlySet<string> = new Set(['v', 'shell', 'fsWrite', 'memory', 'web', 'vcsPush', 'grants', 'platformTools', 'autonomy', 'approvals', 'subagents', 'workflows', 'fsRead', 'monitor', 'vcsMerge']);
const GRANT_KEYS: ReadonlySet<string> = new Set(['type', 'key', 'access']);
const FLAG_KEYS = ['fsWrite', 'memory', 'web', 'vcsPush'] as const;
// tipo de recurso (repo, aws, browser…) y su clave tal como el daemon la anunció (ws/slug, id de cuenta, default…):
// sin espacios ni caracteres de control, acotada.
const GRANT_TYPE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const GRANT_KEY_RE = /^[^\s\x00-\x1f\x7f]{1,200}$/;
// tool del mcp de la plataforma: acaba en argv como mcp__<server>__<tool>, sin comas ni saltos.
const PLATFORM_TOOL_RE = /^[A-Za-z0-9_-]{1,64}$/;
// topes holgados: solo acotan lo que se acepta.
const GRANTS_MAX = 32;
const PLATFORM_TOOLS_MAX = 512;

const SHELLS: readonly unknown[] = Object.values(TOOLSET_SHELL);
const ACCESSES: readonly unknown[] = Object.values(GRANT_ACCESS);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const invalid = (what: string): Error => new Error(`toolset_v1 inválido: ${what}`);

function onlyKeys(v: Obj, allowed: ReadonlySet<string>, where: string): void {
  const extra = Object.keys(v).filter((k) => !allowed.has(k));
  if (extra.length > 0) throw invalid(`${where} con campos desconocidos (${extra.join(', ')})`);
}

function grantOf(v: unknown, i: number): ToolsetGrant {
  const where = `grants[${i}]`;
  if (!isObj(v)) throw invalid(`${where} no es un objeto`);
  onlyKeys(v, GRANT_KEYS, where);
  if (typeof v.type !== 'string' || !GRANT_TYPE_RE.test(v.type)) throw invalid(`${where}.type no válido`);
  if (typeof v.key !== 'string' || !GRANT_KEY_RE.test(v.key)) throw invalid(`${where}.key no válida`);
  if (v.access !== undefined && !ACCESSES.includes(v.access)) throw invalid(`${where}.access: ${ACCESSES.join(' | ')}`);
  return { type: v.type, key: v.key, ...(v.access !== undefined ? { access: v.access as GrantAccess } : {}) };
}

// autonomía y approvals del toolset (ver cabecera): ausentes = el kit fijo.
function autonomyOf(raw: Obj): Pick<ToolsetV1, 'autonomy' | 'approvals'> {
  const { autonomy, approvals } = raw;
  if (autonomy !== undefined && !AGENT_AUTONOMY_LEVELS.includes(autonomy as AgentAutonomy)) throw invalid(`autonomy: ${AGENT_AUTONOMY_LEVELS.join(' | ')}`);
  if (approvals === undefined) return autonomy !== undefined ? { autonomy: autonomy as AgentAutonomy } : {};
  if (autonomy === undefined) throw invalid('approvals sin autonomy');
  if (
    !Array.isArray(approvals) ||
    approvals.length > AGENT_PERMISSION_APPROVALS_MAX ||
    !approvals.every((a) => typeof a === 'string' && a.length > 0 && a.length <= AGENT_PERMISSION_APPROVAL_MAX_CHARS)
  ) {
    throw invalid(`approvals: hasta ${AGENT_PERMISSION_APPROVALS_MAX} reglas de hasta ${AGENT_PERMISSION_APPROVAL_MAX_CHARS} caracteres`);
  }
  return { autonomy: autonomy as AgentAutonomy, approvals: [...(approvals as string[])] };
}

// subagentes y workflows (t#636): booleanos opcionales; workflows sin subagents no tiene sentido y se rechaza.
function delegationOf(raw: Obj): Pick<ToolsetV1, 'subagents' | 'workflows'> {
  const { subagents, workflows } = raw;
  if (subagents !== undefined && typeof subagents !== 'boolean') throw invalid('subagents no booleano');
  if (workflows !== undefined && typeof workflows !== 'boolean') throw invalid('workflows no booleano');
  if (workflows === true && subagents !== true) throw invalid('workflows sin subagents');
  return { ...(subagents !== undefined ? { subagents } : {}), ...(workflows !== undefined ? { workflows } : {}) };
}

// vigilar un comando (t#743): booleano opcional; true sin shell entera no tiene sentido (Monitor ejecuta un comando).
function monitorOf(raw: Obj): Pick<ToolsetV1, 'monitor'> {
  const { monitor } = raw;
  if (monitor === undefined) return {};
  if (typeof monitor !== 'boolean') throw invalid('monitor no booleano');
  if (monitor && raw.shell !== TOOLSET_SHELL.full) throw invalid('monitor sin shell full');
  return { monitor };
}

// sin las tools de leer ficheros (t#701): la clave solo admite false; ausente = las de siempre.
function fsReadOf(raw: Obj): Pick<ToolsetV1, 'fsRead'> {
  if (raw.fsRead === undefined) return {};
  if (raw.fsRead !== false) throw invalid('fsRead solo admite false');
  return { fsRead: false };
}

// sin fusionar (0.41): la clave solo admite false; ausente = lo que diga vcsPush.
function vcsMergeOf(raw: Obj): Pick<ToolsetV1, 'vcsMerge'> {
  if (raw.vcsMerge === undefined) return {};
  if (raw.vcsMerge !== false) throw invalid('vcsMerge solo admite false');
  return { vcsMerge: false };
}

/** valida el toolset_v1 de un claim (ver cabecera). lanza con el motivo. */
export function parseToolsetV1(raw: unknown): ToolsetV1 {
  if (!isObj(raw)) throw invalid('no es un objeto');
  onlyKeys(raw, TOOLSET_KEYS, 'el toolset');
  if (raw.v !== TOOLSET_V1) throw invalid(`versión ${JSON.stringify(raw.v)} (este runner habla la ${TOOLSET_V1})`);
  if (!SHELLS.includes(raw.shell)) throw invalid(`shell: ${SHELLS.join(' | ')}`);
  const missing = FLAG_KEYS.filter((k) => typeof raw[k] !== 'boolean');
  if (missing.length > 0) throw invalid(`${missing.join(', ')} no booleano`);
  if (!Array.isArray(raw.grants) || raw.grants.length > GRANTS_MAX) throw invalid(`grants: una lista de hasta ${GRANTS_MAX}`);
  const grants = raw.grants.map(grantOf);
  const ids = grants.map((g) => `${g.type}:${g.key}`);
  if (new Set(ids).size !== ids.length) throw invalid('grants repetidos');
  const tools = raw.platformTools;
  if (!Array.isArray(tools) || tools.length > PLATFORM_TOOLS_MAX || !tools.every((t) => typeof t === 'string' && PLATFORM_TOOL_RE.test(t))) {
    throw invalid(`platformTools: hasta ${PLATFORM_TOOLS_MAX} nombres de tool`);
  }
  return {
    v: TOOLSET_V1,
    shell: raw.shell as ToolsetShell,
    fsWrite: raw.fsWrite as boolean,
    memory: raw.memory as boolean,
    web: raw.web as boolean,
    vcsPush: raw.vcsPush as boolean,
    ...vcsMergeOf(raw),
    ...fsReadOf(raw),
    grants,
    platformTools: [...(tools as string[])],
    ...autonomyOf(raw),
    ...delegationOf(raw),
    ...monitorOf(raw),
  };
}
