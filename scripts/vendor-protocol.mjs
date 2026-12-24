// vendoriza el cable del runner (t#495, M3) de dos fuentes desde P1: los módulos de @platform/runner-protocol (un
// checkout de platform) y los fixtures que genera duckhunt (@duckhunt/runner-protocol, ya solo su shim), sin depender
// de npm (el tarball sigue con `dependencies: {}`). antes de copiar verifica los fixtures como su propio test: cada
// uno con el sha256 de su manifiesto (ni uno más ni uno menos), la versión del manifiesto igual a la del package y el
// conjunto entero igual al que versions.json fijó para esa versión. cada fuente tiene que estar sin cambios y, tras un
// git fetch, con su commit en su origin/main: lo copiado se señala por dos commits publicados. --allow-unpushed salta
// el fetch y deja solo un aviso si un commit no está en origin/main (ensayos en local, nunca para publicar).
// copia:
// - los módulos del barrel a src/vendor/runner-protocol/ (fixtures.ts no: es tooling de los tests de duckhunt).
// - los fixtures, el manifiesto y versions.json a test/fixtures/ (los que leen los tests de siempre).
// - src/vendor/runner-protocol/vendor.json: versión y hash del conjunto de fixtures, versión de los módulos, el commit
//   de cada fuente y el sha256 de cada módulo copiado (test/runner-protocol.test.ts lo comprueba: un retoque a mano se
//   nota).
// uso: npm run vendor:protocol [-- --allow-unpushed]. RUNNER_PROTOCOL_DIR=<platform>/packages/runner-protocol (por
// defecto el de ../platform) y RUNNER_FIXTURES_DIR=<duckhunt>/packages/runner-protocol (por defecto el de ../duckhunt).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_DIR = path.join('packages', 'runner-protocol');
const MODULES_SOURCE = path.resolve(process.env.RUNNER_PROTOCOL_DIR ?? path.join(ROOT, '..', 'platform', PACKAGE_DIR));
const FIXTURES_SOURCE = path.resolve(process.env.RUNNER_FIXTURES_DIR ?? path.join(ROOT, '..', 'duckhunt', PACKAGE_DIR));
const ALLOW_UNPUSHED = process.argv.includes('--allow-unpushed');
const REMOTE = 'origin';
const MAIN_BRANCH = 'main';
const VENDOR_DIR = path.join(ROOT, 'src', 'vendor', 'runner-protocol');
const FIXTURES_DEST = path.join(ROOT, 'test', 'fixtures');
// módulos del barrel (src/index.ts del paquete y lo que reexporta).
const MODULES = ['index.ts', 'agent-credentials.ts', 'approval-match.ts', 'attachments.ts', 'autonomy.ts', 'aws.ts', 'aws-read-operations.ts', 'backends.ts', 'capabilities.ts', 'changes.ts', 'claim.ts', 'effort.ts', 'end-turn.ts', 'errors.ts', 'events.ts', 'failures.ts', 'fix-proof.ts', 'limits.ts', 'live.ts', 'local-trunk.ts', 'read-git.ts', 'resources.ts', 'repo-files.ts', 'rewind.ts', 'slash-commands.ts', 'toolset.ts', 'usage-limits.ts', 'usage.ts', 'v0.ts'];
// lo mismo que cubre el manifiesto del paquete (src/fixtures.ts::FIXTURE_SUBDIRS).
const FIXTURE_SUBDIRS = ['claim-kits', 'claims', 'toolset-v1', 'toolset-v1-aws-default', 'v0', 'claims-browser', 'claims-multi-repo', 'claim-kits-backends'];
const FIXTURE_META = ['manifest.json', 'versions.json'];
const RECORD_FILE = 'vendor.json';
const JSON_INDENT = 2;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
// el mismo cálculo que src/fixtures.ts::contentHash del paquete.
const contentHash = (files) => sha256(JSON.stringify(Object.keys(files).sort().map((file) => [file, files[file]])));
const fail = (msg) => {
  console.error(`vendor:protocol: ${msg}`);
  process.exit(1);
};
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const onMain = (dir, commit) => {
  try {
    git(dir, 'merge-base', '--is-ancestor', commit, `${REMOTE}/${MAIN_BRANCH}`);
    return true;
  } catch {
    return false;
  }
};

