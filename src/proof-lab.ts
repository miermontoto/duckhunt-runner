// el laboratorio de la prueba de un arreglo (fix-proof.ts) y de la prueba de los tests de un repo (proof-setup.ts): worktrees
// limpios de un commit, sus dependencias y los informes de sus tests. decisiones:
// - los worktrees van en <runnerHome>/proofs, fuera del repo (dentro, node resolvería los node_modules del checkout), con los
//   submódulos del commit. los binarios del propio repo (node_modules/.bin) entran en el PATH, sin shell ni npx.
// - un informe llega por stdout o por el fichero {report}, que está fuera del worktree. del tap solo salen los puntos y del
//   junit los casos sin su cuerpo (el detalle de cada fallo no hace falta y puede traer datos), leídos a mano: la salida la
//   escribe código del agente y una regex sobre ella podría parar el daemon. todo informe sale enmascarado. aparte queda el
//   motivo que más se repite entre los fallos, en una línea: solo lo usa la prueba de los tests de un repo.
// - instalar se arregla solo cuando se sabe cómo: un pnpm que falta o que su corepack no sabe correr se cambia por el mismo
//   pnpm de npx. lo demás falla con la línea que lo explica.
// - cada zona lleva el pid de su proceso: el daemon recoge al arrancar las que dejó uno muerto, nunca la de una cli en marcha.
// non-goals: limpiar lo que un test deje fuera de su worktree, o matar lo que saque de su grupo de procesos (el agente podría lo mismo).

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { proofsRoot } from './paths.js';
import { signalGroup } from './run-lease.js';
import { maskSecrets } from './secret-mask.js';
import { REPO_PROOF_FAILURE, TEST_REPORT_FORMAT, TEST_REPORT_MAX_CHARS, type RepoProofFailure, type TestReportFormat } from './vendor/runner-protocol/index.js';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;
// los hooks del repo no corren en los worktrees de la medida.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
// un `git replace` (refs que el agente puede crear) haría pasar otro commit por el de partida.
const REAL_OBJECTS = { GIT_NO_REPLACE_OBJECTS: '1' };
export const FILE_TOKEN = '{file}';
const DIR_TOKEN = '{dir}';
const REPORT_TOKEN = '{report}';
const RUNNER_TOKEN = '{runner}';
const RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url));
// el checkout del repo, para los comandos de prepare que lo necesiten.
const ROOT_ENV = 'PROVE_ROOT';
// el fichero del informe, para quien no lo toma por argumento (test-reports/jest-junit.cts).
const REPORT_ENV = 'PROVE_REPORT';
const BIN_DIR = path.join('node_modules', '.bin');
// lo que se espera a los pipes de un comando ya terminado: un proceso que dejó su grupo puede retenerlos para siempre.
const PIPE_GRACE_MS = 2_000;
const LINE_MAX_CHARS = 10_000;
const REPORT_FILE_MAX_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_CHARS = 4_000;
const DIR_MODE = 0o700;
const SUBMODULE_PATH_KEY = '^submodule\\..*\\.path$';
// el nombre sale del commit, que puede ser de un agente, y acaba en un `-c clave=valor` de git: sin `=` ni nada que lo parta.
const SUBMODULE_NAME_RE = /^[\w@+-][\w@+./-]*$/;
const REASONS_MAX = 200;
const PNPM = 'pnpm';
const PNPM_BROKEN_RE = /corepack|spawn pnpm ENOENT/i;
const PNPM_PINNED_RE = /^pnpm@(\d+\.\d+\.\d+)/;
// lee los lockfiles 9.0, los de pnpm 9 en adelante.
const PNPM_DEFAULT_VERSION = '10';

export type Argv = readonly string[];

/** los comandos de los tests de un repo. */
export interface ProveConfig {
  format: TestReportFormat;
  // desde la raíz del repo.
  cwd: string;
  prepare: readonly Argv[];
  test: Argv;
  suite: Argv;
}

/** lo que no se puede medir, con su motivo. */
export class NotMeasurable extends Error {
  constructor(
    message: string,
    readonly failure?: RepoProofFailure,
  ) {
    super(message);
  }
}

// los motivos de los fallos de un informe, contados: el que más se repite suele ser la causa de todos.
class Reasons {
  private readonly seen = new Map<string, number>();
  // la línea siguiente trae el motivo de un `error: |-`.
  private pending = false;

