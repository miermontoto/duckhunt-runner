// la medida automática de un backend que no es claude (t#440): con su modo en `on` y sin un registro válido para el
// binario instalado, el daemon corre él mismo `backends verify <backend>` en vez de dejarlo apagado hasta que alguien lo
// haga a mano. y el motivo por el que un backend encendido en la config no se ofrece (`unsupported` de su anuncio).
// decisiones:
// - en un proceso aparte (el mismo comando de la cli): las puertas bloquean a ratos y no deben frenar el poll ni los runs.
// - una medida a la vez entre todos los backends: dos a la vez se verían en /proc.
// - nada se da por bueno aquí: el proceso guarda su registro y el driver lo vuelve a leer. un FAIL es definitivo para ese
//   binario y código; un ERROR (el arnés no pudo medir) o un proceso que no dejó registro se reintenta, con tope.
// - el motivo es un código corto (`codigo` o `codigo:detalle`, como los de la guarda de codex): la web lo traduce.
// non-goals: aflojar la guarda de esquema de codex: una versión que este runner no conoce no se mide sola.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GATE_VERDICT, type GateOutcome, type GateVerdict } from './codex/verify/codex-gate-verdict.js';

// dist/backends/backend-verifier.js → dist/index.js
const CLI = fileURLToPath(new URL('../index.js', import.meta.url));
const VERIFY_TIMEOUT_MS = 20 * 60_000;
/** cuánto se espera para repetir una medida que no se pudo hacer, y cuántas por binario. */
export const VERIFY_RETRY_MS = 60 * 60_000;
export const VERIFY_MAX_ATTEMPTS = 3;

/** por qué un backend encendido en la config no se ofrece (los de la guarda de codex van tal cual). */
export const BACKEND_OFF = {
  checking: 'checking',
  verifying: 'verifying',
  unverified: 'unverified',
  verifyFailed: 'verify_failed',
  verifyError: 'verify_error',
  notInstalled: 'not_installed',
  versionUnknown: 'version_unknown',
  guard: 'guard',
  missing: 'missing',
} as const;

type Results = readonly GateOutcome[] | null;
const gatesWith = (results: Results, verdict: GateVerdict): string => (results ?? []).filter((r) => r.verdict === verdict).map((r) => r.id).join(',');

/** ¿hace falta medir? sin registro, o con una puerta que no se pudo medir. */
export const needsMeasure = (results: Results): boolean => results === null || results.some((r) => r.verdict === GATE_VERDICT.error);

/** el motivo de un backend instalado y apagado, según su registro; `missing` = las atestaciones que le faltan. */
export function verifyOffReason(results: Results, verifying: boolean, missing: readonly string[]): string {
  if (verifying) return BACKEND_OFF.verifying;
  if (results === null) return BACKEND_OFF.unverified;
  const failed = gatesWith(results, GATE_VERDICT.fail);
  if (failed !== '') return `${BACKEND_OFF.verifyFailed}:${failed}`;
  const errors = gatesWith(results, GATE_VERDICT.error);
  if (errors !== '') return `${BACKEND_OFF.verifyError}:${errors}`;
  return `${BACKEND_OFF.missing}:${missing.join(',')}`;
}

/** corre `backends verify <backend>`; acaba al salir el proceso, haya pasado o no (el registro lo dice). */
export type VerifyLaunch = (backend: string) => Promise<void>;

const launchVerify: VerifyLaunch = (backend) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'backends', 'verify', backend, '--refresh'], { stdio: 'ignore', timeout: VERIFY_TIMEOUT_MS });
    child.once('error', reject);
    child.once('exit', (code, signal) => (signal === null ? resolve() : reject(new Error(`terminó con ${signal}`))));
  });

// la cola de medidas, de todos los backends (ver cabecera).
let queue: Promise<void> = Promise.resolve();

/** las medidas de un backend (ver cabecera). `key` = el binario medido. */
export class BackendVerifier {
  private running = false;
  private key: string | null = null;
  private attempts = 0;
  private nextAt = 0;

  constructor(
    private readonly backend: string,
    private readonly launch: VerifyLaunch = launchVerify,
    private readonly now: () => number = Date.now,
  ) {}

  get verifying(): boolean {
    return this.running;
  }

  /** mide `key` si toca (una a la vez, con espera y tope) y llama a `done` al acabar; null = no toca. nunca lanza. */
  request(key: string, done: () => Promise<void>): Promise<void> | null {
    if (key !== this.key && !this.running) [this.key, this.attempts, this.nextAt] = [key, 0, 0];
    if (this.running || this.attempts >= VERIFY_MAX_ATTEMPTS || this.now() < this.nextAt) return null;
    this.running = true;
    this.attempts += 1;
    const turn = queue.then(async () => {
      console.log(`[runner] ${this.backend}: compruebo sus garantías con este binario (backends verify ${this.backend})`);
      try {
        await this.launch(this.backend);
      } catch (err) {
        console.error(`[runner] ${this.backend}: la comprobación no acabó: ${(err as Error).message}`);
      }
      this.nextAt = this.now() + VERIFY_RETRY_MS;
      try {
        await done();
      } catch (err) {
        console.error(`[runner] ${this.backend}: no se pudo leer la comprobación: ${(err as Error).message}`);
      } finally {
        this.running = false;
      }
    });
    queue = turn;
    return turn;
  }
}
