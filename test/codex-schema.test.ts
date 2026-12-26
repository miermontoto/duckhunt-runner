// el recorte vendorizado del esquema de codex y su guarda (t#440 P7a): el hash del vendorizado es el de VERIFIED, el
// recorte es idempotente, el validador es estricto, y la guarda dice `unsupported` con su motivo ante un binario que no
// está, una versión nueva con otro esquema o un drift. con el codex de verdad instalado en una versión verificada, la guarda pasa
// contra él (sin él, ese caso se salta). UPDATE_CODEX_SCHEMA=1 regenera el vendorizado desde el codex instalado (solo
// para verificar una versión nueva: luego su hash va a VERIFIED a mano).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CODEX_VERIFIED, extractSubset, paramsSchema, responseSchema, schemaErrors, serverRequestMethods, subsetSha256, vendoredSubset } from '../src/backends/codex/codex-schema.js';
import { CODEX_SCHEMA_ARGS, codexSchemaGuard, parseCodexVersion } from '../src/backends/codex/codex-schema-guard.js';
import { resolveOnPath } from '../src/conformance/cli-binary.js';
import { bundleOf, FAKE_CODEX_VERIFIED, writeFakeCodex } from './fakes/fake-codex.js';

const SUBSET_FILE = new URL('../../src/backends/codex/codex-schema-subset.ts', import.meta.url);
const UPDATE = process.env.UPDATE_CODEX_SCHEMA === '1';
const GENERATE_TIMEOUT_MS = 60_000;

let root = '';
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-schema-'));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// el codex instalado, si hay uno.
const realCodex = (): string | null => resolveOnPath('codex', process.env);

