// el catálogo de modelos de un backend (t#440 P12): el esfuerzo más cercano, lo que pide el claim contra el catálogo, la
// lectura en segundo plano con su caducidad y lo que se anuncia.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackendCatalog, boundedModels, CATALOG_RETRY_MS, CATALOG_TTL_MS, nearestEffort, type BackendModel } from '../src/backends/backend-catalog.js';
import { codexModelsOf } from '../src/backends/codex/codex-catalog.js';
import { BACKEND_MODEL_MAX_CHARS, BACKEND_MODELS_MAX } from '../src/vendor/runner-protocol/index.js';

const CODEX: BackendModel[] = [
  { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], isDefault: true },
  { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh'] },
];

test('esfuerzo: el mismo si el modelo lo tiene; si no, el más cercano (a igual distancia, el menor); sin ninguno, null', () => {
  assert.equal(nearestEffort('max', ['low', 'medium', 'high', 'xhigh', 'max']), 'max');
  assert.equal(nearestEffort('max', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
  assert.equal(nearestEffort('low', ['none', 'high', 'max']), 'high');
  assert.equal(nearestEffort('xhigh', ['high', 'max']), 'high');
  assert.equal(nearestEffort('high', ['minimal', 'ultra']), null);
  assert.equal(nearestEffort('high', []), null);
});

test('lo del claim contra el catálogo: un modelo fuera, el de la máquina; el esfuerzo, el del modelo (o el del por defecto)', async () => {
  const c = new BackendCatalog('t', async () => CODEX);
  assert.deepEqual(c.resolve('gpt-6-luna', 'max'), { model: null, effort: null, dropped: ['model gpt-6-luna', 'effort max'] }, 'sin leer todavía');
  await c.refresh();
  assert.deepEqual(c.resolve('gpt-6-luna', 'max'), { model: 'gpt-6-luna', effort: 'xhigh', dropped: [] });
  assert.deepEqual(c.resolve(null, 'max'), { model: null, effort: 'max', dropped: [] }, 'el por defecto tiene max');
  assert.deepEqual(c.resolve('opus', 'high'), { model: null, effort: 'high', dropped: ['model opus'] }, 'un alias de claude no viaja');
  assert.deepEqual(c.resolve(undefined, 'ultra'), { model: null, effort: null, dropped: ['effort ultra'] }, 'fuera de la escala del cable');
  assert.deepEqual(c.resolve(undefined, undefined), { model: null, effort: null, dropped: [] });
  assert.ok(c.hasEfforts());
});

test('lectura: en segundo plano, caduca, un fallo conserva lo anterior y reintenta antes', async () => {
  let now = 0;
  let reads = 0;
  let fail = false;
  const c = new BackendCatalog('t', async () => {
    reads++;
    if (fail) throw new Error('sin red');
    return CODEX;
  }, () => now);
  assert.deepEqual(c.list(), [], 'la primera llamada la pide sin esperarla');
  await c.refresh();
  assert.equal(reads, 1, 'una sola lectura a la vez');
  assert.equal(c.list().length, 2);
  now = CATALOG_TTL_MS - 1;
  c.list();
  assert.equal(reads, 1, 'aún vale');
  now = CATALOG_TTL_MS;
  fail = true;
  c.list();
  await c.refresh();
  assert.equal(c.list().length, 2, 'un fallo conserva el anterior');
  now += CATALOG_RETRY_MS - 1;
  const before = reads;
  c.list();
  assert.equal(reads, before, 'no reintenta antes de tiempo');
});

test('lo que se anuncia: con forma, sin repetir y recortado al protocolo', () => {
  const many = Array.from({ length: BACKEND_MODELS_MAX + 5 }, (_, i) => ({ id: `m-${i}`, efforts: [] }));
  assert.equal(boundedModels(many).length, BACKEND_MODELS_MAX);
  const odd = [{ id: 'a/b', efforts: [] }, { id: 'a/b', efforts: ['x'] }, { id: 'con espacio', efforts: [] }, { id: '', efforts: [] }, { id: 'x'.repeat(BACKEND_MODEL_MAX_CHARS + 1), efforts: [] }, { id: '-x', efforts: [] }];
  assert.deepEqual(boundedModels(odd).map((m) => m.id), ['a/b']);
});

test('model/list de codex: id, esfuerzos y por defecto; los ocultos y los que no tienen forma, fuera', () => {
  const page = {
    data: [
      { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'max', description: '' }] },
      { id: 'secret', model: 'secret', hidden: true, supportedReasoningEfforts: [] },
      { id: 'gpt-6-luna', hidden: false, supportedReasoningEfforts: [{ nope: 1 }] },
      { hidden: false },
      'raro',
    ],
    nextCursor: 'c2',
  };
  assert.deepEqual(codexModelsOf(page), {
    models: [
      { id: 'gpt-6.3-astra', efforts: ['low', 'max'], isDefault: true },
      { id: 'gpt-6-luna', efforts: [], isDefault: false },
    ],
    next: 'c2',
  });
  assert.deepEqual(codexModelsOf(null), { models: [], next: null });
});
