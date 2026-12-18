// src/rerun.ts (#500): the failed files in a node --test output, the alone command, the plan and the alone-runs.
import { alive } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aloneCommand, failedFiles, MAX_RERUN, planRerun, rerunAlone } from '../src/rerun.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hx-rerun-'));
mkdirSync(path.join(root, 'test', 'sub'), { recursive: true });
for (const f of ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/sub/d.test.ts', 'test/hang.test.ts']) writeFileSync(path.join(root, f), '');

const SPEC = [
  '✖ adds two numbers (1.2ms)',
  '✔ ok (0.8ms)',
  'Error: top',
  '✖ test\\c.test.ts (543.72ms)',
  '✖ test/hang.test.ts (120000.5ms)',
  "  'test timed out after 120000ms'",
  '✖ test/missing.test.ts (3ms)',
  '✖ failing tests:',
  '',
  'test at test\\a.test.ts:1:33',
  '✖ adds two numbers (1.2ms)',
  '  Error: boom',
  '',
  'test at test\\c.test.ts:1:1',
  '✖ test\\c.test.ts (543.72ms)',
  '',
  'test at test/sub/d.test.ts:4:3',
  '✖ hangs (547ms)',
  "  'test timed out after 500ms'",
].join('\n');

test('failedFiles: spec output — files failed whole (a timed-out one too) and the files of the failing-tests summary; a name that is not a file is dropped', () => {
  assert.deepEqual(failedFiles(SPEC, root), ['test/c.test.ts', 'test/hang.test.ts', 'test/a.test.ts', 'test/sub/d.test.ts']);
});

test('failedFiles: CRLF and lone-CR line endings read the same', () => {
  const want = failedFiles(SPEC, root);
  assert.deepEqual(failedFiles(SPEC.replace(/\n/g, '\r\n'), root), want);
  assert.deepEqual(failedFiles(SPEC.replace(/\n/g, '\r'), root), want);
});

test('failedFiles: TAP output — `not ok N - <path>` and the location of a not-ok entry only; an ok entry, a TODO and a non-file are not counted', () => {
  const abs = (f: string) => path.join(root, f).replace(/\\/g, '\\\\');
  const tap = [
    'TAP version 13',
    '# Subtest: x fails',
    'not ok 1 - x fails',
    '  ---',
    `  location: '${abs('test/b.test.ts')}:1:33'`,
    "  failureType: 'testCodeFailure'",
    '  ...',
    '# Subtest: ok',
    'ok 2 - ok',
    '  ---',
    `  location: '${abs('test/a.test.ts')}:1:1'`,
    '  ...',
    '# Subtest: test/hang.test.ts',
    'not ok 3 - test/hang.test.ts',
    '  ---',
    "  failureType: 'testTimeoutFailure'",
    "  error: 'test timed out after 120000ms'",
    '  ...',
    'not ok 4 - later # TODO',
    `  location: '${abs('test/sub/d.test.ts')}:1:1'`,
    'not ok 5 - nope.test.ts',
    'not ok 6 - again',
    `  location: '${abs('test/b.test.ts')}:9:1'`,
    '1..6',
  ].join('\n');
  assert.deepEqual(failedFiles(tap, root), ['test/b.test.ts', 'test/hang.test.ts']);
});

test('failedFiles: a path outside cwd, a folder, an empty or unknown output give nothing', () => {
  const outside = path.join(os.tmpdir(), 'x.test.ts');
  assert.deepEqual(failedFiles(`✖ ${outside} (1ms)\n✖ ../x.test.ts (1ms)\n✖ test (1ms)\nnot ok 1 - test/sub`, root), []);
  assert.deepEqual(failedFiles('', root), []);
  assert.deepEqual(failedFiles('FAIL something\n', root), []);
});

test('aloneCommand: npm test gets -- "<file>"; one that has -- already, and any other command, get "<file>"', () => {
  assert.equal(aloneCommand('npm test', 'test/a.test.ts'), 'npm test -- "test/a.test.ts"');
  assert.equal(aloneCommand('npm run test', 'test/a.test.ts'), 'npm run test -- "test/a.test.ts"');
  assert.equal(aloneCommand('npm test -- x', 'test/a.test.ts'), 'npm test -- x "test/a.test.ts"');
  assert.equal(aloneCommand('node --test', 'test/a.test.ts'), 'node --test "test/a.test.ts"');
  assert.equal(aloneCommand('npm testx', 'a'), 'npm testx "a"');
});

test('planRerun: none for 0 files or more than 5; up to 5 files are all run again', () => {
  assert.equal(MAX_RERUN, 5);
  assert.equal(planRerun([]), null);
  const five = ['1', '2', '3', '4', '5'];
  assert.deepEqual(planRerun(five), five);
  assert.equal(planRerun([...five, '6']), null);
});

// a fake test command: `node fake.mjs <file>` passes when the file's name has "green" and HX_TEST_CONCURRENCY is 1
const fake = path.join(root, 'fake.mjs');
writeFileSync(fake, [
  "import { appendFileSync, writeFileSync } from 'node:fs';",
  'const [log, file] = process.argv.slice(2);',
  "appendFileSync(log, `${file} ${process.env.HX_TEST_CONCURRENCY} ${process.env.HX_RERUN_KEEP}\\n`);",
  "if (file.includes('hang')) { writeFileSync(log + '.pid', String(process.pid)); setInterval(() => {}, 1e3); }",
  "else if (file.includes('green') && process.env.HX_TEST_CONCURRENCY === '1') console.log('pass ' + file);",
  "else { console.log('FAILED ALONE ' + file); process.exit(1); }",
].join('\n'));

test('rerunAlone: each file alone, one at a time, same env plus HX_TEST_CONCURRENCY=1; green and red with its output', async () => {
  const log = path.join(root, 'r1.log');
  const r = await rerunAlone(['green1', 'red1', 'green2'], `node "${fake}" "${log}"`,
    { cwd: root, env: { ...process.env, HX_TEST_CONCURRENCY: '8', HX_RERUN_KEEP: 'kept' }, timeoutMs: 60_000 });
  assert.deepEqual(r.green, ['green1', 'green2']);
  assert.deepEqual(r.red.map((x) => x.file), ['red1']);
  assert.match(r.red[0].output, /FAILED ALONE red1/);
  assert.equal(r.aborted, undefined);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split(/\r?\n/), ['green1 1 kept', 'red1 1 kept', 'green2 1 kept']);
});

