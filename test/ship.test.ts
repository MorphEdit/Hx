// scripts/ship.mjs against real git (a local bare origin) and the fake gh.
import { E2E, alive } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hhmm } from '../src/ghlimit.ts';
import { copyRepos, fwd } from './repo-copy.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHIP = path.join(here, '..', 'scripts', 'ship.mjs');
const FAKE_GH = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_RTDD_BIN = path.join(here, 'fakes', 'rtdd.mjs');

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const gitId = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

// origin with one commit on main, the issue branch checked out in `wt`, a second clone `other`: built once, copied per test
let template = '';
function repos(): string {
  if (template) return template;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-ship-t-'));
  const origin = fwd(path.join(tmp, 'origin.git')), wt = path.join(tmp, 'wt'), other = path.join(tmp, 'other');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, wt);
  writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  git(wt, 'add', '-A'); git(wt, ...gitId, 'commit', '-q', '-m', 'init'); git(wt, 'push', '-q', 'origin', 'HEAD:main');
  git(wt, 'checkout', '-q', '-b', 'issue/7');
  git(tmp, 'clone', '-q', origin, other);
  return (template = tmp);
}

// The tests' own test commands are shell builtins (`exit 0`), so a passing run starts no node
function setup() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-ship-'));
  copyRepos(repos(), tmp, ['wt', 'other']);
  const origin = path.join(tmp, 'origin.git'), wt = path.join(tmp, 'wt'), other = path.join(tmp, 'other');
  const board = path.join(tmp, 'board.json');
  writeFileSync(board, JSON.stringify({ comments: [], prs: [], issues: [{ number: 7, title: 't', body: '', state: 'OPEN', labels: [] }] }));
  return { tmp, origin, wt, other, board };
}

