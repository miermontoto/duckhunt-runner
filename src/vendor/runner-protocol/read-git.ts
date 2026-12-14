// ramas en una conversación de lectura (t#738, decisión del usuario, 2026-12-04): la shell de lectura del cli
// no deja hacer git fetch ni cambiar de rama (dontAsk niega lo que no clasifica como lectura), así que una conversación de
// lectura no podía mirar la rama de otra persona sin pedir edición. un daemon con RUNNER_CAPABILITY.readGit recibe en el
// claim `readGit: true` y le pone al segmento un hook PreToolUse sobre su shell que deja pasar READ_GIT_SUBCOMMANDS.
// decisiones:
// - solo en el worktree de la conversación (`<checkout>/.duckhunt/worktrees/conv-<id>` o el de su plataforma): nunca en
//   el checkout de la persona (isolation checkout), en el scratch de un run sin repo ni en el worktree de un repo
//   adicional. la shell de lectura puede hacer `cd` fuera del worktree, así que el daemon mira el directorio actual de
//   la shell y fija el repo en el comando que reescribe.
// - un comando suelto: git y su subcomando sin opciones globales, sin encadenar, sin asignaciones de entorno y con las
//   opciones que el daemon conoce. lo demás que nombra uno de esos subcomandos se rechaza con el motivo; lo que no los
//   nombra sigue como siempre (la shell de lectura del cli decide).
// - git corre con los hooks del repo apagados (una rama ajena trae lo que quiera) y sin seguir symlinks nuevos: el
//   daemon solo revisa los symlinks commiteados al empezar el segmento (la guarda de la shell de lectura).
// - cambiar de rama nunca descarta trabajo: sin forzar, sin rutas y sin reescribir una rama que ya existe.
// - el server lo manda en todo segmento de lectura con shell de lectura y repo en su worktree, también en lo
//   desatendido (con los hooks apagados leer otra rama no ejecuta nada de ella); sin la capability no viaja la clave.

/** los subcomandos de git que el hook deja pasar en el worktree de una conversación de lectura. */
export const READ_GIT_SUBCOMMANDS = ['fetch', 'switch', 'checkout'] as const;
export type ReadGitSubcommand = (typeof READ_GIT_SUBCOMMANDS)[number];

/** el bloque `readGit` del claim: presente = el segmento puede hacer READ_GIT_SUBCOMMANDS en su worktree. */
export type LegacyClaimReadGit = true;
