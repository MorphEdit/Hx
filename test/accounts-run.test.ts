// End to end (#491): every claude session hx run starts runs on one chosen account (CLAUDE_CONFIG_DIR), named in
// live.json, the usage records and the per-issue log; readings are recorded per account; the budget gate tries the
// next account before it skips. Real git, fake gh and fake claude; the account folders are temporary folders under
// the temporary HX_HOME test/isolate.ts sets, never the real home.
import { E2E, pooled } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeBudget } from './budget-fixture.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-'));
const stateFile = path.join(tmp, 'board.json');
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_FAKE_STATE = stateFile;
delete process.env.CLAUDE_CONFIG_DIR; // the shell's own: only the test that is about it sets one

const { runPool } = await import('../src/pool.ts');
const { DEFAULTS, saveConfig } = await import('../src/config.ts');
const { accountStateFile, accountsStateDir, readAccountState, recordReading } = await import('../src/accounts.ts');
const { registerAgent } = await import('../src/agents/index.ts');
const { claude } = await import('../src/agents/claude.ts');
const { readLive } = await import('../src/runstate.ts');

const HOME = process.env.HX_HOME!;
assert.ok(HOME.startsWith(os.tmpdir()) || HOME.includes('hx-home-'), 'HX_HOME is a temporary folder');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const L = DEFAULTS.labels;
const origin = path.join(tmp, 'origin.git');
const root = path.join(tmp, 'app');
git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
git(tmp, 'clone', '-q', origin, root);
git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
git(root, 'push', '-q', 'origin', 'HEAD:main');
const stateDir = path.join(root, '.hx');
const ACC1 = path.join(HOME, '.claude-acc1'), ACC2 = path.join(HOME, '.claude-acc2');
const ACCOUNTS = [{ name: 'acc1', configDir: '~/.claude-acc1' }, { name: 'acc2', configDir: '~/.claude-acc2' }];
let run = 0;

/** A fresh board (issue #1, body `body`), state dir, fake-session dir and account folders; the project to run. */
function setup(extra: Record<string, unknown> = {}, body = '') {
  run++;
  // a test that stopped mid-session keeps its impl worktree and branch: the next test starts from main again
  for (const l of git(root, 'worktree', 'list', '--porcelain').split(/\r?\n/))
    if (l.startsWith('worktree ') && path.resolve(l.slice(9)).toLowerCase() !== path.resolve(root).toLowerCase()) git(root, 'worktree', 'remove', '--force', l.slice(9));
  try { git(root, 'branch', '-D', 'issue/1'); } catch {}
  try { git(root, 'push', '-q', 'origin', '--delete', 'issue/1'); } catch {}
  writeFileSync(stateFile, JSON.stringify({ comments: [], issues: [{ number: 1, title: 'task 1', body, state: 'OPEN', labels: [L.ready] }] }));
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(accountsStateDir(), { recursive: true, force: true });
  for (const d of [ACC1, ACC2]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
  process.env.HX_FAKE_DIR = path.join(tmp, `sessions-${run}`);
  mkdirSync(process.env.HX_FAKE_DIR);
  return { root, stateDir, config: { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: path.join(tmp, `wt${run}`),
    claudeBin: path.join(here, 'fakes', 'claude.mjs'), maxIterations: 3, pollSeconds: 1, audit: false, gate: false, ...extra } };
}

async function capture(fn: () => Promise<number>): Promise<{ rc: number; lines: string[] }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  try { return { rc: await fn(), lines }; } finally { console.log = orig; }
}
const runOnce = (p: ReturnType<typeof setup>) => capture(() => pooled((signal) => runPool(p as any, { workers: 1, watch: false, dryRun: false, signal })));

/** Every turn's recorded env (the fake's `<sid>.env-<turn>.json`), with its session id. */
const envs = () => readdirSync(process.env.HX_FAKE_DIR!).filter((f) => /\.env-\d+\.json$/.test(f))
  .map((f) => ({ sid: f.split('.')[0], ...JSON.parse(readFileSync(path.join(process.env.HX_FAKE_DIR!, f), 'utf8')) }));
