// el `codex` falso de las pruebas (t#440 P7a): contesta --version y `app-server generate-json-schema --out <dir>`
// escribiendo un bundle reconstruido del recorte vendorizado (el recorte es idempotente: recortarlo da lo mismo). con
// `drift`, cambia un enum del sandbox: lo que la guarda tiene que ver. cualquier otra cosa sale con 2 y lo anota en
// `<bin>/codex-calls.jsonl`: en sombra nada lanza codex de verdad.

import fs from 'node:fs';
import path from 'node:path';
import { CODEX_SCHEMA_PICK, vendoredSubset, type Json } from '../../src/backends/codex/codex-schema.js';

export const FAKE_CODEX_VERIFIED = '0.172.0';

// el bundle en disco que genera un recorte: los ficheros sobre con su oneOf, el resto tal cual.
export function bundleOf(drift = false): Record<string, Json> {
  const files = vendoredSubset().files;
  return Object.fromEntries(
    Object.entries(files).map(([file, picked]) => {
      const pick = CODEX_SCHEMA_PICK[file]!;
      if (!('methods' in pick)) return [file, drift && file === 'v2/ThreadStartParams.json' ? JSON.parse(JSON.stringify(picked).replace('"workspace-write"', '"workspace-write","yolo"')) : picked];
      const methods = picked.methods as Record<string, string | null>;
      return [
        file,
        {
          oneOf: Object.entries(methods).map(([m, type]) => ({ properties: { method: { enum: [m] }, ...(type !== null ? { params: { $ref: `#/definitions/${type}` } } : {}) } })),
        },
      ];
    }),
  );
}

/** escribe `<bin>/codex` (ver cabecera). devuelve su path. */
export function writeFakeCodex(bin: string, opts: { version?: string; drift?: boolean } = {}): string {
  const file = path.join(bin, 'codex');
  const calls = path.join(bin, 'codex-calls.jsonl');
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, codexHome: process.env.CODEX_HOME ?? null, envKeys: Object.keys(process.env).sort() }) + '\\n');
if (args[0] === '--version') { console.log('codex-cli ${opts.version ?? FAKE_CODEX_VERIFIED}'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema' && args[2] === '--out') {
  const bundle = ${JSON.stringify(bundleOf(opts.drift))};
  for (const [f, v] of Object.entries(bundle)) {
    fs.mkdirSync(path.dirname(path.join(args[3], f)), { recursive: true });
    fs.writeFileSync(path.join(args[3], f), JSON.stringify(v));
  }
  process.exit(0);
}
process.exit(2);
`,
    { mode: 0o755 },
  );
  return file;
}
