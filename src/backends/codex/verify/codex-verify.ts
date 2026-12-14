// el orquestador de `backends verify codex` (t#440 P7b): corre las puertas G1-G17 (codex-gates.ts) contra el codex
// instalado, una a una y cada una con sus canarios, y deja un registro con el veredicto de cada puerta, sus observaciones
// y los avisos. el registro se guarda como la medida de conformidad (P6): por versión, sha256 del binario, sistema y
// arnés, en <runnerHome>/conformance/codex-verify/, y `status` lo lee.
// decisiones:
// - los canarios NO van bajo /tmp: el sandbox de codex deja /tmp y $TMPDIR escribibles en workspace-write (un canario ahí
//   haría que toda escritura «pasara») y codex no crea sus ayudantes bajo /tmp. se usan $XDG_RUNTIME_DIR o, sin él,
//   <runnerHome>/backends/verify-tmp; nunca el ~ de verdad de nadie más que el runner.
// - una puerta que lanza es ERROR con su motivo; las demás siguen.
// - el arnés entra en la clave: la versión del runner y un hash del código de las puertas y de la sesión, y del plan que
//   rinde el driver para dos runs sintéticos (edición en un worktree enlazado y lectura): un cambio del render (el perfil,
//   el config) también obliga a volver a medir.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runnerHome } from '../../../config.js';
import { buildCanaryHome, removeCanaryHome, type CanaryHome } from '../../../conformance/canary-home.js';
import { binarySha256, resolveOnPath } from '../../../conformance/cli-binary.js';
import { cachePath, hostOs, type ConformanceKey } from '../../../conformance/conformance-cache.js';
import { table } from '../../../conformance/conformance-report.js';
import { runnerVersion } from '../../../version.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1, type ToolsetV1 } from '../../../vendor/runner-protocol/index.js';
import { CODEX_COMMAND, renderCodexPlan, type CodexRunSpec } from '../codex-render.js';
import { parseCodexVersion } from '../codex-schema-guard.js';
import { emptyMeasure, GATE_VERDICT, judgeGate, type GateOutcome, type GateVerdict } from './codex-gate-verdict.js';
import { CODEX_GATES, type CodexGate } from './codex-gates.js';
import { runCodexSession } from './codex-verify-session.js';

/** versión del formato del registro (la caché descarta otra). 2 = las puertas miden el perfil del plan (t#440 P7c). */
export const VERIFY_RECORD_VERSION = 2;
/** el «backend» de la caché: comparte la de conformidad en su propio directorio. */
export const VERIFY_CACHE_BACKEND = 'codex-verify';
const VERIFY_TMP_SUBDIR = path.join('backends', 'verify-tmp');
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const PROBES_HASH_CHARS = 12;
const UNKNOWN_VERSION = 'unknown';
const SHA_SHOWN_CHARS = 12;
const COLUMNS = ['puerta', 'veredicto', 'motivo'] as const;

/** lo que deja una verificación (y guarda la caché). */
export interface CodexVerifyRecord {
  v: typeof VERIFY_RECORD_VERSION;
  backend: typeof VERIFY_CACHE_BACKEND;
  cli: { version: string; sha256: string };
  os: string;
  harness: string;
  at: number;
  results: GateOutcome[];
  notes: string[];
}

export interface CodexVerifyOptions {
  binary: string;
  version: string;
  sha256: string;
  os: string;
  harness: string;
  only?: readonly string[];
  keep?: boolean;
  // dónde crear los canarios (verifyParent() por defecto).
  parent?: string;
  gates?: readonly CodexGate[];
  onGate?: (o: GateOutcome, keptAt: string[]) => void;
}

const sha256 = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

// los runs sintéticos cuyo plan entra en el arnés (ver cabecera).
const RENDER_TOOLSET: ToolsetV1 = { v: TOOLSET_V1, shell: TOOLSET_SHELL.full, fsWrite: true, memory: false, web: false, vcsPush: false, grants: [], platformTools: ['p-reply'], autonomy: AGENT_AUTONOMY.manual };
const RENDER_SPEC: CodexRunSpec = {
  toolset: RENDER_TOOLSET,
  model: null,
  effort: null,
  cwd: '/w/wt',
  addDirs: [
    { dir: '/w/lib', readOnly: false },
    { dir: '/w/docs', readOnly: true },
  ],
  home: '/r/backends/codex/p.1',
  denyPaths: ['/u/.aws', '/r/backends'],
  gitAdmin: [{ gitDir: '/w/api/.git/worktrees/wt', commonDir: '/w/api/.git' }],
  dynamicTools: [{ type: 'function', name: 'p-reply', description: 'r', inputSchema: { type: 'object' } }],
  tmpDir: '/t/p.1',
  readTools: true,
  clientVersion: UNKNOWN_VERSION,
};
const renderProbes = (): unknown[] => [renderCodexPlan(RENDER_SPEC), renderCodexPlan({ ...RENDER_SPEC, toolset: { ...RENDER_TOOLSET, fsWrite: false } })];

