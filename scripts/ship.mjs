#!/usr/bin/env node
// ship.mjs — the end of every implementation session in one call, so an agent spends one tool call
// (and one round of context) on it instead of five or six:
//   commit everything → rebase on origin/<base> → run the tests → push → open or reuse the PR →
//   squash-merge → delete the branch → close the issue
//
//   node ship.mjs --repo owner/name --base main --issue 12 --title "feat: add x" --test "npm test"
//   --body-file <file>  appended to the new PR's body after `Closes #<issue>` (e.g. `## Owner decisions`);
//                       keep the file outside the worktree, which ship commits whole
//
// With an auditor in the loop the routine is split in two:
//   --no-merge  stops after the PR is open, prints `READY #<issue> PR #<pr>`, and remembers its
//               arguments in the worktree's git dir (hx-ship.json)
//   --resume    run later by hx itself once the audit passed: the remembered arguments, then
//               rebase → test → push → merge → close (a base that moved meanwhile is re-tested).
//               With no hx-ship.json but an open PR for the branch (a PR opened outside ship), the state is
//               written from the PR: --repo, --base and --test come from hx, the issue from the branch name
//
// With HX_TESTED_TREES set (hx sets it to .hx/tested-trees.jsonl unless reuseTestedTrees is false), every full run of
// the test command appends `{ tree, command, ok, at }` for the tree of the HEAD tested (a fail or a timeout: ok false).
// --resume then skips the tests when the latest record for the rebased HEAD's tree and the test command is a pass:
// `ship: tests: tree <short> already passed (<at>) — skipped`. --no-merge and a plain ship always run them; with the
// variable unset ship neither records nor skips.
//
// A red or timed-out run is not taken at once (#500): the test files it names as failed (node --test's spec or TAP
// output, src/rerun.ts) are run again one at a time, alone — the same command with ` "<file>"` appended (`npm test`
// gets ` -- "<file>"`) and HX_TEST_CONCURRENCY=1. Every file green alone: `ship: tests: N file(s) failed only under
// load: <files>`, the tree is recorded as passed and ship goes on as if the tests passed. A file red alone: exit 4 with
// its alone-run's output after the main tail. No failed file found, or more than 5: exit 4 with no rerun. Ctrl+C
// during the rerun kills the running file's tree and stops ship (exit 130). With HX_FLAKY_FILE set (hx sets it to
// .hx/flaky.json), each file green alone is appended there as `{ file, sha, at }` (#503); the gate counts them too.
//
// Exit codes, each with a one-line reason on stderr:
//   0 shipped · 2 bad arguments · 3 rebase conflict (rebase aborted; resolve by hand, then re-run)
//   4 tests failed on the rebased branch, or ran past --test-timeout <minutes> (default 45; the whole
//     process tree is killed) — output tail printed, then the alone-run's output of each file red alone too
//   5 a git/gh step failed, or the merge still fails with the head up to date with the base (a base that moved
//     during the merge is rebased, tested and merged again, up to 3 times)
//
// A gh call that hits a GitHub rate limit is waited out and retried (scripts/ghwait.mjs): one stderr line per wait,
// at most HX_GH_WAIT_MAX_SECONDS (default 90) of waiting per run. Past that cap it prints `rate limited until HH:MM`
// and the step fails as it would without the wait (exit 5). git calls never wait.
import { execFileSync, spawn, spawnSync } from 'node:child_process';

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ghCaller } from './ghwait.mjs';
import { appendTestedTree, passedTree } from '../src/tested.ts';
import { failedFiles, planRerun, rerunAlone } from '../src/rerun.ts';
import { appendUnderLoad } from '../src/flaky.ts';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i < 0 ? undefined : args[i + 1]; };
const noMerge = args.includes('--no-merge');
const resume = args.includes('--resume');
const treesFile = process.env.HX_TESTED_TREES || ''; // .hx/tested-trees.jsonl; unset: no records, no skip
const flakyFile = process.env.HX_FLAKY_FILE || ''; // .hx/flaky.json; unset: the under-load files are not recorded
const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
const stateFile = path.join(gitDir || '.', 'hx-ship.json');
const gh = ghCaller('ship');
// --resume without a state file: rebuild it from the branch's open PR, or fail as before
function fromPr() {
  const none = () => { console.error(`ship: --resume: no ${stateFile}; run ship --no-merge first`); return null; };
  const repo = opt('repo'), branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const issue = /^issue\/(\d+)$/.exec(branch)?.[1];
  if (!repo || !issue || !opt('test')) return none();
  const r = gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,title,isCrossRepository']);
  let pr;
  try { pr = JSON.parse(r.stdout || '[]').find((p) => p.isCrossRepository === false); } catch {}
  if (r.status !== 0 || !pr) return none();
  const state = { repo, base: opt('base') ?? 'main', issue, title: String(pr.title ?? '').replace(/ \(closes #\d+\)$/, '') || `issue #${issue}`,
    test: opt('test'), testTimeout: Number(opt('test-timeout') ?? 45), pr: String(pr.number) };
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(`ship: no ${path.basename(stateFile)}: state written from PR #${pr.number}`);
  return state;
}
let saved = {};
if (resume) {
  try { saved = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { saved = fromPr() ?? process.exit(2); }
}
const repo = opt('repo') ?? saved.repo, base = opt('base') ?? saved.base ?? 'main', issue = opt('issue') ?? saved.issue,
  title = opt('title') ?? saved.title, testCmd = opt('test') ?? saved.test;
const testTimeout = Number(opt('test-timeout') ?? saved.testTimeout ?? 45); // minutes, fractions allowed
if (!repo || !issue || !title || !testCmd || !(testTimeout > 0)) {
  console.error('usage: ship.mjs --repo owner/name --base main --issue N --title "type: summary" --test "<test command>" [--test-timeout <minutes>] [--no-merge | --resume]');
  process.exit(2);
}
// HX_SHIP_TEST_TIMEOUT_MS overrides the minutes (tests use it)
const testTimeoutMs = Number(process.env.HX_SHIP_TEST_TIMEOUT_MS) || testTimeout * 60_000;

// gh goes through ghCaller (HX_GH_BIN swaps it, rate limits are waited out); git runs as is
const run = (cmd, a, opts = {}) => (cmd === 'gh' ? gh(a, opts) : spawnSync(cmd, a, { encoding: 'utf8', ...opts }));
const ok = (cmd, a, step) => {
  const r = run(cmd, a);
  if (r.status !== 0) { console.error(`ship: ${step} failed: ${(r.stderr || r.stdout || '').trim().slice(-800)}`); process.exit(5); }
  return r.stdout.trim();
};
const say = (m) => console.log(`ship: ${m}`);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// another worktree of the same repo may be fetching at the same moment: the ref update can race
const fetchBase = () => {
  for (let i = 1; ; i++) {
    const r = run('git', ['fetch', '-q', 'origin', base]);
    if (r.status === 0) return;
    if (i >= 4) { console.error(`ship: git fetch failed: ${(r.stderr || '').trim().slice(-400)}`); process.exit(5); }
    sleep(1000 * i);
  }
};

// A session may write CRLF, or the checkout has core.autocrlf=true: each staged text file that .gitattributes wants LF
// (eol=lf, not binary) and that holds CRLF is rewritten LF before the commit. Returns the files it rewrote.
function toLf() {
  const top = ok('git', ['rev-parse', '--show-toplevel'], 'reading the top level');
  const files = run('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { cwd: top }).stdout.split('\0').filter(Boolean);
  if (!files.length) return [];
  const out = run('git', ['check-attr', '--stdin', '-z', 'text', 'eol'], { cwd: top, input: files.join('\0') + '\0' }).stdout.split('\0');
  const attr = new Map(); // path -> { text, eol }
  for (let i = 0; i + 2 < out.length; i += 3) attr.set(out[i], { ...attr.get(out[i]), [out[i + 1]]: out[i + 2] });
  const fixed = [];
  for (const f of files) {
    const a = attr.get(f);
    if (a?.eol !== 'lf' || a.text === 'unset') continue;
    const file = path.join(top, f);
    let buf;
    try { buf = readFileSync(file); } catch { continue; }
    if (buf.includes(0) || !buf.includes('\r\n')) continue; // binary, or LF already
    writeFileSync(file, Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));
    fixed.push(f);
  }
  if (fixed.length) say(`converted CRLF to LF: ${fixed.join(', ')}`);
  return fixed;
}

const branch = ok('git',['rev-parse', '--abbrev-ref', 'HEAD'], 'reading the branch');
if (branch === base) { console.error(`ship: on ${base}; run from the issue branch`); process.exit(2); }

// 1. commit whatever is left
ok('git', ['add', '-A'], 'git add');
if (toLf().length) ok('git', ['add', '-A'], 'git add');
if (run('git', ['diff', '--cached', '--quiet']).status !== 0) {
  ok('git', ['commit', '-q', '-m', `${title} (closes #${issue})`], 'git commit');
  say('committed');
}

// the tests (step 3), on exactly what will be merged. A hung run is killed with everything it started:
// a plain kill of the shell leaves `npm test` → `node --test` → test files running.
const killTree = (pid) => {
  if (process.platform === 'win32') try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  else try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
};
// 2. rebase on the current base: other workers merge while this one works. When the base moves again between the
// rebase and the merge, the branch is rebased, tested and merged again, up to MOVED_RETRIES times
const MOVED_RETRIES = 3;
// the base has commits the tested head lacks (fetched first)
const baseMoved = () => { fetchBase(); return run('git', ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).status !== 0; };
let pr = '', head = '', m;
for (let pass = 0; ; pass++) {
  let moved = false;
  fetchBase();
  const rb = run('git', ['rebase', `origin/${base}`]);
  if (rb.status !== 0) {
    const files = run('git', ['diff', '--name-only', '--diff-filter=U']).stdout.trim().split('\n').filter(Boolean);
    run('git', ['rebase', '--abort']);
    console.error(`ship: rebase on origin/${base} conflicts in: ${files.join(', ') || '(unknown)'} — rebase aborted. ` +
      `Run \`git rebase origin/${base}\`, resolve, \`git rebase --continue\`, then run ship again.`);
    process.exit(3);
  }

  // 3. the tests, on exactly what will be merged; --resume skips them on a tree that already passed them
  const tree = treesFile ? ok('git', ['rev-parse', 'HEAD^{tree}'], 'reading the tree') : '';
  let prior = null;
  try { prior = resume && tree ? passedTree(treesFile, tree, testCmd) : null; } catch {}
  const record = (passed) => {
    if (tree) try { appendTestedTree(treesFile, { tree, command: testCmd, ok: passed, at: new Date().toISOString() }); }
    catch (e) { say(`could not record the tested tree in ${treesFile}: ${e.message}`); }
  };
  if (prior) say(`tests: tree ${tree.slice(0, 7)} already passed (${prior.at}) — skipped`);
  else {
    const t = await new Promise((resolve) => {
      const child = spawn(testCmd, [], { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      let out = '', timedOut = false, settled = false;
      const keep = (d) => { out = (out + d).slice(-1024 * 1024); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      const done = (status) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status, out, timedOut }); } };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        setTimeout(() => done(null), 5000).unref(); // a stray grandchild may still hold the pipes open
      }, testTimeoutMs);
      child.on('error', (e) => { out += String(e.message); done(1); });
      child.on('close', (code) => done(code));
    });
    const tailOf = (s) => s.trim().split('\n').slice(-40).join('\n');
    const failed = () => {
      if (t.timedOut) console.error(`ship: tests timed out after ${+(testTimeoutMs / 60_000).toFixed(2)} min (\`${testCmd}\`), process tree killed:\n${tailOf(t.out)}`);
      else console.error(`ship: tests failed after rebasing on origin/${base} (\`${testCmd}\`):\n${tailOf(t.out)}`);
    };
    let passed = !t.timedOut && t.status === 0;
    if (!passed) {
      // each failed file again alone before the failure counts; none found, or more than MAX_RERUN: red as is
      const plan = planRerun(failedFiles(t.out, process.cwd()));
      if (!plan) { record(false); failed(); process.exit(4); }
      say(`tests: ${plan.length} file(s) failed; running each again alone: ${plan.join(', ')}`);
      const stop = new AbortController();
      const onInt = () => stop.abort();
      process.on('SIGINT', onInt);
      const rr = await rerunAlone(plan, testCmd, { env: process.env, timeoutMs: testTimeoutMs, signal: stop.signal });
      process.off('SIGINT', onInt);
      if (rr.aborted) { record(false); console.error('ship: tests: the alone-rerun was stopped (Ctrl+C)'); process.exit(130); }
      if (rr.red.length) {
        record(false); failed();
        for (const r of rr.red) console.error(`ship: tests: ${r.file} failed alone too:\n${tailOf(r.output)}`);
        process.exit(4);
      }
      say(`tests: ${rr.green.length} file(s) failed only under load: ${rr.green.join(', ')}`);
      if (flakyFile) try { appendUnderLoad(flakyFile, rr.green, ok('git', ['rev-parse', 'HEAD'], 'git rev-parse'), new Date().toISOString()); }
      catch (e) { say(`could not record the files that failed only under load in ${flakyFile}: ${e.message}`); }
      passed = true;
    }
    record(passed);
    say('tests pass');
  }

  // 4. push, PR, merge, clean up, close
  ok('git', ['push', '-q', '--force-with-lease', '-u', 'origin', `HEAD:${branch}`], 'git push');
  // `--head` matches the branch name only: a fork's PR from a branch of the same name must never be taken
  if (!pr) pr = String(JSON.parse(ok('gh', ['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,isCrossRepository'], 'gh pr list') || '[]')
    .find((p) => p.isCrossRepository === false)?.number ?? '');
  // merge exactly the commit tested and pushed here: GitHub refuses if the PR's head has moved since
  head = ok('git', ['rev-parse', 'HEAD'], 'git rev-parse');
  if (!pr) {
    const extra = opt('body-file') ? readFileSync(opt('body-file'), 'utf8').trim() : '';
    const url = ok('gh', ['pr', 'create', '-R', repo, '--base', base, '--head', branch, '--title', title, '--body', `Closes #${issue}${extra ? `

${extra}` : ''}`], 'gh pr create');
    pr = /\/pull\/(\d+)/.exec(url)?.[1] ?? '';
  }
  if (noMerge) {
    writeFileSync(stateFile, JSON.stringify({ repo, base, issue, title, test: testCmd, testTimeout, pr }, null, 2));
    console.log(`READY #${issue} PR #${pr}`);
    process.exit(0);
  }
  // right after a push GitHub may still be computing mergeability: retry before falling back to auto-merge.
  // A PR that landed on the base meanwhile makes the merge fail (`the merge commit cannot be cleanly created`):
  // then the branch is rebased and tested again, up to MOVED_RETRIES times, instead of failing
  for (let i = 1; i <= 5; i++) {
    m = run('gh', ['pr', 'merge', pr, '-R', repo, '--squash', '--match-head-commit', head]);
    if (m.status === 0 || (moved = baseMoved())) break;
    sleep(Number(process.env.HX_SHIP_RETRY_MS ?? 3000) * i);
  }
  if (m.status === 0) break;
  if (moved && pass < MOVED_RETRIES) { say(`origin/${base} moved during the merge: rebasing and testing again (${pass + 1}/${MOVED_RETRIES})`); continue; }

  // some repos only allow auto-merge
  const a = run('gh', ['pr', 'merge', pr, '-R', repo, '--squash', '--auto', '--match-head-commit', head]);
  if (a.status !== 0) { console.error(`ship: merging PR #${pr} failed: ${(m.stderr + a.stderr).trim().slice(-800)}`); process.exit(5); }
  console.log(`AUTO-MERGE set on PR #${pr}: #${issue} closes when it merges`);
  process.exit(0);
}
say(`PR #${pr} merged`);
run('git', ['push', '-q', 'origin', '--delete', branch]); // gh's --delete-branch fails in a worktree whose base is checked out elsewhere
const state = run('gh', ['issue', 'view', issue, '-R', repo, '--json', 'state', '-q', '.state']).stdout.trim();
if (state !== 'CLOSED') ok('gh', ['issue', 'close', issue, '-R', repo], 'gh issue close');
console.log(`SHIPPED #${issue} via PR #${pr}`);
