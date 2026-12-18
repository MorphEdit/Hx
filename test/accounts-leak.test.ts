// No credential leaks (#501, PRD #487 AC 22): a marker string planted in the fake .credentials.json (and .claude.json)
// of two accounts reaches no output hx writes — hx run with a limit and a resume on the other account, hx status, the
// dashboard JSON, hx doctor, hx accounts, hx accounts share --yes and unshare --yes. Real git, fake gh and fake claude;
// every folder is a temporary one under the HX_HOME test/isolate.ts sets. The first-share backup under
// ~/.hx/backups/ is a byte copy of the account folders by design and is not searched.
import { E2E, pooled } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-leak-'));
const stateFile = path.join(tmp, 'board.json');
const ghLog = path.join(tmp, 'gh.log');
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_FAKE_STATE = stateFile;
process.env.HX_FAKE_GH_LOG = ghLog;
delete process.env.CLAUDE_CONFIG_DIR;

const { runPool } = await import('../src/pool.ts');
const { DEFAULTS, saveConfig } = await import('../src/config.ts');
const { status, accountsCmd, accountsShareCmd, accountsUnshareCmd } = await import('../src/cli.ts');
const { dashboardState } = await import('../src/dashboard.ts');
const { doctor, render } = await import('../src/doctor.ts');
const { backupsDir } = await import('../src/accounts.ts');

const HOME = process.env.HX_HOME!;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const L = DEFAULTS.labels;

