// cómo corre sus tests un repo, reconocido por sus manifiestos (t#972): la receta que mide sus arreglos (fix-proof.ts) sin que
// nadie escriba un PROVE_CONFIG_FILE. decisiones:
// - las órdenes salen de plantillas de aquí, nunca del repo: de él solo entra la ruta de un fichero de config del ejecutor.
// - una receta por carpeta con manifiesto (un monorepo tiene varias) y al medir manda la más cercana al test.
// - las dependencias se instalan con el lockfile congelado más cercano; un proyecto sin una forma clara de instalarlas no se
//   reconoce: vale más pedirle los comandos a la persona (`prove on --config`) que adivinar.
// - {report} es un fichero fuera del worktree: lo que un test imprima no se mezcla con el informe.
// non-goals: servicios que la suite necesite (bases de datos, un .env): encenderlo la corre una vez y lo dice.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProveConfig } from './proof-lab.js';
import { gitMaybe } from './resources/repo/worktree.js';
import { TEST_REPORT_FORMAT } from './vendor/runner-protocol/index.js';

/** la receta de una carpeta del repo: sus comandos (`cwd` = la carpeta) y el nombre del ejecutor. */
export interface ProofRecipe extends ProveConfig {
  tool: string;
}

export interface DetectedProof {
  // opaco y estable mientras no cambie lo reconocido: es lo que viaja a duckhunt.
  id: string;
  recipes: ProofRecipe[];
}

const MANIFEST = { node: 'package.json', php: 'composer.json', go: 'go.mod', pyproject: 'pyproject.toml' } as const;
const NODE_LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'npm-shrinkwrap.json'] as const;
const REQUIREMENTS_RE = /^(?:(?:dev|test)[-_.])?requirements(?:[-_.](?:dev|test|tests))?\.txt$/;
const LOOKED_FOR = [...Object.values(MANIFEST), ...NODE_LOCKS, 'uv.lock', 'poetry.lock', 'pytest.ini', '.yarnrc.yml', 'phpunit.xml', 'phpunit.xml.dist', '*requirements*.txt'];
// carpetas que llevan manifiestos de mentira o ajenos.
const SKIPPED_DIRS: ReadonlySet<string> = new Set(['node_modules', 'vendor', 'test', 'tests', '__tests__', 'fixtures', 'example', 'examples', 'templates', 'template']);
const MAX_DEPTH = 3;
const MAX_RECIPES = 12;
const ID_CHARS = 16;
const MANIFEST_MAX_BYTES = 512 * 1024;
const REPORTS_DIR = '{runner}/test-reports';
const CONFIG_FLAG_RE = /(?:^|\s)(?:--config|-c)[= ]([\w][\w./-]*)/;
const NODE_REPORTER_FLAG = '--test-reporter';
const NODE_LOADER_RE = /\s--(?:experimental-[\w-]+|(?:import|require|loader)[= ][\w@./-]+)/g;
const BUILD_STEP_RE = /\btsc\b|\bbuild\b|\bdist/;
const { junit, tap } = TEST_REPORT_FORMAT;

const dirOf = (file: string): string => path.posix.dirname(file);
const at = (dir: string, name: string): string => (dir === '.' ? name : `${dir}/${name}`);
const ancestors = (dir: string): string[] => (dir === '.' ? ['.'] : [dir, ...ancestors(dirOf(dir))]);

// lo que se sabe del repo: los ficheros que interesan y su texto.
class Tree {
  constructor(
    private readonly root: string,
    private readonly files: ReadonlySet<string>,
  ) {}

  has(dir: string, name: string): boolean {
    return this.files.has(at(dir, name));
  }

  text(dir: string, name: string): string {
    if (!this.has(dir, name)) return '';
    const file = path.join(this.root, at(dir, name));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size <= MANIFEST_MAX_BYTES ? fs.readFileSync(file, 'utf-8') : '';
  }

  json(dir: string, name: string): Record<string, unknown> {
    try {
      const value: unknown = JSON.parse(this.text(dir, name));
      return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
    } catch {
      // un manifiesto a medio escribir: como si no dijera nada.
      return {};
    }
  }

  dirs(): string[] {
    return [...new Set([...this.files].map(dirOf))].sort();
  }

  names(dir: string): string[] {
    return [...this.files].filter((f) => dirOf(f) === dir).map((f) => path.posix.basename(f));
  }
}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

