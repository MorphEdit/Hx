// Each account in hx status, hx accounts and the dashboards (#496): the pure rows from the account states and the
// runner's live.json, their text, the status block (none without accounts), the dashboard JSON and pages (fake DOM),
// the fleet's machine rows deduped by folder, and the docs.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, text } from './fakedom.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-accst-'));
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_FAKE_STATE = path.join(tmp, 'board.json');
writeFileSync(process.env.HX_FAKE_STATE, JSON.stringify({ login: 'me', comments: [], prs: [], issues: [] }));
const acc = await import('../src/accounts.ts');
const { accountRows, accountLines, accountRowText, machineAccountRows, readAccountRows, recordReading, writeAccountHold, resetText } = acc;
const { status, accountsCmd, main } = await import('../src/cli.ts');
const { dashboardState, serveFleetDashboard } = await import('../src/dashboard.ts');
const { DEFAULTS } = await import('../src/config.ts');

const NOW = Date.parse('2026-12-18T10:00:00Z');
const H = 3_600_000;
const sec = (ms: number) => ms / 1000;
const A = [{ name: 'acc1', configDir: '~/.claude-acc1' }, { name: 'acc2', configDir: '~/.claude-acc2' }, { name: 'acc3', configDir: '~/.claude-acc3' }];
const state = (windows: Record<string, { utilization: number; resetsAt: number }>, hold?: { until: number; reason: string }) =>
  ({ configDir: 'x', windows: Object.fromEntries(Object.entries(windows).map(([k, v]) => [k, { ...v, at: NOW }])), ...(hold ? { hold } : {}) });

test('accountRows: 5h and 7d %, resets, hold from the state, restart from live.json, sessions; no reading or a passed reset is null', E2E, () => {
  const states: Record<string, any> = {
    acc1: state({ five_hour: { utilization: 0.424, resetsAt: sec(NOW + 2 * H) }, seven_day: { utilization: 0.1, resetsAt: sec(NOW + 50 * H) } },
      { until: NOW + 2 * H, reason: 'usage limit reached' }),
    acc2: state({ five_hour: { utilization: 0.9, resetsAt: sec(NOW - 1) } }, { until: NOW - 1, reason: 'old' }), // reset and hold passed
  };
  const live = { sessions: [{ key: 'issue:12', number: 12, kind: 'impl', account: 'acc1' }, { key: 'prd:4', number: 4, kind: 'review', account: 'acc1' },
    { key: 'issue:9', number: 9, kind: 'impl' }, null, { account: 'acc2' }],
    accountHolds: [{ account: 'acc3', reason: 'login failed', until: 'restart', since: 'x' }, 7, null] };
  const rows = accountRows(A, (a) => states[a.name], live, NOW);
  assert.deepEqual(rows.map((r) => r.name), ['acc1', 'acc2', 'acc3']);
  assert.deepEqual(rows[0].fiveHour, { pct: 42, resetsAt: NOW + 2 * H });
  assert.deepEqual(rows[0].sevenDay, { pct: 10, resetsAt: NOW + 50 * H });
  assert.deepEqual(rows[0].held, { until: NOW + 2 * H, reason: 'usage limit reached' });
  assert.deepEqual(rows[0].sessions, [{ number: 12, kind: 'impl' }, { number: 4, kind: 'review' }]);
  assert.deepEqual(rows[1].fiveHour, { pct: null, resetsAt: null }, 'reset passed');
  assert.deepEqual(rows[1].sevenDay, { pct: null, resetsAt: null }, 'no reading');
  assert.equal(rows[1].held, null, 'hold passed');
  assert.deepEqual(rows[1].sessions, []);
  assert.deepEqual(rows[2].held, { until: 'restart', reason: 'login failed' });
  assert.ok(rows[2].configDir.endsWith('.claude-acc3') && path.isAbsolute(rows[2].configDir));
  // no runner up, or a damaged live.json: no sessions, no restart hold, no crash
  for (const l of [null, {}, { sessions: 'x', accountHolds: { account: 'acc3' } }]) {
    const r = accountRows(A, (a) => states[a.name], l as any, NOW);
    assert.deepEqual(r.map((x) => x.sessions.length), [0, 0, 0]);
    assert.equal(r[2].held, null);
  }
});

