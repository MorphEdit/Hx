// A fake test command for the alone-rerun (#500): `node loadtest.mjs <log> <mode> <n> [file]`.
// Each call appends one line to <log>: `full` for a run with no file, or `alone <file> <HX_TEST_CONCURRENCY>`.
// A full run fails t/f1.test.mjs … t/f<n>.test.mjs in node --test's spec shape. A run of one file:
// mode `load` passes it when HX_TEST_CONCURRENCY is 1 (it failed only beside the others); mode `real` fails it again.
import { appendFileSync } from 'node:fs';

const [log, mode, n, file] = process.argv.slice(2);
const c = process.env.HX_TEST_CONCURRENCY ?? '';
appendFileSync(log, file ? `alone ${file} ${c}\n` : 'full\n');
if (!file) {
  for (let i = 1; i <= Number(n); i++) console.log(`✖ t/f${i}.test.mjs (12.5ms)`);
  console.log('ℹ tests 9\nℹ fail ' + n);
  process.exit(1);
}
if (mode === 'load' && c === '1') { console.log(`✔ ${file} (3ms)`); process.exit(0); }
console.log(`ALONE-FAIL ${file}: expected 1 to equal 2`);
console.log(`✖ ${file} (4ms)`);
process.exit(1);
