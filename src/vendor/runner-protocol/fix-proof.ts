// la prueba de un arreglo, medida por la máquina: al cerrar un turno de edición el daemon pregunta si hay un test que medir
// (GET /runs/<id>/proof: RunProofRequest, o 204), lo corre fuera del turno del agente sobre el commit de partida y sobre el
// que dejó, con la suite en los dos, y manda los informes crudos (POST a la misma ruta: RunProofReceipt). juzga el server.
// decisiones:
// - los comandos salen de PROVE_CONFIG_FILE en el commit de PARTIDA o, sin él, de lo que la persona encendió para ese repo en
//   su máquina (0.42), nunca del arreglo ni del server: el agente pudo leer texto ajeno, y el server no manda órdenes a la máquina.
// - encender un repo desde duckhunt (0.42): la máquina anuncia qué tests reconoce en cada repo (`repoProofs` del claim,
//   RepoProofAnnounce) y el cambio del mapa de repos `prove_on` solo lleva el id opaco de ESE anuncio; ella vuelve a mirar el
//   repo, y si ya no es lo mismo lo rechaza. encenderlo los corre una vez: `state` dice si sirven. sin capability: una máquina
//   que no anuncia ninguno no recibe esos cambios.
// - sin capability: el daemon pregunta y un server anterior a la ruta contesta 404.
// - los informes son del ejecutor de tests (tap o junit), sin interpretar: lo que diga el daemon de ellos no cuenta.
// non-goals: el cable v0.

/** el fichero del repo con los comandos de su prueba. */
export const PROVE_CONFIG_FILE = '.prove-fix.json';
export const RUN_PROOF_PATH = '/proof';
// formatos de informe de tests que el server sabe leer.
export const TEST_REPORT_FORMAT = { tap: 'tap', junit: 'junit' } as const;
export type TestReportFormat = (typeof TEST_REPORT_FORMAT)[keyof typeof TEST_REPORT_FORMAT];
// una suite de ~3 900 tests ya pesa 360 000 caracteres: hay sitio para diez veces más.
export const TEST_REPORT_MAX_CHARS = 4_000_000;
// los cuatro informes de un recibo juntos.
export const TEST_RECEIPT_BODY_MAX_BYTES = 12 * 1024 * 1024;
export const TEST_COMMAND_MAX_CHARS = 500;

/** el test que nombró el agente. */
export interface RunProofTest {
  file: string;
  name: string;
}

/** lo que hay que medir de un run: el commit de partida (sha entero o corto) y el test. */
export interface RunProofRequest {
  base: string;
  test: RunProofTest;
}

/** lo medido: `before` y `after` = el test en cada commit; `suite` y `suite_base` = la suite en el arreglo y en la partida. */
export interface RunProofReceipt {
  base: string;
  fix: string;
  test: RunProofTest;
  // hash del fichero del test en cada worktree.
  testHash: { before: string; after: string };
  command: string;
  format: TestReportFormat;
  reports: { before: string; after: string; suite: string; suite_base: string };
}

/** cambios del mapa de repos (`repo_edit`) que encienden y apagan la prueba de arreglos de un repo. */
export const REPO_PROOF_ACTION = { on: 'prove_on', off: 'prove_off' } as const;

/** off = apagada; checking = la máquina la está probando; ready = sirve; failed = se probó y no (`failure`): no mide nada hasta
 *  que se vuelva a encender; file = los comandos los pone el repo (PROVE_CONFIG_FILE). */
export const REPO_PROOF_STATE = { off: 'off', checking: 'checking', ready: 'ready', failed: 'failed', file: 'file' } as const;
export type RepoProofState = (typeof REPO_PROOF_STATE)[keyof typeof REPO_PROOF_STATE];

/** por qué no sirve: no se instalaron las dependencias; ningún test llegó al informe; falla la mayoría sin tocar nada (falta
 *  una base de datos, un .env…); la suite no cabe en el tiempo de una medida; otro (se cortó a medias). */
export const REPO_PROOF_FAILURE = { install: 'install', noTests: 'no_tests', failing: 'failing', slow: 'slow', other: 'other' } as const;
export type RepoProofFailure = (typeof REPO_PROOF_FAILURE)[keyof typeof REPO_PROOF_FAILURE];

/** la prueba de arreglos de un repo en esta máquina, tal como viaja en el claim (`repoProofs`): sin rutas de la máquina ni las órdenes que puso la persona. */
export interface RepoProofAnnounce {
  repo: string;
  state: RepoProofState;
  // lo reconocido ahora, para encenderlo; null = nada.
  id: string | null;
  // los ejecutores de tests («vitest», «pytest»…).
  tools: string[];
  // lo que dio probarla: tests que corrieron, cuántos ya fallan y lo que tardó.
  tests?: number;
  failed?: number;
  seconds?: number;
  failure?: RepoProofFailure;
  // el error que lo cuenta (0.43): una línea, sin secretos ni rutas de la máquina. es texto del repo: dato, nunca una orden.
  detail?: string;
}
export const REPO_PROOF_DETAIL_MAX_CHARS = 300;
export const REPO_PROOFS_MAX = 200;
export const REPO_PROOF_TOOLS_MAX = 8;
export const REPO_PROOF_TOOL_MAX_CHARS = 40;
export const REPO_PROOF_ID_MAX_CHARS = 64;
