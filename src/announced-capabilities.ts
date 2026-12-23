// capacidades que el daemon anuncia en cada claim, según el kit de esta máquina (cli de claude, aws
// cli, config). pura para poder probarla: el daemon le pasa lo que detectó al arrancar y su config
// recargada. el server decide con ellas qué entrega y cómo (ver RUNNER_CAPABILITY en claim.ts).

import { RUNNER_CAPABILITY, type RunnerCapability } from './claim.js';
import { PROMPT_REQUIRED_FLAGS } from './claude-args.js';
import { supportsMonitor, supportsPermissionPromptTool, supportsReadGit, supportsRewind, type OptionalFlag } from './claude.js';

export interface MachineKit {
  // aws cli instalada.
  hasAws: boolean;
  // flags opcionales que `claude --help` lista en esta máquina.
  supported: ReadonlySet<OptionalFlag>;
  // `claude --version` (null = no se sabe): --permission-prompt-tool no sale en --help y se decide por versión.
  claudeVersion?: string | null;
  // el cli puede lanzarse en bypassPermissions en este proceso (no es root: claim.ts::canBypassPermissions).
  bypassPermissions?: boolean;
  // defaults.remoteRepoEdits de la config (false = el mapa de repos solo se cambia por la cli).
  remoteRepoEdits?: boolean;
  // defaults.toolsetRender de la config (false = el interruptor del flip de toolset_v1: solo en sombra, sin el flip).
  toolsetRender?: boolean;
  // odysea hallado en la máquina (t#495, M7): sabe poner una sesión de navegador en un run.
  browser?: boolean;
}

/** capacidades del claim: prompt (y lo que va con él) solo si el cli puede cumplir su perfil, model solo con --model,
 *  effort solo con --effort, autonomy solo con un cli >= PERMISSION_PROMPT_TOOL_MIN_VERSION, rewind solo con uno >=
 *  REWIND_CLI_MIN_VERSION. */
