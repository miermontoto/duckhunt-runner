// las skills de codex como slash commands (t#893, backend-slash.ts): skills/list del app-server, con el home del catálogo
// (sin config) como el de modelos. codex no tiene comandos de fichero: una skill es lo que el modelo puede invocar por su
// nombre, y en un run lee su SKILL.md con la shell.
// decisiones:
// - las de la persona (~/.agents/skills) y las del repo (.agents/skills y .codex/skills de su checkout). las empaquetadas no:
//   el plan las apaga (codex-home.ts). las de ~/.codex/skills tampoco: un run no usa ese home (y va negado).
// - se piden de una vez para todos los checkouts; sin ninguno, para el propio home, que solo ve las de la persona.

import { SLASH_COMMAND_SCOPE, type SlashCommand } from '../../vendor/runner-protocol/index.js';
import { slashCommand, type BackendSlashCommands, type SlashRepo } from '../backend-slash.js';
import { withCodexServer } from './codex-catalog.js';

const SKILLS_LIST = 'skills/list';
const CODEX_SCOPE = { user: 'user', repo: 'repo' } as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const objects = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// las skills activas de un ámbito de una entrada de skills/list.
const skillsIn = (entry: Obj, codexScope: string, scope: SlashCommand['scope']): SlashCommand[] =>
  objects(entry.skills)
    .filter((s) => s.scope === codexScope && s.enabled !== false)
    .map((s) => slashCommand(str(s.name) ?? '', (isObj(s.interface) ? str(s.interface.shortDescription) : null) ?? str(s.shortDescription) ?? str(s.description), scope))
    .filter((c): c is SlashCommand => c !== null);

/** los comandos de una respuesta de skills/list pedida con los checkouts de `repos`. */
export function codexSlashOf(result: unknown, repos: readonly SlashRepo[]): BackendSlashCommands {
  const entries = objects(isObj(result) ? result.data : null);
  return {
    user: entries.flatMap((e) => skillsIn(e, CODEX_SCOPE.user, SLASH_COMMAND_SCOPE.user)),
    repos: repos.map(({ repo, dir }) => ({ repo, commands: entries.filter((e) => e.cwd === dir).flatMap((e) => skillsIn(e, CODEX_SCOPE.repo, SLASH_COMMAND_SCOPE.project)) })),
  };
}

/** lee las skills con `command` y el home `home`; lanza si el app-server no contesta a tiempo. */
export const readCodexSkills = (command: string, home: string, clientVersion: string, repos: readonly SlashRepo[]): Promise<BackendSlashCommands> =>
  withCodexServer(command, home, clientVersion, async (rpc) => codexSlashOf(await rpc.request(SKILLS_LIST, { cwds: repos.length > 0 ? repos.map((r) => r.dir) : [home] }), repos));
