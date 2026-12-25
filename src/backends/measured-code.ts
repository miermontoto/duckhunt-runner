// el código que miden las puertas de `backends verify` (t#440): la huella de los módulos compilados de los que depende
// lo que el sandbox de un backend deja y niega. entra en la clave de su registro en vez de la versión del runner: con la
// versión, cada release (también una que no tocaba nada de esto) dejaba codex y opencode apagados hasta volver a medir.
// decisiones:
// - el directorio de cada backend entra entero (un fichero nuevo cuenta sin declararlo); de lo compartido, solo lo que
//   ejecutan las puertas. un import nuevo sin clasificar lo caza test/measured-code.test.ts.
// - un fichero declarado que no está lanza: una huella a medias daría por medido lo que no lo está.
// non-goals: el resto del daemon (claim, permisos, feed): las puertas no lo ejecutan, repetirlas no diría nada de él.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HASH_CHARS = 12;
const CODE_EXT = '.js';
// dist/backends/measured-code.js → dist/
const CODE_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** lo compartido que ejecutan las puertas de todo backend: rutas negadas, tmp y homes, red, y los canarios y el proveedor
 *  guionizado con los que se mide. */
const SHARED_CODE = [
  'backends/home-gc.js',
  'conformance/canary-home.js',
  'conformance/openai-responses-dialect.js',
  'conformance/platform-stub.js',
  'conformance/probe.js',
  'conformance/provider-dialect.js',
  'conformance/scripted-provider.js',
  'paths.js',
  'run-lease.js',
  'secret-paths.js',
  'toolset/render.js',
  'vendor/runner-protocol/agent-credentials.js',
] as const;

/** lo que mide cada `backends verify` (un directorio acaba en `/`). */
export const CODEX_MEASURED_CODE: readonly string[] = ['backends/codex/', ...SHARED_CODE];
export const OPENCODE_MEASURED_CODE: readonly string[] = [
  'backends/acp/',
  'backends/guard/',
  'backends/codex/verify/codex-gate-verdict.js',
  'backends/codex/verify/proc-snapshot.js',
  ...SHARED_CODE,
];

/** los ficheros de `entries` bajo `root`, relativos y ordenados. */
export const measuredFiles = (entries: readonly string[], root: string = CODE_ROOT): string[] =>
  Array.from(
    new Set(
      entries.flatMap((e) =>
        e.endsWith('/')
          ? fs
              .readdirSync(path.join(root, e), { recursive: true, encoding: 'utf8' })
              .filter((f) => f.endsWith(CODE_EXT))
              .map((f) => path.posix.join(e, f.split(path.sep).join('/')))
          : [e],
      ),
    ),
  ).sort();

/** la huella del código de `entries` y de `probes` (lo que ese código rinde para unos runs sintéticos). */
export function measuredCodeId(entries: readonly string[], probes: unknown, root: string = CODE_ROOT): string {
  const code = measuredFiles(entries, root).map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]);
  return crypto.createHash('sha256').update(JSON.stringify([code, probes])).digest('hex').slice(0, HASH_CHARS);
}