test('accountRowText and accountLines: "–" for a window without a reading, held until restart (login failed), sessions', E2E, () => {
  const rows = accountRows(A, (a) => a.name === 'acc1' ? state({ five_hour: { utilization: 0.42, resetsAt: sec(NOW + 2 * H) } },
    { until: NOW + 2 * H, reason: 'usage limit reached' }) as any : undefined,
  { sessions: [{ number: 12, kind: 'impl', account: 'acc1' }], accountHolds: [{ account: 'acc2', reason: 'login failed', until: 'restart' }] }, NOW);
  const t = resetText(NOW + 2 * H, NOW);
  assert.equal(accountRowText(rows[0], NOW), `5h 42% resets ${t} · 7d – · held until ${t} (usage limit reached) · 1 session (#12 impl)`);
  assert.equal(accountRowText(rows[1], NOW), '5h – · 7d – · held until restart (login failed) · no session');
  assert.equal(accountRowText(rows[2], NOW), '5h – · 7d – · not held · no session');
  const lines = accountLines(rows, NOW);
  assert.equal(lines[0], `accounts acc1  ${accountRowText(rows[0], NOW)}`);
  assert.equal(lines[1], `         acc2  ${accountRowText(rows[1], NOW)}`);
  assert.deepEqual(accountLines([], NOW), []);
  assert.match(resetText(NOW + 50 * H, NOW), /\S+ \S+ /, 'beyond 24 h: the date too');
  assert.ok(resetText(NOW + 2 * H, NOW).length < resetText(NOW + 50 * H, NOW).length, 'within 24 h: the clock time only');
});

test('accountRows and resetText: zero, a negative use, many decimals, a huge use, a reset beyond the Date range', E2E, () => {
  const row = (utilization: number, resetsAt = sec(NOW + H)) =>
    accountRows([A[0]], () => state({ five_hour: { utilization, resetsAt } }) as any, null, NOW)[0].fiveHour;
  assert.equal(row(0).pct, 0);
  assert.equal(row(0.123456789).pct, 12);
  assert.equal(row(7.5).pct, 750);
  assert.deepEqual(row(-0.2), { pct: null, resetsAt: null });
  assert.deepEqual(row(0.5, 1e20), { pct: null, resetsAt: null });
  assert.deepEqual(row(Number.NaN), { pct: null, resetsAt: null });
  assert.equal(resetText(1e20, NOW), '–');
  const huge = accountRows([A[0]], () => state({}, { until: 1e300, reason: 'x' }) as any, null, NOW)[0];
  assert.equal(accountRowText(huge, NOW), '5h – · 7d – · held until – (x) · no session');
});

test('machineAccountRows: one row per folder (case-insensitive on Windows), sessions of every repo, restart or the latest hold wins', E2E, () => {
  const row = (name: string, dir: string, held: any, sessions: any[]) => ({ name, configDir: dir, fiveHour: { pct: 1, resetsAt: 1 }, sevenDay: { pct: null, resetsAt: null }, held, sessions });
  const m = machineAccountRows([
    [row('acc1', 'C:\\Users\\me\\.claude-acc1', { until: 5, reason: 'a' }, [{ number: 1, kind: 'impl' }]), row('acc2', 'C:\\b', null, [])],
    [row('one', 'c:\\users\\ME\\.claude-acc1\\', { until: 9, reason: 'b' }, [{ number: 2, kind: 'review' }]), row('two', 'C:\\B', { until: 'restart', reason: 'login failed' }, [])],
  ], 'win32');
  assert.deepEqual(m.map((r) => r.name), ['acc1', 'acc2']);
  assert.deepEqual(m[0].sessions, [{ number: 1, kind: 'impl' }, { number: 2, kind: 'review' }]);
  assert.deepEqual(m[0].held, { until: 9, reason: 'b' });
  assert.deepEqual(m[1].held, { until: 'restart', reason: 'login failed' });
  assert.equal(machineAccountRows([], 'win32').length, 0);
});