export function announcedCapabilities(kit: MachineKit): RunnerCapability[] {
  const prompt = PROMPT_REQUIRED_FLAGS.every((f) => kit.supported.has(f));
  const autonomy = prompt && supportsPermissionPromptTool(kit.claudeVersion ?? null);
  const rewind = prompt && supportsRewind(kit.claudeVersion ?? null);
  return [
    ...(kit.hasAws ? [RUNNER_CAPABILITY.aws] : []),
    // read_shell y native_memory van con prompt: exigen poder cumplir el perfil read (parseClaim lo
    // valida) y pasar el deny espejado (--disallowedTools).
    ...(prompt
      ? [RUNNER_CAPABILITY.prompt, RUNNER_CAPABILITY.readShell, RUNNER_CAPABILITY.nativeMemory]
      : []),
    RUNNER_CAPABILITY.events,
    RUNNER_CAPABILITY.checkout,
    ...(kit.remoteRepoEdits === false ? [] : [RUNNER_CAPABILITY.repoEdit]),
    RUNNER_CAPABILITY.secretPaths,
    RUNNER_CAPABILITY.seedBudget,
    RUNNER_CAPABILITY.awsStrict,
    RUNNER_CAPABILITY.worktreeReport,
    RUNNER_CAPABILITY.logout,
    // al final: el orden de las anteriores no cambia para el server.
    ...(kit.supported.has('--model') ? [RUNNER_CAPABILITY.model] : []),
    // toolset_v1 en sombra (t#495, M5): solo lo renderiza y compara (toolset/shadow.ts); las listas siguen mandando.
    RUNNER_CAPABILITY.toolsetV1,
    // el flip (t#495, M5): lanza los runs de duckhunt con su render (toolset/legacy-render.ts). salvo el interruptor.
    ...(kit.toolsetRender === false ? [] : [RUNNER_CAPABILITY.toolsetRender]),
    // sesiones de navegador (t#495, M7): con odysea y con el flip (las tools del navegador solo las pinta el render).
    ...(kit.browser && kit.toolsetRender !== false ? [RUNNER_CAPABILITY.browser] : []),
    // el diff de cada turno (t#514, turn-changes.ts): solo lo calcula si el claim trae el bloque `changes`.
    RUNNER_CAPABILITY.turnChanges,
    // el diff neto de la conversación (t#642, turn-changes.ts::runChanges): solo lo calcula si el claim trae `changes.run`.
    // no depende del cli: va antes de las que sí.
    RUNNER_CAPABILITY.runChanges,
    // los adjuntos de la conversación en una carpeta del run (t#680, attachments.ts): los baja el daemon y el prompt cita
    // la ruta, sea cual sea el cli. no depende del cli: va antes de las que sí.
    RUNNER_CAPABILITY.attachments,
    // obedece `fsRead: false` del toolset (t#701, toolset/parse.ts y render.ts): un run sin las tools de leer ficheros.
    // tampoco depende del cli.
    RUNNER_CAPABILITY.toolsetFsRead,
    // obedece `vcsMerge: false` del toolset (toolset/render.ts): solo con el flip, que es quien pinta el deny.
    ...(kit.toolsetRender === false ? [] : [RUNNER_CAPABILITY.vcsMerge]),
    // varios repos por conversación (t#597): con prompt y un cli que acepta --add-dir; con ellos, su diff y su vuelta atrás.
    ...(prompt && kit.supported.has('--add-dir') ? [RUNNER_CAPABILITY.multiRepo, RUNNER_CAPABILITY.extraRepoChanges] : []),
    // t#686: los adicionales también sobre el scratch de un run sin repo (conversación a la que se le sumó uno). al final:
    // el orden de las anteriores no cambia para el server.
    ...(prompt && kit.supported.has('--add-dir') ? [RUNNER_CAPABILITY.scratchExtraRepos] : []),
    // subagentes y workflows (t#636): con prompt y un cli que reenvía lo de los subagentes con su padre. no depende de la
    // versión del cli: va antes de las que sí (autonomía, rewind), que siguen al final.
    ...(prompt && kit.supported.has('--forward-subagent-text') ? [RUNNER_CAPABILITY.subagents] : []),
    // el buzón del proceso vivo (t#636, fase 2): con prompt y un cli con stdin en stream-json.
    ...(prompt && kit.supported.has('--input-format') ? [RUNNER_CAPABILITY.liveInput] : []),
    // hablar con el run mientras corre (t#636, fase 3): además, un cli que acusa los mensajes de stdin.
    ...(prompt && kit.supported.has('--input-format') && kit.supported.has('--replay-user-messages') ? [RUNNER_CAPABILITY.liveTurns] : []),
    // el esfuerzo por segmento y el tier de subagentes (r#563, claude-args.ts): como model, solo con el flag (--effort). no
    // depende de la versión del cli: va antes de las que sí.
    ...(kit.supported.has('--effort') ? [RUNNER_CAPABILITY.effort] : []),
    // cerrar el turno al responder (t#690, end-turn.ts): con prompt y un cli que carga settings por flag (el hook). no
    // depende de la versión del cli: va antes de las que sí.
    ...(prompt && kit.supported.has('--settings') ? [RUNNER_CAPABILITY.endTurn] : []),
    // la reparación del entorno (t#784, isolation repair): con prompt y un cli que monta el checkout por --add-dir. no
    // depende de la versión del cli: va antes de las que sí.
    ...(prompt && kit.supported.has('--add-dir') ? [RUNNER_CAPABILITY.envRepair] : []),
    // autonomía de las conversaciones en edición (t#527): con prompt y un cli que acepta --permission-prompt-tool;
    // bypass además fuera de root (el cli lo rechaza).
    ...(autonomy ? [RUNNER_CAPABILITY.autonomy] : []),
    ...(autonomy && kit.bypassPermissions === true ? [RUNNER_CAPABILITY.autonomyBypass] : []),
    // volver atrás (t#564): retomar en un mensaje con un cli que sabe (claude.ts::supportsRewind) y, con turn_changes
    // (siempre anunciada), restaurar los ficheros de un turno (rewind-files.ts).
    ...(rewind ? [RUNNER_CAPABILITY.rewind, RUNNER_CAPABILITY.rewindFiles] : []),
    // vigilar un comando (t#743): con live_turns (cada evento del monitor despierta al agente en un turno nuevo del mismo
    // proceso) y un cli que la tiene en headless. al final: el orden de las anteriores no cambia para el server.
    ...(prompt && kit.supported.has('--input-format') && kit.supported.has('--replay-user-messages') && supportsMonitor(kit.claudeVersion ?? null)
      ? [RUNNER_CAPABILITY.monitor]
      : []),
    // ramas en lectura (t#738, read-git.ts): con prompt, un cli que carga settings por flag (el hook) y uno que cumple el
    // hook (supportsReadGit). al final: el orden de las anteriores no cambia para el server.
    ...(prompt && kit.supported.has('--settings') && supportsReadGit(kit.claudeVersion ?? null) ? [RUNNER_CAPABILITY.readGit] : []),
  ];
}
