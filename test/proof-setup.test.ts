// encender la prueba de arreglos sin escribir comandos (t#972): qué se reconoce en cada repo, qué pasa al probarlo, qué se anuncia
// y cómo llega el clic de duckhunt. contra repos git reales y el ejecutor de node; los demás ejecutores, por sus comandos.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { RepoConfig } from '../src/config.js';
import { FixProver, measureFix, proofAllowed } from '../src/fix-proof.js';
import { bareJunit, countReport, errorLine, junitReason, ProofLab, sweepProofs } from '../src/proof-lab.js';
import { detectProof, recipeFor } from '../src/proof-recipes.js';
import { checkProof, repoProofs } from '../src/proof-setup.js';
import { proofsRoot } from '../src/paths.js';
import { applyRepoCommand, parseRepoCommands, type RepoCommand } from '../src/repo-commands.js';
import { scrubEnv } from '../src/scrub-env.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-proof-setup-'));
process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...clean } = scrubEnv(process.env);
const env: NodeJS.ProcessEnv = {
  ...clean,
  ...Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((who) => [[`GIT_${who}_NAME`, 't'], [`GIT_${who}_EMAIL`, 't@t']])),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_ALLOW_PROTOCOL: 'file',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const never = new AbortController().signal;

const commit = (dir: string, files: Record<string, string>): string => {
  Object.entries(files).forEach(([file, text]) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'x');
  return git(dir, 'rev-parse', 'HEAD');
};
const repoWith = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(root, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, files);
  return dir;
};
const pkg = (test: string | null, devDependencies: Record<string, string> = {}): string => JSON.stringify({ name: 'x', ...(test === null ? {} : { scripts: { test } }), devDependencies });
const seen = async (files: Record<string, string>): Promise<string[]> =>
  ((await detectProof(repoWith(files), env))?.recipes ?? []).map((r) => [r.cwd, r.tool, r.prepare.map((p) => p.join(' ')).join(' && '), r.test.join(' '), r.suite.join(' ')].join(' | '));
const testFile = (name: string, body: string): string => `const { test } = require('node:test');\nconst { tax } = require('../tax.js');\ntest('${name}', () => { ${body} });\n`;
const NODE_REPO = { 'package.json': pkg('node --test'), 'tax.js': 'exports.tax = (n) => n;\n', 'test/other.test.js': testFile('otro', '') };