test('rerunAlone: a file past timeoutMs is killed with its tree and counts red; the next file still runs', async () => {
  const log = path.join(root, 'r2.log');
  const r = await rerunAlone(['hang', 'green'], `node "${fake}" "${log}"`, { cwd: root, timeoutMs: 1500 });
  assert.deepEqual(r.red.map((x) => x.file), ['hang']);
  assert.match(r.red[0].output, /timed out/);
  assert.deepEqual(r.green, ['green']);
  const pid = Number(readFileSync(log + '.pid', 'utf8'));
  assert.ok(pid > 0 && !alive(pid), `the hung file's process ${pid} is not left running`);
});

test('rerunAlone: an abort through the signal kills the running file and stops: aborted, the rest not run', async () => {
  const log = path.join(root, 'r3.log');
  const stop = new AbortController();
  const poll = setInterval(() => { if (existsSync(log + '.pid')) { clearInterval(poll); stop.abort(); } }, 50);
  const r = await rerunAlone(['hang', 'green'], `node "${fake}" "${log}"`, { cwd: root, timeoutMs: 600_000, signal: stop.signal });
  assert.equal(r.aborted, true);
  assert.deepEqual(r.green, []);
  assert.deepEqual(r.red, []);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split(/\r?\n/).map((l) => l.split(' ')[0]), ['hang'], 'green never ran');
  const pid = Number(readFileSync(log + '.pid', 'utf8'));
  assert.ok(!alive(pid), `the aborted file's process ${pid} is not left running`);
  const pre = new AbortController(); pre.abort();
  assert.deepEqual(await rerunAlone(['green'], `node "${fake}" "${log}"`, { timeoutMs: 1000, signal: pre.signal }), { green: [], red: [], aborted: true });
});
