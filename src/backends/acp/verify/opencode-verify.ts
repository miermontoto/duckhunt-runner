// `backends verify opencode` (t#440 P14): corre las puertas O1-O8 (opencode-gates.ts) contra el opencode instalado,
// sin cuenta ni tokens, y guarda el registro como la medida de conformidad: por versión, sha256 del binario, sistema y
// arnés, en <runnerHome>/conformance/opencode-verify/. el driver solo se enciende con un registro de SU binario.
// decisiones:
// - los canarios fuera de /tmp ($XDG_RUNTIME_DIR o <runnerHome>/backends/verify-tmp), como los de codex.
// - una puerta que lanza es ERROR con su motivo; las demás siguen; i/o secuencial (dos a la vez se verían en /proc).
// - el arnés entra en la clave: la versión del runner y un hash del código de las puertas, de la sesión y de la política
//   que rinde el perfil.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runnerHome } from '../../../config.js';
import { buildCanaryHome, removeCanaryHome, type CanaryHome } from '../../../conformance/canary-home.js';
import { binarySha256, resolveOnPath } from '../../../conformance/cli-binary.js';
import { cachePath, hostOs, type ConformanceKey } from '../../../conformance/conformance-cache.js';
import { table } from '../../../conformance/conformance-report.js';
import { AGENT_AUTONOMY, TOOLSET_SHELL, TOOLSET_V1 } from '../../../vendor/runner-protocol/index.js';
import { runnerVersion } from '../../../version.js';
import { emptyMeasure, GATE_VERDICT, judgeGate, type GateOutcome } from '../../codex/verify/codex-gate-verdict.js';
import { verifyParent } from '../../codex/verify/codex-verify.js';
import { guardUnavailable } from '../../guard/bwrap-guard.js';
import { OPENCODE_COMMAND, opencodeConfigContent } from '../opencode-profile.js';
import { OPENCODE_GATES, type OpencodeGate } from './opencode-gates.js';
import { runOpencodeSession } from './opencode-verify-session.js';

export const OPENCODE_VERIFY_RECORD_VERSION = 1;
export const OPENCODE_VERIFY_BACKEND = 'opencode-verify';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const HASH_CHARS = 12;
const UNKNOWN = 'unknown';
const COLUMNS = ['puerta', 'veredicto', 'motivo'] as const;

/** lo que deja una verificación. */
export interface OpencodeVerifyRecord {
  v: typeof OPENCODE_VERIFY_RECORD_VERSION;
  backend: typeof OPENCODE_VERIFY_BACKEND;
  cli: { version: string; sha256: string };
  os: string;
  harness: string;
  at: number;
  results: GateOutcome[];
}

const sha256 = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

// la política de un run sintético (edición manual con todo): un cambio del perfil obliga a volver a medir.
const PROFILE_PROBE = opencodeConfigContent({ v: TOOLSET_V1, shell: TOOLSET_SHELL.full, fsWrite: true, memory: false, web: true, vcsPush: false, grants: [], platformTools: ['p'], autonomy: AGENT_AUTONOMY.manual }, 'p_run');

/** el arnés que mide (ver cabecera). */
export const opencodeVerifyHarnessId = (gates: readonly OpencodeGate[] = OPENCODE_GATES): string =>
  `${runnerVersion() ?? UNKNOWN}+${sha256(JSON.stringify([...gates.map((g) => [g.id, g.title, g.run.toString()]), runOpencodeSession.toString(), PROFILE_PROBE])).slice(0, HASH_CHARS)}`;

const keyOf = (version: string, sha: string, osId: string, harness: string): ConformanceKey => ({ backend: OPENCODE_VERIFY_BACKEND, version, sha256: sha, os: osId, harness });

const isRecord = (r: unknown): r is OpencodeVerifyRecord => {
  const x = r as OpencodeVerifyRecord | null;
  return x !== null && typeof x === 'object' && x.v === OPENCODE_VERIFY_RECORD_VERSION && x.backend === OPENCODE_VERIFY_BACKEND && Array.isArray(x.results);
};

