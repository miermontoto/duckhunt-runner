// escucha del despertador de una plataforma (t#934): un long-poll tras otro (Platform.wake) que avisa en cuanto hay algo
// que reclamar o un run que parar, para no esperar al siguiente poll ni al siguiente latido. solo adelanta: el claim y el
// latido siguen siendo quienes deciden, y con el despertador caído o ausente todo va al ritmo de siempre.
// - el cursor es del server: lo que pasó entre dos esperas no se pierde, y tras un reinicio suyo vuelve en el acto.
// - un server anterior (null) se vuelve a probar de tarde en tarde: se actualiza sin reiniciar este daemon.
// - una respuesta inmediata que no avanza el cursor cuenta como fallo: un server roto no puede dejar esto girando.
// - un corte se avisa una vez por racha: el claim ya dice en cada vuelta que el server no contesta.

import { PlatformRejectedError, type WakeSignal } from './platform.js';

export const WAKE_WAIT_MS = 25_000;
const DEFAULT_TIMERS: WakeTimers = { waitMs: WAKE_WAIT_MS, retryMs: 5_000, unsupportedMs: 10 * 60_000 };

export interface WakeTimers {
  waitMs: number;
  // tras un fallo.
  retryMs: number;
  // tras un server que no tiene la ruta.
  unsupportedMs: number;
}

export interface WakeHooks {
  wake(after: number, waitMs: number, signal: AbortSignal): Promise<WakeSignal | null>;
  /** sigue siendo de una plataforma viva (se mira antes de atender cada respuesta). */
  alive(): boolean;
  notify(signal: WakeSignal): void;
  rejected(err: PlatformRejectedError): void;
  failed(message: string): void;
}

/** espera que corta la señal, sin dejar su listener detrás (esta escucha vive lo que el daemon). */
const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/** escucha hasta que `signal` aborte, la plataforma deje de estar viva o su credencial muera. nunca lanza. */
export async function listenForWakes(hooks: WakeHooks, signal: AbortSignal, timers: WakeTimers = DEFAULT_TIMERS): Promise<void> {
  let cursor = 0;
  let failing = false;
  const fail = (message: string): void => {
    if (!failing) hooks.failed(message);
    failing = true;
  };
  // i/o secuencial: una espera tras otra.
  while (!signal.aborted && hooks.alive()) {
    const startedAt = Date.now();
    const out = await hooks.wake(cursor, timers.waitMs, signal).catch((err: Error) => err);
    if (signal.aborted || !hooks.alive()) return;
    if (out instanceof PlatformRejectedError) {
      hooks.rejected(out);
      return;
    }
    if (out instanceof Error || out === null) {
      if (out !== null) fail(out.message);
      await pause(out === null ? timers.unsupportedMs : timers.retryMs, signal);
      continue;
    }
    const stuck = out.cursor <= cursor && Date.now() - startedAt < Math.min(timers.retryMs, timers.waitMs) / 2;
    cursor = Math.max(cursor, out.cursor);
    if (stuck) {
      fail('responde sin esperar');
      await pause(timers.retryMs, signal);
      continue;
    }
    failing = false;
    if (out.work || out.stop) hooks.notify(out);
  }
}
