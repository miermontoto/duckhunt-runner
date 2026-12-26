// opencode como agente acp (t#440 P14, decisión de Juan 2026-12-14: opencode por acp genérico, con sus logins y su base
// de datos de siempre). lo propio de opencode: cómo se lanza, qué env lleva y la política que le impone el daemon.
// - `opencode acp` arranca un servidor PRIVADO (no el servicio compartido) y sale al cerrarle stdin.
// - la config de proyecto apagada (OPENCODE_DISABLE_PROJECT_CONFIG, medido: un opencode.json del repo ya no cuenta) y
//   ~/.claude tampoco (OPENCODE_DISABLE_CLAUDE_CODE*). la config global de la persona sí (su modelo por defecto, sus
//   proveedores), pero OPENCODE_CONFIG_CONTENT va encima (medido: sus reglas ganan a las de la global y a las de un
//   proyecto) con la política del run:
//   - permisos: todo negado y luego lo que concede el toolset (leer siempre; editar, la shell y la web si los concede),
//     en `ask` con la autonomía manual; lo mismo como reglas del agente `build` (las de un agente van las últimas).
//   - políticas (nunca preguntan, solo niegan): ningún servidor mcp salvo el del run, ningún plugin, ni Code Mode
//     (`execute`), ni subagentes, ni preguntas, ni imágenes; sin web, sin webfetch ni websearch; sin push, sin `git push`.
//     `opencode_worktree_remove` (borra worktrees de opencode) va con el permiso `edit`: pregunta igual que una edición.
// - las credenciales del propio opencode (su config y su base de datos) no se tapan: los modelos de la persona las
//   necesitan (paridad con una edición de claude, que lee ~/.claude).
// non-goals: catálogo de modelos (P12), lectura (P9) y autonomía auto (sin clasificador).

import os from 'node:os';
import path from 'node:path';
import { pushesFreely } from '../../toolset/render.js';
import { AGENT_AUTONOMY, GRANT_TYPE, TOOLSET_SHELL, type ToolsetV1 } from '../../vendor/runner-protocol/index.js';

export const OPENCODE_COMMAND = 'opencode';
export const OPENCODE_ACP_ARGS = ['acp'] as const;
/** el agente de opencode con el que corre el run (el primario de siempre, con las reglas del daemon encima). */
export const OPENCODE_AGENT = 'build';
/** el sufijo del nombre del servidor mcp del run (el de la plataforma de la persona puede llamarse igual). */
const RUN_SERVER_SUFFIX = '_run';
const DENY = 'deny';
const ALLOW = 'allow';
const ASK = 'ask';

/** lo que el daemon fija en el env de opencode (además de OPENCODE_CONFIG_CONTENT). */
export const OPENCODE_FIXED_ENV: Readonly<Record<string, string>> = {
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
};
const CONFIG_CONTENT_ENV = 'OPENCODE_CONFIG_CONTENT';

/** una regla de permisos o una política de opencode. */
export interface OpencodeRule {
  action: string;
  resource: string;
  effect: string;
}

/** el nombre del servidor mcp del run (el de la plataforma más el sufijo; opencode le pone delante a sus tools). */
export const opencodeRunServer = (platformServer: string): string => `${platformServer.replace(/[^A-Za-z0-9_-]/g, '_')}${RUN_SERVER_SUFFIX}`;

/** los huecos que bloquean: sin toolset, auto (no hay clasificador), lectura (P9: la shell de lectura no se puede
 *  acotar) y un navegador (su servidor vive fuera del guard y opencode solo recibe el mcp de la plataforma). la aws va en el
 *  env (aws-credentials.ts). [] = se puede lanzar. */
export function opencodeGaps(t: ToolsetV1 | null): string[] {
  if (t === null) return ['no_toolset'];
  return [
    ...(t.autonomy === AGENT_AUTONOMY.auto ? ['autonomy_auto'] : []),
    ...(!t.fsWrite ? ['read_only'] : []),
    ...[...new Set(t.grants.filter((g) => g.type !== GRANT_TYPE.repo && g.type !== GRANT_TYPE.aws).map((g) => `grant:${g.type}`))],
  ];
}

/** los permisos del run (ver cabecera): el último que casa gana. */
export function opencodePermissions(t: ToolsetV1, runServer: string): OpencodeRule[] {
  const asks = t.autonomy === AGENT_AUTONOMY.manual;
  const granted = asks ? ASK : ALLOW;
  const rule = (action: string, effect: string, resource = '*'): OpencodeRule => ({ action, resource, effect });
  return [
    rule('*', DENY),
    ...['read', 'glob', 'grep', 'external_directory', 'skill'].map((a) => rule(a, ALLOW)),
    ...(t.fsWrite ? [rule('edit', granted)] : []),
    ...(t.shell === TOOLSET_SHELL.full ? [rule('shell', granted)] : []),
    ...(t.web ? ['webfetch', 'websearch'].map((a) => rule(a, granted)) : []),
    rule(`${runServer}_*`, ALLOW),
  ];
}

/** las políticas del run (ver cabecera): niegan sin preguntar, por encima de cualquier permiso o aprobación. */
export function opencodePolicies(t: ToolsetV1, runServer: string): OpencodeRule[] {
  const deny = (action: string, resource: string): OpencodeRule => ({ action, resource, effect: DENY });
  return [
    deny('mcp.use', '*'),
    { action: 'mcp.use', resource: runServer, effect: ALLOW },
    deny('plugin.use', '*'),
    ...['execute', 'subagent', 'question', 'generate_image'].map((a) => deny('tool.use', `${a}:*`)),
    ...(t.web ? [] : ['webfetch', 'websearch'].map((a) => deny('tool.use', `${a}:*`))),
    ...(pushesFreely(t) ? [] : [deny('tool.use', 'shell:git push *')]),
    ...(t.shell === TOOLSET_SHELL.full ? [] : [deny('tool.use', 'shell:*')]),
  ];
}

/** OPENCODE_CONFIG_CONTENT del run; `extra` = claves de más (las pruebas: el proveedor guionizado). */
export function opencodeConfigContent(t: ToolsetV1, runServer: string, extra: Readonly<Record<string, unknown>> = {}): string {
  const permissions = opencodePermissions(t, runServer);
  return JSON.stringify({
    ...extra,
    default_agent: OPENCODE_AGENT,
    permissions,
    agents: { [OPENCODE_AGENT]: { permissions } },
    policies: opencodePolicies(t, runServer),
  });
}

/** el env de opencode: el del run más lo fijado y su política. */
export const opencodeEnv = (base: NodeJS.ProcessEnv, content: string): NodeJS.ProcessEnv => ({ ...base, ...OPENCODE_FIXED_ENV, [CONFIG_CONTENT_ENV]: content });

/** los almacenes del propio opencode (config, datos, estado y caché, con sus XDG), que el guard no tapa. */
export function opencodeOwnPaths(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const xdg = (key: string, fallback: string): string => (env[key] && path.isAbsolute(env[key]!) ? env[key]! : path.join(home, fallback));
  return [
    path.join(xdg('XDG_CONFIG_HOME', '.config'), 'opencode'),
    path.join(xdg('XDG_DATA_HOME', '.local/share'), 'opencode'),
    path.join(xdg('XDG_STATE_HOME', '.local/state'), 'opencode'),
    path.join(xdg('XDG_CACHE_HOME', '.cache'), 'opencode'),
  ];
}
