// capabilities que el daemon anuncia en el claim (contrato 42): con ellas el server decide qué le manda (un
// daemon que no anuncia una nunca recibe lo que la necesita) y el daemon las anuncia según su versión y su
// máquina. un id nuevo se añade aquí y en ninguna otra parte del server.

// capacidades que el daemon anuncia en el claim. sin `prompt` (0.3.x, o un 0.4+ cuyo cli no tiene los
// flags del perfil read) el daemon no recibe NADA (t#465): 204 + RUNNER_STATE_HEADER upgrade_required,
// porque toda conversación, también una investigación, viaja como prompt run de lectura y uno viejo
// la ejecutaría a ciegas con su kit de reglas. el feed solo se pide a quien anuncia `events`.
export const RUNNER_CAPABILITY = {
  aws: 'aws',
  prompt: 'prompt',
  events: 'events',
  // >= 0.6.0: un prompt run puede trabajar en el checkout del repo (AGENT_RUN_ISOLATION.checkout).
  checkout: 'checkout',
  // >= 0.7.0: acepta shell de solo lectura en un claim read (t#385): sin deny de Bash entero y con
  // `Bash(aws …)` con forma de lectura. sin ella read sigue sin shell (un daemon viejo rechazaría el
  // claim entero); los patrones aws además exigen `aws` (cli instalada).
  readShell: 'read_shell',
  // >= 0.8.0 (t#434): acepta un run de lectura o de reglas sin Edit/Write negadas enteras (su
  // memoria nativa) y lo cumple: nunca las admite en el allow de lectura y espeja al deny las reglas
  // Edit/Write del allow de los settings que carga el run. sin ella siguen negadas enteras.
  nativeMemory: 'native_memory',
  // >= 0.10.0 (t#463): aplica los cambios del mapa de repos encolados desde duckhunt (quitar un repo,
  // elegir su carpeta entre los candidatos que anunció). el usuario puede apagarlo en la máquina.
  repoEdit: 'repo_edit',
  // >= 0.11.0 (t#465 P12): añade al deny de todo kit de lectura las rutas REALES de las credenciales de
  // la máquina (su config, su estado, $CLAUDE_CONFIG_DIR, AWS_*_FILE): las que AGENT_SECRET_READ_DENY,
  // genérica y relativa a ~, no puede saber. el server nunca las ve.
  secretPaths: 'secret_paths',
  // >= 0.11.0: aplica maxBudgetUsd a las semillas de plantilla aunque viajen como prompt run (solo con
  // api key o un presupuesto de su config, como siempre). antes iba a 0 en todo prompt run.
  seedBudget: 'seed_budget',
  // >= 0.11.0: una cuenta aws del run que la máquina no mapea corre con la config de aws vacía (falla
  // cerrado) en vez de caer en el perfil por defecto, que podría ser otra cuenta.
  awsStrict: 'aws_strict',
  // >= 0.11.0: anuncia en el claim `keptWorktrees` (recuentos por run, nunca paths) de los worktrees de
  // conversación que su gc conservó porque guardan trabajo; el hilo lo enseña (pedir commit).
  worktreeReport: 'worktree_report',
  // >= 0.11.0: `duckhunt-runner logout` (POST /api/runner/unpair) y el bloque `runner` de la respuesta
  // del claim (también sin trabajo: 200 con run null). la fila de /settings sugiere el comando.
  logout: 'logout',
  // >= 0.12.0 (t#465): acepta `run.model` en el claim (alias o id, AGENT_MODEL_ID_RE) y lo pasa a
  // `--model`; null = su defaults.model o el default del cli. lo anuncia solo si su cli tiene `--model`.
  // sin ella el run no lleva la clave (el cable de siempre) y corre con el modelo de la máquina.
  model: 'model',
  // >= 0.31.0 (r#563): acepta `run.effort` en el claim (RUN_EFFORT, effort.ts) y lo pasa a `--effort`; null o
  // ausente = el esfuerzo de la máquina (su config o el default del cli). lo anuncia solo si su cli lista `--effort`.
  // sin ella el run no lleva la clave (el cable de siempre) y corre con el esfuerzo de la máquina. con ella acepta
  // también `run.subagents` (modelo y esfuerzo POR DEFECTO del árbol de subagentes, por el entorno del cli: ver claim.ts).
  effort: 'effort',
  // >= 0.13.0 (t#495, M5): recibe `toolset` (toolset_v1, toolset.ts) junto a las listas de tools, lo renderiza en
  // sombra y devuelve toolsetShadow en el status del segmento. sin ella el claim no lleva la clave (el cable de
  // siempre, byte a byte). las listas siguen mandando hasta el flip.
  toolsetV1: 'toolset_v1',
  // t#495, M5 (el flip): el daemon lanza el run con las listas que renderiza él mismo desde `toolset` (cortado con
  // el techo que el usuario le puso a la plataforma). las listas de `tools` el server las sigue mandando igual: pasan
  // a ser la entrada de la comparación que el daemon devuelve en toolsetShadow. solo con toolset_v1.
  toolsetRender: 'toolset_render',
  // t#701: su render obedece `fsRead: false` del toolset (sin las tools de leer ficheros del backend: un run que es solo
  // un cliente del mcp de la plataforma, el hilo principal de duckhunt). sin ella el claim no lleva la clave (un daemon
  // anterior rechaza una clave que no conoce) y su render las conserva. solo con toolset_render.
  toolsetFsRead: 'toolset_fs_read',
  // t#495, M7: sabe poner en un run una sesión de navegador guardada (odysea >= la mínima que sabe usar, hallada en la
  // máquina): copia filtrada a sus orígenes, su servidor mcp res_browser_<clave> y las tools del acceso del grant. sin
  // ella el server nunca concede un grant de browser. solo con toolset_render (las listas las pinta el daemon).
  browser: 'browser',
  // >= 0.14.0 (t#514): sube el diff de cada turno (changes.ts) cuando el claim trae el bloque `changes`, que el server
  // solo manda con ella y en un segmento de perfil edit con repo. sin ella el claim no lleva la clave (el cable de siempre).
  turnChanges: 'turn_changes',
  // >= 0.15.0 (t#527): aplica la autonomía de una conversación en edición (autonomy.ts): acepta `run.autonomy` con su
  // permission mode (default | auto) y el bloque `permissions`, con el que sirve la tool de permisos y la pasa a
  // --permission-prompt-tool. sin ella el enrutado no le entrega una conversación con nivel (routingRefusal).
  autonomy: 'autonomy',
  // >= 0.15.0: además lanza en bypassPermissions (el cli lo rechaza como root o con sudo: un daemon así no la
  // anuncia). sin ella una conversación en bypass no se le entrega.
  autonomyBypass: 'autonomy_bypass',
  // >= 0.17.0 (t#564, rewind.ts): devuelve el uuid del último mensaje assistant de cada segmento y acepta `run.resumeAt`
  // (vuelve atrás la conversación con --resume-session-at + --fork-session). solo con un cli >= REWIND_CLI_MIN_VERSION.
  rewind: 'rewind',
  // >= 0.17.0, con rewind y turn_changes: devuelve el árbol y el HEAD con los que empezó un segmento de edición con repo
  // y restaura uno en el worktree antes del turno cuando el claim trae `restore`.
  rewindFiles: 'rewind_files',
  // t#597 (claim.ts::LegacyClaimExtraRepo): materializa los repos adicionales de una conversación (`run.extraRepos`), cada
  // uno en su worktree conv-<id>, los pasa al cli con --add-dir y niega Edit/Write en los de acceso read. sin ella el
  // enrutado no le entrega un run con repos adicionales (routingRefusal).
  multiRepo: 'multi_repo',
  // t#597 (changes.ts, rewind.ts): con multi_repo, el diff de cada turno y volver atrás con los ficheros también en los
  // repos adicionales (`changes.extraRepos`, `restore.extras`, `extraStarts` en el status). sin ella, solo el principal.
  extraRepoChanges: 'extra_repo_changes',
  // t#686: con multi_repo, acepta repos adicionales en un run SIN repo principal (cwd = su scratch): los monta con
  // --add-dir como los de un run con repo. sin ella el enrutado no le entrega una conversación sin repo con adicionales.
  scratchExtraRepos: 'scratch_extra_repos',
  // t#636 (toolset.ts, events.ts): lanza claude con --forward-subagent-text y sube el árbol del run (toolUseId,
  // parentToolUseId y los eventos `task` de subagentes, workflows y comandos en segundo plano); renderiza `subagents` y
  // `workflows` del toolset. sin ella el toolset no lleva esas claves y las listas, el cable de siempre.
  subagents: 'subagents',
  // t#636, fase 2 (live.ts): con el bloque `live` del claim lanza claude con stdin en stream-json, lo mantiene abierto
  // mientras queden tareas en segundo plano y atiende el buzón del run (parar una tarea). sin ella el claim no lleva la clave.
  liveInput: 'live_input',
  // t#636, fase 3 (live.ts): con live_input, `live.turns`: el buzón trae mensajes de la persona, que el proceso toma en vivo
  // (--replay-user-messages como acuse), y cada `result` cierra un turno dentro del mismo proceso (POST …/turn).
  liveTurns: 'live_turns',
  // t#642 (changes.ts::LegacyClaimRunChanges): con turn_changes, `changes.run`: al cerrar cada segmento sube además el
  // diff NETO de la conversación (de la foto de `run.since`, o de la del primer turno de su proceso, al final), con
  // `scope: run`. sin ella el claim no lleva la clave.
  runChanges: 'run_changes',
  // t#670: el tope de slots que fija la persona en duckhunt (`runner.maxSlots` del claim) es el pool de la máquina, hasta
  // RUNNER_DAEMON_SLOTS_MAX, y lo guarda para el siguiente arranque; sin tope, su defaults.maxConcurrent. sin ella el
  // tope solo acota lo que anuncia (no puede subirlo).
  remoteSlots: 'remote_slots',
  // t#670 (claim.ts::LegacyClaimRunnerUpdate): se actualiza cuando el bloque runner trae `update`: deja de reclamar,
  // espera a sus runs, comprueba que la versión arranca y reinicia en ella; si no puede, lo dice en el siguiente claim
  // (`updateFailed`). solo la anuncia un daemon que sabe reiniciarse solo (lanzado con npx, en su servicio o sin otro
  // supervisor) en una máquina que no lo apagó.
  selfUpdate: 'self_update',
  // t#680 (attachments.ts): baja los adjuntos de la conversación (`attachments` del claim) a una carpeta del run y
  // sustituye RUN_ATTACHMENTS_DIR_TOKEN en el prompt por su ruta. sin ella el claim no lleva la clave y el agente los
  // lee por mcp.
  attachments: 'attachments',
  // t#690 (end-turn.ts): con el bloque `endTurn` del claim, un hook PostToolUse sobre esas tools cierra el turno del agente
  // en cuanto su resultado lleva RUN_END_TURN_FIELD (sin el texto final que el modelo escribe tras responder). sin ella el
  // claim no lleva la clave.
  endTurn: 'end_turn',
  // t#743 (toolset.ts, events.ts, live.ts): con live_turns, renderiza `monitor` del toolset (la tool Monitor del backend:
  // un comando cuyo cada evento despierta al agente), sube sus tareas con su tipo propio (`monitor`), no corta el proceso
  // por silencio mientras uno vigila y marca `woken` en el informe del turno que abrió un despertar del cli. niega además
  // las programaciones de sesión del backend (mueren con el proceso) y sus avisos o rutinas fuera de la máquina.
  monitor: 'monitor',
  // t#440 P4a (backends.ts): el daemon la anuncia cuando sabe correr un backend que no es claude; solo entonces el server pone `run.backend` en sus claims.
  backends: 'backends',
  // t#784 (claim.ts, AGENT_RUN_ISOLATION.repair): corre una reparación del entorno: el checkout del repo TAL CUAL como
  // directorio adicional junto a un cwd vacío, solo con los settings del usuario (ni hooks ni CLAUDE.md del repo), con
  // borrar y podar negados, y le dice al agente la ruta del checkout y qué worktrees están en uso. sin ella no recibe una.
  envRepair: 'env_repair',
  // t#738 (read-git.ts): con el bloque `readGit` del claim, un segmento de lectura en su worktree de conversación puede hacer
  // git fetch y cambiar de rama (switch, checkout) ahí y solo ahí: un hook del daemon los deja pasar sueltos, reescritos con
  // los hooks del repo apagados, y rechaza lo demás. sin ella el claim no lleva la clave (la shell de lectura de siempre).
  readGit: 'read_git',
  // 0.41 (toolset.ts): su render obedece `vcsMerge: false` del toolset (empuja su rama, no fusiona ni empuja al tronco). sin
  // ella la clave no viaja (un daemon anterior rechaza una que no conoce) y el run va con `vcsPush: false`. solo con
  // toolset_render.
  vcsMerge: 'vcs_merge',
  // 0.44 (local-trunk.ts): busca en su clon si el cambio de un run entró en un tronco cuyas fusiones no llegan al server. sin
  // ella no se le pregunta, y esos runs se quedan en «no se sabe».
  localTrunk: 'local_trunk',
} as const;
export type RunnerCapability = (typeof RUNNER_CAPABILITY)[keyof typeof RUNNER_CAPABILITY];
