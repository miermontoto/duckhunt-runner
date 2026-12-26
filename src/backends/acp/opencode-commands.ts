// los slash commands de opencode (t#893, backend-slash.ts): los que anuncia en su sesión (available_commands_update), que
// mezcla los integrados, las plantillas de comando y las skills sin decir cuál es cuál. de ahí se quedan los que tienen
// fichero de la persona, que son los que un run puede seguir: una skill, con la tool `skill`; una plantilla, leyéndola.
// decisiones:
// - los integrados (init, compact, goal…) actúan sobre la sesión interactiva: fuera, como los de claude.
// - solo los de la persona: la config del proyecto va apagada en todo run (opencode-profile.ts).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SLASH_COMMAND_SCOPE, type SlashCommand } from '../../vendor/runner-protocol/index.js';
import { slashCommand, type BackendSlashCommands } from '../backend-slash.js';
import { withAcpSession, type AcpCatalogSpawn } from './acp-config.js';

const COMMANDS_UPDATE = 'available_commands_update';
// opencode manda la lista justo después de abrir la sesión.
const COMMANDS_WAIT_MS = 10_000;
const COMMAND_DIRS = ['commands', 'command'] as const;
const SKILL_DIRS = ['skills', 'skill'] as const;
const SKILL_FILE = 'SKILL.md';
const MD_EXT = '.md';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

// los nombres de un directorio; vacío si no existe o no se puede leer.
function names(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

const skillsOf = (dir: string): string[] => names(dir).filter((n) => fs.existsSync(path.join(dir, n, SKILL_FILE)));

/** los nombres con fichero de la persona: sus plantillas de comando y sus skills. */
export function opencodeOwnCommands(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): Set<string> {
  const config = path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config'), 'opencode');
  return new Set([
    ...COMMAND_DIRS.flatMap((d) => names(path.join(config, d)).filter((n) => n.endsWith(MD_EXT)).map((n) => n.slice(0, -MD_EXT.length))),
    ...SKILL_DIRS.flatMap((d) => skillsOf(path.join(config, d))),
    ...skillsOf(path.join(home, '.agents', 'skills')),
  ]);
}

/** los comandos de una lista de opencode que están en `own`. */
export const opencodeSlashOf = (available: unknown, own: ReadonlySet<string>): SlashCommand[] =>
  (Array.isArray(available) ? available.filter(isObj) : [])
    .filter((c) => typeof c.name === 'string' && own.has(c.name))
    .map((c) => slashCommand(c.name as string, typeof c.description === 'string' ? c.description : null, SLASH_COMMAND_SCOPE.user))
    .filter((c): c is SlashCommand => c !== null);

/** lee los comandos en una sesión de un solo uso; sin ficheros de la persona no la abre. lanza si opencode no contesta. */
export async function readOpencodeCommands(s: AcpCatalogSpawn): Promise<BackendSlashCommands> {
  const own = opencodeOwnCommands(s.env);
  if (own.size === 0) return { user: [], repos: [] };
  let seen: (commands: unknown) => void = () => {};
  const listed = new Promise<unknown>((resolve) => (seen = resolve));
  const onUpdate = (u: Obj): void => {
    if (u.sessionUpdate === COMMANDS_UPDATE) seen(u.availableCommands);
  };
  return withAcpSession(s, onUpdate, async () => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('opencode no dijo sus comandos')), COMMANDS_WAIT_MS)));
    const available = await Promise.race([listed, late]).finally(() => clearTimeout(timer));
    return { user: opencodeSlashOf(available, own), repos: [] };
  });
}