let n = 0;
function project(o: { accounts?: unknown; live?: object } = {}) {
  const r = path.join(tmp, `app-${++n}`), stateDir = path.join(r, '.hx');
  mkdirSync(stateDir, { recursive: true });
  if (o.live) writeFileSync(path.join(stateDir, 'live.json'), JSON.stringify(o.live));
  const config: any = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main' };
  if (o.accounts !== undefined) config.accounts = o.accounts;
  writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(config));
  return { root: r, stateDir, config };
}
async function capture(f: () => unknown): Promise<{ out: string; err: string; rc: unknown }> {
  const out: string[] = [], err: string[] = [], log = console.log, error = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try { const rc = await f(); return { out: out.join('\n'), err: err.join('\n'), rc }; } finally { console.log = log; console.error = error; }
}
const statusOut = async (p: ReturnType<typeof project>) => {
  const r = await capture(() => status(p as any, { github: false, procs: async () => [] }));
  assert.equal(r.rc, 0, r.err);
  return r.out;
};
const liveOf = (extra: object = {}) => ({ pid: process.pid, startedAt: new Date().toISOString(), repo: 'me/app', workers: 2,
  sessions: [{ key: 'issue:12', number: 12, kind: 'impl', title: 'x', since: new Date().toISOString(), turn: 1, tokens: 0, account: 'acc1' }], ...extra });

/** Readings and a hold for acc1 in the hx home's account state; acc2 has none. */
function seedStates(now = Date.now()) {
  recordReading(A[0], 'five_hour', { utilization: 0.42, resetsAt: sec(now + 2 * H) });
  recordReading(A[0], 'seven_day', { utilization: 0.1, resetsAt: sec(now + 50 * H) });
  writeAccountHold(A[0], { until: now + H, reason: 'usage limit reached' });
}

