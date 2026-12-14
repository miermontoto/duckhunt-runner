// el idioma de lo que dice la cli (messages.ts, 0.49.0): inglés por defecto, español si el locale lo pide, y las dos
// tablas con la misma forma.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCALE, localeOf, messages, type Messages } from '../src/messages.js';

test('idioma: inglés por defecto, español si el primero de LC_ALL, LC_MESSAGES y LANG con valor empieza por `es`', () => {
  assert.equal(localeOf({}), LOCALE.en);
  assert.equal(localeOf({ LANG: 'es_ES.UTF-8' }), LOCALE.es);
  assert.equal(localeOf({ LANG: 'es' }), LOCALE.es);
  assert.equal(localeOf({ LANG: 'es-MX' }), LOCALE.es);
  assert.equal(localeOf({ LANG: 'C.UTF-8', LC_MESSAGES: 'es_AR.UTF-8' }), LOCALE.es);
  assert.equal(localeOf({ LANG: 'es_ES.UTF-8', LC_ALL: 'en_US.UTF-8' }), LOCALE.en, 'LC_ALL manda');
  assert.equal(localeOf({ LANG: 'es_ES.UTF-8', LC_ALL: '' }), LOCALE.es, 'una vacía no cuenta');
  assert.equal(localeOf({ LANG: 'est_EE.UTF-8' }), LOCALE.en, 'estonio no es español');
  assert.equal(localeOf({ LANG: 'C' }), LOCALE.en);
  assert.equal(messages({ LANG: 'es_ES.UTF-8' }).status.label.machine, 'máquina:');
  assert.equal(messages({}).status.label.machine, 'machine:');
});

test('idioma: las dos tablas tienen las mismas claves y los mismos tipos', () => {
  const shape = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : typeof value === 'function' ? `fn/${value.length}` : typeof value;
  const [en, es]: Messages[] = [messages({}), messages({ LANG: 'es' })];
  assert.notEqual(en, es);
  assert.deepEqual(shape(es), shape(en));
});