test('reconoce el ejecutor de cada repo y sus comandos, sin nada escrito en él', async () => {
  const lock = { 'package-lock.json': '{}' };
  const npm = 'npm ci --prefix . --prefer-offline --no-audit --no-fund';
  assert.deepEqual(await seen({ 'package.json': pkg('vitest --config vitest.unit.ts', { vitest: '3' }), ...lock }), [
    `. | vitest | ${npm} | vitest run --config vitest.unit.ts --reporter=junit --outputFile={report} {file} | vitest run --config vitest.unit.ts --reporter=junit --outputFile={report}`,
  ]);
  assert.match((await seen({ 'package.json': pkg('eslint . && jest', { jest: '30' }), 'yarn.lock': '' }))[0]!, /^\. \| jest \| yarn --cwd \. install --frozen-lockfile \| jest --ci --reporters=\{runner\}\/test-reports\/jest-junit\.cjs --runTestsByPath \{file\}/);
  assert.match((await seen({ 'package.json': pkg(null, { mocha: '11' }), ...lock }))[0]!, /mocha --reporter=xunit --reporter-option=output=\{report\} \{file\}/);
  // lo que corre es la salida de un build: el fichero no dice nada, se corre la suite.
  assert.match((await seen({ 'package.json': pkg('tsc && node --test dist'), ...lock }))[0]!, /\| env NODE_OPTIONS=--test-reporter=tap npm run --silent test \| env NODE_OPTIONS=--test-reporter=tap npm run --silent test$/);
  assert.match((await seen({ 'package.json': pkg('node --import tsx --test'), ...lock }))[0]!, /=tap node --import tsx --test \{file\}/);
  assert.match((await seen({ 'package.json': pkg('tsx --test "src/**/*.test.ts"'), ...lock }))[0]!, /=tap tsx --test \{file\}/);
  assert.deepEqual(await seen({ 'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '^11' } }), 'phpunit.xml.dist': '' }), [
    '. | phpunit | composer install --working-dir=. --no-interaction --no-progress --prefer-dist | vendor/bin/phpunit --log-junit {report} {file} | vendor/bin/phpunit --log-junit {report}',
  ]);
  assert.match((await seen({ 'pyproject.toml': '[tool.pytest]', 'uv.lock': '' }))[0]!, /pytest \| uv --directory \. sync --frozen --all-extras \| uv run --no-sync pytest -q --junitxml=\{report\} \{file\}/);
  assert.match((await seen({ 'api/requirements-dev.txt': 'pytest==8' }))[0]!, /^api \| pytest \| python3 -m venv api\/\.venv && api\/\.venv\/bin\/pip install .* -r api\/requirements-dev\.txt \| \.venv\/bin\/python -m pytest/);
  assert.deepEqual(await seen({ 'go.mod': 'module x' }), ['. | go test |  | node {runner}/test-reports/go-tap.js ./{dir} | node {runner}/test-reports/go-tap.js ./...']);
});

test('un monorepo tiene una receta por carpeta y manda la más cercana al test', async () => {
  const dir = repoWith({ 'pnpm-lock.yaml': '', 'package.json': pkg(null), 'packages/a/package.json': pkg('vitest', { vitest: '3' }), 'packages/b/package.json': pkg('jest', { jest: '30' }), 'go.mod': 'module x', 'node_modules/z/package.json': pkg('vitest') });
  const { recipes } = (await detectProof(dir, env))!;
  assert.deepEqual(recipes.map((r) => [r.cwd, r.tool]), [['.', 'go test'], ['packages/a', 'vitest'], ['packages/b', 'jest']]);
  assert.equal(recipes[1]!.prepare[0]!.join(' '), 'pnpm --dir . install --frozen-lockfile --prefer-offline --config.strict-dep-builds=false', 'el lockfile de la raíz');
  assert.equal(recipeFor(recipes, 'packages/b/x.test.ts')?.tool, 'jest');
  assert.equal(recipeFor(recipes, 'cmd/x_test.go')?.tool, 'go test');
  assert.equal(recipeFor(recipes, 'packages/ab/x.test.ts'), null);
});

test('lo que no se sabe instalar o correr no se reconoce', async () => {
  assert.equal(await detectProof(repoWith({ 'README.md': '' }), env), null);
  assert.equal(await detectProof(repoWith({ 'package.json': pkg('vitest', { vitest: '3' }) }), env), null, 'sin lockfile');
  assert.equal(await detectProof(repoWith({ 'package.json': '{ roto' }), env), null);
  assert.equal(await detectProof(repoWith({ 'package.json': pkg('node --test --test-reporter=spec') }), env), null, 'otro informe');
  // la config que nombra el script es una ruta del repo o nada.
  assert.ok(!(await seen({ 'package.json': pkg('vitest --config=$(id)', { vitest: '3' }), 'package-lock.json': '{}' }))[0]!.includes('id'));
});

test('encendido y sin un solo fichero en el repo, mide un arreglo; apagado o sin servir, no', async () => {
  const dir = repoWith(NODE_REPO);
  const base = git(dir, 'rev-parse', 'HEAD');
  const checked = await checkProof({ path: dir }, env, never);
  assert.deepEqual([checked.failure, checked.tools, checked.tests, checked.failed], [undefined, ['node --test'], 1, 0]);
  const fix = commit(dir, { 'tax.js': 'exports.tax = (n) => n * 2;\n', 'test/tax.test.js': testFile('dobla', 'if (tax(2) !== 4) throw new Error("x")') });
  // manual y sin nada aprobado: los comandos que la persona encendió ya llevan su sí; lo que se le niega al agente, no.
  const manual = proofAllowed('manual', { allowed: [], disallowed: [] });
  const measure = (prove: RepoConfig['prove'], allowed = manual) => measureFix({ repo: dir, env, fix, allowed, ...(prove ? { prove } : {}) }, { base, test: { file: 'test/tax.test.js', name: 'dobla' } }, never);
  const out = await measure({ on: true, checked });
  assert.match(out.reports.before, /^not ok 1 - dobla$/m);
  assert.match(out.reports.after, /^ok 1 - dobla$/m);
  assert.deepEqual([countReport('tap', out.reports.suite_base).tests, countReport('tap', out.reports.suite).tests], [1, 2]);
  assert.ok(!JSON.stringify(out).includes(root), 'ninguna ruta de la máquina');
  await assert.rejects(measure(undefined), /apagada/);
  await assert.rejects(measure({ on: false }), /apagada/);
  await assert.rejects(measure({ on: true, checked: { ...checked, failure: 'failing' } }), /no sirvieron/);
  await assert.rejects(measure({ on: true, checked }, proofAllowed('bypass', { allowed: [], disallowed: ['Bash(env *)'] })), /no deja correr/);
  assert.deepEqual([git(dir, 'worktree', 'list').split('\n').length, git(dir, 'status', '--porcelain'), fs.readdirSync(proofsRoot())], [1, '', []]);
});

test('probar dice por qué no sirve', async () => {
  const why = async (files: Record<string, string>, over: Partial<RepoConfig> = {}, ms?: number) => {
    const { failure, detail } = await checkProof({ path: repoWith(files), ...over }, env, never, () => {}, ms);
    return [failure, detail];
  };
  const own = (suite: string, prepare: string[][] = []): Partial<RepoConfig> => ({ prove: { on: true, config: { format: 'tap', cwd: '.', prepare, test: ['true', '{file}'], suite: ['node', '-e', suite] } } });
  const some = { 'a.txt': '' };
  const [bad, slow, install, none, missing, half] = await Promise.all([
    why({ ...NODE_REPO, 'test/other.test.js': testFile('sin base de datos', 'throw new Error("x")') }),
    why(some, own('setTimeout(() => {}, 60000)'), 1_500),
    why(some, own('', [['node', '-e', 'console.error("algo\\nfatal: sin red\\nfin"); process.exit(1)']])),
    why(some, own('console.log("hola")')),
    why(some),
    why(some, own('console.log("ok 1 - a\\nnot ok 2 - b")')),
  ]);
  assert.deepEqual(bad, ['failing', 'x'], 'el motivo del fallo, no el nombre del test');
  assert.equal(slow[0], 'slow');
  assert.equal(install[0], 'install');
  assert.equal(install[1], 'node: fatal: sin red');
  assert.equal(none[0], 'no_tests');
  assert.equal(missing[0], 'no_tests');
  assert.equal(half[0], undefined, 'con fallos de antes se puede medir');
  const stop = new AbortController();
  stop.abort(new Error('fuera'));
  await assert.rejects(checkProof({ path: repoWith(some), ...own('') }, env, stop.signal), /fuera/);
});

test('los submódulos salen de la copia local y la config del repo no cambia', async () => {
  const lib = repoWith({ 'lib.js': 'module.exports = 1;\n' });
  const dir = repoWith({ 'package.json': pkg('node --test'), 'test/a.test.js': "const { test } = require('node:test'); require('../lib/lib.js'); test('usa la lib', () => {});\n" });
  git(dir, 'submodule', 'add', '-q', lib, 'lib');
  commit(dir, {});
  fs.renameSync(lib, `${lib}-fuera`);
  const config = fs.readFileSync(path.join(dir, '.git/config'), 'utf-8');
  const checked = await checkProof({ path: dir }, env, never);
  assert.deepEqual([checked.failure, checked.tests], [undefined, 1], checked.detail);
  assert.equal(fs.readFileSync(path.join(dir, '.git/config'), 'utf-8'), config);
  assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
});

test('un submódulo que el checkout no usa sale de su copia; el que no está se nombra', async () => {
  const lib = repoWith({ 'lib.js': 'module.exports = 1;\n' });
  const dir = repoWith({ 'package.json': pkg('node --test'), 'test/a.test.js': "const { test } = require('node:test'); test('usa la lib', () => { require('../lib/lib.js'); });\n" });
  git(dir, 'submodule', 'add', '-q', lib, 'lib');
  commit(dir, {});
  git(dir, 'submodule', 'deinit', '-q', '-f', 'lib');
  const works = await checkProof({ path: dir }, env, never);
  assert.deepEqual([works.failure, works.tests], [undefined, 1], works.detail);
  assert.ok(!fs.readFileSync(path.join(dir, '.git/config'), 'utf-8').includes('submodule'), 'sigue sin usarlo');
  fs.rmSync(path.join(dir, '.git/modules'), { recursive: true });
  const { failure, detail } = await checkProof({ path: dir }, env, never);
  assert.equal(failure, 'failing');
  assert.match(detail!, /^git submodule lib not downloaded · .*Cannot find module/);
});

test('un nombre de submódulo que parte la config de git no se usa', async () => {
  const dir = repoWith({ 'package.json': pkg('node --test'), 'test/a.test.js': testFile('a', '').replace(/const \{ tax.*\n/, '') });
  const name = `x.update=!touch ${root}/dentro #`;
  fs.mkdirSync(path.join(dir, '.git/modules', name), { recursive: true });
  commit(dir, { '.gitmodules': `[submodule "${name}"]\n\tpath = lib\n\turl = ../lib\n` });
  assert.equal((await checkProof({ path: dir }, env, never)).failure, undefined);
  assert.equal(fs.existsSync(path.join(root, 'dentro')), false);
});

test('un pnpm roto o que falta se cambia por el mismo de npx', async () => {
  const bin = fs.mkdtempSync(path.join(root, 'bin-'));
  const script = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script('npx', `echo "$@" > ${bin}/npx.txt`);
  const files = { 'package.json': JSON.stringify({ name: 'x', packageManager: 'pnpm@9.15.4+sha512.ab', scripts: { test: 'node --test' } }), 'pnpm-lock.yaml': '', 'test/a.test.js': testFile('a', '').replace(/const \{ tax.*\n/, '') };
  const check = async (PATH = `${bin}${path.delimiter}${env.PATH}`) => {
    fs.rmSync(`${bin}/npx.txt`, { force: true });
    const checked = await checkProof({ path: repoWith(files) }, { ...env, PATH }, never);
    return [checked.failure ?? 'sirve', checked.detail ?? '', fs.existsSync(`${bin}/npx.txt`) ? fs.readFileSync(`${bin}/npx.txt`, 'utf-8').trim() : ''];
  };
  const viaNpx = '--yes pnpm@9.15.4 --dir . install --frozen-lockfile --prefer-offline --config.strict-dep-builds=false';
  script('pnpm', `echo "Error: Cannot find module '/x/corepack/v1/pnpm/12.16.1/bin/pnpm.cjs'" >&2; exit 1`);
  assert.deepEqual(await check(), ['sirve', '', viaNpx]);
  script('pnpm', 'echo " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile"; echo "Error: ERR_PNPM_OUTDATED_LOCKFILE" >&2; exit 1');
  assert.deepEqual(await check(), ['install', 'pnpm: ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile', ''], 'un fallo del repo no es del pnpm');
  script('pnpm', 'echo "Error: Cannot find module /x/corepack/pnpm.cjs" >&2; exit 1');
  const dir = repoWith(files);
  const lab = new ProofLab(dir, { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` }, never);
  fs.rmSync(`${bin}/npx.txt`, { force: true });
  try {
    const tree = await lab.tree('t', git(dir, 'rev-parse', 'HEAD'));
    const recipe = (await detectProof(dir, env))!.recipes[0]!;
    await assert.rejects(lab.prepare(tree, recipe, '', (command) => !command.startsWith('npx')), /corepack/);
    assert.equal(fs.existsSync(`${bin}/npx.txt`), false, 'lo que se le niega al agente tampoco corre por aquí');
  } finally {
    await lab.close();
  }
  fs.rmSync(path.join(bin, 'pnpm'));
  for (const tool of ['node', 'git', 'npm', 'sh', 'env', 'cat']) if (!fs.existsSync(path.join(bin, tool))) fs.symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).trim(), path.join(bin, tool));
  assert.deepEqual(await check(bin), ['sirve', '', viaNpx]);
});

test('el motivo de un junit es el que más se repite, sin rutas ni secretos', () => {
  const failure = (message: string): string => `<testcase name="a"><failure message="${message}"/></testcase>`;
  assert.equal(junitReason(`<testsuites>${failure('una vez')}${failure('Error: connect ECONNREFUSED &quot;db&quot;&#10;at x')}${failure('Error: connect ECONNREFUSED &quot;db&quot;&#10;at y')}</testsuites>`), 'Error: connect ECONNREFUSED "db"');
  assert.equal(junitReason('<testcase name="a"><error type="x"><![CDATA[Tests\\A\nPDOException: could not find driver\n]]></error></testcase>'), 'PDOException: could not find driver');
  assert.equal(junitReason('<testcase name="a"/>'), '');
  assert.ok(!junitReason(failure('token ghp_abcdefghijklmnopqrstuvwxyz0123456789')).includes('ghp_abc'));
  const startedAt = Date.now();
  junitReason('<failure message="'.repeat(200_000));
  junitReason(`${'<failure '.repeat(200_000)}>`);
  assert.ok(Date.now() - startedAt < 2_000);
});

test('el anuncio dice el estado de cada repo, sin rutas ni comandos', async () => {
  const dir = repoWith(NODE_REPO);
  const id = (await detectProof(dir, env))!.id;
  const checked = { at: 'x', tools: ['node --test'], tests: 3, failed: 1, seconds: 2 };
  const repos: Record<string, RepoConfig> = {
    'x/off': { path: dir },
    'x/new': { path: dir, prove: { on: true } },
    'x/again': { path: dir, prove: { on: true, checked } },
    'x/ready': { path: dir, prove: { on: true, checked } },
    'x/bad': { path: dir, prove: { on: true, checked: { ...checked, failure: 'install', detail: `falló en ${os.homedir()}/x` } } },
    'x/file': { path: repoWith({ '.prove-fix.json': '{}' }) },
    'x/own': { path: dir, prove: { on: false, config: { format: 'tap', cwd: '.', prepare: [], test: ['a', '{file}'], suite: ['secreto'] } } },
    'x/gone': { path: path.join(root, 'no-existe') },
  };
  const out = await repoProofs(repos, (repo) => repo === 'x/again', env);
  const tools = ['node --test'];
  assert.deepEqual(out.slice(0, 6), [
    { repo: 'x/off', id, tools, state: 'off' },
    { repo: 'x/new', id, tools, state: 'checking' },
    { repo: 'x/again', id, tools, state: 'checking' },
    { repo: 'x/ready', id, tools, state: 'ready', tests: 3, failed: 1, seconds: 2 },
    { repo: 'x/bad', id, tools, state: 'failed', failure: 'install', detail: 'falló en ~/x' },
    { repo: 'x/file', state: 'file', id: null, tools: [] },
  ]);
  assert.deepEqual([out[6]!.state, out[6]!.tools, typeof out[6]!.id], ['off', [], 'string']);
  assert.deepEqual(out[7], { repo: 'x/gone', id: null, tools: [], state: 'off' });
  assert.ok(!/secreto|\/tmp/.test(JSON.stringify(out)));
});

test('el clic de duckhunt: solo enciende lo que la máquina reconoce ahora', async () => {
  const dir = repoWith(NODE_REPO);
  const { id } = (await detectProof(dir, env))!;
  const repos: Record<string, RepoConfig> = { 'x/a': { path: dir, prove: { on: true, checked: { at: 'x', tools: [], tests: 0, failed: 0, seconds: 0, failure: 'slow' } } } };
  const [on, off] = parseRepoCommands({ commands: [{ id: 1, action: 'prove_on', repo: 'x/a', candidateId: id }, { id: 2, action: 'prove_off', repo: 'x/a' }] }) as [RepoCommand, RepoCommand];
  const apply = (cmd: RepoCommand, map = repos) => applyRepoCommand(map, cmd, new Map(), env);
  assert.deepEqual((await apply(on)).repos['x/a'], { path: dir, prove: { on: true } }, 'se vuelve a probar');
  assert.deepEqual((await apply(off)).repos['x/a'], { path: dir });
  const refused = await apply({ ...on, candidateId: 'rm -rf /' });
  assert.deepEqual([refused.repos, refused.result.ok], [repos, false]);
  assert.equal((await apply({ ...on, repo: 'x/b' })).result.ok, false);
  const config = { format: 'tap' as const, cwd: '.', prepare: [], test: ['a', '{file}'], suite: ['a'] };
  assert.deepEqual((await apply(off, { 'x/a': { path: dir, prove: { on: true, config } } })).repos['x/a']!.prove, { on: false, config }, 'los comandos de la persona se guardan');
  commit(dir, { '.prove-fix.json': '{}' });
  assert.match((await apply(on)).result.error!, /sus propios comandos/);
});

test('el junit se queda en sus casos: ni mensajes, ni salida, ni regex sobre un xml roto', () => {
  const xml = `<?xml version="1.0"?><!-- <testcase name="no"/> --><testsuites><testsuite name="s" errors="1"><testcase classname='A > b' name="uno &lt;x&gt;" time="1"/><testcase name="dos" file="/home/x"><failure message="clave > 1"><![CDATA[</testcase><testcase name="falso"/>]]></failure><system-out>secreto</system-out></testcase><testcase name="tres"><skipped/></testcase></testsuite></testsuites>`;
  const bare = bareJunit(xml);
  assert.equal(bare, `<testsuites><testcase classname='A > b' name="uno &lt;x&gt;"/>\n<testcase name="dos"><failure/></testcase>\n<testcase name="tres"><skipped/></testcase>\n</testsuites>`);
  assert.deepEqual(countReport('junit', bare), { tests: 2, failed: 1, failing: ['dos'] });
  const startedAt = Date.now();
  bareJunit('<testcase name="'.repeat(200_000));
  bareJunit('<![CDATA['.repeat(200_000));
  assert.ok(Date.now() - startedAt < 2_000);
  assert.deepEqual(countReport('tap', '    ok 1 - a\n    not ok 2 - b\nnot ok 1 - grupo\nok 2 - c # SKIP\n'), { tests: 2, failed: 1, failing: ['b'] });
  assert.equal(errorLine('hola\nError: no va\nfin'), 'Error: no va');
  assert.equal(errorLine('uno\ndos\n'), 'dos');
});

test('la cola prueba un repo tras otro trabajo y al apagarlo lo corta; una zona de otro proceso vivo no se toca', async () => {
  const prover = new FixProver();
  const order: string[] = [];
  const mine = path.join(proofsRoot(), `${process.pid}-viva`);
  const dead = path.join(proofsRoot(), '999999999-muerta');
  [mine, dead].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  prover.enqueue('a', env, async () => void order.push('a'), assert.fail);
  prover.enqueue('b', env, async () => void order.push('b'), assert.fail);
  prover.enqueue('c', env, async () => void order.push('c'), assert.fail);
  assert.ok(prover.has('b'));
  prover.drop('b');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([order, prover.busy], [['a', 'c'], false]);
  await sweepProofs(env);
  assert.deepEqual([fs.existsSync(mine), fs.existsSync(dead)], [true, false]);
});
