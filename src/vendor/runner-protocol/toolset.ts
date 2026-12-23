// toolset_v1 (t#495, M5): lo que puede usar el agente de un run, en vocabulario neutro y sin ids de ningún cli. el
// server lo compone desde su política (services/agent-harness/toolset-v1.ts) y el daemon lo traduce a su backend
// (hoy claude code) tras cortarlo con el techo que el usuario le puso a la plataforma.
// decisiones:
// - fase en sombra: el server lo manda SOLO a un daemon que anuncia `toolset_v1`, junto a las listas de tools de
//   siempre, que siguen mandando. el daemon renderiza el toolset, lo compara con esas listas y devuelve el
//   resultado en el status del segmento (toolsetShadow). nada cambia de comportamiento hasta el flip.
// - fuera del cable: secretReadDeny (el daemon niega las lecturas de credenciales en todo kit sin shell entera) y el
//   permission mode (nunca bypassPermissions) son invariantes del daemon; proposeEdit y commentJira se quedan en el
//   server (son tools de su mcp, ya en platformTools, y texto del prompt).
// - grants: solo claves que el daemon anunció (el repo en su grafía, la cuenta aws del run si la anuncia). la
//   identidad aws por defecto de la máquina es una clave que el usuario expone a mano (`default`, aws.ts), nunca
//   implícita: un run SIN cuenta la recibe solo si la máquina la anuncia (read en uno de lectura con la aws en
//   lectura, full con Bash entero). sin ella, la única diferencia buscada con las listas legacy, que dan la aws en
//   lectura a un run de lectura sin cuenta (TOOLSET_SHADOW_KNOWN.awsWithoutGrant). una cuenta que la máquina no
//   anuncia nunca cae en `default` (aws_strict). una sesión de navegador (t#495, M7) solo si la máquina anuncia la
//   capability `browser` y esa clave: la que la persona eligió para el run, con el acceso que deja su política.
// - flip (t#495, M5): un daemon que anuncia además `toolset_render` lanza el run con su render; las listas de `tools`
//   siguen viajando y son la entrada de su comparación (el mismo toolsetShadow, mirado al revés).
// - explained: el daemon dice si la diferencia es SOLO la buscada, calculado sobre el diff entero (el que viaja va
//   recortado y no basta para decidirlo). el server solo avisa de lo que no casa y no está explicado: la diferencia
//   buscada de cada run de lectura sin cuenta taparía las de verdad.
// - vcsPush = el run puede empujar y tocar remotos (false = el deny de push y remotos de un prompt de regla
//   desatendido en edición por debajo del tier world).
// - vcsMerge (0.41): solo a un daemon con la capability `vcs_merge` (sin ella no viaja la clave). false = con vcsPush, empuja
//   su rama pero no fusiona ni empuja al tronco (VCS_MERGE_DENY): un run desatendido no fusiona su propio arreglo.
// - subagents y workflows (t#636): solo a un daemon con la capability `subagents` (sin ella no viajan las claves). con
//   subagents el run lanza subagentes y para sus tareas (Agent, TaskStop) y nunca alcanza otras sesiones de la máquina
//   (ListAgents y SendMessage negadas: con ellas un run que lee texto ajeno podría escribir a una sesión con más acceso);
//   con workflows, además Workflow (solo una conversación con alguien detrás). un subagente o un agente de workflow
//   hereda los permisos del run (verificado con el cli 2.1.319), así que no abren nada que el run no tenga.
// - monitor (t#743): solo a un daemon con la capability `monitor` (sin ella no viaja la clave). true = el run vigila un
//   comando y cada evento le despierta (un turno por despertar, live_turns); exige shell full porque ejecuta un comando, y
//   alguien detrás porque se re-arma solo. con la clave (true o false) el daemon niega las programaciones de sesión del
//   backend (mueren con el proceso: sin una vía durable se perderían en silencio), los avisos push del backend (los
//   avisos van por la plataforma) y sus rutinas en la nube (salen de la máquina).

import type { AgentAutonomy } from './autonomy.js';

export const TOOLSET_V1 = 1;

export const TOOLSET_SHELL = {
  none: 'none',
  read: 'read',
  full: 'full',
} as const;
export type ToolsetShell = (typeof TOOLSET_SHELL)[keyof typeof TOOLSET_SHELL];

/** nivel de acceso de un grant (el daemon lo corta con el techo de la plataforma: el mínimo de los dos). */
export const GRANT_ACCESS = {
  read: 'read',
  interact: 'interact',
  full: 'full',
} as const;
export type GrantAccess = (typeof GRANT_ACCESS)[keyof typeof GRANT_ACCESS];

/** tipos de recurso que concede el server (el daemon puede conocer más). browser = una sesión de navegador guardada
 *  que la máquina anuncia (resources.ts), solo a un daemon con la capability `browser` (t#495, M7). */
export const GRANT_TYPE = {
  repo: 'repo',
  aws: 'aws',
  browser: 'browser',
} as const;

