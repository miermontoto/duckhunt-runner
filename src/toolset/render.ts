// render de toolset_v1 a las listas de tools de claude code (t#495, M5): el claude-code-kit.ts del server, portado
// al daemon, que es quien sabe de su backend. hoy corre en sombra (shadow.ts): las listas que mandan siguen siendo
// las del claim; tras el flip saldrán de aquí.
// allow: leer el repo (Read/Grep/Glob) + Bash entero con shell full + Edit/Write si escribe + la web si navega + los
// patrones aws de lectura (`Bash(aws <servicio> <operación>*)`, servicio + operación) + mcp__<server>__<tool>.
// deny, como defensa en profundidad sobre el allowlist (dontAsk ya niega lo no listado): NotebookEdit siempre, la
// web si no navega, Edit/Write enteras si ni escribe ni amplía su memoria, Bash entero sin shell, los comandos aws
// de secretos y de fichero local con la shell de solo lectura, las lecturas de credenciales en todo kit sin shell
// entera y, sin vcsPush, push y remotos (con vcsPush y vcsMerge false, solo lo que fusiona: VCS_MERGE_DENY). el orden de los ids es el del server: el render se compara con sus listas.
// decisiones:
// - invariantes del daemon, no del cable: las lecturas de credenciales negadas en todo kit sin Bash entero (con
//   Bash entero no acotarían nada) y el permission mode (dontAsk sin autonomía; con ella, el de su nivel).
// - la aws en lectura sale de shell read + un grant de aws + la aws cli de esta máquina (lo que el server deduce de
//   la capability `aws`). sin grant no hay patrones: la identidad aws por defecto no se concede implícita.
// - la aws en lectura es la tabla de operaciones exactas del protocolo (AGENT_AWS_READ_RULES, 0.50.0) y su deny el del
//   protocolo (AGENT_AWS_READ_DENIED_RULES: secretos, parámetros, credenciales, lo que lleva literales del usuario),
//   no la de escritores de fichero del claim legacy (claim.ts::AWS_OUTFILE_COMMANDS), que el parse del claim sigue
//   añadiendo a todo kit de lectura.
// - autonomía (t#527, `autonomy` del toolset): el nivel decide qué va al allow, igual que el server; lo demás lo
//   pregunta la tool de permisos (manual), lo decide el clasificador del cli (auto) o pasa sin preguntar (bypass). el
//   allow = leer + Bash entero solo en bypass con shell full + Edit/Write y la web fuera de manual + la aws en lectura
//   como siempre + las tools de la plataforma + `approvals` al final, sin repetir. el deny es el mismo que sin
//   autonomía (en bypass sigue mandando) y el permission mode, el del nivel (AGENT_AUTONOMY_PERMISSION_MODE).
// - una approval nunca da lo que el toolset efectivo (ya cortado por el techo) no concede (approvalsFor): fuera la que
//   hoy no se ofrecería (approvalOffered del protocolo, 0.50.0: un prefijo que no es de un runner de tests conocido,
//   `Bash` entero, un lanzador o un entorno delante; el deny por defecto de «siempre aquí»), y
//   `Bash`/`Bash(…)` sin shell entera, Edit/Write/MultiEdit/NotebookEdit sin escritura, WebFetch/WebSearch sin web y
//   todo `mcp__…` que no sea una de sus platformTools en el servidor de la plataforma. lo descartado va al log de lo
//   recortado (approvalsNarrowed, `approval:<id>`); con el techo de duckhunt no se descarta nada.
// - subagentes (t#636, `subagents`/`workflows` del toolset): Agent, Task y TaskStop (y Workflow si se concede) tras las
//   tools de la plataforma en cualquier nivel (lo que hagan sus subagentes lo decide el nivel igual: heredan los
//   permisos del run); al deny, ListAgents y SendMessage (alcanzan otras sesiones de la máquina) y Workflow si no se
//   concede (en auto o bypass no basta con no listarla).
// - monitor (t#743, `monitor` del toolset): Monitor tras Workflow solo donde Bash va al allow (ejecuta un comando: en
//   manual y auto lo decide el nivel, como Bash); al deny, Monitor si no se concede y, con la clave, las programaciones de
//   sesión del cli (live-session.ts cierra stdin al acabar el turno y se perderían en silencio) y lo que sale de la máquina.

import {
  AGENT_AUTONOMY,
  AGENT_AUTONOMY_PERMISSION_MODE,
  AGENT_AWS_READ_DENIED_RULES,
  AGENT_AWS_READ_RULES,
  AGENT_CLI_CREDENTIAL_PATHS,
  approvalOffered,
  GRANT_TYPE,
  TOOLSET_SHELL,
  VCS_MERGE_DENY,
  type ToolsetV1,
} from '../vendor/runner-protocol/index.js';
import { BASH_TOOL, PROMPT_PERMISSION_MODE } from '../claim.js';