test('hx status: an accounts block with one row per account (usage, resets, hold incl. restart / login failed, sessions)', E2E, async () => {
  seedStates();
  const p = project({ accounts: A.slice(0, 2), live: liveOf({ accountHolds: [{ account: 'acc2', reason: 'login failed', until: 'restart', since: 'x' }] }) });
  const out = await statusOut(p);
  const l1 = out.split('\n').find((l) => l.startsWith('accounts acc1  '));
  assert.ok(l1, out);
  assert.match(l1!, /^accounts acc1 {2}5h 42% resets .+ · 7d 10% resets .+ · held until .+ \(usage limit reached\) · 1 session \(#12 impl\)$/);
  assert.ok(out.split('\n').includes('         acc2  5h – · 7d – · held until restart (login failed) · no session'), out);
  assert.match(out, /^account {2}acc2 held until restart \(login failed\)$/m, 'the runner\'s line (#492) stays');
  // no runner up: no sessions, no restart hold; the readings and the state's hold still show
  const down = await statusOut(project({ accounts: A.slice(0, 2), live: { ...liveOf(), pid: 2 ** 22 + 1 } }));
  assert.match(down, /^accounts acc1 {2}5h 42% .+ · held until .+ · no session$/m, down);
  assert.ok(down.split('\n').includes('         acc2  5h – · 7d – · not held · no session'), down);
});

test('hx status without accounts: the output is the same as before, account states and live accounts or not', E2E, async () => {
  const plain = project();
  const before = await statusOut(plain);
  seedStates();
  const after = await statusOut(plain);
  assert.equal(after, before);
  assert.doesNotMatch(after, /^accounts /m);
  for (const empty of [[], null]) assert.equal(await statusOut(project({ accounts: empty })), before, JSON.stringify(empty));
});

test('dashboard state: accounts rows with accounts set, the key absent (and the JSON unchanged) without', E2E, () => {
  seedStates();
  const now = Date.now();
  const s = dashboardState(project({ accounts: A.slice(0, 2), live: liveOf() }) as any, () => ({}), now) as any;
  assert.equal(s.accounts.length, 2);
  assert.equal(s.accounts[0].name, 'acc1');
  assert.equal(s.accounts[0].fiveHour.pct, 42);
  assert.equal(s.accounts[0].sevenDay.pct, 10);
  assert.equal(s.accounts[0].held.reason, 'usage limit reached');
  assert.deepEqual(s.accounts[0].sessions, [{ number: 12, kind: 'impl' }]);
  assert.deepEqual(s.accounts[1].fiveHour, { pct: null, resetsAt: null });
  const p = project({ live: liveOf() });
  const without = dashboardState(p as any, () => ({}), now) as any;
  assert.ok(!('accounts' in without));
  const keys = Object.keys(without);
  assert.deepEqual(Object.keys(s).filter((k) => k !== 'accounts'), keys, 'only the accounts key is added');
  for (const empty of [[], null]) assert.ok(!('accounts' in (dashboardState(project({ accounts: empty }) as any, () => ({}), now) as any)));
  // credentials never reach the JSON: nothing is read from the account folder
  assert.ok(!JSON.stringify(s).includes('credentials'));
});

const ROWS = (now: number) => [
  { name: 'acc1', configDir: '/a', fiveHour: { pct: 42, resetsAt: now + 2 * H }, sevenDay: { pct: null, resetsAt: null },
    held: { until: 'restart', reason: 'login failed' }, sessions: [{ number: 12, kind: 'impl' }, { number: 4, kind: 'review' }] },
  { name: '<img src=x onerror=alert(1)>', configDir: '/b', fiveHour: { pct: null, resetsAt: null }, sevenDay: { pct: 7, resetsAt: now + 50 * H },
    held: { until: now + H, reason: 'usage 95% on the five_hour window' }, sessions: [] },
];

test('the dashboard page renders the accounts rows as text (fake DOM), none without accounts', E2E, async () => {
  const html = readFileSync(path.join(here, '..', 'src', 'dashboard.html'), 'utf8');
  const now = Date.now();
  const base = { repo: 'me/app', runner: { running: false }, sessions: [], usage: { byRole: [], byModel: [], byDay: [] }, log: [] };
  const p = page(html, { ...base, accounts: ROWS(now) }, null);
  await p.flush();
  const box = p.root.all().find((e) => e.getAttribute('id') === 'accounts');
  assert.ok(box, 'an accounts table');
  const t = text(box!);
  const at = (ms: number) => new Date(ms).toLocaleString();
  assert.ok(t.includes(`acc142% · resets ${at(now + 2 * H)}–held until restart (login failed)#12 impl, #4 review`), t);
  assert.ok(t.includes(`<img src=x onerror=alert(1)>–7% · resets ${at(now + 50 * H)}held until ${at(now + H)} (usage 95% on the five_hour window)none`), t);
  assert.ok(!box!.all().some((e) => e.tag === 'img'), 'a hostile name stays text');
  const q = page(html, base, null);
  await q.flush();
  assert.ok(!q.root.all().some((e) => e.getAttribute('id') === 'accounts'));
});

test('the fleet page lists the machine\'s accounts (fake DOM); /api/fleet has each repo\'s rows and the machine\'s deduped', E2E, async () => {
  const html = readFileSync(path.join(here, '..', 'src', 'dashboard-fleet.html'), 'utf8');
  const now = Date.now();
  const p = page(html, null, { fleet: { slotsInUse: 0, fleetWorkers: 2, accounts: ROWS(now) }, repos: [] });
  await p.flush();
  const list = p.root.all().find((e) => e.getAttribute('id') === 'accounts');
  assert.ok(list);
  const t = text(list!);
  assert.ok(t.includes(`acc1 · 5h 42% · resets ${new Date(now + 2 * H).toLocaleString()} · 7d – · held until restart (login failed) · #12 impl, #4 review`), t);
  assert.ok(t.includes('not held') === false && t.includes('· none') === false && t.includes('no session'), t);
  const q = page(html, null, { fleet: { slotsInUse: 0, fleetWorkers: 2 }, repos: [] });
  await q.flush();
  assert.ok(!q.root.all().some((e) => e.getAttribute('id') === 'accounts'));

  // the server: two repos naming one folder differently, one repo without accounts
  process.env.HX_HOME = mkdtempSync(path.join(tmp, 'home-'));
  mkdirSync(path.join(process.env.HX_HOME, '.hx'));
  seedStates();
  const r1 = project({ accounts: A.slice(0, 2), live: liveOf() });
  const r2 = project({ accounts: [{ name: 'main', configDir: '~/.claude-acc1' }] });
  const r3 = project();
  writeFileSync(path.join(process.env.HX_HOME, '.hx', 'fleet.json'), JSON.stringify({ repos: [{ root: r1.root }, { root: r2.root }, { root: r3.root }] }));
  const d = await serveFleetDashboard({ port: 0 });
  try {
    const body: any = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: d.port, path: '/api/fleet', headers: { Host: `127.0.0.1:${d.port}` }, agent: false }, (res) => {
        let b = ''; res.setEncoding('utf8').on('data', (x) => (b += x)).on('end', () => resolve(JSON.parse(b)));
      }).on('error', reject).end();
    });
    assert.deepEqual(body.repos.map((r: any) => r.accounts?.map((a: any) => a.name)), [['acc1', 'acc2'], ['main'], undefined]);
    assert.deepEqual(body.fleet.accounts.map((a: any) => a.name), ['acc1', 'acc2'], 'one row per folder');
    assert.deepEqual(body.fleet.accounts[0].sessions, [{ number: 12, kind: 'impl' }]);
  } finally { await d.close(); }
});

