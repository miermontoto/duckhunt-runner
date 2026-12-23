// reporter de jest que escribe un junit en PROVE_REPORT (fix-proof.ts): jest no trae ninguno y no se le pide a cada repo que
// instale uno. commonjs: lo carga el jest del repo, sea cual sea su versión.

const fs = require('node:fs') as typeof import('node:fs');

interface Assertion {
  ancestorTitles: string[];
  title: string;
  status: string;
  failureMessages?: string[];
}
interface Results {
  testResults: { testFilePath: string; testExecError?: { message?: string }; testResults: Assertion[] }[];
}

const ENTITY: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
// los caracteres de control que xml no admite, fuera.
const attr = (text: string): string => text.replace(/[&<>"]/g, (c) => ENTITY[c]!).replace(/[\u0000-\u001f]/g, ' ');
// el primer mensaje de un fallo, sin colores.
const message = (text = ''): string => ` message="${attr(text.replace(/\u001b\[[\d;]*m/g, '').trim().split('\n', 1)[0]!)}"`;
const NOT_RUN: ReadonlySet<string> = new Set(['pending', 'skipped', 'todo', 'disabled']);

const testcase = (group: string, name: string, inner: string): string => `<testcase classname="${attr(group)}" name="${attr(name)}">${inner}</testcase>`;

module.exports = class {
  onRunComplete(_contexts: unknown, results: Results): void {
    const out = process.env.PROVE_REPORT;
    if (!out) return;
    const cases = results.testResults.flatMap((file) =>
      file.testExecError && file.testResults.length === 0
        ? [testcase('', file.testFilePath, `<error${message(file.testExecError.message)}/>`)]
        : file.testResults.map((t) => testcase(t.ancestorTitles.join(' '), t.title, t.status === 'failed' ? `<failure${message(t.failureMessages?.[0])}/>` : NOT_RUN.has(t.status) ? '<skipped/>' : '')),
    );
    fs.writeFileSync(out, `<testsuites><testsuite name="jest">${cases.join('\n')}</testsuite></testsuites>\n`);
  }
};
