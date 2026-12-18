// .hx/flaky.json (#502): the files that failed only under load, and the gate's fix-issue body with the alone-runs.
import './tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendUnderLoad, dueUnderLoad, FLAKY_FILE, flakyEnv, readFlaky, recordFiled, recordUnderLoad, underLoadIssueBody, underLoadIssueTitle,
  UNDER_LOAD_COUNT, UNDER_LOAD_WINDOW_MS, writeFlaky, type FlakyEntry } from '../src/flaky.ts';
import { gateIssueBody, type GateResult } from '../src/gate.ts';

const dir = () => mkdtempSync(path.join(os.tmpdir(), 'hx-fl-'));

test('readFlaky: a missing, empty, unreadable or wrong-shaped file reads as empty', () => {
  const d = dir();
  assert.deepEqual(readFlaky(d), { underLoad: [] });
  for (const text of ['', '\n', '{not json', '[]', 'null', '{"underLoad": 3}', '\xff\xfe garbage'])  {
    writeFileSync(path.join(d, FLAKY_FILE), text);
    assert.deepEqual(readFlaky(d), { underLoad: [] }, JSON.stringify(text));
  }
});

test('readFlaky: a BOM is not part of the JSON; entries that are not { file, sha, at } are skipped', () => {
  const d = dir();
  writeFileSync(path.join(d, FLAKY_FILE), '﻿' + JSON.stringify({ underLoad: [{ file: 'a', sha: 's', at: 't', extra: 1 }, { file: '', sha: 's', at: 't' }, 7, null, { file: 'b' }] }));
  assert.deepEqual(readFlaky(d).underLoad, [{ file: 'a', sha: 's', at: 't' }]);
});

test('recordUnderLoad appends one { file, sha, at } entry per file and keeps the earlier ones', () => {
  const d = dir();
  recordUnderLoad(d, ['test/a.test.ts'], 'sha1', '2026-12-19T00:00:00.000Z');
  const s = recordUnderLoad(d, ['test/a.test.ts', 'test/b.test.ts'], 'sha2', '2026-12-19T01:00:00.000Z');
  const want = [
    { file: 'test/a.test.ts', sha: 'sha1', at: '2026-12-19T00:00:00.000Z' },
    { file: 'test/a.test.ts', sha: 'sha2', at: '2026-12-19T01:00:00.000Z' },
    { file: 'test/b.test.ts', sha: 'sha2', at: '2026-12-19T01:00:00.000Z' },
  ];
  assert.deepEqual(s.underLoad, want);
  assert.deepEqual(readFlaky(d).underLoad, want);
  assert.deepEqual(JSON.parse(readFileSync(path.join(d, FLAKY_FILE), 'utf8')).underLoad, want);
});

test('recordUnderLoad with no files writes nothing; over an unreadable file it starts afresh', () => {
  const d = dir();
  recordUnderLoad(d, [], 'sha', 'at');
  assert.throws(() => readFileSync(path.join(d, FLAKY_FILE)), /ENOENT/);
  writeFileSync(path.join(d, FLAKY_FILE), '{broken');
  assert.deepEqual(recordUnderLoad(d, ['x'], 'sha', 'at').underLoad, [{ file: 'x', sha: 'sha', at: 'at' }]);
  writeFlaky(d, { underLoad: [] });
  assert.deepEqual(readFlaky(d), { underLoad: [] });
});

const red = (extra: Partial<GateResult>): GateResult => ({ sha: 'abcdef1234', ok: false, command: 'npm test', output: '✖ test/a.test.ts (3ms)', at: 'now', ...extra });

