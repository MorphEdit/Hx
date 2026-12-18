// .hx/flaky.json (#502): the files that failed only under load, and the gate's fix-issue body with the alone-runs.
import './tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FLAKY_FILE, readFlaky, recordUnderLoad, writeFlaky } from '../src/flaky.ts';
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