test('hx accounts: prints the rows; unknown subcommands and options print usage (exit 2); -h prints usage; no accounts says so', E2E, async () => {
  seedStates();
  const p = project({ accounts: A.slice(0, 2), live: liveOf() });
  const r = await capture(() => accountsCmd([], p as any));
  assert.equal(r.rc, 0, r.err);
  const lines = r.out.split('\n');
  assert.equal(lines.length, 2, r.out);
  // each row ends with the sharing state (#501): these account folders do not exist
  assert.match(lines[0], /^acc1 {2}5h 42% resets .+ · 7d 10% resets .+ · held until .+ \(usage limit reached\) · 1 session \(#12 impl\) · sharing not checked$/);
  assert.equal(lines[1], 'acc2  5h – · 7d – · not held · no session · sharing not checked');
  for (const bad of [['share-x'], ['--nope'], ['-'], ['-x'], ['--', 'x']]) {
    const b = await capture(() => accountsCmd(bad, p as any));
    assert.equal(b.rc, 2, bad.join(' '));
    assert.match(b.err, /usage: hx accounts/);
    assert.equal(b.out, '');
  }
  assert.equal((await capture(() => accountsCmd(['--'], p as any))).out, r.out, '-- ends the options: the rows');
  const h = await capture(() => accountsCmd(['--help'], p as any));
  assert.equal(h.rc, 0);
  assert.equal(h.out, 'usage: hx accounts');
  const none = await capture(() => accountsCmd([], project() as any));
  assert.equal(none.rc, 0);
  assert.match(none.out, /^no accounts set/);
  const invalid = await capture(() => accountsCmd([], project({ accounts: [{ name: 'Bad', configDir: '~/x' }] }) as any));
  assert.equal(invalid.rc, 1);
  assert.match(invalid.err, /invalid: account name "Bad"/);
  // the rows from readAccountRows: [] for an invalid list
  assert.deepEqual(readAccountRows({ accounts: [{ name: 'Bad', configDir: '~/x' }] }, null), []);
});

test('HELP lists hx accounts, and main routes it', E2E, async () => {
  const h = await capture(() => main(['help']));
  assert.match(h.out, /^ {2}accounts {17}each Claude account/m);
  const u = await capture(() => main(['accounts', 'nope']));
  assert.equal(u.rc, 2);
});

test('docs: the guide describes hx accounts and the accounts rows of hx status and the dashboard', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('## Several Claude accounts'), d.indexOf('## Agent CLIs'));
  for (const w of ['hx accounts', 'accounts acc1  5h', '7d –', 'held until restart (login failed)', 'not held', '`accounts`'])
    assert.ok(sec.includes(w), w);
});
