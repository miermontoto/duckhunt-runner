// los slash commands de un backend que no es claude (t#893; el contrato, en el protocolo: slash-commands.ts, `backends`): los
// que su cli dice que tiene, para el autocompletado `/` del composer. al revés que los de claude (slash-commands.ts, del init
// de cada run) se leen aparte, sin esperar a un run: con el arranque, cada SLASH_READ_TTL_MS y al acabar un run suyo.
// decisiones:
// - el driver da los de la persona y los de cada repo mapeado que la plataforma ve; aquí se acotan y se enmascaran.
// - una lectura que falla deja los de antes y se reintenta en la siguiente.

import { maskSecrets } from '../secret-mask.js';
import { SLASH_COMMAND_DESCRIPTION_MAX_CHARS, SLASH_COMMAND_NAME_RE, SLASH_COMMAND_REPOS_MAX, SLASH_COMMANDS_MAX, type SlashCommand, type SlashCommandScope } from '../vendor/runner-protocol/index.js';

/** cada cuánto se vuelven a leer sin que corra nada. */
export const SLASH_READ_TTL_MS = 30 * 60 * 1000;

/** un repo mapeado y su checkout. */
export interface SlashRepo {
  repo: string;
  dir: string;
}

/** lo que dice un driver: los de la persona y, por repo, los suyos. */
export interface BackendSlashCommands {
  user: SlashCommand[];
  repos: { repo: string; commands: SlashCommand[] }[];
}

/** los de un backend tal como viajan (RunnerBackendSlashCommands del protocolo 0.45.0). */
export interface NamedBackendSlash extends BackendSlashCommands {
  backend: string;
}

/** un comando con su descripción en una línea, enmascarada y recortada; null si su nombre no se puede invocar. */
export function slashCommand(name: string, description: string | null, scope: SlashCommandScope): SlashCommand | null {
  if (!SLASH_COMMAND_NAME_RE.test(name)) return null;
  const line = maskSecrets((description ?? '').replace(/\s+/g, ' ').trim());
  const text = line.length > SLASH_COMMAND_DESCRIPTION_MAX_CHARS ? `${line.slice(0, SLASH_COMMAND_DESCRIPTION_MAX_CHARS - 1)}…` : line;
  return { name, description: text === '' ? null : text, argumentHint: null, scope };
}

const unique = (commands: readonly SlashCommand[]): SlashCommand[] => [...new Map(commands.map((c) => [c.name, c])).values()].slice(0, SLASH_COMMANDS_MAX);

/** lo que dijo un driver, sin repetidos, dentro de los topes del protocolo y sin los repos que no tienen ninguno. */
export const boundedSlash = (c: BackendSlashCommands): BackendSlashCommands => ({
  user: unique(c.user),
  repos: c.repos.map((r) => ({ repo: r.repo, commands: unique(r.commands) })).filter((r) => r.commands.length > 0).slice(0, SLASH_COMMAND_REPOS_MAX),
});
