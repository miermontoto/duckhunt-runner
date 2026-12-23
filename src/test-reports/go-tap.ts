// corre `go test -json` sobre los paquetes que le pasan y lo traduce a tap por stdout, que es lo que lee quien mide un arreglo
// (fix-proof.ts): go no sabe escribir tap ni junit. solo traduce; el código de salida es el de go. un paquete que no compila
// sale como un punto en rojo con su nombre: sin él, un arreglo que rompe la compilación parecería no tener tests.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

interface GoEvent {
  Action?: string;
  Package?: string;
  Test?: string;
}

const child = spawn('go', ['test', '-json', '-count=1', ...process.argv.slice(2)], { stdio: ['ignore', 'pipe', 'inherit'] });
child.on('error', (err) => {
  console.error(err.message);
  process.exit(1);
});

let points = 0;
const withFailedTest = new Set<string>();
const point = (ok: boolean, name: string, skip = false): void => console.log(`${ok ? 'ok' : 'not ok'} ${(points += 1)} - ${name.replaceAll('#', '\\#')}${skip ? ' # SKIP' : ''}`);

console.log('TAP version 13');
createInterface({ input: child.stdout }).on('line', (line) => {
  if (!line.startsWith('{')) return;
  let event: GoEvent;
  try {
    event = JSON.parse(line) as GoEvent;
  } catch {
    // una línea que escribió un test, no un evento.
    return;
  }
  const { Action: action, Package: pkg = '', Test: name } = event;
  if (action !== 'pass' && action !== 'fail' && action !== 'skip') return;
  if (name !== undefined) {
    if (action === 'fail') withFailedTest.add(pkg);
    point(action !== 'fail', name, action === 'skip');
  } else if (action === 'fail' && !withFailedTest.has(pkg)) point(false, pkg);
});
child.on('close', (code) => {
  console.log(`1..${points}`);
  process.exitCode = code ?? 1;
});