const usage = () => readFileSync(path.join(stateDir, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const lower = (p: string | null) => p && path.resolve(p).toLowerCase();
const until = async (cond: () => boolean) => { while (!cond()) await new Promise((r) => setTimeout(r, 50)); };

test('without accounts: no CLAUDE_CONFIG_DIR in the spawned env, no account in usage or live.json, hx status as before', E2E, async () => {
  const p = setup();
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 0, lines.join('\n'));
  const e = envs();
  assert.ok(e.length >= 2, 'the impl session ran');
  for (const x of e) assert.equal(x.configDir, null, 'hx adds no CLAUDE_CONFIG_DIR');
  for (const u of usage()) assert.ok(!('account' in u), JSON.stringify(u));
  assert.ok(!lines.some((l) => /account/i.test(l)), lines.join('\n'));
  assert.ok(!existsSync(accountsStateDir()), 'no account state is written');
  // hx status: the same lines as with a live.json written before accounts existed (no account key anywhere)
  saveConfig(stateDir, p.config as any);
  const live = { pid: process.pid, startedAt: new Date().toISOString(), repo: 'me/app', workers: 1,
    sessions: [{ key: 'issue:1', number: 1, kind: 'impl', title: 'task 1', since: new Date().toISOString(), turn: 1, tokens: 10 }],
    rateLimit: { status: 'allowed', utilization: 0.4, resetsAt: 4102444800, type: 'five_hour', at: new Date().toISOString() } };
  writeFileSync(path.join(stateDir, 'live.json'), JSON.stringify(live));
  const status = () => {
    const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'hx.mjs'), 'status'], { cwd: root, encoding: 'utf8', env: process.env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.replace(/\d+[smhd]\b/g, 'T'); // the ages tick between the two calls
  };
  const out = status();
  assert.match(out, /^usage {4}five_hour: 40% used, allowed/m, out);
  assert.match(out, /#1 +impl/, out);
  assert.doesNotMatch(out, /account|CLAUDE_CONFIG_DIR/i, out);
  writeFileSync(path.join(stateDir, 'live.json'), JSON.stringify(live)); // unchanged input, unchanged output
  assert.equal(status(), out);
});

test('two accounts: the session runs on the chosen account; live.json, usage, the per-issue log and its checkpoint name it', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS }, 'HOLD');
  const hold = path.join(tmp, `release-${run}`);
  process.env.FAKE_CLAUDE_HOLD = hold;
  const stop = new AbortController();
  try {
    const done = capture(() => pooled((signal) => runPool(p as any, { workers: 1, watch: false, dryRun: false, signal }), stop.signal));
    await until(() => existsSync(path.join(process.env.HX_FAKE_DIR!, 'held-1')));
    const s = readLive(stateDir)!.sessions.find((x) => x.number === 1);
    assert.equal(s?.account, 'acc1', JSON.stringify(readLive(stateDir)));
    stop.abort(); // a checkpoint turn follows: on the session's account
    const { lines } = await done;
    assert.ok(lines.some((l) => /\[#1\] impl session: account acc1$/.test(l)), lines.join('\n'));
    const e = envs();
    assert.ok(e.some((x) => x.checkpoint), 'the checkpoint turn ran');
    for (const x of e) assert.equal(lower(x.configDir), lower(ACC1), JSON.stringify(x));
    const u = usage();
    assert.ok(u.some((r) => r.role === 'checkpoint'), JSON.stringify(u));
    for (const r of u) assert.equal(r.account, 'acc1', JSON.stringify(r));
  } finally { delete process.env.FAKE_CLAUDE_HOLD; }
});

test('two accounts: with readings that make acc2 the less used, the session runs on acc2', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  recordReading(ACCOUNTS[0], 'five_hour', { utilization: 0.6, resetsAt: reset });
  recordReading(ACCOUNTS[1], 'seven_day', { utilization: 0.2, resetsAt: reset });
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 0, lines.join('\n'));
  assert.ok(lines.some((l) => /\[#1\] impl session: account acc2$/.test(l)), lines.join('\n'));
  for (const x of envs()) assert.equal(lower(x.configDir), lower(ACC2));
  for (const r of usage()) assert.equal(r.account, 'acc2');
});

test('a rate-limit reading during an acc1 session lands in acc1\'s state only, and in the repo readings with its account', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS });
  writeFileSync(path.join(ACC1, 'fake-answer.json'), JSON.stringify({ answer: 'allowed', utilization: 0.3, window: 'five_hour', resetsAt: 4102444800 }));
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 0, lines.join('\n'));
  assert.deepEqual(Object.keys(readAccountState(ACC1).windows), ['five_hour']);
  assert.equal(readAccountState(ACC1).windows.five_hour.utilization, 0.3);
  assert.equal(readAccountState(ACC1).name, 'acc1');
  assert.ok(!existsSync(accountStateFile(ACC2)), 'nothing written for acc2');
  const readings = readFileSync(path.join(stateDir, 'usage-readings.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(readings.map((r) => [r.window, r.utilization, r.account]), [['five_hour', 0.3, 'acc1']]);
});