test('UPDATE_CODEX_SCHEMA=1: regenera el recorte vendorizado desde el codex instalado', { skip: !UPDATE }, () => {
  const bin = realCodex();
  assert.ok(bin, 'sin codex en el PATH');
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const out = path.join(root, 'bundle');
  execFileSync(bin, [...CODEX_SCHEMA_ARGS, out], { env: { PATH: process.env.PATH, CODEX_HOME: home }, stdio: 'ignore', timeout: GENERATE_TIMEOUT_MS });
  const subset = extractSubset((f) => JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')));
  const version = parseCodexVersion(execFileSync(bin, ['--version'], { env: { PATH: process.env.PATH, CODEX_HOME: home }, encoding: 'utf8' }));
  fs.writeFileSync(
    SUBSET_FILE,
    `// generado por test/codex-schema.test.ts (UPDATE_CODEX_SCHEMA=1) desde \`codex ${CODEX_SCHEMA_ARGS.join(' ')}\` de codex-cli ${version}.\n` +
      `// sha256 del recorte: ${subsetSha256(subset)} (va a CODEX_VERIFIED de codex-schema.ts). no se edita a mano.\n` +
      `export const CODEX_SCHEMA_SUBSET: unknown = ${JSON.stringify(subset, null, 2)};\n`,
  );
});

test('el recorte vendorizado es el de VERIFIED y no tiene huecos', () => {
  const subset = vendoredSubset();
  assert.equal(subsetSha256(subset), CODEX_VERIFIED[FAKE_CODEX_VERIFIED]!.schemaSha256);
  assert.doesNotMatch(JSON.stringify(subset), /"missing/, 'un fichero, método o propiedad que el binario no generó');
});

test('recortar el recorte da lo mismo (el bundle reconstruido del falso)', () => {
  const bundle = bundleOf();
  assert.equal(subsetSha256(extractSubset((f) => bundle[f] ?? null)), subsetSha256(vendoredSubset()));
});

test('las peticiones server→client del recorte: aprobaciones, elicitación, input y las que abortan', () => {
  const methods = serverRequestMethods(vendoredSubset());
  ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'mcpServer/elicitation/request', 'item/tool/requestUserInput'].forEach((m) =>
    assert.ok(methods.includes(m), m),
  );
  assert.ok(responseSchema(vendoredSubset(), 'item/commandExecution/requestApproval'));
});

test('el validador: estricto con las claves, enums y variantes', () => {
  const schema = paramsSchema(vendoredSubset(), 'ClientRequest.json', 'thread/start')!;
  assert.deepEqual(schemaErrors(schema, { cwd: '/x', permissions: 'duckhunt', approvalPolicy: 'never', approvalsReviewer: 'user' }), []);
  assert.notDeepEqual(schemaErrors(schema, { approvalPolicy: 'yolo' }), []);
  assert.notDeepEqual(schemaErrors(schema, { permissions: 7 }), []);
  assert.notDeepEqual(schemaErrors(schema, { baseInstructions: 'x' }), [], 'una clave fuera del recorte');
  assert.notDeepEqual(schemaErrors(schema, { sandbox: 'read-only' }), [], 'el sandbox heredado no está en el recorte');
  const turn = paramsSchema(vendoredSubset(), 'ClientRequest.json', 'turn/start')!;
  assert.deepEqual(schemaErrors(turn, { threadId: 't', input: [{ type: 'text', text: 'hola' }], permissions: 'duckhunt' }), []);
  assert.notDeepEqual(schemaErrors(turn, { threadId: 't', input: [], sandboxPolicy: { type: 'dangerFullAccess' } }), [], 'el sandbox heredado no está en el recorte');
  assert.notDeepEqual(schemaErrors(turn, { input: [] }), [], 'sin threadId');
});

test('la guarda: sin binario, versión sin verificar, drift y uno que casa', async () => {
  assert.deepEqual(await codexSchemaGuard(null), { ok: false, version: null, reason: 'not_installed' });
  const dir = (name: string): string => fs.mkdirSync(path.join(root, name), { recursive: true }) as string;
  const unverified = await codexSchemaGuard(writeFakeCodex(dir('unverified'), { version: '0.0.1' }));
  const { schemaSha256 } = CODEX_VERIFIED[FAKE_CODEX_VERIFIED]!;
  assert.deepEqual(unverified, { ok: true, version: '0.0.1', schemaSha256, known: false }, 'nueva con el mismo esquema: vale, sin conocerse');
  const both = await codexSchemaGuard(writeFakeCodex(dir('both'), { version: '0.0.1', drift: true }));
  assert.deepEqual(both, { ok: false, version: '0.0.1', reason: 'version_unverified:0.0.1' }, 'nueva con otro esquema: apagada');
  const drift = await codexSchemaGuard(writeFakeCodex(dir('drift'), { drift: true }));
  assert.deepEqual(drift, { ok: false, version: FAKE_CODEX_VERIFIED, reason: 'schema_drift' });
  const okBin = writeFakeCodex(dir('ok'));
  const ok = await codexSchemaGuard(okBin);
  assert.deepEqual(ok, { ok: true, version: FAKE_CODEX_VERIFIED, schemaSha256, known: true });
  // el binario recibe un CODEX_HOME temporal y un env mínimo: ni el ~/.codex de la persona ni sus claves.
  const calls = fs
    .readFileSync(path.join(root, 'ok', 'codex-calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { codexHome: string; envKeys: string[] });
  calls.forEach((c) => {
    assert.ok(c.codexHome.startsWith(os.tmpdir()), c.codexHome);
    assert.deepEqual(
      c.envKeys.filter((k) => !['PATH', 'HOME', 'LANG', 'CODEX_HOME'].includes(k)),
      [],
    );
    assert.equal(fs.existsSync(c.codexHome), false, 'el home temporal se borra');
  });
});

test('la guarda contra el codex instalado (si está en una versión verificada)', async (t) => {
  const bin = realCodex();
  const version = bin === null ? null : parseCodexVersion(execFileSync(bin, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH, CODEX_HOME: root } }));
  if (version === null || CODEX_VERIFIED[version] === undefined) {
    t.skip(`codex ${version ?? 'ausente'}: sin versión verificada instalada`);
    return;
  }
  const guard = await codexSchemaGuard(bin);
  assert.deepEqual(guard, { ok: true, version, schemaSha256: CODEX_VERIFIED[version]!.schemaSha256, known: true });
});
