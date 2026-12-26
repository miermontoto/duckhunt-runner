// barrel de @duckhunt/runner-protocol (t#495): el cable del runner que comparten el server y el daemon
// (duckhunt-runner, en su propio repo), sin dependencias. hoy es el cable legacy (contrato 42): las
// capabilities, los topes del claim, el feed, la aws en lectura, los códigos de error y la forma del claim.
// decisiones:
// - fuente única: el server importa de aquí (constants.ts lo re-exporta para no tocar a sus consumidores) y
//   el daemon lo vendorizará copiándolo, sin depender de npm, verificado contra el manifiesto de fixtures.
// - fuente ts, como los @platform/*: sin build propio, tsup lo empaqueta en el api (noExternal).
// - los fixtures del cable (fixtures/, con su manifiesto) viven aquí, y su api de node en
//   `@duckhunt/runner-protocol/fixtures`: este barrel no toca el fs, así sirve igual a quien no es node.
// - pasará a platform/ como @platform/runner-protocol cuando sus interfaces estén estables.
// toolset_v1 (M5, toolset.ts): la política neutra del run, en sombra junto a las listas de tools.
// spec v0 (M4, v0.ts): discovery, el claim con ids opacos y mcpServers[], lease, result idempotente y el sobre de
// error; su extensión 0.39 (P2): effort, adjuntos con su ruta opcional, toolset.fs_read y backend_info; la 0.46, varios
// backends por máquina (`backends` en el claim, `backendId` en el run). recursos de
// la máquina (M7, resources.ts): lo que anuncia (sesiones de navegador, la aws por defecto) y su salud.
// autonomía (t#527, autonomy.ts): niveles, permission modes y el cable de las peticiones de permiso. catálogo de
// slash commands de la máquina (t#555, slash-commands.ts) e índice de ficheros de sus repos (repo-files.ts). volver atrás en una conversación (t#564, rewind.ts). backends
// de agente de la máquina (t#440, backends.ts: capabilities por backend, atestaciones y clases de run) y la coincidencia
// de las reglas «siempre aquí» (approval-match.ts), que comparten el server y el puente de aprobaciones del daemon. uso de
// contexto de un run (t#682, usage.ts): cuánto ocupa la ventana del hilo principal, en el status, el turno y el progreso.
// adjuntos de una conversación en la máquina (t#680, attachments.ts). cerrar el turno al responder (t#690, end-turn.ts).
// límites de la suscripción de cada backend (usage-limits.ts): las ventanas del plan de la cuenta de la máquina. el tipo
// de fallo de un segmento (t#784, failures.ts): lo que decide reparar el entorno de la máquina. ramas en una conversación de
// lectura (t#738, read-git.ts): git fetch y cambiar de rama en su worktree. la aws en lectura por operación exacta (0.40,
// R1b: aws.ts y su tabla, aws-read-operations.ts), con el matcher que comparten el server y el daemon.
// la prueba de un arreglo medida por la máquina (0.41, fix-proof.ts). lo que se fusiona en local, sin llegar al server (0.44,
// local-trunk.ts). lo que informa un backend que no es claude (0.45, t#440 P4b): sus tokens y qué cubre su coste (usage.ts), la
// clase y el nombre propio de sus tools (events.ts), dónde acabó un turno (rewind.ts) y su catálogo slash (slash-commands.ts).
// non-goals por ahora: validación (zod), que cada lado hace con lo suyo.

export * from './agent-credentials.js';
export * from './approval-match.js';
export * from './attachments.js';
export * from './autonomy.js';
export * from './aws.js';
export * from './backends.js';
export * from './capabilities.js';
export * from './changes.js';
export * from './claim.js';
export * from './effort.js';
export * from './end-turn.js';
export * from './errors.js';
export * from './events.js';
export * from './failures.js';
export * from './fix-proof.js';
export * from './limits.js';
export * from './read-git.js';
export * from './live.js';
export * from './local-trunk.js';
export * from './resources.js';
export * from './rewind.js';
export * from './repo-files.js';
export * from './slash-commands.js';
export * from './toolset.js';
export * from './usage.js';
export * from './usage-limits.js';
export * from './v0.js';