// las órdenes que fusionan, como reglas de claude code: `gh` y empujar al tronco, que es fusionar sin pr. de mejor esfuerzo: un
// `git push` a secas estando en el tronco, un script o un tronco con otro nombre pasan; quien lo impide de verdad es la
// protección de la rama en el servidor de git.
const TRUNKS = ['main', 'master'] as const;
const BEFORE_TRUNK = [' ', ':', '+', '/'] as const;
const AFTER_TRUNK = ['', ' *', '"*', "'*"] as const;
const QUOTED_TRUNK = [' "', " '"] as const;
// también con opciones globales delante (`git -C dir push`, `gh -R repo pr merge`), que un agente escribe sin querer esquivar nada.
const PUSH = ['git push*', 'git -* push*'] as const;
const EVERY_BRANCH = ['--all', '--branches', '--mirror'] as const;
export const VCS_MERGE_DENY: readonly string[] = [
  'Bash(gh pr merge*)',
  'Bash(gh -* pr merge*)',
  'Bash(gh pr -* merge*)',
  'Bash(gh api*)',
  'Bash(gh -* api*)',
  ...PUSH.flatMap((push) => [
    ...EVERY_BRANCH.map((flag) => `Bash(${push}${flag}*)`),
    ...TRUNKS.flatMap((t) =>
      [...BEFORE_TRUNK, ...QUOTED_TRUNK].flatMap((before) => AFTER_TRUNK.map((after) => `Bash(${push}${before}${t}${after})`)),
    ),
  ]),
];

/** un recurso de la máquina que el run puede usar: su tipo, la clave que el daemon anunció y el acceso (read si falta). */
export interface ToolsetGrant {
  type: string;
  key: string;
  access?: GrantAccess;
}

/** la política del run en vocabulario neutro (ver cabecera). */
export interface ToolsetV1 {
  v: typeof TOOLSET_V1;
  shell: ToolsetShell;
  // escribir ficheros (edición).
  fsWrite: boolean;
  // ampliar la memoria nativa del backend.
  memory: boolean;
  web: boolean;
  vcsPush: boolean;
  // solo ante la capability `vcs_merge` (ver cabecera). ausente = lo que diga vcsPush.
  vcsMerge?: false;
  // t#701, solo ante la capability `toolset_fs_read`: false = sin las tools de leer ficheros del backend (ni en el
  // allow ni fuera del deny). ausente = las de siempre: leer el cwd es la base de todo run.
  fsRead?: false;
  grants: ToolsetGrant[];
  // tools del mcp de la plataforma que el run puede llamar (sin prefijo de ningún cli).
  platformTools: string[];
  // solo con autonomía (t#527, autonomy.ts); ausentes = el kit fijo (dontAsk). el nivel decide qué va al allow y qué
  // se pregunta, y su permission mode: manual = leer + platformTools en el allow (shell, escritura y web se preguntan);
  // auto = además escritura y web (Bash no: el cli lo descarta al entrar en auto); bypass = además Bash.
  autonomy?: AgentAutonomy;
  // reglas que la persona aprobó «siempre aquí» en la conversación: ids de --allowedTools del backend (claude code),
  // al final del allow. solo con `autonomy`.
  approvals?: string[];
  // t#636, solo con la capability `subagents` (ver cabecera): lanzar subagentes y parar sus tareas.
  subagents?: boolean;
  // t#636, con subagents: lanzar workflows (solo una conversación con alguien detrás).
  workflows?: boolean;
  // t#743, solo con la capability `monitor` (ver cabecera): vigilar un comando en segundo plano, cada evento despierta al
  // agente. solo con shell full y alguien detrás. presente (true o false) = el daemon niega además lo de sesión que no
  // sobrevive al proceso (programaciones) y lo que sale de la máquina (avisos push, rutinas en la nube).
  monitor?: boolean;
}

/** diferencias explicadas por una decisión, no por un fallo del render (ver cabecera). */
export const TOOLSET_SHADOW_KNOWN = {
  // un run de lectura sin cuenta aws anunciada: el kit legacy lleva la aws en lectura (con la identidad por defecto
  // de la máquina) y toolset_v1 no la concede.
  awsWithoutGrant: 'aws_without_grant',
  // 0.40 (R1b): el server rinde la aws en lectura de antes de la tabla (por verbos, o con otro deny). el daemon estrecha
  // sus `Bash(aws …)` a la tabla (aws.ts::awsReadRulesWithin) y niega AGENT_AWS_READ_DENIED_RULES con cualquier server:
  // la diferencia es solo esa.
  awsReadAllowlist: 'aws_read_allowlist',
} as const;
export type ToolsetShadowKnown = (typeof TOOLSET_SHADOW_KNOWN)[keyof typeof TOOLSET_SHADOW_KNOWN];

/** lo que el render del daemon tiene de más o de menos frente a las listas del server (ids acotados en número y largo). */
export interface ToolsetShadowDiff {
  allowedMissing: string[];
  allowedExtra: string[];
  disallowedMissing: string[];
  disallowedExtra: string[];
  // el permission mode del daemon si difiere del que mandó el server (null = el mismo).
  permissionMode: string | null;
}

/** el resultado de la sombra en el status de un segmento: match = el render es idéntico a las listas del server. */
export interface ToolsetShadow {
  match: boolean;
  // casa, o lo único que no casa es lo que explica `known` (sobre el diff entero, antes de recortar).
  explained: boolean;
  // lo que explica la diferencia, si hay alguna explicada (TOOLSET_SHADOW_KNOWN).
  known: string[];
  // null con match.
  diff: ToolsetShadowDiff | null;
}