test('gateIssueBody: each red file\'s alone-run output, the files green alone named, before ## Blocked by', () => {
  const b = gateIssueBody('main', red({ alone: [{ file: 'test/a.test.ts', output: 'AssertionError: 1 !== 2' }], underLoad: ['test/b.test.ts'] }));
  assert.match(b, /`test\/a\.test\.ts` alone \(tail\):\n\n```\nAssertionError: 1 !== 2\n```\n/);
  assert.match(b, /Passed alone \(failed only under load\): `test\/b\.test\.ts`\./);
  assert.ok(b.indexOf('alone (tail)') < b.indexOf('## Blocked by'));
  assert.match(b, /## Blocked by\nNone\n$/);
});

test('gateIssueBody: no alone-run, no alone section (as before); a backtick run in the output gets a longer fence', () => {
  assert.ok(!gateIssueBody('main', red({})).includes('alone'));
  const b = gateIssueBody('main', red({ alone: [{ file: 'f', output: 'x ```` y' }] }));
  assert.match(b, /\n`````\nx ```` y\n`````\n/);
});

// ---- the "fails under load" issue (#503) ----
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
const e = (file: string, daysAgo: number, sha = `sha${daysAgo}`): FlakyEntry => ({ file, sha, at: at(daysAgo) });

test('dueUnderLoad (injected clock): the third failure of one file within 7 days makes it due; two do not', () => {
  assert.equal(UNDER_LOAD_COUNT, 3);
  assert.equal(UNDER_LOAD_WINDOW_MS, 7 * DAY);
  const two = [e('a', 6), e('b', 1), e('a', 2)];
  assert.deepEqual(dueUnderLoad({ underLoad: two }, NOW), []);
  const three = [...two, e('a', 0)];
  assert.deepEqual(dueUnderLoad({ underLoad: three }, NOW), [{ file: 'a', entries: [e('a', 6), e('a', 2), e('a', 0)] }]);
  // exactly 7 days before now still counts
  assert.equal(dueUnderLoad({ underLoad: [e('a', 7), e('a', 3), e('a', 0)] }, NOW).length, 1);
});

test('dueUnderLoad: three failures spread over more than 7 days are not due', () => {
  assert.deepEqual(dueUnderLoad({ underLoad: [e('a', 7.01), e('a', 3), e('a', 0)] }, NOW), []);
  assert.deepEqual(dueUnderLoad({ underLoad: [e('a', 20), e('a', 10), e('a', 0)] }, NOW), []);
  // the same entries a week earlier were due: the window moves with now
  assert.equal(dueUnderLoad({ underLoad: [e('a', 20), e('a', 16), e('a', 14)] }, NOW - 14 * DAY).length, 1);
});

test('dueUnderLoad: a file with an issue filed is never due again (a fourth failure files no second issue)', () => {
  const four = [e('a', 3), e('a', 2), e('a', 1), e('a', 0)];
  assert.equal(dueUnderLoad({ underLoad: four }, NOW).length, 1);
  assert.deepEqual(dueUnderLoad({ underLoad: four, filed: [{ file: 'a', issue: 12, at: at(1) }] }, NOW), []);
  assert.deepEqual(dueUnderLoad({ underLoad: [...four, e('b', 2), e('b', 1), e('b', 0)], filed: [{ file: 'a', issue: 12, at: at(1) }] }, NOW).map((d) => d.file), ['b']);
});

test('dueUnderLoad: an unparsable, invalid or future date does not count', () => {
  const bad = [{ file: 'a', sha: 's', at: 'nope' }, { file: 'a', sha: 's', at: '2026-02-30T00:00:00Z' }, { file: 'a', sha: 's', at: at(-1) }, { file: 'a', sha: 's', at: '' }];
  assert.deepEqual(dueUnderLoad({ underLoad: [...bad, e('a', 1), e('a', 0)] }, NOW), []);
  assert.deepEqual(dueUnderLoad({ underLoad: [] }, NOW), []);
  assert.deepEqual(dueUnderLoad({ underLoad: [e('a', 2), e('a', 1), e('a', 0)] }, NaN), []);
});

test('recordFiled keeps the entries; readFlaky reads filed back and skips bad filed rows; recordUnderLoad keeps filed', () => {
  const d = dir();
  recordUnderLoad(d, ['a'], 's1', at(1));
  recordFiled(d, 'a', 42, at(0));
  assert.deepEqual(readFlaky(d), { underLoad: [{ file: 'a', sha: 's1', at: at(1) }], filed: [{ file: 'a', issue: 42, at: at(0) }] });
  recordUnderLoad(d, ['a'], 's2', at(0));
  assert.deepEqual(readFlaky(d).filed, [{ file: 'a', issue: 42, at: at(0) }]);
  writeFileSync(path.join(d, FLAKY_FILE), JSON.stringify({ underLoad: [], filed: [{ file: 'a', issue: 0, at: 't' }, { file: 'b', issue: 1.5, at: 't' }, null, { file: 'c', issue: 3, at: 't', x: 1 }] }));
  assert.deepEqual(readFlaky(d), { underLoad: [], filed: [{ file: 'c', issue: 3, at: 't' }] });
});

test('appendUnderLoad writes the file it is given (HX_FLAKY_FILE); flakyEnv names <stateDir>/flaky.json, absolute', () => {
  const f = path.join(dir(), 'x.json');
  appendUnderLoad(f, ['t/a.test.ts'], 'sha', at(0));
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { underLoad: [{ file: 't/a.test.ts', sha: 'sha', at: at(0) }] });
  assert.deepEqual(flakyEnv('x/.hx'), { HX_FLAKY_FILE: path.resolve('x/.hx', 'flaky.json') });
  assert.ok(path.isAbsolute(flakyEnv('.hx').HX_FLAKY_FILE));
});

test('the "fails under load" issue: its title, and a body with each date and sha, "passes alone", no blockers', () => {
  assert.equal(underLoadIssueTitle('test/a.test.ts'), 'test test/a.test.ts fails under load');
  const b = underLoadIssueBody({ file: 'test/a.test.ts', entries: [e('test/a.test.ts', 2, 'aaaa111'), e('test/a.test.ts', 0, 'bbbb222')] });
  assert.ok(b.includes(`- ${at(2)} at \`aaaa111\``), b);
  assert.ok(b.includes(`- ${at(0)} at \`bbbb222\``), b);
  assert.match(b, /passes alone but fails in the parallel suite under load/);
  assert.match(b, /not a red default branch/);
  assert.match(b, /## Blocked by\nNone\n$/);
});


test('the "fails under load" body lists at most the 30 newest failures, then how many earlier', () => {
  const many = Array.from({ length: 40 }, (_, i) => e('a', (40 - i) / 10, `sha${String(i).padStart(2, '0')}`));
  const b = underLoadIssueBody({ file: 'a', entries: many });
  assert.equal(b.match(/^- \S+ at `sha\d\d`$/gm)?.length, 30);
  assert.ok(!b.includes('`sha09`') && b.includes('`sha10`') && b.includes('`sha39`'), b);
  assert.match(b, /^- … and 10 earlier$/m);
  assert.match(b, /failed 40 times/);
});
