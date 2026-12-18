// The gate's alone-rerun (#502, PRD #486): a red gate run's failed test files run again alone, one at a time,
// before the red counts. All green alone → the gate is green ("failed only under load", .hx/flaky.json); any red
// alone → red as before, the alone-run's output in the fix issue; more than 5 failed files → red, no rerun.
// Real git (a local bare origin), fake gh and claude, and a fake test command that records its calls.
import { E2E, pooled, alive } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-gr-'));
const stateFile = path.join(tmp, 'board.json');
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_RTDD_BIN = path.join(here, 'fakes', 'rtdd.mjs');
process.env.HX_FAKE_STATE = stateFile;
process.env.HX_FAKE_DIR = path.join(tmp, 'sessions');
mkdirSync(process.env.HX_FAKE_DIR);

const { runPool } = await import('../src/pool.ts');
const { DEFAULTS } = await import('../src/config.ts');
const { readGate, readGateRuns, runGate } = await import('../src/gate.ts');
const { readFlaky } = await import('../src/flaky.ts');

const gitId = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const origin = path.join(tmp, 'origin.git');
const root = path.join(tmp, 'app');
git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
git(tmp, 'clone', '-q', origin, root);
mkdirSync(path.join(root, 't'));
writeFileSync(path.join(root, 'README.md'), 'app\n');
git(root, 'add', '-A');
git(root, ...gitId, 'commit', '-q', '-m', 'init');
git(root, 'push', '-q', 'origin', 'HEAD:main');
const stateDir = path.join(root, '.hx');
mkdirSync(stateDir);
const exclude = path.join(root, '.git', 'info', 'exclude');
writeFileSync(exclude, readFileSync(exclude, 'utf8') + '/.hx/\n');

/** main's test files: t/<name> holding its kind (`ok`, `load` fails only with others, `fail` fails alone too while
 *  BROKEN exists, `hang` hangs alone); `null` removes one. BROKEN at the root is set the same way. */
function setMain(files: Record<string, string | null>) {
  git(root, 'pull', '-q', 'origin', 'main');
  for (const [name, kind] of Object.entries(files)) {
    const f = path.join(root, name);
    if (kind === null) rmSync(f, { force: true }); else writeFileSync(f, kind + '\n');
  }
  git(root, 'add', '-A');
  git(root, ...gitId, 'commit', '-q', '--allow-empty', '-m', 'files');
  git(root, 'push', '-q', 'origin', 'HEAD:main');
}