/** writeBudget's fixture (calibrated at $1 per 1%) once per account, each at its own `used`, every line naming it. */
function budgetPerAccount(used: Record<string, number>) {
  const reset = Math.floor(Date.now() / 1000) + 3600, readings: string[] = [], recs: string[] = [];
  for (const [name, u] of Object.entries(used)) {
    const d = path.join(tmp, `budget-${run}-${name}`);
    writeBudget(d, { used: u, resetsAt: reset });
    const tag = (f: string) => readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.stringify({ ...JSON.parse(l), account: name }));
    readings.push(...tag('usage-readings.jsonl'));
    recs.push(...tag('usage.jsonl').map((l) => l.replace(/"sessionId":"s/, `"sessionId":"${name}-s`)));
  }
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, 'usage-readings.jsonl'), readings.join('\n') + '\n');
  writeFileSync(path.join(stateDir, 'usage.jsonl'), recs.join('\n') + '\n');
}

test('budget gate with accounts: an action that does not fit acc1 runs on acc2 when it fits there', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS });
  budgetPerAccount({ acc1: 0.88, acc2: 0.5 }); // impl needs ~3%: 88 + 3 > 90 on acc1, fits on acc2
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 0, lines.join('\n'));
  assert.ok(!lines.some((l) => /budget: not starting/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /\[#1\] impl session: account acc2$/.test(l)), lines.join('\n'));
  for (const x of envs()) assert.equal(lower(x.configDir), lower(ACC2));
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).issues[0].state, 'CLOSED');
});

test('budget gate with accounts: an action that fits no account is skipped, logged once', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS });
  budgetPerAccount({ acc1: 0.88, acc2: 0.89 });
  const stop = new AbortController();
  const lines: string[] = [];
  const orig = console.log;
  let timer: NodeJS.Timeout | undefined;
  console.log = (m: string) => { lines.push(String(m)); if (!timer && /budget: not starting/.test(m)) timer = setTimeout(() => stop.abort(), 2500); };
  try { await pooled((signal) => runPool(p as any, { workers: 1, watch: false, dryRun: false, signal }), stop.signal); }
  finally { console.log = orig; clearTimeout(timer); }
  assert.equal(lines.filter((l) => l.endsWith('budget: not starting #1 impl — needs ~3% of five_hour, 88% used, cap 90% on acc1; it fits no account')).length, 1, lines.join('\n'));
  assert.ok(!lines.some((l) => /impl session: account/.test(l)), 'not claimed');
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).issues[0].labels, [L.ready]);
});

test('the shell\'s CLAUDE_CONFIG_DIR: one line, and the session still gets its account\'s folder', E2E, async () => {
  const p = setup({ accounts: ACCOUNTS });
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'shell-claude');
  try {
    const { rc, lines } = await runOnce(p);
    assert.equal(rc, 0, lines.join('\n'));
    assert.equal(lines.filter((l) => /accounts: CLAUDE_CONFIG_DIR is set in this shell/.test(l)).length, 1, lines.join('\n'));
    for (const x of envs()) assert.equal(lower(x.configDir), lower(ACC1));
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

test('an agent CLI other than claude: accounts are ignored with one line, no CLAUDE_CONFIG_DIR', E2E, async () => {
  registerAgent({ ...claude, name: 'other', accountEnv: undefined });
  const p = setup({ accounts: ACCOUNTS, agentCli: 'other' });
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 0, lines.join('\n'));
  assert.equal(lines.filter((l) => /accounts: ignored — agentCli is other/.test(l)).length, 1, lines.join('\n'));
  assert.ok(!lines.some((l) => /session: account/.test(l)), lines.join('\n'));
  for (const x of envs()) assert.equal(x.configDir, null);
  for (const r of usage()) assert.ok(!('account' in r));
});

test('hx run with accounts whose folders are all missing stops before claiming', E2E, async () => {
  const p = setup({ accounts: [{ name: 'gone', configDir: '~/.claude-gone' }] });
  const { rc, lines } = await runOnce(p);
  assert.equal(rc, 2);
  assert.ok(lines.some((l) => /STOPPED: no account folder exists/.test(l)), lines.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).issues[0].labels, [L.ready]);
});