function nodeInstall(tree: Tree, dir: string): string[] | null {
  const root = ancestors(dir).find((d) => NODE_LOCKS.some((lock) => tree.has(d, lock)));
  if (root === undefined) return null;
  // desde pnpm 11 un paquete con scripts de build sin aprobar es un error aunque quede instalado: aquí, el aviso de siempre.
  if (tree.has(root, 'pnpm-lock.yaml')) return ['pnpm', '--dir', root, 'install', '--frozen-lockfile', '--prefer-offline', '--config.strict-dep-builds=false'];
  if (tree.has(root, 'yarn.lock')) return ['yarn', '--cwd', root, 'install', tree.has(root, '.yarnrc.yml') ? '--immutable' : '--frozen-lockfile'];
  if (tree.has(root, 'bun.lock') || tree.has(root, 'bun.lockb')) return ['bun', 'install', '--frozen-lockfile', `--cwd=${root}`];
  return ['npm', 'ci', '--prefix', root, '--prefer-offline', '--no-audit', '--no-fund'];
}

function nodeRecipe(tree: Tree, dir: string): ProofRecipe | null {
  if (!tree.has(dir, MANIFEST.node)) return null;
  const pkg = tree.json(dir, MANIFEST.node);
  const deps = { ...record(pkg.dependencies), ...record(pkg.devDependencies) };
  const script = String(record(pkg.scripts).test ?? '');
  const install = nodeInstall(tree, dir);
  if (install === null && Object.keys(deps).length > 0) return null;
  const base = { cwd: dir, prepare: install === null ? [] : [install] };
  const config = CONFIG_FLAG_RE.exec(script)?.[1];
  const withConfig = config === undefined ? [] : ['--config', config];
  const uses = (tool: string): boolean => new RegExp(`(?:^|[\\s/])${tool}(?:\\s|$)`).test(script);
  const picked = ['vitest', 'jest', 'mocha'].find(uses) ?? (/\s--test(?:\s|$)/.test(script) ? 'node' : ['vitest', 'jest', 'mocha'].find((tool) => tool in deps));
  if (picked === 'vitest') {
    const run = ['vitest', 'run', ...withConfig, '--reporter=junit', '--outputFile={report}'];
    return { ...base, tool: 'vitest', format: junit, test: [...run, '{file}'], suite: run };
  }
  if (picked === 'jest') {
    const run = ['jest', ...withConfig, '--ci', `--reporters=${REPORTS_DIR}/jest-junit.cjs`];
    return { ...base, tool: 'jest', format: junit, test: [...run, '--runTestsByPath', '{file}'], suite: run };
  }
  if (picked === 'mocha') {
    const run = ['mocha', ...withConfig, '--reporter=xunit', '--reporter-option=output={report}'];
    return { ...base, tool: 'mocha', format: junit, test: [...run, '{file}'], suite: run };
  }
  // un informe propio en otro formato choca con el que se pide.
  if (picked !== 'node' || (script.includes(NODE_REPORTER_FLAG) && !script.includes(`${NODE_REPORTER_FLAG}=tap`))) return null;
  // la suite es el `test` del propio repo, con sus globs y sus loaders: el informe se pide por NODE_OPTIONS.
  const reported = script.includes(NODE_REPORTER_FLAG) ? [] : ['env', `NODE_OPTIONS=${NODE_REPORTER_FLAG}=tap`];
  const suite = [...reported, 'npm', 'run', '--silent', 'test'];
  // con un paso de build el fichero del test no es el que corre: se corre la suite y manda el nombre del test.
  const flags = script.match(NODE_LOADER_RE) ?? [];
  const test = BUILD_STEP_RE.test(script) ? suite : [...reported, /^tsx\s|\stsx\s+(?:watch\s+)?--test/.test(script) && !script.includes('--import') ? 'tsx' : 'node', ...flags.flatMap((flag) => flag.trim().split(/[ ]+/)), '--test', '{file}'];
  return { ...base, tool: 'node --test', format: tap, test, suite };
}

function phpRecipe(tree: Tree, dir: string): ProofRecipe | null {
  if (!tree.has(dir, MANIFEST.php)) return null;
  const pkg = tree.json(dir, MANIFEST.php);
  const deps = { ...record(pkg.require), ...record(pkg['require-dev']) };
  const tool = 'pestphp/pest' in deps ? 'pest' : 'phpunit/phpunit' in deps ? 'phpunit' : null;
  if (tool === null || !['phpunit.xml', 'phpunit.xml.dist'].some((f) => tree.has(dir, f))) return null;
  const run = [`vendor/bin/${tool}`, '--log-junit', '{report}'];
  const prepare = [['composer', 'install', `--working-dir=${dir}`, '--no-interaction', '--no-progress', '--prefer-dist']];
  return { cwd: dir, prepare, tool, format: junit, test: [...run, '{file}'], suite: run };
}

