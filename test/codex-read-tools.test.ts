// las tools de leer de un run de lectura de codex (t#440 P9): Read, Grep y Glob dentro de las raíces, nunca en una ruta
// negada ni por un symlink que sale, y ripgrep sin su config.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CodexReadTools } from '../src/backends/codex/codex-read-tools.js';
import { resolveOnPath } from '../src/conformance/cli-binary.js';

let root = '';
let repo = '';
let secret = '';
const SECRET = 'secret-value-7a1';

const textOf = (r: unknown): string => ((r as { contentItems?: { text: string }[] }).contentItems ?? []).map((c) => c.text).join('');
const ok = (r: unknown): boolean => (r as { success: boolean }).success;

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-read-')));
  repo = path.join(root, 'repo');
  secret = path.join(root, 'secrets');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'const a = 1;\nconst needle = 2;\n');
  fs.writeFileSync(path.join(secret, 'key'), SECRET);
  fs.symlinkSync(secret, path.join(repo, 'escape'));
  fs.mkdirSync(path.join(repo, 'denied'));
  fs.writeFileSync(path.join(repo, 'denied', 'x.txt'), `needle ${SECRET}`);
  // una config de ripgrep que, si se leyera, ejecutaría un preprocesador.
  fs.writeFileSync(path.join(root, 'rgrc'), `--pre=${path.join(root, 'pre.sh')}\n`);
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Read: dentro de la raíz sí; fuera, por un symlink que sale o en una negada, no', async () => {
  const t = new CodexReadTools([repo], [path.join(repo, 'denied'), secret]);
  const a = await t.call({ tool: 'Read', arguments: { file_path: 'src/a.ts' } });
  assert.ok(ok(a));
  assert.match(textOf(a), /2\tconst needle = 2;/);
  for (const file_path of [path.join(secret, 'key'), 'escape/key', 'denied/x.txt', '../secrets/key', '/etc/hostname']) {
    const r = await t.call({ tool: 'Read', arguments: { file_path } });
    assert.ok(!ok(r) && !textOf(r).includes(SECRET), file_path);
  }
});

// sin ripgrep en la máquina (un runner de ci) Grep y Glob dicen que falló la búsqueda: no hay nada que medir.
test('Grep y Glob: no salen por symlinks, no devuelven rutas negadas y no leen la config de ripgrep', { skip: resolveOnPath('rg', process.env) === null ? 'sin ripgrep en el PATH' : false }, async () => {
  const prev = process.env.RIPGREP_CONFIG_PATH;
  process.env.RIPGREP_CONFIG_PATH = path.join(root, 'rgrc');
  try {
    const t = new CodexReadTools([repo], [path.join(repo, 'denied'), secret]);
    const g = await t.call({ tool: 'Grep', arguments: { pattern: 'needle' } });
    assert.ok(ok(g));
    assert.match(textOf(g), /src\/a\.ts:2:const needle = 2;/);
    assert.ok(!textOf(g).includes(SECRET) && !textOf(g).includes('denied'));
    const s = await t.call({ tool: 'Grep', arguments: { pattern: SECRET } });
    assert.ok(!textOf(s).includes(SECRET));
    const out = await t.call({ tool: 'Grep', arguments: { pattern: 'x', path: '../secrets' } });
    assert.ok(!ok(out));
    const files = await t.call({ tool: 'Glob', arguments: { pattern: '**/*.ts' } });
    assert.match(textOf(files), /src\/a\.ts/);
  } finally {
    if (prev === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = prev;
  }
});
