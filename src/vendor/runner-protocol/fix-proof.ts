// la prueba de un arreglo, medida por la máquina: al cerrar un turno de edición el daemon pregunta si hay un test que medir
// (GET /runs/<id>/proof: RunProofRequest, o 204), lo corre fuera del turno del agente sobre el commit de partida y sobre el
// que dejó, con la suite en los dos, y manda los informes crudos (POST a la misma ruta: RunProofReceipt). juzga el server.
// decisiones:
// - los comandos salen de PROVE_CONFIG_FILE en el commit de PARTIDA, nunca del arreglo ni del server: el agente pudo leer
//   texto ajeno, y el server no manda órdenes a la máquina.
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
