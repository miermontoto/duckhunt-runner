// la huella del código que miden las puertas de `backends verify` (measured-code.ts): la versión del runner no la cambia,
// el código medido sí, y todo import de un módulo medido está medido o declarado fuera con su porqué.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { opencodeVerifyHarnessId } from '../src/backends/acp/verify/opencode-verify.js';
import { verifyHarnessId } from '../src/backends/codex/verify/codex-verify.js';
import { CODEX_MEASURED_CODE, measuredCodeId, measuredFiles, OPENCODE_MEASURED_CODE } from '../src/backends/measured-code.js';

const CODE_ROOT = fileURLToPath(new URL('../src/', import.meta.url));
const IMPORT_RE = /^(?:import|export)\b[^;]*?from '(\.[^']+)';/gm;

// lo que importan los módulos medidos y no entra en la huella, con su porqué.
const UNMEASURED: Readonly<Record<string, string>> = {
  'backends/acp/opencode-driver.js': 'el cli de verify de codex despacha el de opencode, que lleva su huella',
  'backends/acp/verify/opencode-verify.js': 'ídem',
  'backends/aws-credentials.js': 'la aws del run va en el env, que G12 mide que llega; ~/.aws sigue negado (G2)',
  'backends/backend-catalog.js': 'qué modelos se ofrecen',
  'backends/backend-mode.js': 'el modo de la config',
  'backends/backend-slash.js': 'qué slash commands se ofrecen',
  'backends/backend-verifier.js': 'cuándo se corren las puertas, no lo que miden',
  'backends/codex/verify/codex-verify.js': 'opencode solo toma de él dónde van los canarios',
  'backends/measured-code.js': 'la huella misma',
  'backends/spawn-agent.js': 'lanza el segmento de verdad: las puertas lanzan el suyo',
  'claim.js': 'el claim: las puertas no reclaman',
  'claude-token-channel.js': 'constantes del canal de claude para el canario',
  'config.js': 'dónde vive el estado del runner',
  'conformance/cli-binary.js': 'el sha256 del binario, que ya va en la clave',
  'conformance/conformance-cache.js': 'dónde se guarda el registro',
  'conformance/conformance-report.js': 'la tabla del informe',
  'feed.js': 'el feed de la conversación',
  'local/mcp.js': 'constantes de json-rpc',
  'local-mcp-tools.js': 'lanza los servidores de los recursos fuera del sandbox: las puertas no llevan ninguno',
  'permission-server.js': 'pregunta a la plataforma: las puertas ponen su puente',
  'platform-mcp-proxy.js': 'habla con la plataforma: las puertas ponen la suya',
  'ptrace-scope.js': 'un dato de la máquina, leído al atestar',
  'resources/browser/config.js': 'dónde está el vault del navegador',
  'resources/types.js': 'constantes de tipos de recurso',
  'run-id.js': 'el formato de un id',
  'run-mcp-config.js': 'el mcp-config de claude que siembra el canario',
  'vendor/runner-protocol/index.js': 'el barrel: lo que decide el plan entra por los runs sintéticos, y las credenciales por su fichero',
  'backends/tool-kind.js': 'la clase de una tool en el feed',
  'version.js': 'la versión no cambia lo medido',
};

const importsOf = (file: string): string[] =>
  Array.from(fs.readFileSync(path.join(CODE_ROOT, file), 'utf8').matchAll(IMPORT_RE), (m) => path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]!)));

test('todo import de un módulo medido está medido o declarado fuera, y nada declarado sobra', () => {
  const used = [CODEX_MEASURED_CODE, OPENCODE_MEASURED_CODE].flatMap((entries) => {
    const measured = new Set(measuredFiles(entries, CODE_ROOT));
    return Array.from(measured).flatMap((f) => importsOf(f).filter((i) => !measured.has(i)));
  });
  assert.deepEqual(Array.from(new Set(used)).filter((i) => !(i in UNMEASURED)).sort(), [], 'sin clasificar: a SHARED_CODE o a UNMEASURED');
  assert.deepEqual(Object.keys(UNMEASURED).filter((i) => !used.includes(i)), [], 'ya nadie los importa');
});

test('la huella: igual con otra versión del runner; otra si cambia, se añade o se renombra código medido, o lo que rinde', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'measured-code-test-'));
  const write = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  try {
    write('b/one.js', '1');
    write('b/deep/two.js', '2');
    write('shared.js', 's');
    const entries = ['b/', 'shared.js'];
    const id = (probes: unknown = 'plan'): string => measuredCodeId(entries, probes, root);
    const base = id();
    write('package.json', '{"version":"9.9.9"}');
    write('other.js', 'otro');
    write('b/one.d.ts', 'tipos');
    assert.equal(id(), base);
    assert.notEqual(id('otro plan'), base);
    write('b/deep/two.js', '2b');
    assert.notEqual(id(), base);
    write('b/deep/two.js', '2');
    assert.equal(id(), base);
    write('b/new.js', '');
    assert.notEqual(id(), base);
    fs.rmSync(path.join(root, 'b/new.js'));
    fs.rmSync(path.join(root, 'shared.js'));
    assert.throws(id, /ENOENT/, 'un fichero declarado que falta no da una huella a medias');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('los dos backends dan una huella estable, propia y sin la versión', () => {
  assert.match(verifyHarnessId(), /^[0-9a-f]{12}$/);
  assert.match(opencodeVerifyHarnessId(), /^[0-9a-f]{12}$/);
  assert.equal(verifyHarnessId(), verifyHarnessId());
  assert.notEqual(verifyHarnessId(), opencodeVerifyHarnessId());
});
