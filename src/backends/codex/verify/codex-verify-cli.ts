// `duckhunt-runner backends verify codex` (t#440 P7b): mide las puertas G1-G17 contra el codex instalado, sin cuenta ni
// tokens (el modelo es el proveedor guionizado de P6 en 127.0.0.1). busca codex en el PATH, lo identifica (versión,
// sha256 del binario, sistema, arnés), reutiliza la verificación guardada para esa clave o mide, la guarda y la imprime.
// decisiones:
// - la versión sale de la guarda de esquema de P7a (codex-schema-guard.ts: HOME temporal y env mínimo); su veredicto
//   (verificada, sin verificar, drift) va a los avisos: las puertas se miden igual, para saber qué cambió.
// - una medida parcial (--gate) ni se lee ni se guarda en la caché.
// - exit 1 si alguna puerta es FAIL o ERROR; un SKIP no falla el comando.

import fs from 'node:fs';
import { opencodeVersion } from '../../acp/opencode-driver.js';
import { opencodeVerifyCommand } from '../../acp/verify/opencode-verify.js';
import { binarySha256, resolveOnPath } from '../../../conformance/cli-binary.js';
import { cachePath, hostOs } from '../../../conformance/conformance-cache.js';
import { CODEX_COMMAND } from '../codex-render.js';
import { codexSchemaGuard } from '../codex-schema-guard.js';
import { gatesHaveProblems } from './codex-gate-verdict.js';
import { CODEX_GATES } from './codex-gates.js';
import { type CodexVerifyRecord, readVerifyCache, runCodexVerify, verifyHarnessId, verifyKey, verifyReportLines, writeVerifyCache } from './codex-verify.js';

/** exit codes de `backends`. */
export const BACKENDS_EXIT = { ok: 0, problems: 1, usage: 64 } as const;

const VERIFY = 'verify';
const CODEX = 'codex';
const OPENCODE = 'opencode';
const FLAG = { refresh: '--refresh', json: '--json', keep: '--keep', gate: '--gate' } as const;

export const BACKENDS_USAGE = `uso: duckhunt-runner backends verify codex [--refresh] [--json] [--keep] [--gate <id>]…
  mide contra el codex instalado, sin cuenta ni tokens, las garantías que el driver necesita (G1-G17): codex corre de
  verdad con el plan del driver y un modelo guionizado en local. se guarda por versión, sha256 del binario y sistema.
  --refresh   vuelve a medir aunque haya una verificación guardada
  --json      el registro entero en json
  --keep      conserva los canarios de cada puerta (para mirarlos a mano)
  --gate      solo esa puerta (repetible; no se guarda): ${CODEX_GATES.map((g) => g.id).join(' ')}
       duckhunt-runner backends verify opencode [--json] [--keep] [--gate <id>]…
  lo mismo con opencode dentro del guard de linux (O1-O8).
exit: 0 sin problemas · 1 alguna puerta FAIL o ERROR · 64 uso
`;

interface Parsed {
  refresh: boolean;
  json: boolean;
  keep: boolean;
  gates: string[];
}

// los argumentos tras `verify codex`, o el motivo de uso.
function parse(args: readonly string[]): Parsed | string {
  if (args[0] !== VERIFY || args[1] !== CODEX) return `solo existen \`backends ${VERIFY} ${CODEX}\` y \`backends ${VERIFY} ${OPENCODE}\``;
  const rest = args.slice(2);
  if (rest.at(-1) === FLAG.gate) return `${FLAG.gate} sin valor`;
  const gates = rest.flatMap((a, i) => (rest[i - 1] === FLAG.gate ? [a.toUpperCase()] : []));
  const known = new Set<string>(Object.values(FLAG));
  const unknown = rest.filter((a, i) => !known.has(a) && rest[i - 1] !== FLAG.gate);
  if (unknown.length > 0) return `argumento desconocido: ${unknown.join(' ')}`;
  const bad = gates.filter((g) => !CODEX_GATES.some((x) => x.id === g));
  if (bad.length > 0) return `puerta desconocida: ${bad.join(' ')}`;
  return { refresh: rest.includes(FLAG.refresh), json: rest.includes(FLAG.json), keep: rest.includes(FLAG.keep), gates };
}

/** corre el comando (ver cabecera) y devuelve su exit code. `verify opencode` es el de opencode (t#440 P14). */
export async function backendsCommand(args: readonly string[]): Promise<number> {
  if (args[0] === VERIFY && args[1] === OPENCODE) return opencodeVerifyCommand(args.slice(2), opencodeVersion);
  const p = parse(args);
  if (typeof p === 'string') {
    console.error(`${p}\n\n${BACKENDS_USAGE}`);
    return BACKENDS_EXIT.usage;
  }
  const found = resolveOnPath(CODEX_COMMAND, process.env);
  if (found === null) {
    console.error(`no se encuentra \`${CODEX_COMMAND}\` en el PATH: instálalo antes de verificarlo`);
    return BACKENDS_EXIT.problems;
  }
  const binary = fs.realpathSync(found);
  const guard = await codexSchemaGuard(binary);
  if (guard.version === null) {
    console.error(`\`${CODEX_COMMAND}\` no dice su versión (${guard.ok ? '' : guard.reason}): no se puede verificar`);
    return BACKENDS_EXIT.problems;
  }
  const harness = verifyHarnessId();
  const key = verifyKey(guard.version, await binarySha256(binary), hostOs(), harness);
  const partial = p.gates.length > 0;
  const cached = p.refresh || partial ? null : readVerifyCache(key);
  const guardNote = guard.ok
    ? `esquema del app-server: ${guard.known ? `el verificado para ${guard.version}` : `el de una versión verificada; ${guard.version} es nueva para este runner: el driver le pide todas las puertas en PASS`}`
    : `esquema del app-server: ${guard.reason} (el driver lo dejaría unsupported)`;
  const version = guard.version;
  const record: CodexVerifyRecord =
    cached ??
    (await runCodexVerify({
      binary,
      version,
      sha256: key.sha256,
      os: key.os,
      harness,
      keep: p.keep,
      ...(partial ? { only: p.gates } : {}),
      onGate: (o, kept) => console.error(`· ${o.id}: ${o.verdict}${kept.length > 0 ? ` (canario en ${kept.join(', ')})` : ''}`),
    }).then((r) => ({ ...r, notes: [guardNote, ...r.notes] })));
  if (cached === null && !partial) console.error(`verificación guardada en ${writeVerifyCache(key, record)}`);
  else if (cached !== null) console.error(`verificación guardada (${cachePath(key)})`);
  console.log(p.json ? JSON.stringify(record, null, 2) : verifyReportLines(record, cached !== null).join('\n'));
  return gatesHaveProblems(record.results) ? BACKENDS_EXIT.problems : BACKENDS_EXIT.ok;
}
