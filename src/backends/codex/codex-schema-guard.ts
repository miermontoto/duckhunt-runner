// la guarda de esquema de codex (t#440 P7a): el binario instalado genera su esquema del app-server, el experimental (sin red, sin login,
// con un CODEX_HOME temporal y vacío: nunca el ~/.codex de la persona), se recorta como el vendorizado y se compara su
// hash con el de la tabla VERIFIED para esa versión. una versión que no está en la tabla vale si su recorte es exactamente
// el vendorizado (`known: false`: el driver le pide además TODAS las puertas de verify en PASS, codex-attest.ts); otro
// recorte deja el backend `unsupported` con su motivo, visible; nunca se degrada en silencio.
// decisiones:
// - el env del proceso es mínimo (PATH, HOME, LANG): ninguna clave de api ni el resto del env del daemon.
// - el motivo es un código corto y estable (va a la auditoría): not_installed, version_unknown, version_unverified:<v>,
//   generate_failed, schema_drift.
// non-goals: cachear (lo hace el driver por binario) ni las sondas de seguridad contra el cli real (P7b).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CODEX_VERIFIED, extractSubset, subsetSha256, vendoredSubset } from './codex-schema.js';

const execFileP = promisify(execFile);

/** cómo se le pide el esquema al binario (seguido del directorio de salida): el experimental, el que habla el plan. */
export const CODEX_SCHEMA_ARGS = ['app-server', 'generate-json-schema', '--experimental', '--out'] as const;

const VERSION_RE = /^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\s*$/m;
// tope de lo que tarda cada llamada al binario y de lo que escribe.
const CODEX_GUARD_TIMEOUT_MS = 30_000;
const CODEX_GUARD_MAX_BUFFER = 1024 * 1024;
const TMP_PREFIX = 'duckhunt-runner-codex-schema-';
// lo único del env del daemon que llega al binario.
const PASSED_ENV = ['PATH', 'HOME', 'LANG'] as const;

/** motivos de `unsupported`. */
export const CODEX_UNSUPPORTED = {
  notInstalled: 'not_installed',
  versionUnknown: 'version_unknown',
  versionUnverified: 'version_unverified',
  generateFailed: 'generate_failed',
  schemaDrift: 'schema_drift',
} as const;

/** el veredicto de la guarda. */
export type CodexGuard = { ok: true; version: string; schemaSha256: string; known: boolean } | { ok: false; version: string | null; reason: string };

const unsupported = (reason: string, version: string | null = null): CodexGuard => ({ ok: false, version, reason });

const minimalEnv = (codexHome: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(PASSED_ENV.flatMap((k) => (process.env[k] !== undefined ? [[k, process.env[k]]] : []))),
  CODEX_HOME: codexHome,
});

/** la versión que dice `codex --version` (codex-cli X.Y.Z), o null. */
export const parseCodexVersion = (out: string): string | null => VERSION_RE.exec(out)?.[1] ?? null;

// lee un fichero json del bundle; null si no está o no es json.
function readBundle(dir: string, file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

/** compara el esquema que genera `binary` con el verificado para su versión (ver cabecera). nunca lanza. */
export async function codexSchemaGuard(binary: string | null): Promise<CodexGuard> {
  if (binary === null) return unsupported(CODEX_UNSUPPORTED.notInstalled);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  try {
    const home = path.join(tmp, 'home');
    const out = path.join(tmp, 'out');
    fs.mkdirSync(home, { mode: 0o700 });
    const opts = { env: minimalEnv(home), timeout: CODEX_GUARD_TIMEOUT_MS, maxBuffer: CODEX_GUARD_MAX_BUFFER, encoding: 'utf8' as const };
    let version: string | null;
    try {
      version = parseCodexVersion((await execFileP(binary, ['--version'], opts)).stdout);
    } catch {
      return unsupported(CODEX_UNSUPPORTED.notInstalled);
    }
    if (version === null) return unsupported(CODEX_UNSUPPORTED.versionUnknown);
    const verified = CODEX_VERIFIED[version];
    try {
      await execFileP(binary, [...CODEX_SCHEMA_ARGS, out], opts);
    } catch {
      return unsupported(CODEX_UNSUPPORTED.generateFailed, version);
    }
    const sha = subsetSha256(extractSubset((file) => readBundle(out, file)));
    const vendored = sha === subsetSha256(vendoredSubset());
    if (verified === undefined) return vendored ? { ok: true, version, schemaSha256: sha, known: false } : unsupported(`${CODEX_UNSUPPORTED.versionUnverified}:${version}`, version);
    return vendored && sha === verified.schemaSha256 ? { ok: true, version, schemaSha256: sha, known: true } : unsupported(CODEX_UNSUPPORTED.schemaDrift, version);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