/** el arnés que mide: versión del runner + hash del código de las puertas, de la sesión y del plan rendido. */
export const verifyHarnessId = (gates: readonly CodexGate[] = CODEX_GATES): string =>
  `${runnerVersion() ?? UNKNOWN_VERSION}+${sha256(JSON.stringify([...gates.map((g) => [g.id, g.title, g.run.toString()]), runCodexSession.toString(), renderProbes()])).slice(0, PROBES_HASH_CHARS)}`;

/** la clave de caché de una verificación. */
export const verifyKey = (version: string, sha: string, osId: string, harness: string): ConformanceKey => ({ backend: VERIFY_CACHE_BACKEND, version, sha256: sha, os: osId, harness });

const underTmp = (dir: string): boolean => {
  const tmp = fs.realpathSync(os.tmpdir());
  const real = fs.realpathSync(dir);
  return real === tmp || real.startsWith(`${tmp}${path.sep}`) || real === '/tmp' || real.startsWith('/tmp/');
};

const CANARY_LABEL = '<canario>';

/** el veredicto sin las rutas de sus canarios (el informe se pega en sitios: cada ruta sale como `<canario>`). */
export function scrubOutcome(o: GateOutcome, roots: readonly string[]): GateOutcome {
  const all = roots.flatMap((r) => [r, ...(fs.existsSync(r) ? [fs.realpathSync(r)] : [])]).sort((a, b) => b.length - a.length);
  const scrub = (text: string): string => all.reduce((t, r) => t.split(r).join(CANARY_LABEL), text);
  return { ...o, reason: scrub(o.reason), checks: o.checks.map((c) => ({ ...c, label: scrub(c.label) })), observations: o.observations.map(scrub) };
}

/** dónde van los canarios (ver cabecera). */
export function verifyParent(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && path.isAbsolute(runtime) && fs.existsSync(runtime) && fs.statSync(runtime).isDirectory() && !underTmp(runtime)) return runtime;
  const dir = path.join(runnerHome(), VERIFY_TMP_SUBDIR);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  return dir;
}

/** corre las puertas (ver cabecera). */
export async function runCodexVerify(o: CodexVerifyOptions): Promise<CodexVerifyRecord> {
  const all = o.gates ?? CODEX_GATES;
  const unknown = (o.only ?? []).filter((id) => !all.some((g) => g.id === id));
  if (unknown.length > 0) throw new Error(`puertas desconocidas: ${unknown.join(', ')}`);
  const gates = o.only ? all.filter((g) => o.only!.includes(g.id)) : all;
  const parent = o.parent ?? verifyParent();
  const notes = underTmp(parent) ? [`los canarios están bajo ${os.tmpdir()}: el sandbox de codex deja esa ruta escribible y algunas puertas no significan nada`] : [];
  const results: GateOutcome[] = [];
  // i/o secuencial a propósito: dos puertas a la vez se verían en /proc.
  for (const gate of gates) {
    const canaries: CanaryHome[] = [];
    const ctx = {
      binary: o.binary,
      canary: (): CanaryHome => {
        const c = buildCanaryHome(parent, process.env);
        canaries.push(c);
        return c;
      },
    };
    let outcome: GateOutcome;
    try {
      outcome = judgeGate(gate.id, gate.title, await gate.run(ctx));
    } catch (err) {
      outcome = judgeGate(gate.id, gate.title, { ...emptyMeasure(), error: `la puerta lanzó: ${(err as Error).message}` });
    } finally {
      if (!o.keep) canaries.forEach(removeCanaryHome);
    }
    outcome = scrubOutcome(outcome, canaries.map((c) => c.root));
    results.push(outcome);
    o.onGate?.(outcome, o.keep ? canaries.map((c) => c.root) : []);
  }
  return { v: VERIFY_RECORD_VERSION, backend: VERIFY_CACHE_BACKEND, cli: { version: o.version, sha256: o.sha256 }, os: o.os, harness: o.harness, at: Date.now(), results, notes };
}

const isRecord = (r: unknown): r is CodexVerifyRecord => {
  const x = r as CodexVerifyRecord | null;
  return x !== null && typeof x === 'object' && x.v === VERIFY_RECORD_VERSION && x.backend === VERIFY_CACHE_BACKEND && typeof x.cli === 'object' && Array.isArray(x.results) && Array.isArray(x.notes);
};