function pythonRecipe(tree: Tree, dir: string): ProofRecipe | null {
  const pyproject = tree.text(dir, MANIFEST.pyproject);
  const requirements = tree.names(dir).filter((name) => REQUIREMENTS_RE.test(name)).sort();
  const says = [pyproject, ...requirements.map((name) => tree.text(dir, name))].some((text) => text.includes('pytest'));
  if (!says && !tree.has(dir, 'pytest.ini')) return null;
  const recipe = (prepare: string[][], python: string[]): ProofRecipe => {
    const run = [...python, 'pytest', '-q', '--junitxml={report}'];
    return { cwd: dir, prepare, tool: 'pytest', format: junit, test: [...run, '{file}'], suite: run };
  };
  if (tree.has(dir, 'uv.lock')) return recipe([['uv', '--directory', dir, 'sync', '--frozen', '--all-extras']], ['uv', 'run', '--no-sync']);
  if (tree.has(dir, 'poetry.lock')) return recipe([['poetry', '--directory', dir, 'install', '--no-interaction']], ['poetry', 'run']);
  if (requirements.length === 0) return null;
  const pip = [`${at(dir, '.venv')}/bin/pip`, 'install', '--quiet', '--disable-pip-version-check', ...requirements.flatMap((name) => ['-r', at(dir, name)])];
  return recipe([['python3', '-m', 'venv', at(dir, '.venv')], pip], ['.venv/bin/python', '-m']);
}

function goRecipe(tree: Tree, dir: string): ProofRecipe | null {
  if (!tree.has(dir, MANIFEST.go)) return null;
  const run = ['node', `${REPORTS_DIR}/go-tap.js`];
  return { cwd: dir, prepare: [], tool: 'go test', format: tap, test: [...run, './{dir}'], suite: [...run, './...'] };
}

const RECIPES = [nodeRecipe, phpRecipe, pythonRecipe, goRecipe] as const;

/** el id de unas recetas. */
export const proofId = (recipes: readonly ProveConfig[]): string => createHash('sha256').update(JSON.stringify(recipes)).digest('hex').slice(0, ID_CHARS);

/** cómo corre sus tests el checkout `root` (lo que git sigue en él); null = no se reconoce. */
export async function detectProof(root: string, env: NodeJS.ProcessEnv): Promise<DetectedProof | null> {
  const listed = await gitMaybe(root, ['ls-files', '--', ...LOOKED_FOR.map((name) => `:(glob)**/${name}`)], env);
  const files = (listed ?? '')
    .split('\n')
    .filter((f) => f !== '' && f.split('/').length <= MAX_DEPTH + 1 && !dirOf(f).split('/').some((part) => SKIPPED_DIRS.has(part) || (part.startsWith('.') && part !== '.')));
  const tree = new Tree(root, new Set(files));
  const recipes = tree.dirs().flatMap((dir) => RECIPES.flatMap((recognise) => recognise(tree, dir) ?? [])).slice(0, MAX_RECIPES);
  return recipes.length === 0 ? null : { id: proofId(recipes), recipes };
}

/** la receta de un fichero de test: la de la carpeta más cercana; dos en la misma carpeta (php y node), la que lo sabe leer. */
export function recipeFor(recipes: readonly ProofRecipe[], file: string): ProofRecipe | null {
  const holds = (r: ProofRecipe): boolean => r.cwd === '.' || file.startsWith(`${r.cwd}/`);
  const reads = (r: ProofRecipe): boolean => (EXTENSIONS[r.tool] ?? /./).test(file);
  return recipes.filter((r) => holds(r) && reads(r)).sort((a, b) => depth(b.cwd) - depth(a.cwd))[0] ?? null;
}
const depth = (dir: string): number => (dir === '.' ? 0 : dir.split('/').length);
const JS_RE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS: Readonly<Record<string, RegExp>> = { vitest: JS_RE, jest: JS_RE, mocha: JS_RE, 'node --test': JS_RE, phpunit: /\.php$/, pest: /\.php$/, pytest: /\.py$/, 'go test': /\.go$/ };