function ship(env: ReturnType<typeof setup>, testCmd: string) {
  return spawnSync(process.execPath, [SHIP, '--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', testCmd], {
    cwd: env.wt, encoding: 'utf8',
    env: { ...process.env, HX_FAKE_STATE: env.board, HX_GH_BIN: FAKE_GH,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}
const remoteHeads = (env: ReturnType<typeof setup>) => git(env.tmp, 'ls-remote', '--heads', env.origin);
const board = (env: ReturnType<typeof setup>) => JSON.parse(readFileSync(env.board, 'utf8'));

test('ship: commits, rebases, tests, pushes, opens + merges the PR, deletes the branch, closes the issue', E2E, () => {
  const env = setup();
  // someone else merged meanwhile: ship must rebase onto it
  writeFileSync(path.join(env.other, 'b.txt'), 'theirs\n');
  git(env.other, 'add', '-A'); git(env.other, ...gitId, 'commit', '-q', '-m', 'other'); git(env.other, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');

  const r = ship(env, 'exit 0');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /SHIPPED #7 via PR #100/);
  const b = board(env);
  assert.equal(b.prs[0].state, 'MERGED');
  assert.equal(b.prs[0].head, 'issue/7');
  assert.equal(b.issues[0].state, 'CLOSED');
  assert.doesNotMatch(remoteHeads(env), /issue\/7/, 'remote branch deleted after the merge');
  assert.match(git(env.wt, 'log', '--format=%s', '-2'), /feat: thing \(closes #7\)\nother/, 'committed on top of the rebased base');
});

test('ship: failing tests stop it before anything is pushed', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const r = ship(env, 'echo boom&& exit 1');
  assert.equal(r.status, 4);
  assert.match(r.stderr, /tests failed[\s\S]*boom/);
  assert.doesNotMatch(remoteHeads(env), /issue\/7/);
  assert.equal(board(env).prs.length, 0);
});

test('ship: a rebase conflict is aborted and reported with the files', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.other, 'a.txt'), 'theirs\n');
  git(env.other, 'add', '-A'); git(env.other, ...gitId, 'commit', '-q', '-m', 'other'); git(env.other, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(path.join(env.wt, 'a.txt'), 'mine\n');
  const r = ship(env, 'exit 0');
  assert.equal(r.status, 3);
  assert.match(r.stderr, /conflicts in: a\.txt/);
  assert.equal(git(env.wt, 'status', '--porcelain'), '', 'rebase aborted, tree clean');
  assert.equal(git(env.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'issue/7');
});

// a test command that never ends, run through a shell like `npm test`; its node process records its pid.
// The timeouts below leave seconds for the shell and node to start under a loaded `npm test`: a shorter one
// kills the run before the pid is written (#15).
const hang = (pidFile: string) => `node -e "require('fs').writeFileSync('${pidFile.replace(/\\/g, '/')}', String(process.pid)); setInterval(() => {}, 1e3)"`;
const shipWith = (env: ReturnType<typeof setup>, extra: string[], extraEnv: Record<string, string> = {}, timeout = 60_000) =>
  spawnSync(process.execPath, [SHIP, ...extra], { cwd: env.wt, encoding: 'utf8', timeout,
    env: { ...process.env, HX_FAKE_STATE: env.board, HX_GH_BIN: FAKE_GH, ...extraEnv } });

test('ship: a test run past --test-timeout is killed with its whole tree and fails like a failing test', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const pidFile = path.join(env.tmp, 'test.pid');
  const r = shipWith(env, ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', hang(pidFile), '--test-timeout', '0.1'], {}, 300_000);
  assert.equal(r.status, 4, r.stderr);
  // timed from the hanging test's start, not ship's: commit, fetch and rebase are slow under a loaded `npm test`.
  // 6 s plus the kill, a bound 20× that, far below the 45 min default (#298)
  const ran = Date.now() - statSync(pidFile).mtimeMs;
  assert.ok(ran < 120_000, `the hung test ran ${ran} ms`);
  assert.match(r.stderr, /ship: tests timed out after 0\.1 min/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0 && !alive(pid), `the test process ${pid} is not left running`);
  assert.doesNotMatch(remoteHeads(env), /issue\/7/, 'nothing pushed');
  assert.equal(board(env).prs.length, 0);
});

test('ship: --test-timeout is remembered by --no-merge and reused by --resume; HX_SHIP_TEST_TIMEOUT_MS overrides it', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const r = shipWith(env, ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', 'exit 0',
    '--test-timeout', '0.1', '--no-merge']);
  assert.equal(r.status, 0, r.stderr);
  const stateFile = path.join(env.wt, '.git', 'hx-ship.json');
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(saved.testTimeout, 0.1);

  // the base's tests hang by the time hx resumes
  const pidFile = path.join(env.tmp, 'resume.pid');
  writeFileSync(stateFile, JSON.stringify({ ...saved, test: hang(pidFile) }));
  const again = shipWith(env, ['--resume']);
  assert.equal(again.status, 4, again.stderr);
  assert.match(again.stderr, /tests timed out after 0\.1 min/);
  assert.ok(!alive(Number(readFileSync(pidFile, 'utf8'))));

  const pidFile2 = path.join(env.tmp, 'env.pid');
  writeFileSync(stateFile, JSON.stringify({ ...saved, test: hang(pidFile2) }));
  const viaEnv = shipWith(env, ['--resume', '--test-timeout', '30'], { HX_SHIP_TEST_TIMEOUT_MS: '7200' }, 300_000);
  assert.equal(viaEnv.status, 4, viaEnv.stderr);
  // timed from the hung test's start (its pid file), not ship's: git and the rebase before it are slow on a loaded
  // machine. 7.2 s plus the kill, far below the 30 min --test-timeout would give.
  const ran = Date.now() - statSync(pidFile2).mtimeMs;
  assert.ok(ran < 120_000, `the hung test ran ${ran} ms`);
  assert.match(viaEnv.stderr, /tests timed out after 0\.12 min/);
  assert.ok(!alive(Number(readFileSync(pidFile2, 'utf8'))));
});

test('ship: a bad --test-timeout is a usage error', E2E, () => {
  const env = setup();
  const r = shipWith(env, ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', 'node -e "0"', '--test-timeout', 'soon']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--test-timeout <minutes>/);
});

test('ship: a fork PR from a branch of the same name is never taken or merged; ours merges at the tested commit', E2E, () => {
  const env = setup();
  // a stranger opened a PR from their fork's own `issue/7` before ship ran: `gh pr list --head` lists it too
  const b0 = board(env);
  b0.prs.push({ number: 99, head: 'issue/7', base: 'main', title: 'evil', state: 'OPEN', fork: true });
  writeFileSync(env.board, JSON.stringify(b0));
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');

  const r = ship(env, 'exit 0');
  assert.equal(r.status, 0, r.stderr);
  const b = board(env);
  assert.equal(b.prs.find((p: any) => p.number === 99).state, 'OPEN', 'the fork PR is untouched');
  const ours = b.prs.find((p: any) => p.number !== 99);
  assert.match(r.stdout, new RegExp(`SHIPPED #7 via PR #${ours.number}`));
  assert.equal(ours.state, 'MERGED');
  assert.equal(ours.mergedHead, git(env.wt, 'rev-parse', 'HEAD'), 'merged with --match-head-commit = the tested commit');
});

test('ship --resume with no hx-ship.json and an open PR for the branch writes the state from the PR and merges it', E2E, () => {
  const env = setup();
  // a PR opened by hand (not by ship): pushed, PR on the board, no state file
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  git(env.wt, 'add', '-A'); git(env.wt, ...gitId, 'commit', '-q', '-m', 'feat: by hand'); git(env.wt, 'push', '-q', 'origin', 'HEAD:issue/7');
  const b0 = board(env);
  b0.prs.push({ number: 181, head: 'issue/7', base: 'main', title: 'feat: by hand', state: 'OPEN', hide: 0 });
  writeFileSync(env.board, JSON.stringify(b0));
  const r = shipWith(env, ['--resume', '--repo', 'me/app', '--base', 'main', '--test', 'exit 0'],
    { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /state written from PR #181/);
  assert.match(r.stdout, /SHIPPED #7 via PR #181/);
  const b = board(env);
  assert.equal(b.prs[0].state, 'MERGED');
  assert.equal(b.issues[0].state, 'CLOSED');
  const saved = JSON.parse(readFileSync(path.join(env.wt, '.git', 'hx-ship.json'), 'utf8'));
  assert.deepEqual({ repo: saved.repo, base: saved.base, issue: saved.issue, title: saved.title, test: saved.test, pr: saved.pr },
    { repo: 'me/app', base: 'main', issue: '7', title: 'feat: by hand', test: 'exit 0', pr: '181' });
});

test('ship --resume with no hx-ship.json and no PR for the branch fails as before', E2E, () => {
  const env = setup();
  const r = shipWith(env, ['--resume', '--repo', 'me/app', '--base', 'main', '--test', 'exit 0']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--resume: no .*hx-ship\.json; run ship --no-merge first/);
  const bare = shipWith(env, ['--resume']);
  assert.equal(bare.status, 2, bare.stderr);
  assert.match(bare.stderr, /run ship --no-merge first/);
});

// #172: a rate-limited gh call is waited out briefly, capped by HX_GH_WAIT_MAX_SECONDS; git calls never wait
const SHIP_ARGS = ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', 'exit 0'];
const limitBoard = (env: ReturnType<typeof setup>, state: object) => writeFileSync(env.board, JSON.stringify({ ...board(env), ...state }));
const waits = (stderr: string) => stderr.split('\n').filter((l) => /^ship: github \w+ rate limit — waiting \d+s, then retrying$/.test(l));

test('ship: a merge limited twice (secondary, Retry-After: 1) waits, retries and ships, one stderr line per wait', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  limitBoard(env, { limitNext: { match: 'pr merge', kind: 'secondary', times: 2, retryAfter: 1 } });
  const t0 = Date.now();
  const r = shipWith(env, SHIP_ARGS);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - t0 >= 3000, 'waited 1 s, then 2 s (doubled)');
  assert.match(r.stdout, /SHIPPED #7 via PR #100/);
  assert.equal(board(env).prs[0].state, 'MERGED');
  assert.deepEqual(waits(r.stderr), ['ship: github secondary rate limit — waiting 1s, then retrying', 'ship: github secondary rate limit — waiting 2s, then retrying']);
});

test('ship: limited past HX_GH_WAIT_MAX_SECONDS fails with exit 5 and the reset time, without waiting past the cap', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  limitBoard(env, { limitNext: { match: 'pr list', kind: 'secondary', times: 50, retryAfter: 1 } });
  const times = path.join(env.tmp, 'gh-times.log');
  const r = shipWith(env, SHIP_ARGS, { HX_GH_WAIT_MAX_SECONDS: '2', HX_FAKE_GH_TIMES: times });
  assert.equal(r.status, 5, r.stderr);
  // timed from the first limited call, not the whole run: commit, rebase, tests and push are slow under a loaded suite (#227)
  const prList = readFileSync(times, 'utf8').split('\n').filter((l) => / pr list /.test(` ${l} `)).map((l) => Number(l.split(' ')[0]));
  assert.equal(prList.length, 2, 'called, waited 1 s, retried once, gave up');
  assert.ok(prList[1] - prList[0] >= 1000, 'the 1 s wait was slept');
  assert.equal(waits(r.stderr).length, 1, 'waited 1 s; the next 2 s wait would pass the 2 s cap');
  assert.match(r.stderr, /ship: github secondary rate limit — rate limited until \d\d:\d\d/);
  assert.match(r.stderr, /ship: gh pr list failed: HTTP 403: You have exceeded a secondary rate limit/);
  // the waits slept, not the time (#298): each sleep is announced before it starts, and they add up to no more than the cap
  const slept = waits(r.stderr).reduce((n, l) => n + Number(/waiting (\d+)s/.exec(l)![1]), 0);
  assert.ok(slept <= 2, `waited ${slept} s in all, past the 2 s cap`);
  assert.deepEqual(board(env).prs, [], 'no PR opened');
});

test('ship: a primary limit whose reset is past the cap is not waited on at all: exit 5 at once, reset time printed', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const reset = Math.floor(Date.now() / 1000) + 3600;
  limitBoard(env, { limitNext: { match: 'pr list', kind: 'primary', times: 1 },
    rateLimit: { core: { limit: 5000, remaining: 0, reset }, graphql: { limit: 5000, remaining: 5000, reset: reset - 1800 } } });
  const env2 = { ...process.env }; delete env2.HX_GH_WAIT_MAX_SECONDS; // the default cap, 90 s
  const r = spawnSync(process.execPath, [SHIP, ...SHIP_ARGS], { cwd: env.wt, encoding: 'utf8', timeout: 60_000,
    env: { ...env2, HX_FAKE_STATE: env.board, HX_GH_BIN: FAKE_GH } });
  assert.equal(r.status, 5, r.stderr);
  assert.deepEqual(waits(r.stderr), []);
  assert.ok(r.stderr.includes(`ship: github primary rate limit — rate limited until ${hhmm(reset)}`), r.stderr);
  assert.match(r.stderr, /ship: gh pr list failed: HTTP 403: API rate limit exceeded/);
});

// #347: a PR lands on the base while ship's tests run, so GitHub cannot build the merge commit of the tested head.
// The test command itself pushes that commit from another clone (on its first `lands` runs), so the order is exact. That
// clone is the only one that pushes main, so it is never behind origin: it commits and pushes without a pull first.
function landing(env: ReturnType<typeof setup>, lands: number) {
  const script = path.join(env.tmp, 'land.mjs'), count = path.join(env.tmp, 'runs.n');
  writeFileSync(script, `import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const n = (existsSync(${JSON.stringify(count)}) ? Number(readFileSync(${JSON.stringify(count)}, 'utf8')) : 0) + 1;
writeFileSync(${JSON.stringify(count)}, String(n));
if (n <= ${lands}) {
  const g = (...a) => execFileSync('git', ['-C', ${JSON.stringify(env.other)}, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'pipe' });
  writeFileSync(${JSON.stringify(path.join(env.other, 'landed.txt'))}, 'landed ' + n);
  g('add', '-A'); g('commit', '-q', '-m', 'landed ' + n); g('push', '-q', 'origin', 'HEAD:main');
}
`);
  writeFileSync(env.board, JSON.stringify({ ...board(env), mergeNeedsBase: env.origin }));
  return { test: `node "${script.replace(/\\/g, '/')}"`, runs: () => Number(readFileSync(count, 'utf8')) };
}
const moved = (stdout: string) => stdout.split('\n').filter((l) => /^ship: origin\/main moved during the merge: rebasing and testing again \(\d\/3\)$/.test(l));

test('ship: a commit lands on the base between the rebase and the merge: rebased, tested and merged again, exit 0 (#347)', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const l = landing(env, 1);
  const r = shipWith(env, ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', l.test],
    { HX_SHIP_RETRY_MS: '10', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, 300_000);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /SHIPPED #7 via PR #100/);
  assert.deepEqual(moved(r.stdout), ['ship: origin/main moved during the merge: rebasing and testing again (1/3)']);
  assert.equal(l.runs(), 2, 'the tests ran again on the new base');
  const b = board(env);
  assert.equal(b.mergeRefused, 1, 'the first merge was refused');
  assert.equal(b.prs[0].state, 'MERGED');
  assert.equal(b.prs[0].mergedHead, git(env.wt, 'rev-parse', 'HEAD'), 'merged at the head tested on the new base');
  assert.match(git(env.wt, 'log', '--format=%s', '-2'), /feat: thing \(closes #7\)\nlanded 1/, 'rebased onto the commit that landed');
  assert.equal(b.issues[0].state, 'CLOSED');
});

test('ship: a base that keeps moving is rebased and tested again 3 times, then exit 5 (#347)', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  const l = landing(env, 99);
  const r = shipWith(env, ['--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing', '--test', l.test],
    { HX_SHIP_RETRY_MS: '10', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, 300_000);
  assert.equal(r.status, 5, r.stderr);
  assert.equal(moved(r.stdout).length, 3);
  assert.equal(l.runs(), 4, 'the first run and 3 more');
  assert.match(r.stderr, /ship: merging PR #100 failed: .*the merge commit cannot be cleanly created/);
  assert.equal(board(env).prs[0].state, 'OPEN');
});

test('ship: a merge that keeps failing with the head up to date with the base exits 5 without rebasing again (#347)', E2E, () => {
  const env = setup();
  writeFileSync(path.join(env.wt, 'c.txt'), 'mine\n');
  writeFileSync(env.board, JSON.stringify({ ...board(env), mergeFails: true }));
  const r = shipWith(env, SHIP_ARGS, { HX_SHIP_RETRY_MS: '10', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, 300_000);
  assert.equal(r.status, 5, r.stderr);
  assert.deepEqual(moved(r.stdout), []);
  assert.match(r.stderr, /ship: merging PR #100 failed: .*the merge commit cannot be cleanly created/);
  const b = board(env);
  assert.equal(b.mergeRefused, 6, 'five merges, then the auto-merge fallback');
  assert.equal(b.prs[0].state, 'OPEN');
  assert.equal(b.issues[0].state, 'OPEN');
});

// ---- the alone-rerun of failed test files (#500) ----
const LOADTEST = path.join(here, 'fakes', 'loadtest.mjs');
// t/f1..f<n>.test.mjs exist in the worktree; the fake fails all of them in a full run, records each call in calls.log
function loadEnv(n: number) {
  const env = setup();
  mkdirSync(path.join(env.wt, 't'));
  for (let i = 1; i <= n; i++) writeFileSync(path.join(env.wt, 't', `f${i}.test.mjs`), '// test\n');
  const log = path.join(env.tmp, 'calls.log'), trees = path.join(env.tmp, 'trees.jsonl');
  const run = (mode: string, extra: Record<string, string> = {}) => spawnSync(process.execPath, [SHIP, '--repo', 'me/app', '--base', 'main', '--issue', '7', '--title', 'feat: thing',
    '--test', `node "${LOADTEST}" "${log}" ${mode} ${n}`], { cwd: env.wt, encoding: 'utf8', timeout: 300_000,
    env: { ...process.env, HX_FAKE_STATE: env.board, HX_GH_BIN: FAKE_GH, HX_TESTED_TREES: trees, HX_TEST_CONCURRENCY: '4', ...extra } });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  const records = () => readFileSync(trees, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { env, run, calls, records };
}

test('ship: files that fail only beside the others pass alone (HX_TEST_CONCURRENCY=1): exit 0, the "failed only under load" line, the tree recorded as passed', E2E, () => {
  const { env, run, calls, records } = loadEnv(2);
  const r = run('load');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ship: tests: 2 file\(s\) failed only under load: t\/f1\.test\.mjs, t\/f2\.test\.mjs$/m);
  assert.match(r.stdout, /SHIPPED #7 via PR #100/);
  assert.deepEqual(calls(), ['full', 'alone t/f1.test.mjs 1', 'alone t/f2.test.mjs 1'], 'one full run, then each file alone, one at a time');
  assert.deepEqual(records().map((x) => x.ok), [true]);
  assert.equal(board(env).prs[0].state, 'MERGED');
});

test('ship: with HX_FLAKY_FILE set, the files that failed only under load are appended to it with the tested sha (#503)', E2E, () => {
  const { env, run } = loadEnv(2);
  const flaky = path.join(env.tmp, 'flaky.json');
  const prior = { underLoad: [{ file: 't/old.test.mjs', sha: 'abc', at: '2026-12-01T00:00:00.000Z' }], filed: [{ file: 't/old.test.mjs', issue: 9, at: '2026-12-01T00:00:00.000Z' }] };
  writeFileSync(flaky, JSON.stringify(prior));
  const t0 = Date.now();
  const r = run('load', { HX_FLAKY_FILE: flaky });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(readFileSync(flaky, 'utf8'));
  assert.deepEqual(j.filed, prior.filed, 'the filed records are kept');
  assert.deepEqual(j.underLoad.map((e: any) => e.file), ['t/old.test.mjs', 't/f1.test.mjs', 't/f2.test.mjs']);
  const head = git(env.wt, 'rev-parse', 'HEAD');
  for (const e of j.underLoad.slice(1)) {
    assert.equal(e.sha, head, 'the sha tested');
    assert.ok(Date.parse(e.at) >= t0 - 1000, e.at);
  }
});

test('ship: without HX_FLAKY_FILE nothing is recorded; a red-alone file is never recorded (#503)', E2E, () => {
  const a = loadEnv(1);
  assert.equal(a.run('load').status, 0);
  assert.ok(!existsSync(path.join(a.env.tmp, 'flaky.json')) && !existsSync(path.join(a.env.wt, '.hx')));
  const b = loadEnv(1);
  const flaky = path.join(b.env.tmp, 'flaky.json');
  assert.equal(b.run('real', { HX_FLAKY_FILE: flaky }).status, 4);
  assert.ok(!existsSync(flaky));
});

test('ship: a file that fails alone too exits 4 with the alone-run output after the main tail, nothing pushed', E2E, () => {
  const { env, run, calls, records } = loadEnv(1);
  const r = run('real');
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /ship: tests failed after rebasing[\s\S]*✖ t\/f1\.test\.mjs \(12\.5ms\)[\s\S]*ship: tests: t\/f1\.test\.mjs failed alone too:\nALONE-FAIL t\/f1\.test\.mjs/);
  assert.doesNotMatch(r.stdout, /only under load/);
  assert.deepEqual(calls(), ['full', 'alone t/f1.test.mjs 1']);
  assert.deepEqual(records().map((x) => x.ok), [false]);
  assert.doesNotMatch(remoteHeads(env), /issue\/7/);
});

test('ship: more than 5 failed files exits 4 without running anything again', E2E, () => {
  const { env, run, calls, records } = loadEnv(6);
  const r = run('load');
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /ship: tests failed after rebasing/);
  assert.deepEqual(calls(), ['full'], 'exactly one run');
  assert.deepEqual(records().map((x) => x.ok), [false]);
  assert.doesNotMatch(remoteHeads(env), /issue\/7/);
});
