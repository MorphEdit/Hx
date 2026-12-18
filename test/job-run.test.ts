// #493: hx run sets up the Windows Job Object once at start, before it claims anything; a setup that fails logs one
// line and the run goes on as before. A self-update's runner adopts the job it was started in. Real git (a local bare
// origin), fake gh and fake claude.
import { E2E, pooled } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-493r-'));
const stateFile = path.join(tmp, 'board.json');
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_RTDD_BIN = path.join(here, 'fakes', 'rtdd.mjs');
process.env.HX_FAKE_STATE = stateFile;
process.env.HX_FAKE_DIR = path.join(tmp, 'sessions');
mkdirSync(process.env.HX_FAKE_DIR);

const { runPool, setConsoleLog } = await import('../src/pool.ts');
const { DEFAULTS } = await import('../src/config.ts');
const { setupJobObject, jobHolder, resetJob, JOB_ENV } = await import('../src/jobobject.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const L = DEFAULTS.labels;

let n = 0;
function setup() {
  const base = path.join(tmp, `r${++n}`);
  mkdirSync(base);
  const origin = path.join(base, 'origin.git'), root = path.join(base, 'app');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(base, 'clone', '-q', origin, root);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(root, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(stateFile, JSON.stringify({ comments: [], issues: [{ number: 1, title: 'task 1', body: '', state: 'OPEN', labels: [L.ready] }] }));
  return { root, stateDir: path.join(root, '.hx'), config: { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: path.join(base, 'wt'),
    claudeBin: path.join(here, 'fakes', 'claude.mjs'), maxIterations: 3, pollSeconds: 1, audit: false, gate: false, sizeCheck: false } };
}
const board = () => JSON.parse(readFileSync(stateFile, 'utf8'));
const captured = async <T>(f: () => Promise<T>): Promise<{ r: T; lines: string[] }> => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(m); orig(m); };
  try { return { r: await f(), lines }; } finally { console.log = orig; }
};

test('hx run sets up the job object once, before it claims anything, then builds the issue', E2E, async () => {
  const p = setup();
  const calls: { labels: string[]; worktrees: boolean }[] = [];
  const { r: rc, lines } = await captured(() => pooled((signal) => runPool(p, { workers: 1, watch: false, dryRun: false, signal,
    jobSetup: async (log) => {
      calls.push({ labels: board().issues[0].labels, worktrees: existsSync(p.config.worktreeRoot) });
      log('job object: on — every process this runner starts ends with it');
    } })));
  assert.equal(rc, 0, lines.join('\n'));
  assert.equal(calls.length, 1, 'called once');
  assert.deepEqual(calls[0], { labels: [L.ready], worktrees: false }, 'nothing claimed, no worktree, when it ran');
  const jobAt = lines.findIndex((l) => /job object: on/.test(l)), claimAt = lines.findIndex((l) => /\] impl: /.test(l));
  assert.ok(jobAt >= 0 && claimAt > jobAt, 'its line comes before the first claim');
  assert.equal(board().issues[0].state, 'CLOSED');
});

test('a job object setup that fails: one line in the run log, and the run goes on as before', E2E, async () => {
  const p = setup();
  const { r: rc, lines } = await captured(() => pooled((signal) => runPool(p, { workers: 1, watch: false, dryRun: false, signal,
    jobSetup: (log) => setupJobObject({ log, platform: 'win32', spawn: async () => ({ code: 1, stdout: '', stderr: 'boom' }) }) })));
  assert.equal(rc, 0, lines.join('\n'));
  assert.deepEqual(lines.filter((l) => /job object/.test(l)).map((l) => l.replace(/^.*?job object/, 'job object')),
    ['job object: unavailable — the helper exited with code 1: boom']);
  assert.equal(readFileSync(path.join(p.stateDir, 'run.log'), 'utf8').split('\n').filter((l) => /job object/.test(l)).length, 1);
  assert.equal(board().issues[0].state, 'CLOSED', 'the issue is still built');
});

test("a self-update's runner adopts the job it was started in: no setup of its own", E2E, async () => {
  const p = setup();
  const ready = path.join(tmp, 'ready');
  Object.assign(process.env, { HX_SELFUPDATE_FROM: '999999', HX_SELFUPDATE_READY: ready, [JOB_ENV]: '4242' });
  let called = 0;
  try {
    const rc = await pooled((signal) => runPool(p, { workers: 1, watch: false, dryRun: false, signal, jobSetup: async () => { called++; } }));
    assert.equal(rc, 0);
    assert.equal(called, 0, 'no job of its own');
    assert.equal(jobHolder(), 4242);
    assert.ok(existsSync(ready), 'it became ready');
    assert.match(readFileSync(path.join(p.stateDir, 'run.log'), 'utf8'), /job object: on — in the job of pid 4242, which stays until this runner ends/);
    assert.equal(board().issues[0].state, 'CLOSED');
  } finally {
    resetJob(); setConsoleLog(true);
    for (const k of ['HX_SELFUPDATE_FROM', 'HX_SELFUPDATE_READY', JOB_ENV]) delete process.env[k];
  }
});
