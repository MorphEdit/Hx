import './tmp.ts'; // first: this file's temp folders are removed when it exits (#484)
// #484: the test suite leaves no hx-* folders in the temp directory, and npm test removes the ones a killed run left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { privateTmp, realTmpdir } from './tmp.ts';
import { STALE_MS, sweepTemp } from '../scripts/tmpsweep.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const hxDirs = (tmp: string) => readdirSync(tmp).filter((f) => f.startsWith('hx-') && f !== 'hx-test-compile-cache');
/** A private temp directory for a child process: TEMP / TMP / TMPDIR all point at it. */
const privateEnv = (tmp: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...extra };
  delete env.NODE_TEST_CONTEXT; // else a child node --test reports to this runner and runs nothing
  return env;
};
const leakDir = () => mkdtempSync(path.join(os.tmpdir(), 'leak-'));

test('#484: this process runs in its own private temp folder under the real one, and children inherit it', () => {
  assert.equal(os.tmpdir(), privateTmp);
  assert.equal(path.dirname(privateTmp), realTmpdir);
  assert.match(path.basename(privateTmp), /^hx-tp-/);
  for (const k of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(process.env[k], privateTmp, k);
  assert.ok(!process.env.NODE_COMPILE_CACHE || !process.env.NODE_COMPILE_CACHE.startsWith(privateTmp), 'the compile cache stays in the real temp dir');
});

test('#484: a process that imports test/isolate.ts leaves none of its hx-home- / hx-git- / hx-schtasks- folders behind', () => {
  const tmp = leakDir();
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(here, 'isolate.ts')).href)});
const fs = await import('node:fs');
console.log(JSON.stringify({ home: process.env.HX_HOME, git: process.env.GIT_CONFIG_GLOBAL, sch: m.FAKE_SCHTASKS.FAKE_SCHTASKS_LOG,
  made: [process.env.HX_HOME, process.env.GIT_CONFIG_GLOBAL].every((p) => fs.existsSync(p)) }));`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code],
    { encoding: 'utf8', env: privateEnv(tmp, { NODE_COMPILE_CACHE: '' }) });
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(r.stdout);
  assert.ok(seen.made, r.stdout);
  for (const p of [seen.home, seen.git, seen.sch]) assert.ok(p.startsWith(tmp) && !existsSync(p), p);
  assert.deepEqual(hxDirs(tmp), []);
});

test('#484: running test files that use mkdtempSync, a failing one and a timed-out one included, leaves no new hx-* folder in the temp directory', () => {
  const tmp = leakDir();
  const before = hxDirs(tmp);
  // a test file of its own that makes a folder, then fails and times out
  const own = mkdtempSync(path.join(os.tmpdir(), 'own-'));
  const failing = path.join(own, 'fails.test.ts');
  writeFileSync(failing, `import ${JSON.stringify(pathToFileURL(path.join(here, 'tmp.ts')).href)};
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('fails', () => { writeFileSync(path.join(mkdtempSync(path.join(os.tmpdir(), 'hx-own-')), 'f'), 'x'); throw new Error('boom'); });
test('times out', { timeout: 300 }, () => { mkdtempSync(path.join(os.tmpdir(), 'hx-hang-')); return new Promise(() => {}); });
`);
  const files = ['budget-gate.test.ts', 'crossover.test.ts', 'project-review.test.ts', 'held.test.ts'].map((f) => path.join(here, f));
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--disable-warning=ExperimentalWarning', ...files, failing],
    { encoding: 'utf8', cwd: root, env: privateEnv(tmp) });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /✖ fails/, r.stdout);
  assert.match(r.stdout, /✖ times out/, r.stdout);
  assert.match(r.stdout, /ℹ pass (?:[3-9]\d|\d{3})/, r.stdout);
  assert.deepEqual(hxDirs(tmp), before);
});

/** A folder in dir whose modification time is ageMs before now. */
function aged(dir: string, name: string, ageMs: number, now: number): string {
  const p = path.join(dir, name);
  mkdirSync(path.join(p, 'sub'), { recursive: true });
  writeFileSync(path.join(p, 'sub', 'f'), 'x');
  const t = new Date(now - ageMs);
  utimesSync(p, t, t);
  return p;
}

test('#484: sweepTemp removes hx-* folders older than 24 hours and keeps newer ones, the compile cache, other names and files', () => {
  const dir = leakDir();
  const now = Date.now();
  const H = 60 * 60 * 1000;
  aged(dir, 'hx-git-old', 25 * H, now);
  aged(dir, 'hx-t-old', 7 * 24 * H, now);
  aged(dir, 'hx-home-new', 23 * H, now);
  aged(dir, 'hx-t-fresh', 0, now);
  aged(dir, 'hx-test-compile-cache', 30 * 24 * H, now);
  aged(dir, 'other-old', 30 * 24 * H, now);
  writeFileSync(path.join(dir, 'hx-file-old'), 'x');
  utimesSync(path.join(dir, 'hx-file-old'), new Date(now - 48 * H), new Date(now - 48 * H));
  assert.equal(STALE_MS, 24 * H);
  assert.deepEqual(sweepTemp(dir, now).sort(), ['hx-git-old', 'hx-t-old']);
  assert.deepEqual(readdirSync(dir).sort(), ['hx-file-old', 'hx-home-new', 'hx-t-fresh', 'hx-test-compile-cache', 'other-old']);
  assert.deepEqual(sweepTemp(path.join(dir, 'missing'), now), [], 'a temp dir that does not exist: nothing, no error');
});

test('#484: sweepTemp skips a folder still in use (EPERM / EBUSY) with no error and goes on with the rest', () => {
  const dir = leakDir();
  const now = Date.now();
  for (const n of ['hx-a', 'hx-busy', 'hx-perm', 'hx-z']) aged(dir, n, 48 * 60 * 60 * 1000, now);
  const tried: string[] = [];
  const rm = (p: string) => {
    const n = path.basename(p);
    tried.push(n);
    if (n === 'hx-busy') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    if (n === 'hx-perm') throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  };
  assert.deepEqual(sweepTemp(dir, now, STALE_MS, rm), ['hx-a', 'hx-z']);
  assert.deepEqual(tried.sort(), ['hx-a', 'hx-busy', 'hx-perm', 'hx-z']);
});

test('#484: npm test (scripts/test.mjs) sweeps the temp directory before it starts node, keeping folders newer than 24 hours', () => {
  const tmp = leakDir();
  const now = Date.now();
  aged(tmp, 'hx-stale', 25 * 60 * 60 * 1000, now);
  aged(tmp, 'hx-recent', 60 * 60 * 1000, now);
  aged(tmp, 'hx-test-compile-cache', 25 * 60 * 60 * 1000, now);
  const node = path.join(tmp, 'node.mjs');
  const seen = path.join(tmp, 'seen.json');
  // the fake node records what the temp dir held when it started: the sweep ran before it
  writeFileSync(node, `import { readdirSync, writeFileSync } from 'node:fs';