// ids de las built-in del cli de claude por capacidad del toolset (CLAUDE_CODE_TOOLS del server).
export const CLAUDE_CODE_TOOLS = {
  fsRead: ['Read', 'Grep', 'Glob'],
  shell: BASH_TOOL,
  fsWrite: ['Edit', 'Write'],
  web: ['WebFetch', 'WebSearch'],
  notebook: 'NotebookEdit',
  // t#636: el cli 2.1.319 anuncia Task y la llama Agent: van las dos.
  subagents: ['Agent', 'Task', 'TaskStop'],
  workflow: 'Workflow',
  crossSession: ['ListAgents', 'SendMessage'],
  // t#743 (`monitor` del toolset): vigilar un comando; las programaciones de sesión (mueren con el proceso) y lo que sale
  // de la máquina (avisos push del cli, rutinas en la nube), negadas con la clave.
  monitor: 'Monitor',
  sessionSchedules: ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup'],
  offMachine: ['PushNotification', 'RemoteTrigger'],
} as const;

// lecturas de credenciales locales, genéricas y relativas a ~ (AGENT_SECRET_READ_DENY del server). las rutas reales
// de esta máquina las añade aparte secret-paths.ts al argv. las de otros clis de agente y los transcripts ajenos
// (AGENT_CLI_CREDENTIAL_PATHS, t#651) espejan al server: misma lista y mismo orden (inserción contigua tras el tmp).
export const SECRET_READ_DENY: readonly string[] = [
  'Read(~/.aws/**)',
  'Read(~/.ssh/**)',
  'Read(~/.duckhunt-runner.json)',
  'Read(~/.claude/.credentials.json)',
  'Read(~/.config/gh/**)',
  'Read(~/.netrc)',
  'Read(~/.git-credentials)',
  'Read(~/.docker/config.json)',
  'Read(//tmp/duckhunt-runner-*)',
  ...AGENT_CLI_CREDENTIAL_PATHS.map((p) => `Read(~/${p})`),
];

// sin vcsPush: ni push ni remotos (AGENT_UNATTENDED_EDIT_DENY del server; de mejor esfuerzo con Bash entero).
export const VCS_PUSH_DENY: readonly string[] = [`${BASH_TOOL}(git push*)`, `${BASH_TOOL}(git remote*)`, `${BASH_TOOL}(gh *)`];

/** ¿empuja el run sin límites? un backend que no sabe negar solo la fusión lo trata como sin push. */
export const pushesFreely = (t: ToolsetV1): boolean => t.vcsPush && t.vcsMerge !== false;
// el deny de push cubre el de fusionar.
const vcsDeny = (t: ToolsetV1): readonly string[] => (!t.vcsPush ? VCS_PUSH_DENY : t.vcsMerge === false ? VCS_MERGE_DENY : []);

const MCP_PREFIX = 'mcp__';
const MCP_SEPARATOR = '__';
// la built-in de edición múltiple del cli: solo cuenta para cribar approvals (el kit no la nombra).
const MULTI_EDIT_TOOL = 'MultiEdit';
// cómo se anota en lo recortado una approval descartada.
const APPROVAL_NARROWED_PREFIX = 'approval:';
// familias de built-in de una approval y lo que el toolset tiene que conceder para cada una.
const APPROVAL_GATES: readonly { tools: readonly string[]; granted: (t: ToolsetV1) => boolean }[] = [
  { tools: [CLAUDE_CODE_TOOLS.shell], granted: (t) => t.shell === TOOLSET_SHELL.full },
  { tools: [...CLAUDE_CODE_TOOLS.fsWrite, MULTI_EDIT_TOOL, CLAUDE_CODE_TOOLS.notebook], granted: (t) => t.fsWrite },
  { tools: CLAUDE_CODE_TOOLS.web, granted: (t) => t.web },
  // sin leer ficheros (t#701): una regla «siempre aquí» de Read, Grep o Glob no las devuelve al allow.
  { tools: CLAUDE_CODE_TOOLS.fsRead, granted: (t) => t.fsRead !== false },
];

const mcpToolId = (server: string, tool: string): string => `${MCP_PREFIX}${server}${MCP_SEPARATOR}${tool}`;
// ¿es la regla esa built-in, entera o acotada (`Bash`, `Bash(git log:*)`)?
const ruleOf = (rule: string, tool: string): boolean => rule === tool || rule.startsWith(`${tool}(`);

/** los patrones de la aws en lectura (0.50.0, R1b): la tabla de operaciones exactas del protocolo, en su orden. */
export const AWS_READ_ALLOWED: readonly string[] = AGENT_AWS_READ_RULES;
const AWS_READ_DENIED: readonly string[] = AGENT_AWS_READ_DENIED_RULES;