  add(text: string): void {
    const reason = errorLine(text);
    if (reason !== '' && (this.seen.has(reason) || this.seen.size < REASONS_MAX)) this.seen.set(reason, (this.seen.get(reason) ?? 0) + 1);
  }

  yaml(line: string): void {
    const text = line.trim();
    const value = this.pending ? text : text.startsWith('error:') ? text.slice('error:'.length).trim() : null;
    this.pending = value === '|-' || value === '>-' || value === '|';
    if (value !== null && !this.pending) this.add(value.replace(/^(['"])(.*)\1$/, '$2'));
  }

  top(): string {
    return maskSecrets([...this.seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '');
  }
}

const TAP_POINT_RE = /^\s*(?:not ok|ok)\b/;
const TAP_YAML_START_RE = /^(\s*)---\s*$/;
const TAP_YAML_END_RE = /^(\s*)\.\.\.\s*$/;

/** lo que se guarda de la salida de un ejecutor de tests, según llega: los puntos de un tap o el junit entero. */
export class ReportReader {
  private readonly kept: string[] = [];
  private chars = 0;
  private rest = '';
  // sangría del detalle yaml en curso.
  private yaml: string | null = null;
  private readonly reasons = new Reasons();

  constructor(private readonly format: TestReportFormat) {}

  /** el informe que un ejecutor dejó en un fichero, y el motivo de sus fallos; vacío si no lo escribió. */
  static fromFile(format: TestReportFormat, file: string): { text: string; reason: string } {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return { text: '', reason: '' };
    if (stat.size > REPORT_FILE_MAX_BYTES) throw new NotMeasurable(`el informe pasa de ${REPORT_FILE_MAX_BYTES} bytes`);
    const reader = new ReportReader(format);
    const text = fs.readFileSync(file, 'utf-8');
    const junit = format === TEST_REPORT_FORMAT.junit;
    reader.push(junit ? bareJunit(text) : text);
    return { text: reader.text(), reason: junit ? junitReason(text) : reader.reason() };
  }

  push(chunk: string): void {
    if (this.format !== TEST_REPORT_FORMAT.tap) return this.keep(chunk);
    const lines = (this.rest + chunk).split('\n');
    // una línea sin fin no crece sin tope: un punto cabe de sobra en LINE_MAX_CHARS.
    this.rest = lines.pop()!.slice(0, LINE_MAX_CHARS);
    lines.forEach((l) => this.line(l));
  }

  text(): string {
    if (this.rest !== '') this.line(this.rest);
    this.rest = '';
    return maskSecrets(this.kept.join(''));
  }

  /** el motivo que más se repite entre los fallos de un tap; vacío si no lo dice. */
  reason(): string {
    return this.reasons.top();
  }

  private line(raw: string): void {
    const line = raw.slice(0, LINE_MAX_CHARS);
    if (this.yaml !== null) {
      this.reasons.yaml(line);
      if (TAP_YAML_END_RE.exec(line)?.[1] === this.yaml) this.yaml = null;
      return;
    }
    const yaml = TAP_YAML_START_RE.exec(line);
    if (yaml) this.yaml = yaml[1]!;
    else if (TAP_POINT_RE.test(line)) this.keep(`${line}\n`);
  }

  private keep(text: string): void {
    this.chars += text.length;
    if (this.chars > TEST_REPORT_MAX_CHARS) throw new NotMeasurable(`el informe pasa de ${TEST_REPORT_MAX_CHARS} caracteres`);
    this.kept.push(text);
  }
}


const CASE_TAG = 'testcase';
const RESULT_TAGS: ReadonlySet<string> = new Set(['failure', 'error', 'skipped']);
const CASE_ATTRS_RE = /\s(?:name|classname|class)=(?:"[^"]*"|'[^']*')/g;
const TAG_NAME_RE = /^\/?([\w:.-]+)/;

// dónde acaba la etiqueta que empieza en `from`: su `>` fuera de comillas; -1 si no se cierra.
function tagEnd(xml: string, from: number): number {
  for (let i = from, quote = ''; i < xml.length; i++) {
    const c = xml[i]!;
    if (quote !== '') quote = c === quote ? '' : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i;
  }
  return -1;
}

/** un junit con solo sus casos: nombre, clase y si falló o se saltó; uno por línea. */
export function bareJunit(xml: string): string {
  const out: string[] = [];
  for (let at = xml.indexOf('<'); at !== -1; at = xml.indexOf('<', at)) {
    const skip = [['<![CDATA[', ']]>'], ['<!--', '-->']].find(([open]) => xml.startsWith(open!, at));
    const end = skip ? xml.indexOf(skip[1]!, at) : tagEnd(xml, at + 1);
    if (end === -1) break;
    const tag = skip ? '' : xml.slice(at + 1, end);
    const name = TAG_NAME_RE.exec(tag)?.[1] ?? '';
    if (name === CASE_TAG && tag.startsWith('/')) out.push(`</${CASE_TAG}>\n`);
    else if (name === CASE_TAG) out.push(`<${CASE_TAG}${(tag.match(CASE_ATTRS_RE) ?? []).join('')}${tag.endsWith('/') ? '/>\n' : '>'}`);
    else if (RESULT_TAGS.has(name) && !tag.startsWith('/')) out.push(`<${name}/>`);
    at = end + (skip ? skip[1]!.length : 1);
  }
  return `<testsuites>${out.join('')}</testsuites>`;
}

const FAILED_TAG_RE = /<(?:failure|error)(?=[\s>])/g;
const MESSAGE_RE = /\smessage=(?:"([^"]*)"|'([^']*)')/;
const FAILURE_BODY_MAX_CHARS = 2_000;
const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', '#10': '\n', '#xA': '\n' };
const decoded = (text: string): string => text.replace(/&(#?\w{1,6});/g, (whole, name: string) => ENTITIES[name] ?? whole);

/** el motivo que más se repite entre los fallos de un junit: su mensaje o, sin él, la línea de error de su cuerpo. */
export function junitReason(xml: string): string {
  const reasons = new Reasons();
  // tras cada etiqueta se sigue por su final: un xml roto no la relee.
  let after = 0;
  for (const { index } of xml.matchAll(FAILED_TAG_RE)) {
    if (index < after) continue;
    const end = tagEnd(xml, index + 1);
    if (end === -1) break;
    after = end;
    const tag = xml.slice(index, end);
    const message = MESSAGE_RE.exec(tag);
    const body = tag.endsWith('/') ? '' : xml.slice(end + 1, end + 1 + FAILURE_BODY_MAX_CHARS).split(/<\/(?:failure|error)>/)[0]!.replace(/^\s*<!\[CDATA\[|\]\]>/g, '');
    reasons.add(decoded(message?.[1] ?? message?.[2] ?? '') || decoded(body));
  }
  return reasons.top();
}

const SKIPPED_POINT_RE = /(?<!\\)#\s*(?:skip|todo)\b/i;

/** cuántos tests corrieron según un informe ya leído, cuántos fallaron y sus nombres. */
export function countReport(format: TestReportFormat, report: string): { tests: number; failed: number; failing: string[] } {
  const lines = report.split('\n');
  const depth = (line: string): number => line.length - line.trimStart().length;
  const ran =
    format === TEST_REPORT_FORMAT.junit
      ? lines.filter((l) => l.includes(`<${CASE_TAG}`) && !l.includes('<skipped'))
      : // un punto tras otros más hondos es su bloque, no un test.
        lines.filter((l, i) => TAP_POINT_RE.test(l) && !SKIPPED_POINT_RE.test(l) && !(i > 0 && depth(lines[i - 1]!) > depth(l)));
  const failing = format === TEST_REPORT_FORMAT.junit ? /<(?:failure|error)\b/ : /^\s*not ok/;
  const bad = ran.filter((l) => failing.test(l)).map((l) => /\sname=["']([^"']*)/.exec(l)?.[1] ?? l.replace(/^\s*not ok\s*\d*\s*-?\s*/, ''));
  return { tests: ran.length, failed: bad.length, failing: bad };
}

const ERROR_LINE_RE = /error|fatal|cannot|not found|denied|\bERR_/i;
// un código con su explicación detrás: dice más que el código suelto.
const CODED_LINE_RE = /\bERR_\w+\W+\w/;

/** la línea de la salida de un comando que mejor dice qué pasó: un código explicado, la primera con pinta de error o la última. */
export function errorLine(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => CODED_LINE_RE.test(l)) ?? lines.find((l) => ERROR_LINE_RE.test(l)) ?? lines.at(-1) ?? '';
}

/** git en un checkout, sin hooks ni objetos reemplazados. */
export const proofGit = async (dir: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> =>
  (await execFileP('git', ['-C', dir, ...NO_HOOKS, ...args], { env: { ...env, ...REAL_OBJECTS }, timeout: GIT_TIMEOUT_MS, encoding: 'utf-8' })).stdout;

// corre un comando en su propio grupo y lo espera; al acabar mata lo que dejara en segundo plano.
function run(argv: Argv, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, onOut: (chunk: string) => void): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stderr = '';
    let failure: Error | null = null;
    const kill = (): void => signalGroup(child, 'SIGKILL');
    const fail = (err: Error): void => {
      failure ??= err;
      kill();
    };
    const onAbort = (): void => fail(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => {
      if (failure !== null) return;
      try {
        onOut(chunk);
      } catch (err) {
        fail(err as Error);
      }
    });
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (err) => {
      failure ??= new NotMeasurable(`no se pudo lanzar ${argv[0]}: ${err.message}`);
    });
    // lo que dejó en segundo plano retiene los pipes: sin él (o cerrándolos), `close` llega.
    let grace: NodeJS.Timeout | undefined;
    child.on('exit', () => {
      kill();
      grace = setTimeout(() => [child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), PIPE_GRACE_MS);
    });
    child.on('close', (code) => {
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
      if (failure !== null) reject(failure);
      else resolve({ code, stderr });
    });
  });
}


const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

async function removeArea(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  // i/o secuencial: los worktrees de una zona son del mismo repo.
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const tree = path.join(dir, name);
    if (!fs.existsSync(path.join(tree, '.git'))) continue;
    await proofGit(tree, ['worktree', 'remove', '--force', '--force', tree], env).catch((err: Error) => console.error(`[runner] worktree de prueba sin recoger: ${err.message}`));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** recoge las zonas que dejó un proceso muerto a media medida. */
export async function sweepProofs(env: NodeJS.ProcessEnv): Promise<void> {
  const dead = (fs.existsSync(proofsRoot()) ? fs.readdirSync(proofsRoot()) : []).filter((name) => !alive(Number(/^(\d+)-/.exec(name)?.[1] ?? NaN)));
  for (const name of dead) await removeArea(path.join(proofsRoot(), name), env);
}

/** los worktrees de una medida (ver cabecera). quien lo abre lo cierra. */
export class ProofLab {
  private readonly area = path.join(proofsRoot(), `${process.pid}-${randomUUID()}`);
  private readonly prepared = new Set<string>();
  // submódulos del commit que esta máquina no tiene: sin ellos, un fallo casi siempre es suyo.
  readonly missing: string[] = [];
  private reports = 0;

  constructor(
    private readonly repo: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly signal: AbortSignal,
  ) {
    fs.mkdirSync(this.area, { recursive: true, mode: DIR_MODE });
  }

  /** un worktree del commit, aún sin dependencias. */
  async tree(name: string, commit: string): Promise<string> {
    const dir = path.join(this.area, name);
    await proofGit(this.repo, ['worktree', 'add', '--quiet', '--detach', dir, commit], this.env);
    if (fs.existsSync(path.join(dir, '.gitmodules'))) await this.submodules(dir);
    return dir;
  }

  // los submódulos del commit de la copia que guarda el checkout, los use ahora o no: sin red ni credenciales, y sin --init, que
  // escribiría en la config del repo.
  private async submodules(dir: string): Promise<void> {
    const common = path.resolve(this.repo, (await proofGit(this.repo, ['rev-parse', '--git-common-dir'], this.env)).trim());
    const declared = await proofGit(dir, ['config', '-f', '.gitmodules', '--name-only', '--get-regexp', SUBMODULE_PATH_KEY], this.env).catch(() => '');
    const modules = path.join(common, 'modules');
    const local = declared.split('\n').filter(Boolean).flatMap((key) => {
      const name = key.slice('submodule.'.length, -'.path'.length);
      const copy = path.join(modules, name);
      if (!SUBMODULE_NAME_RE.test(name)) return [];
      if (copy === modules + path.sep + name && fs.existsSync(copy)) return ['-c', `submodule.${name}.url=${copy}`];
      this.missing.push(name);
      return [];
    });
    if (local.length === 0) return;
    const { code, stderr } = await run(['git', ...NO_HOOKS, ...local, 'submodule', 'update', '--checkout', '--quiet'], dir, { ...this.env, GIT_ALLOW_PROTOCOL: 'file' }, this.signal, () => {});
    if (code !== 0) console.warn(`[runner] submódulos sin poner en la prueba: ${errorLine(maskSecrets(stderr))}`);
  }

  /** instala lo que pide la receta; lanza si no puede. la misma orden no se repite en un worktree. `allowed` = si lo que cambia por su cuenta se puede correr. */
  async prepare(dir: string, config: ProveConfig, file = '', allowed: (command: string) => boolean = () => true): Promise<void> {
    // i/o secuencial: cada paso cuenta con el anterior.
    for (const raw of config.prepare) {
      const argv = fillArgv(raw, config, file);
      const key = JSON.stringify([dir, argv]);
      if (this.prepared.has(key)) continue;
      const first = await this.install(argv, dir);
      const other = first !== null && argv[0] === PNPM && PNPM_BROKEN_RE.test(first) ? npxPnpm(argv, dir) : null;
      const failed = other && allowed(other.join(' ')) ? await this.install(other, dir) : first;
      if (failed !== null) throw new NotMeasurable(`${path.basename(raw[0]!)}: ${errorLine(maskSecrets(failed))}`, REPO_PROOF_FAILURE.install);
      this.prepared.add(key);
    }
  }

  // corre un paso de instalar; lo que dijo si falló (pnpm explica sus errores por stdout), o null.
  private async install(argv: Argv, dir: string): Promise<string | null> {
    let out = '';
    try {
      const { code, stderr } = await run(this.expand(argv), dir, this.envOf(dir, '.'), this.signal, (chunk) => void (out = (out + chunk).slice(-STDERR_TAIL_CHARS)));
      return code === 0 ? null : `${out}\n${stderr}`;
    } catch (err) {
      if (!(err instanceof NotMeasurable)) throw err;
      return err.message;
    }
  }

  /** corre `argv` donde dice la receta y devuelve su informe y la línea que mejor cuenta sus fallos. */
  async report(dir: string, config: ProveConfig, argv: Argv, file = ''): Promise<{ text: string; error: string }> {
    const out = path.join(this.area, `report-${(this.reports += 1)}`);
    const toFile = argv.some((a) => a.includes(REPORT_TOKEN)) || argv.some((a) => a.includes(RUNNER_TOKEN) && config.format === TEST_REPORT_FORMAT.junit);
    const reader = new ReportReader(config.format);
    const env = { ...this.envOf(dir, config.cwd), [REPORT_ENV]: out };
    const { stderr } = await run(this.expand(fillArgv(argv, config, file), out), path.join(dir, config.cwd), env, this.signal, toFile ? () => {} : (chunk) => reader.push(chunk));
    const { text, reason } = toFile ? ReportReader.fromFile(config.format, out) : { text: reader.text(), reason: reader.reason() };
    return { text, error: reason || errorLine(maskSecrets(stderr)) };
  }

  async close(): Promise<void> {
    await removeArea(this.area, this.env);
  }

  private expand(argv: Argv, report = ''): string[] {
    return argv.map((a) => a.replaceAll(REPORT_TOKEN, report).replaceAll(RUNNER_TOKEN, RUNNER_DIR));
  }

  private envOf(dir: string, cwd: string): NodeJS.ProcessEnv {
    const bins = [...new Set([path.join(dir, cwd, BIN_DIR), path.join(dir, BIN_DIR)])];
    return { ...this.env, [ROOT_ENV]: this.repo, PATH: [...bins, this.env.PATH ?? ''].join(path.delimiter) };
  }
}

// la misma orden con el pnpm que fija el repo, bajado por npx.
function npxPnpm([, ...args]: Argv, dir: string): string[] {
  const manifest = path.join(dir, args[args.indexOf('--dir') + 1] ?? '.', 'package.json');
  const pinned = fs.existsSync(manifest) ? PNPM_PINNED_RE.exec(/"packageManager"\s*:\s*"([^"]*)"/.exec(fs.readFileSync(manifest, 'utf-8'))?.[1] ?? '')?.[1] : undefined;
  return ['npx', '--yes', `${PNPM}@${pinned ?? PNPM_DEFAULT_VERSION}`, ...args];
}

/** una orden de la receta con el fichero del test puesto; {report} y {runner} se quedan: son rutas de la máquina. */
export function fillArgv(argv: Argv, config: ProveConfig, file: string): string[] {
  const relative = path.posix.relative(config.cwd, file);
  return argv.map((a) => a.replaceAll(FILE_TOKEN, relative).replaceAll(DIR_TOKEN, path.posix.dirname(relative)));
}