writeFileSync(process.env.HX_FAKE_SEEN, JSON.stringify(readdirSync(process.env.TEMP).filter((f) => f.startsWith('hx-')).sort()));
`);
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'test.mjs'), 'a.test.ts'],
    { encoding: 'utf8', env: privateEnv(tmp, { HX_NODE_BIN: node, HX_FAKE_SEEN: seen }) });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), ['hx-recent', 'hx-test-compile-cache']);
});

test('#484: every test file that makes temp folders imports test/tmp.ts first, itself or through isolate.ts', () => {
  const files = readdirSync(here).filter((f) => f.endsWith('.test.ts'));
  const users = files.map((f) => ({ f, src: readFileSync(path.join(here, f), 'utf8') })).filter(({ src }) => /tmpdir|mkdtemp/.test(src));
  assert.ok(users.length >= 100, `${users.length}`);
  for (const { f, src } of users) {
    const first = src.split(/\r?\n/).find((l) => /^import /.test(l)) ?? '';
    assert.match(first, /^import (?:'\.\/tmp\.ts'|.* from '\.\/isolate\.ts')/, `${f}: first import is ${first}`);
  }
  assert.match(readFileSync(path.join(here, 'isolate.ts'), 'utf8').split(/\r?\n/).find((l) => /^import /.test(l)) ?? '', /from '\.\/tmp\.ts'/);
});