test('a marker in two accounts\' .credentials.json reaches no output: run (limit + resume), status, dashboard, doctor, accounts, share, unshare', E2E, async () => {
  const MARKER = `HXLEAK${randomBytes(12).toString('hex')}`;
  const origin = path.join(tmp, 'origin.git'), root = path.join(tmp, 'app'), stateDir = path.join(root, '.hx');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, root);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(root, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(stateFile, JSON.stringify({ login: 'me', comments: [], prs: [], issues: [
    { number: 1, title: 'task 1', body: '', state: 'OPEN', labels: [L.ready] },
    { number: 2, title: 'task 2', body: '', state: 'OPEN', labels: [L.ready] },
  ] }));
  const ACC1 = path.join(HOME, '.claude-acc1'), ACC2 = path.join(HOME, '.claude-acc2'), STORE = path.join(HOME, '.claude');
  for (const d of [ACC1, ACC2]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: MARKER, refreshToken: `${MARKER}-r` } }));
    writeFileSync(path.join(d, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `${MARKER}@example.com` } }));
    writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ from: path.basename(d) }));
  }
  // projects shared with the store so the session cut off on acc1 resumes on acc2
  mkdirSync(path.join(STORE, 'projects'), { recursive: true });
  for (const d of [ACC1, ACC2]) symlinkSync(path.join(STORE, 'projects'), path.join(d, 'projects'), 'junction');
  writeFileSync(path.join(ACC1, 'fake-answer.json'), JSON.stringify({ answer: 'rejected', mid: true }));
  process.env.HX_FAKE_DIR = path.join(tmp, 'sessions');
  mkdirSync(process.env.HX_FAKE_DIR);
  process.env.FAKE_CLAUDE_SPAWNS = path.join(process.env.HX_FAKE_DIR, 'spawns.jsonl');
  const config = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: path.join(tmp, 'wt'),
    claudeBin: path.join(here, 'fakes', 'claude.mjs'), maxIterations: 3, pollSeconds: 1, audit: false, gate: false, sizeCheck: false,
    accounts: [{ name: 'acc1', configDir: '~/.claude-acc1' }, { name: 'acc2', configDir: '~/.claude-acc2' }] };
  saveConfig(stateDir, config as any);
  const p = { root, stateDir, config };

  // every line hx prints, on stdout and stderr, through every step
  const printed: string[] = [];
  const log = console.log, error = console.error, warn = console.warn;
  const outWrite = process.stdout.write.bind(process.stdout), errWrite = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => { printed.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { printed.push(a.map(String).join(' ')); };
  console.warn = (...a: unknown[]) => { printed.push(a.map(String).join(' ')); };
  (process.stdout as any).write = (c: any, ...rest: any[]) => { printed.push(String(c)); return outWrite(c, ...rest); };
  (process.stderr as any).write = (c: any, ...rest: any[]) => { printed.push(String(c)); return errWrite(c, ...rest); };
  let dashboard = '';
  const lives: string[] = [];
  try {
    // hx run: acc1 is cut off mid-session (rejected), the session resumes on acc2; the second issue runs too
    // live.json is removed when the run ends: every version of it seen while the run goes is searched
    let running = true;
    const sampler = (async () => {
      const f = path.join(stateDir, 'live.json');
      while (running) {
        try { const t = readFileSync(f, 'utf8'); if (t && !lives.includes(t)) lives.push(t); } catch {}
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    let rc: number;
    try { rc = await pooled((signal) => runPool(p as any, { workers: 1, watch: false, dryRun: false, signal })); }
    finally { running = false; await sampler; }
    assert.equal(rc, 0);
    assert.ok(printed.some((l) => /acc1 hit its usage limit — resuming the session on acc2/.test(l)), 'a limit and a resume happened');
    assert.equal(await status(p as any, { github: false, procs: async () => [] }), 0);
    dashboard = JSON.stringify(dashboardState(p as any, () => ({}), Date.now()));
    const doc = await doctor({ cwd: root, skipRtdd: true });
    printed.push(render(doc.checks));
    assert.ok(doc.checks.some((c) => c.label === 'account acc1 logged in'), 'the per-account checks ran');
    assert.equal(await accountsCmd([], p as any), 0);
    assert.equal(await accountsShareCmd(['--yes'], p as any), 0);
    assert.equal(await accountsCmd([], p as any), 0);
    printed.push(render((await doctor({ cwd: root, skipRtdd: true })).checks));
    assert.equal(await accountsUnshareCmd(['--yes'], p as any), 0);
  } finally {
    console.log = log; console.error = error; console.warn = warn;
    (process.stdout as any).write = outWrite; (process.stderr as any).write = errWrite;
  }
  assert.ok(printed.some((l) => /done/.test(l)) && printed.some((l) => /backup: acc1, acc2 copied in full/.test(l)), printed.join('\n'));
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).issues.filter((i: any) => i.state === 'CLOSED').length, 2);

  // every file to search: the repo's .hx (run.log, live.json, the logs, usage), the hx home's .hx (the account states,
  // accounts-shared.json, repos.json) but its backups, the fake gh board (every issue, comment and PR body) and its call log
  const files: string[] = [];
  const walk = (dir: string, skip: (p: string) => boolean = () => false) => {
    for (const n of readdirSync(dir)) {
      const f = path.join(dir, n);
      if (skip(f)) continue;
      const st = lstatSync(f);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(f, skip); else files.push(f);
    }
  };
  walk(stateDir);
  const backups = path.resolve(backupsDir()).toLowerCase();
  walk(path.join(HOME, '.hx'), (f) => path.resolve(f).toLowerCase() === backups);
  files.push(stateFile, ghLog);
  // the store and what is left in each account folder but the two per-account files: nothing was copied out of them
  walk(STORE);
  for (const d of [ACC1, ACC2]) walk(d, (f) => path.dirname(f) === d && ['.credentials.json', '.claude.json'].includes(path.basename(f)));
  const must = ['run.log', 'accounts-shared.json', 'board.json', 'gh.log'];
  for (const m of must) assert.ok(files.some((f) => path.basename(f) === m), `${m} is searched`);
  assert.ok(files.some((f) => f.includes(`${path.sep}accounts${path.sep}`)), 'the account state files are searched');
  assert.ok(existsSync(backupsDir()), 'the first share made its backup (not searched)');

  const hits = files.filter((f) => readFileSync(f).includes(MARKER));
  assert.deepEqual(hits, [], 'files with the marker');
  assert.ok(!printed.join('\n').includes(MARKER), 'the printed output has the marker');
  assert.ok(!dashboard.includes(MARKER), 'the dashboard JSON has the marker');
  assert.ok(lives.some((t) => /"account"\s*:\s*"acc2"/.test(t)), 'live.json was seen with a session on acc2');
  assert.ok(!lives.some((t) => t.includes(MARKER)), 'live.json has the marker');
  // the files are still where they were, unchanged (never moved or rewritten)
  for (const d of [ACC1, ACC2]) assert.ok(readFileSync(path.join(d, '.credentials.json'), 'utf8').includes(MARKER));
});
