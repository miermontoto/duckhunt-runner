// subida del feed: seq monotónico desde nextSeq, lotes, reintento acotado por tiempo (un deploy no se come un lote) y
// parada con 409.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENTS_DEFAULTS, type EventsConfig } from '../src/claim.js';
import { EventUploader, type SeqEvent, type UploaderClock } from '../src/event-uploader.js';

// flushMs alto: los tests controlan cuándo se sube (flushCount o close()).
const cfg = (over: Partial<EventsConfig> = {}): EventsConfig => ({ ...EVENTS_DEFAULTS, enabled: true, flushMs: 60_000, ...over });
const ev = (body: string) => ({ kind: 'text' as const, body });
// reloj falso: dormir avanza el tiempo al instante; `at` lo mueve a mano.
const fakeClock = (): UploaderClock & { at: number } => {
  const c = { at: 0, now: () => c.at, sleep: async (ms: number) => void (c.at += ms) };
  return c;
};

test('numera desde nextSeq y sube en lotes de batchMax al cerrar', async () => {
  const batches: SeqEvent[][] = [];
  const up = new EventUploader(async (events) => (batches.push(events), 200), cfg({ nextSeq: 7, flushCount: 100, batchMax: 2 }), 'run 1');
  ['a', 'b', 'c'].forEach((b) => up.push(ev(b)));
  await up.close();
  assert.deepEqual(
    batches.map((b) => b.map((e) => e.seq)),
    [[7, 8], [9]],
  );
  // tras cerrar no se encola nada más.
  up.push(ev('d'));
  assert.equal(batches.flat().length, 3);
});

test('flushCount dispara la subida sin esperar al tick', async () => {
  const batches: SeqEvent[][] = [];
  const up = new EventUploader(async (events) => (batches.push(events), 200), cfg({ flushCount: 2 }), 'run 2');
  up.push(ev('a'));
  up.push(ev('b'));
  await up.flush();
  assert.equal(batches.length, 1);
  await up.close();
});

test('reintento acotado: un server que no vuelve no retiene el cierre más de su ventana', async () => {
  const clock = fakeClock();
  const calls: number[] = [];
  const up = new EventUploader(
    async () => {
      calls.push(clock.at);
      throw new Error('ECONNREFUSED');
    },
    cfg({ flushMs: 1000, flushCount: 100, batchMax: 1 }),
    'run 3',
    clock,
  );
  ['a', 'b', 'c'].forEach((b) => up.push(ev(b)));
  await up.close();
  // backoff desde flushMs (1, 2, 4, 8, 15 s) hasta pasar los 30 s del cierre; los otros dos lotes, sin intentarlo.
  assert.deepEqual(calls, [0, 1000, 3000, 7000, 15_000, 30_000]);
});

test('un lote que cae en un reinicio del server (502 unos segundos) llega cuando vuelve', async () => {
  const clock = fakeClock();
  const seen: number[][] = [];
  const up = new EventUploader(
    async (events) => {
      if (clock.at < 12_000) return 502;
      seen.push(events.map((e) => e.seq));
      return 200;
    },
    cfg({ flushMs: 1000, flushCount: 1 }),
    'run 6',
    clock,
  );
  up.push(ev('Monitor'));
  assert.equal(await up.flush(), 'retry');
  // en espera del backoff, ni el tick ni un lote lleno lo adelantan.
  up.push(ev('a'));
  assert.equal(await up.flush(), 'retry');
  // sin cerrar: los ticks del daemon reintentan mientras dure la ventana.
  const tick = async (): Promise<void> => {
    clock.at += 1000;
    await up.flush();
  };
  for (let i = 0; i < 20 && seen.length === 0; i++) await tick();
  assert.deepEqual(seen, [[1, 2]]);
  await up.close();
});

test('pasada la ventana desde su primer fallo, el lote se descarta y el siguiente estrena la suya', async () => {
  const clock = fakeClock();
  const seen: number[] = [];
  const up = new EventUploader(
    async (events) => {
      seen.push(clock.at);
      return events[0]!.seq === 1 || clock.at >= 200_000 ? (events[0]!.seq === 1 ? 503 : 200) : 503;
    },
    cfg({ flushMs: 1000, flushCount: 100, batchMax: 1 }),
    'run 7',
    clock,
  );
  up.push(ev('a'));
  up.push(ev('b'));
  for (let i = 0; i < 400 && clock.at < 130_000; i++) {
    clock.at += 1000;
    await up.flush();
  }
  // el primero se dio por perdido a los 120 s de su primer fallo; el segundo sigue en cola, en su propia ventana.
  assert.ok(seen.filter((t) => t < 125_000).length > 5);
  clock.at = 200_000;
  await up.close();
  assert.equal(seen.at(-1), 200_000);
});

test('un fallo transitorio se reintenta y el lote llega', async () => {
  const statuses = [503, 200];
  const seen: number[][] = [];
  const up = new EventUploader(
    async (events) => {
      seen.push(events.map((e) => e.seq));
      return statuses.shift() ?? 200;
    },
    cfg({ flushCount: 100 }),
    'run 4',
    fakeClock(),
  );
  up.push(ev('a'));
  await up.close();
  assert.deepEqual(seen, [[1], [1]]);
});

test('409 = run cerrado: se para y no vuelve a llamar', async () => {
  let calls = 0;
  const up = new EventUploader(async () => (calls++, 409), cfg({ flushCount: 100, batchMax: 1 }), 'run 5');
  ['a', 'b'].forEach((b) => up.push(ev(b)));
  await up.close();
  assert.equal(calls, 1);
});