const fwd = (p: string) => p.replace(/\\/g, '/');
const calls = path.join(tmp, 'calls.jsonl');
const pidFile = path.join(tmp, 'hang.pid');
const fake = path.join(tmp, 'fake-test.mjs');
// the files given, or all of t/ (the suite, in parallel); the spec reporter's `✖ <file> (…ms)` for each failed file
writeFileSync(fake, `import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, conc: process.env.HX_TEST_CONCURRENCY ?? null }) + '\\n');
const files = args.length ? args : readdirSync('t').sort().map((f) => 't/' + f);
const broken = existsSync('BROKEN');
let bad = 0;
for (const f of files) {
  const kind = readFileSync(f, 'utf8').trim();
  if (kind === 'hang' && args.length) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1e3); continue; }
  const fails = args.length ? kind === 'fail' && broken : kind === 'load' || kind === 'hang' || (kind === 'fail' && broken);
  console.log((fails ? '✖ ' : '✔ ') + f + ' (1.5ms)');
  if (fails && args.length) console.log('ALONE FAILURE in ' + f + ': expected 1, got 2');
  if (fails) bad++;
}
if (bad) console.log('ℹ fail ' + bad);
if (!args.length || !files.some((f) => readFileSync(f, 'utf8').trim() === 'hang')) process.exit(bad ? 1 : 0);
`);
const GATE = `node "${fwd(fake)}"`;
const readCalls = (): { args: string[]; conc: string | null }[] => {
  try { return readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const project = () => ({ root, stateDir, config: { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: path.join(tmp, 'wt'),
  claudeBin: path.join(here, 'fakes', 'claude.mjs'), maxIterations: 3, pollSeconds: 1, audit: false, gateCommand: GATE } });
async function runLogged() {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(m); orig(m); };
  const rc = await pooled((signal) => runPool(project(), { workers: 1, watch: false, dryRun: false, signal })).finally(() => { console.log = orig; });
  return { rc, lines };
}
const fixIssues = () => JSON.parse(readFileSync(stateFile, 'utf8')).issues.filter((i: any) => /^Default branch is red/.test(i.title));

test('a file that fails only with the others: the gate is green, logs "failed only under load", files no issue, records .hx/flaky.json', E2E, async () => {
  setMain({ 't/a.test.js': 'load', 't/b.test.js': 'ok' });
  rmSync(calls, { force: true });
  writeFileSync(stateFile, JSON.stringify({ comments: [], prs: [], issues: [] }));
  const { rc, lines } = await runLogged();
  assert.equal(rc, 0, lines.join('\n'));
  const g = readGate(stateDir).last!;
  assert.equal(g.ok, true, lines.join('\n'));
  assert.deepEqual(g.underLoad, ['t/a.test.js']);
  assert.ok(lines.some((l) => l.includes(`gate green ✓ at ${g.sha.slice(0, 7)} (1 file(s) failed only under load: t/a.test.js)`)), lines.join('\n'));
  assert.ok(!lines.some((l) => /gate RED/.test(l)), lines.join('\n'));
  assert.equal(fixIssues().length, 0, 'no red issue');
  // the suite once, then the failed file alone with HX_TEST_CONCURRENCY=1
  const c = readCalls();
  assert.deepEqual(c.map((x) => x.args), [[], ['t/a.test.js']]);
  assert.equal(c[1].conc, '1');
  const f = readFlaky(stateDir).underLoad;
  assert.equal(f.length, 1);
  assert.equal(f[0].file, 't/a.test.js');
  assert.equal(f[0].sha, g.sha);
  assert.ok(!Number.isNaN(Date.parse(f[0].at)), f[0].at);
  // recorded as a green run
  assert.equal(readGateRuns(stateDir).at(-1)?.ok, true);
  const trees = readFileSync(path.join(stateDir, 'tested-trees.jsonl'), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(trees.at(-1)!).ok, true);
});

test('a file that fails alone too: red as before, the fix issue holds its alone-run output; green again after the fix', E2E, async () => {
  setMain({ 't/c.test.js': 'fail', BROKEN: 'x' });
  rmSync(calls, { force: true });
  rmSync(path.join(stateDir, 'flaky.json'), { force: true }); // the records of the test before do not count here
  writeFileSync(stateFile, JSON.stringify({ comments: [], prs: [], issues: [] }));
  const { rc, lines } = await runLogged();
  assert.equal(rc, 0, lines.join('\n'));
  assert.ok(lines.some((l) => /gate RED ✗/.test(l)), lines.join('\n'));
  const fixes = fixIssues();
  assert.equal(fixes.length, 1, 'one red issue');
  assert.match(fixes[0].body, /ALONE FAILURE in t\/c\.test\.js: expected 1, got 2/);
  assert.match(fixes[0].body, /`t\/c\.test\.js` alone \(tail\)/);
  assert.match(fixes[0].body, /Passed alone \(failed only under load\): `t\/a\.test\.js`/);
  assert.match(fixes[0].body, /## Blocked by\nNone\n$/);
  // the first gate ran the suite, then a and c alone (in the order they failed)
  assert.deepEqual(readCalls().slice(0, 3).map((x) => x.args), [[], ['t/a.test.js'], ['t/c.test.js']]);
  // the fix removed BROKEN: c passes, a still fails only with the others
  assert.ok(lines.some((l) => /gate green ✓ again at \w{7} \(1 file\(s\) failed only under load: t\/a\.test\.js\)$/.test(l)), lines.join('\n'));
  assert.equal(readGate(stateDir).last?.ok, true);
});

test('more than 5 failed files: red with no rerun (the test command ran once)', E2E, async () => {
  const six: Record<string, string> = {};
  for (let i = 1; i <= 6; i++) six[`t/m${i}.test.js`] = 'load';
  setMain({ ...six, 't/a.test.js': null, 't/b.test.js': null, 't/c.test.js': null });
  rmSync(calls, { force: true });
  const r = await runGate(root, path.join(tmp, 'wt'), 'main', GATE, 120_000);
  assert.equal(r.ok, false, r.output);
  assert.equal(r.underLoad, undefined);
  assert.equal(r.alone, undefined);
  assert.equal(readCalls().length, 1, JSON.stringify(readCalls()));
});

test('exactly 5 failed files, all green alone: each runs again alone and the gate is green', E2E, async () => {
  setMain({ 't/m6.test.js': null });
  rmSync(calls, { force: true });
  const r = await runGate(root, path.join(tmp, 'wt'), 'main', GATE, 120_000);
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(r.underLoad, [1, 2, 3, 4, 5].map((i) => `t/m${i}.test.js`));
  assert.deepEqual(readCalls().map((x) => x.args.length), [0, 1, 1, 1, 1, 1]);
});

test('Ctrl+C during the alone-rerun: the result is aborted and the alone-run is killed', E2E, async () => {
  setMain({ 't/m1.test.js': null, 't/m2.test.js': null, 't/m3.test.js': null, 't/m4.test.js': null, 't/m5.test.js': null, 't/h.test.js': 'hang' });
  rmSync(pidFile, { force: true });
  const ac = new AbortController();
  const poll = setInterval(() => { if (existsSync(pidFile)) { clearInterval(poll); ac.abort(); } }, 50);
  const r = await runGate(root, path.join(tmp, 'wt'), 'main', GATE, 120_000, ac.signal).finally(() => clearInterval(poll));
  await r.killed;
  assert.equal(r.aborted, true);
  assert.equal(r.ok, false);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0 && !alive(pid), `the alone-run ${pid} is not left running`);
});

// ---- the "fails under load" issue (#503) ----
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const underLoadIssues = () => JSON.parse(readFileSync(stateFile, 'utf8')).issues.filter((i: any) => / fails under load$/.test(i.title));

test('the third "failed only under load" within 7 days files one "fails under load" issue that blocks nothing; a fourth files no second', E2E, async () => {
  setMain({ 't/h.test.js': null, 't/a.test.js': 'load', 't/b.test.js': 'ok', 't/c.test.js': null, BROKEN: null });
  writeFileSync(path.join(stateDir, 'flaky.json'), JSON.stringify({ underLoad: [
    { file: 't/a.test.js', sha: 'aaaa1111', at: ago(6) }, { file: 't/b.test.js', sha: 'bbbb0000', at: ago(5) }, { file: 't/a.test.js', sha: 'aaaa2222', at: ago(1) }] }));
  writeFileSync(stateFile, JSON.stringify({ comments: [], prs: [], issues: [{ number: 1, title: 'task 1', body: '', state: 'OPEN', labels: [DEFAULTS.labels.ready] }] }));
  const { rc, lines } = await runLogged();
  assert.equal(rc, 0, lines.join('\n'));
  const filed = underLoadIssues();
  assert.equal(filed.length, 1, lines.join('\n'));
  const u = filed[0];
  assert.equal(u.title, 'test t/a.test.js fails under load');
  assert.deepEqual(u.labels, [DEFAULTS.labels.ready], 'an ordinary issue: no gate-fix label');
  assert.match(u.body, /aaaa1111/);
  assert.match(u.body, /aaaa2222/);
  assert.match(u.body, /passes alone but fails in the parallel suite under load/);
  assert.ok(lines.some((l) => new RegExp(`gate: filed #${u.number} — t/a\.test\.js failed only under load 3 times in 7 days`).test(l)), lines.join('\n'));
  // it blocks nothing: the gate stays green, no fix issue, no red issue, and #1 was still claimed and done
  assert.ok(!lines.some((l) => /gate RED/.test(l)), lines.join('\n'));
  assert.equal(fixIssues().length, 0);
  const g = readGate(stateDir);
  assert.equal(g.last?.ok, true);
  assert.equal(g.fixIssue, undefined);
  const s = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(s.issues.find((i: any) => i.number === 1).state, 'CLOSED', lines.join('\n'));
  assert.ok(lines.some((l) => /\[#1\] impl:/.test(l)), lines.join('\n'));
  const f = readFlaky(stateDir);
  assert.deepEqual(f.filed?.map((x) => [x.file, x.issue]), [['t/a.test.js', u.number]]);
  // the gate ran again after each merge: a fourth (and later) failure of the same file, still one issue
  assert.ok(f.underLoad.filter((x) => x.file === 't/a.test.js').length >= 4, JSON.stringify(f.underLoad));
  // and a later run with the file failing only under load again files no second issue either
  const again = await runLogged();
  assert.equal(again.rc, 0, again.lines.join('\n'));
  assert.equal(underLoadIssues().length, 1, again.lines.join('\n'));
});

test('three "failed only under load" spread over more than 7 days file no issue', E2E, async () => {
  writeFileSync(path.join(stateDir, 'flaky.json'), JSON.stringify({ underLoad: [
    { file: 't/a.test.js', sha: 'aaaa1111', at: ago(10) }, { file: 't/a.test.js', sha: 'aaaa2222', at: ago(5) }] }));
  writeFileSync(stateFile, JSON.stringify({ comments: [], prs: [], issues: [] }));
  const { rc, lines } = await runLogged();
  assert.equal(rc, 0, lines.join('\n'));
  assert.equal(readGate(stateDir).last?.underLoad?.[0], 't/a.test.js', lines.join('\n'));
  assert.equal(readFlaky(stateDir).underLoad.length, 3);
  assert.equal(underLoadIssues().length, 0, lines.join('\n'));
  assert.equal(readFlaky(stateDir).filed, undefined);
});