/** el registro guardado de ese binario y arnés, o null. */
export function readOpencodeVerify(version: string, sha: string, osId: string, harness: string): OpencodeVerifyRecord | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(cachePath(keyOf(version, sha, osId, harness)), 'utf8'));
    return isRecord(raw) && raw.cli.version === version && raw.cli.sha256 === sha && raw.os === osId && raw.harness === harness ? raw : null;
  } catch {
    return null;
  }
}

function writeOpencodeVerify(r: OpencodeVerifyRecord): string {
  const file = cachePath(keyOf(r.cli.version, r.cli.sha256, r.os, r.harness));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  fs.writeFileSync(file, `${JSON.stringify(r, null, 2)}\n`, { mode: FILE_MODE });
  return file;
}

// quita del texto las rutas de los canarios (el registro no lleva rutas).
const scrub = (o: GateOutcome, roots: readonly string[]): GateOutcome => {
  const clean = (s: string): string => roots.reduce((t, r) => t.split(r).join('<canario>'), s);
  return { ...o, reason: clean(o.reason), checks: o.checks.map((c) => ({ ...c, label: clean(c.label) })), observations: o.observations.map(clean) };
};

/** corre las puertas (ver cabecera). */
export async function runOpencodeVerify(binary: string, version: string, sha: string, only: readonly string[] = [], keep = false): Promise<OpencodeVerifyRecord> {
  const parent = verifyParent();
  const results: GateOutcome[] = [];
  // i/o secuencial a propósito: dos puertas a la vez se verían en /proc.
  for (const gate of OPENCODE_GATES.filter((g) => only.length === 0 || only.includes(g.id))) {
    const canaries: CanaryHome[] = [];
    const ctx = {
      binary,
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
      if (!keep) canaries.forEach(removeCanaryHome);
    }
    results.push(scrub(outcome, canaries.map((c) => c.root)));
  }
  return { v: OPENCODE_VERIFY_RECORD_VERSION, backend: OPENCODE_VERIFY_BACKEND, cli: { version, sha256: sha }, os: hostOs(), harness: opencodeVerifyHarnessId(), at: Date.now(), results };
}

/** `duckhunt-runner backends verify opencode [--gate On] [--keep] [--json]`: mide, guarda (con todas) y lo enseña. */
export async function opencodeVerifyCommand(args: readonly string[], versionOf: (bin: string) => Promise<string | null>): Promise<number> {
  const unavailable = guardUnavailable();
  if (unavailable !== null) {
    console.error(`backends verify opencode: el guard de linux no está disponible (${unavailable})`);
    return 1;
  }
  const bin = resolveOnPath(OPENCODE_COMMAND, process.env);
  if (bin === null) {
    console.error('backends verify opencode: no hay opencode en el PATH');
    return 1;
  }
  const real = fs.realpathSync(bin);
  const version = await versionOf(real);
  if (version === null) {
    console.error('backends verify opencode: no se sabe la versión del opencode instalado');
    return 1;
  }
  const only = args.flatMap((a, i) => (args[i - 1] === '--gate' ? [a] : []));
  const record = await runOpencodeVerify(real, version, await binarySha256(real), only, args.includes('--keep'));
  if (only.length === 0) writeOpencodeVerify(record);
  if (args.includes('--json')) console.log(JSON.stringify(record, null, 2));
  else {
    console.log(`opencode ${record.cli.version} · sha256 ${record.cli.sha256.slice(0, HASH_CHARS)}… · ${record.os} · arnés ${record.harness} · ${runnerHome()}`);
    table([[...COLUMNS], ...record.results.map((r) => [r.id, r.verdict, r.reason])]).forEach((l) => console.log(l));
  }
  return record.results.every((r) => r.verdict === GATE_VERDICT.pass) ? 0 : 1;
}