// commit de una fuente: el último que tocó su paquete (re-vendorizar el mismo paquete desde un checkout más nuevo no
// cambia nada). sin cambios en el paquete y, salvo --allow-unpushed, en su origin/main tras un fetch.
function sourceCommit(dir, env) {
  let commit;
  try {
    commit = git(dir, 'log', '-1', '--format=%H', '--', '.') || null;
  } catch {
    commit = null;
  }
  if (commit === null) {
    if (!ALLOW_UNPUSHED) fail(`${dir} (${env}) no es un checkout de git: lo vendorizado tiene que poder señalarse por commit`);
    return null;
  }
  if (git(dir, 'status', '--porcelain', '--', '.') !== '') fail(`${dir} (${env}) tiene cambios sin commitear`);
  if (!ALLOW_UNPUSHED) {
    try {
      git(dir, 'fetch', '--quiet', REMOTE, MAIN_BRANCH);
    } catch {
      fail(`${dir} (${env}): git fetch ${REMOTE} ${MAIN_BRANCH} falló`);
    }
  }
  if (!onMain(dir, commit)) {
    const msg = `${dir} (${env}): ${commit.slice(0, 8)} no está en ${REMOTE}/${MAIN_BRANCH}`;
    if (!ALLOW_UNPUSHED) fail(`${msg} (pushéalo, o --allow-unpushed para un ensayo local)`);
    console.warn(`vendor:protocol: aviso: ${msg}`);
  }
  return commit;
}

[
  [MODULES_SOURCE, 'RUNNER_PROTOCOL_DIR'],
  [FIXTURES_SOURCE, 'RUNNER_FIXTURES_DIR'],
].forEach(([dir, env]) => existsSync(path.join(dir, 'package.json')) || fail(`no hay paquete en ${dir} (${env})`));
const modulesVersion = readJson(path.join(MODULES_SOURCE, 'package.json')).version;
const version = readJson(path.join(FIXTURES_SOURCE, 'package.json')).version;
const fixturesDir = path.join(FIXTURES_SOURCE, 'fixtures');
const manifest = readJson(path.join(fixturesDir, 'manifest.json'));
const versions = readJson(path.join(fixturesDir, 'versions.json'));
const onDisk = Object.fromEntries(
  FIXTURE_SUBDIRS.flatMap((dir) =>
    readdirSync(path.join(fixturesDir, dir))
      .sort()
      .map((file) => [`${dir}/${file}`, sha256(readFileSync(path.join(fixturesDir, dir, file)))]),
  ),
);
const mismatched = [...new Set([...Object.keys(onDisk), ...Object.keys(manifest.files)])].filter((f) => onDisk[f] !== manifest.files[f]);
if (mismatched.length > 0) fail(`fixtures que no son los del manifiesto: ${mismatched.join(', ')}`);
if (manifest.version !== version) fail(`el manifiesto es de la ${manifest.version} y el paquete de la ${version}`);
const hash = contentHash(manifest.files);
if (versions[version] !== hash) fail(`los fixtures no son los que salieron con ${version} (versions.json): ${hash}`);

const commits = { modules: sourceCommit(MODULES_SOURCE, 'RUNNER_PROTOCOL_DIR'), fixtures: sourceCommit(FIXTURES_SOURCE, 'RUNNER_FIXTURES_DIR') };

rmSync(VENDOR_DIR, { recursive: true, force: true });
mkdirSync(VENDOR_DIR, { recursive: true });
MODULES.forEach((m) => cpSync(path.join(MODULES_SOURCE, 'src', m), path.join(VENDOR_DIR, m)));
FIXTURE_SUBDIRS.forEach((dir) => {
  rmSync(path.join(FIXTURES_DEST, dir), { recursive: true, force: true });
  cpSync(path.join(fixturesDir, dir), path.join(FIXTURES_DEST, dir), { recursive: true });
});
FIXTURE_META.forEach((f) => cpSync(path.join(fixturesDir, f), path.join(FIXTURES_DEST, f)));
const record = {
  version,
  contentHash: hash,
  modulesVersion,
  commits,
  files: Object.fromEntries(MODULES.map((m) => [m, sha256(readFileSync(path.join(VENDOR_DIR, m)))])),
};
writeFileSync(path.join(VENDOR_DIR, RECORD_FILE), `${JSON.stringify(record, null, JSON_INDENT)}\n`);
const short = (commit) => (commit ? commit.slice(0, 8) : 'sin git');
console.log(`vendor:protocol: módulos ${modulesVersion} (${short(commits.modules)}) + fixtures ${version} (${hash.slice(0, 12)}, ${short(commits.fixtures)}) → src/vendor/runner-protocol + test/fixtures`);