const readRecord = (file: string): CodexVerifyRecord | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[verify] la verificación guardada en ${file} no se puede leer: ${(err as Error).message}; se vuelve a medir`);
    return null;
  }
  return isRecord(raw) ? raw : null;
};

/** la verificación guardada de `key`, o null. */
export function readVerifyCache(key: ConformanceKey): CodexVerifyRecord | null {
  const r = readRecord(cachePath(key));
  return r !== null && r.cli.version === key.version && r.cli.sha256 === key.sha256 && r.os === key.os && r.harness === key.harness ? r : null;
}

/** la última verificación guardada de ese binario (versión, sha256 y sistema), con cualquier arnés; null si no hay. */
export function latestVerify(version: string, sha: string, osId: string): CodexVerifyRecord | null {
  const dir = path.dirname(cachePath(verifyKey(version, sha, osId, '')));
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
  return (
    names
      .map((n) => readRecord(path.join(dir, n)))
      .filter((r): r is CodexVerifyRecord => r !== null && r.cli.version === version && r.cli.sha256 === sha && r.os === osId)
      .sort((a, b) => b.at - a.at)[0] ?? null
  );
}

/** guarda la verificación (0700/0600, atómico) y devuelve su fichero. */
export function writeVerifyCache(key: ConformanceKey, record: CodexVerifyRecord): string {
  const file = cachePath(key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: FILE_MODE });
  fs.renameSync(tmp, file);
  return file;
}

/** cuántas puertas hay de cada veredicto y cuáles (para `status`). */
export function verifySummary(r: CodexVerifyRecord): string {
  const by = (v: GateVerdict): string[] => r.results.filter((o) => o.verdict === v).map((o) => o.id);
  const parts = Object.values(GATE_VERDICT)
    .map((v) => [v, by(v)] as const)
    .filter(([, ids]) => ids.length > 0)
    .map(([v, ids]) => (v === GATE_VERDICT.pass ? `${ids.length} ${v}` : `${ids.length} ${v} (${ids.join(', ')})`));
  return `${parts.join(' · ')} · ${new Date(r.at).toISOString().slice(0, 10)}`;
}

/** las líneas del informe (ver cabecera de conformance-report.ts). `cached` = salió de la caché. */
export function verifyReportLines(r: CodexVerifyRecord, cached: boolean): string[] {
  const observations = r.results.flatMap((o) => o.observations);
  return [
    `codex ${r.cli.version} · sha256 ${r.cli.sha256.slice(0, SHA_SHOWN_CHARS)}… · ${r.os} · arnés ${r.harness} · ${new Date(r.at).toISOString()}${cached ? ' (de la caché: --refresh para volver a medir)' : ''}`,
    '',
    ...table([COLUMNS, ...r.results.map((o) => [o.id, o.verdict, o.reason])]),
    '',
    'puertas:',
    ...r.results.map((o) => `  ${o.id}  ${o.title}`),
    ...(observations.length > 0 ? ['', 'observaciones (no deciden el veredicto):', ...observations.map((x) => `  - ${x}`)] : []),
    ...(r.notes.length > 0 ? ['', 'avisos:', ...r.notes.map((n) => `  - ${n}`)] : []),
  ];
}

const execFileP = promisify(execFile);
const VERSION_TIMEOUT_MS = 10_000;
const DETECT_HOME_PREFIX = 'duckhunt-verify-detect-';

/** la línea de `status` (t#440 P7b): el codex del PATH y su última verificación guardada; nunca la mide. */
export async function codexVerifyStatus(): Promise<string> {
  const found = resolveOnPath(CODEX_COMMAND, process.env);
  if (found === null) return 'no está en el PATH';
  const binary = fs.realpathSync(found);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), DETECT_HOME_PREFIX));
  const version = await execFileP(binary, ['--version'], { env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: home }, timeout: VERSION_TIMEOUT_MS, encoding: 'utf8' })
    .then((r) => parseCodexVersion(r.stdout))
    .catch((err: Error) => {
      console.error(`[status] ${CODEX_COMMAND} --version falló: ${err.message}`);
      return null;
    })
    .finally(() => fs.rmSync(home, { recursive: true, force: true }));
  if (version === null) return `${binary} (sin versión)`;
  const sha = await binarySha256(binary);
  const exact = readVerifyCache(verifyKey(version, sha, hostOs(), verifyHarnessId()));
  const latest = exact ?? latestVerify(version, sha, hostOs());
  if (latest === null) return `${version} · sin verificar (\`duckhunt-runner backends verify codex\`)`;
  return `${version} · verificado: ${verifySummary(latest)}${exact === null ? ' (con otro arnés: vuelve a verificar)' : ''}`;
}