/** las listas de tools de claude code y su permission mode. */
export interface ClaudeTools {
  allowed: string[];
  disallowed: string[];
  permissionMode: string;
}

/** lo que el render necesita de la máquina y del claim. */
export interface RenderContext {
  // server mcp de la plataforma (mcp.serverName del claim): prefijo de sus tools.
  mcpServerName: string;
  // aws cli instalada (la capability `aws` que anuncia el daemon).
  awsCli: boolean;
}

/** ¿lleva el render los patrones de la aws en lectura? (ver cabecera). */
export const rendersAwsRead = (t: ToolsetV1, ctx: RenderContext): boolean =>
  t.shell === TOOLSET_SHELL.read && ctx.awsCli && t.grants.some((g) => g.type === GRANT_TYPE.aws);

/** las approvals del toolset que caben en lo que concede (kept) y las que no (dropped), en su orden (ver cabecera). */
export function approvalsFor(t: ToolsetV1, ctx: RenderContext): { kept: string[]; dropped: string[] } {
  const platformIds = new Set(t.platformTools.map((tool) => mcpToolId(ctx.mcpServerName, tool)));
  const fits = (rule: string): boolean => {
    if (!approvalOffered(rule)) return false;
    const gate = APPROVAL_GATES.find((g) => g.tools.some((tool) => ruleOf(rule, tool)));
    if (gate) return gate.granted(t);
    return rule.startsWith(MCP_PREFIX) ? platformIds.has(rule) : true;
  };
  const approvals = t.approvals ?? [];
  return { kept: approvals.filter(fits), dropped: approvals.filter((rule) => !fits(rule)) };
}

/** las approvals descartadas, para el log de lo recortado (`approval:<id>`). */
export const approvalsNarrowed = (t: ToolsetV1, ctx: RenderContext): string[] => approvalsFor(t, ctx).dropped.map((rule) => `${APPROVAL_NARROWED_PREFIX}${rule}`);

/** toolset_v1 → listas de claude code (ver cabecera). */
export function renderClaudeTools(t: ToolsetV1, ctx: RenderContext): ClaudeTools {
  // sin autonomía, el kit fijo: todo lo que concede el toolset va al allow.
  const level = t.autonomy;
  const asked = level === AGENT_AUTONOMY.manual;
  // fsRead false (t#701): un run que es solo cliente del mcp de la plataforma, sin leer ficheros de la máquina.
  const reads = t.fsRead !== false;
  const bash = t.shell === TOOLSET_SHELL.full && (level === undefined || level === AGENT_AUTONOMY.bypass);
  const allowed = [
    ...(reads ? CLAUDE_CODE_TOOLS.fsRead : []),
    ...(bash ? [CLAUDE_CODE_TOOLS.shell] : []),
    ...(t.fsWrite && !asked ? CLAUDE_CODE_TOOLS.fsWrite : []),
    ...(t.web && !asked ? CLAUDE_CODE_TOOLS.web : []),
    ...(rendersAwsRead(t, ctx) ? AWS_READ_ALLOWED : []),
    ...t.platformTools.map((tool) => mcpToolId(ctx.mcpServerName, tool)),
    ...(t.subagents ? CLAUDE_CODE_TOOLS.subagents : []),
    ...(t.subagents && t.workflows ? [CLAUDE_CODE_TOOLS.workflow] : []),
    ...(t.monitor && bash ? [CLAUDE_CODE_TOOLS.monitor] : []),
  ];
  return {
    allowed: t.approvals ? Array.from(new Set([...allowed, ...approvalsFor(t, ctx).kept])) : allowed,
    disallowed: [
      CLAUDE_CODE_TOOLS.notebook,
      ...(reads ? [] : CLAUDE_CODE_TOOLS.fsRead),
      ...(t.web ? [] : CLAUDE_CODE_TOOLS.web),
      ...(t.memory || t.fsWrite ? [] : CLAUDE_CODE_TOOLS.fsWrite),
      ...(t.shell === TOOLSET_SHELL.none ? [CLAUDE_CODE_TOOLS.shell] : []),
      ...(t.shell === TOOLSET_SHELL.read ? AWS_READ_DENIED : []),
      ...(t.shell === TOOLSET_SHELL.full ? [] : SECRET_READ_DENY),
      ...vcsDeny(t),
      ...(t.subagents ? [...CLAUDE_CODE_TOOLS.crossSession, ...(t.workflows ? [] : [CLAUDE_CODE_TOOLS.workflow])] : []),
      ...(t.monitor === undefined ? [] : [...(t.monitor ? [] : [CLAUDE_CODE_TOOLS.monitor]), ...CLAUDE_CODE_TOOLS.sessionSchedules, ...CLAUDE_CODE_TOOLS.offMachine]),
    ],
    permissionMode: level === undefined ? PROMPT_PERMISSION_MODE : AGENT_AUTONOMY_PERMISSION_MODE[level],
  };
}
