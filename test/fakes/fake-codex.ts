// el `codex` falso de las pruebas (t#440 P7a): contesta --version y `app-server generate-json-schema --experimental --out <dir>`
// escribiendo un bundle reconstruido del recorte vendorizado (el recorte es idempotente: recortarlo da lo mismo). con
// `drift`, cambia un enum del sandbox: lo que la guarda tiene que ver. con `appServer` (t#440 P8), `app-server --listen`
// es el app-server falso (fake-codex-app-server.ts) con ese guion por stdio, y al cerrarse stdin anota su log en
// `<bin>/codex-app-server.jsonl`. cualquier otra cosa sale con 2; todo se anota en `<bin>/codex-calls.jsonl`.

import fs from 'node:fs';
import path from 'node:path';
import { CODEX_SCHEMA_PICK, vendoredSubset, type Json } from '../../src/backends/codex/codex-schema.js';
import { CODEX_SCHEMA_ARGS } from '../../src/backends/codex/codex-schema-guard.js';
import type { ScriptedRequest } from './fake-codex-app-server.js';

const APP_SERVER_MODULE = new URL('./fake-codex-app-server.js', import.meta.url).href;

export const FAKE_CODEX_VERIFIED = '0.177.4';

// el bundle en disco que genera un recorte: los ficheros sobre con su oneOf, el resto tal cual.
export function bundleOf(drift = false): Record<string, Json> {
  const files = vendoredSubset().files;
  return Object.fromEntries(
    Object.entries(files).map(([file, picked]) => {
      const pick = CODEX_SCHEMA_PICK[file]!;
      if (!('methods' in pick)) return [file, drift && file === 'v2/ThreadStartParams.json' ? JSON.parse(JSON.stringify(picked).replace('"untrusted"', '"untrusted","yolo"')) : picked];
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
export function writeFakeCodex(bin: string, opts: { version?: string; drift?: boolean; appServer?: { script: readonly ScriptedRequest[]; opts?: Record<string, unknown> } } = {}): string {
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
const schemaArgs = ${JSON.stringify(CODEX_SCHEMA_ARGS)};
if (args.length === schemaArgs.length + 1 && schemaArgs.every((a, i) => args[i] === a)) {
  const out = args[schemaArgs.length];
  const bundle = ${JSON.stringify(bundleOf(opts.drift))};
  for (const [f, v] of Object.entries(bundle)) {
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.writeFileSync(path.join(out, f), JSON.stringify(v));
  }
  process.exit(0);
}
const appServer = ${JSON.stringify(opts.appServer ?? null)};
if (appServer !== null && args[0] === 'app-server' && args.includes('--listen')) {
  import(${JSON.stringify(APP_SERVER_MODULE)}).then(({ FakeCodexAppServer }) => {
    const fake = new FakeCodexAppServer(appServer.script, appServer.opts ?? {});
    process.stdin.pipe(fake.toServer);
    fake.toClient.pipe(process.stdout);
    process.stdin.on('end', () => {
      fs.appendFileSync(${JSON.stringify(path.join(bin, 'codex-app-server.jsonl'))}, JSON.stringify({ cwd: process.cwd(), log: fake.log }) + '\\n');
      process.exit(0);
    });
  });
  return;
}
process.exit(2);
`,
    { mode: 0o755 },
  );
  return file;
}
