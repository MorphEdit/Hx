// Several Claude accounts, the foundation (#490, PRD #487): the resolver, the list's validation, the machine-wide
// account state and the pure picker; and the guard that no test reaches the real home's Claude or hx folders.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accountDir, accountsRule, accountsSet, accountsSharedFile, accountsStateDir, accountStateFile, accountUse, backupsDir, blockedUntil,
  expandHome, normPath, pickAccounts, readAccountHold, readAccountState, recordReading, resolvePath, samePath,
  sharedStoreDir, startAccounts, writeAccountHold, writeAccountState, type Account, type AccountState,
  accountPicker, runAccounts, transcriptVisible,
} from '../src/accounts.ts';
import { DEFAULTS } from '../src/config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HX_HOME!;
const under = (p: string, dir: string) => normPath(p).startsWith(normPath(dir) + path.sep);

// --- the resolver ---

test('resolver: ~ expands from HX_HOME; every feature path is under the hx home', E2E, () => {
  assert.equal(expandHome('~'), HOME);
  assert.equal(expandHome('~/.claude-acc1'), path.join(HOME, '.claude-acc1'));
  assert.equal(expandHome('~\\.claude-acc2'), path.join(HOME, '.claude-acc2'));
  assert.equal(expandHome('/abs/x'), '/abs/x');
  assert.equal(expandHome('~other/x'), '~other/x', 'only ~ alone or ~/ is the home');
  assert.equal(sharedStoreDir({}), path.join(HOME, '.claude'));
  assert.equal(sharedStoreDir({ sharedStore: '~/store' }), path.join(HOME, 'store'));
  assert.equal(accountDir({ configDir: '~/.claude-acc1' }), path.join(HOME, '.claude-acc1'));
  assert.equal(accountsStateDir(), path.join(HOME, '.hx', 'accounts'));
  assert.equal(accountsSharedFile(), path.join(HOME, '.hx', 'accounts-shared.json'));
  assert.equal(backupsDir(), path.join(HOME, '.hx', 'backups'));
  assert.equal(path.dirname(accountStateFile('~/.claude-acc1')), accountsStateDir());
});

test('resolver: paths compare case-insensitively on Windows only, trailing separators ignored', E2E, () => {
  assert.ok(samePath('~/.Claude-Acc1', '~/.claude-acc1', 'win32'));
  assert.ok(!samePath('~/.Claude-Acc1', '~/.claude-acc1', 'linux'));
  assert.ok(samePath('~/.claude-acc1/', '~/.claude-acc1', 'linux'));
  assert.ok(samePath(path.join(HOME, 'a', '..', '.claude-acc1'), '~/.claude-acc1'));
  assert.equal(resolvePath('~/x'), path.join(HOME, 'x'));
});

// --- the guard (PRD AC 21) ---

test('guard: with HX_HOME set as isolate.ts sets it, the default store and ~/.claude-acc1 resolve under HX_HOME, never os.homedir()', E2E, () => {
  assert.ok(HOME && HOME !== os.homedir(), 'isolate.ts set HX_HOME to a temp folder');
  for (const p of [sharedStoreDir({ sharedStore: DEFAULTS.sharedStore }), accountDir({ configDir: '~/.claude-acc1' }), accountStateFile('~/.claude-acc1'), accountsSharedFile(), backupsDir()]) {
    assert.ok(under(p, HOME), `${p} under ${HOME}`);
    assert.ok(!samePath(p, path.join(os.homedir(), path.relative(HOME, p))), `${p} is not the real home's`);
  }
});

// the home references and the folder names, built in pieces so this file's own lines never match
const HOME_REF = new RegExp(['home', 'dir\\s*\\(\\)', '|env(\\.|\\[[\'"])(HOME|USERPROFILE)\\b'].join(''), 'i');
const HOME_SEG = new RegExp(['[\'"`\\\\/]\\.(','claude(-acc[\\w-]*)?|hx', ')([\\\\/\'"`]|$)'].join(''));
/** Lines that build a path from the real home joined with .claude, .claude-acc* or .hx. */
function homePathLines(text: string): number[] {
  return text.split(/\r?\n/).flatMap((l, i) => HOME_REF.test(l) && HOME_SEG.test(l) ? [i + 1] : []);
}

test('guard: the scan finds a path built from the real home and .claude / .claude-acc* / .hx, and none in test/', E2E, () => {
  const dot = '.';
  const bad = [
    `path.join(os.home${''}dir(), '${dot}claude')`, `path.join(os.home${''}dir(), "${dot}claude-acc1", 'x')`,
    `path.join(process.env.HO${''}ME!, '${dot}hx', 'accounts')`, `\`\${process.env.USER${''}PROFILE}/${dot}claude\``,
  ];
  for (const b of bad) assert.deepEqual(homePathLines(b), [1], b);
  for (const ok of [`path.join(os.home${''}dir(), 'Documents')`, `path.join(HOME, '${dot}claude')`, `process.env.HX_HO${''}ME`])
    assert.deepEqual(homePathLines(ok), [], ok);
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|mjs|js|cjs)$/.test(e.name)) for (const n of homePathLines(readFileSync(p, 'utf8'))) found.push(`${path.relative(here, p)}:${n}`);
    }
  };
  walk(here);
  assert.deepEqual(found, []);
});

// --- validation ---

const A = (name: string, configDir = `~/.claude-${name}`): Account => ({ name, configDir });

test('validation: unset and [] are valid, one account is valid, distinct names and folders are valid', E2E, () => {
  assert.equal(accountsRule(undefined), null);
  assert.equal(accountsRule([]), null);
  assert.equal(accountsRule([A('acc1')]), null);
  assert.equal(accountsRule([A('acc1'), A('acc2'), A('my-acc-3')]), null);
});

test('validation: duplicate name, bad name, missing fields', E2E, () => {
  assert.match(accountsRule([A('acc1'), A('acc1', '~/other')])!, /names must be unique: "acc1"/);
  for (const bad of ['Acc1', '-acc', 'acc 1', 'acc_1', '', 'ac/c'])
    assert.match(accountsRule([A(bad, '~/x')])!, /must match \[a-z0-9\]\[a-z0-9-\]\*/, bad);
  assert.match(accountsRule([{ name: 'a' }])!, /must have a "name" and a "configDir"/);
  assert.match(accountsRule('acc1')!, /must be a list/);
});

test('validation: duplicate configDir after resolution, a case-only difference on Windows', E2E, () => {
  assert.match(accountsRule([A('a', '~/.claude-acc1'), A('b', path.join(HOME, '.claude-acc1'))])!, /folders must be distinct: "a" and "b"/);
  assert.match(accountsRule([A('a', '~/.claude-acc1'), A('b', '~/.claude-acc1/')])!, /folders must be distinct/);
  assert.match(accountsRule([A('a', '~/.Claude-Acc1'), A('b', '~/.claude-acc1')], 'win32')!, /folders must be distinct/);
  assert.equal(accountsRule([A('a', '/x/.Claude-Acc1'), A('b', '/x/.claude-acc1')], 'linux'), null);
});

test('validation: a configDir equal to sharedStore is allowed', E2E, () => {
  assert.equal(accountsRule([A('main', '~/.claude'), A('acc2')]), null);
});

test('startAccounts: invalid list → error naming the rule; missing folders skipped with a line each; none left → error naming the folders', E2E, () => {
  const bad = startAccounts({ accounts: [A('acc1'), A('acc1', '~/y')] });
  assert.ok('error' in bad && /invalid: account names must be unique/.test(bad.error));
  const have = new Set([accountDir(A('acc2'))]);
  const some = startAccounts({ accounts: [A('acc1'), A('acc2')] }, (p) => have.has(p));
  assert.ok(!('error' in some));
  assert.deepEqual(some.accounts.map((a) => a.name), ['acc2']);
  assert.deepEqual(some.skipped, [`account acc1 skipped: its folder ${accountDir(A('acc1'))} does not exist`]);
  const none = startAccounts({ accounts: [A('acc1'), A('acc2')] }, () => false);
  assert.ok('error' in none);
  assert.ok(none.error.includes(accountDir(A('acc1'))) && none.error.includes(accountDir(A('acc2'))), none.error);
  assert.deepEqual(startAccounts({}), { accounts: [], skipped: [] });
  assert.deepEqual(startAccounts({ accounts: [] }), { accounts: [], skipped: [] });
});

// --- the picker ---

const NOW = 1_800_000_000_000; // ms
const AHEAD = NOW / 1000 + 3600, PAST = NOW / 1000 - 60; // unix s
const st = (w: Record<string, number>, o: Partial<AccountState> = {}, resetsAt = AHEAD): AccountState =>
  ({ configDir: 'x', windows: Object.fromEntries(Object.entries(w).map(([k, u]) => [k, { utilization: u, resetsAt, at: NOW }])), ...o });
const names = (p: { eligible: Account[] }) => p.eligible.map((a) => a.name);
const [a1, a2, a3] = [A('acc1'), A('acc2'), A('acc3')];

test('picker: the lower max(5h, 7d) wins', E2E, () => {
  assert.deepEqual(names(pickAccounts([a1, a2], [st({ five_hour: 0.5, seven_day: 0.1 }), st({ five_hour: 0.2, seven_day: 0.4 })], 0.9, NOW)), ['acc2', 'acc1']);
  assert.deepEqual(names(pickAccounts([a1, a2], [st({ five_hour: 0.1, seven_day: 0.6 }), st({ five_hour: 0.5, seven_day: 0.5 })], 0.9, NOW)), ['acc2', 'acc1']);
});

test('picker: an account with no reading counts as 0; ties follow config order', E2E, () => {
  assert.deepEqual(names(pickAccounts([a1, a2], [st({ five_hour: 0.1 }), undefined], 0.9, NOW)), ['acc2', 'acc1']);
  assert.deepEqual(names(pickAccounts([a1, a2, a3], [undefined, undefined, undefined], 0.9, NOW)), ['acc1', 'acc2', 'acc3']);
  assert.deepEqual(names(pickAccounts([a1, a2, a3], [st({ five_hour: 0.3 }), st({ seven_day: 0.3 }), st({ five_hour: 0.3 })], 0.9, NOW)), ['acc1', 'acc2', 'acc3']);
});

test('picker: held accounts and accounts at or above usagePauseAt are skipped', E2E, () => {
  const held = st({}, { hold: { until: NOW + 60_000, reason: 'usage limit reached' } });
  assert.deepEqual(names(pickAccounts([a1, a2, a3], [held, st({ five_hour: 0.9 }), st({ seven_day: 0.5 })], 0.9, NOW)), ['acc3']);
  assert.deepEqual(names(pickAccounts([a1, a2], [st({ seven_day_opus: 0.95 }), st({ five_hour: 0.5 })], 0.9, NOW)), ['acc2'], 'any known window counts for eligibility');
  assert.deepEqual(names(pickAccounts([a1], [st({ five_hour: 0.89 })], 0.9, NOW)), ['acc1']);
});

test('picker: a past resetsAt neither holds nor counts; an expired hold is no hold', E2E, () => {
  assert.deepEqual(names(pickAccounts([a1, a2], [st({ five_hour: 1 }, {}, PAST), st({ five_hour: 0.2 })], 0.9, NOW)), ['acc1', 'acc2']);
  assert.equal(accountUse(st({ five_hour: 0.7 }, {}, PAST), NOW), 0);
  assert.deepEqual(names(pickAccounts([a1], [st({}, { hold: { until: NOW, reason: 'x' } })], 0.9, NOW)), ['acc1']);
});

test('picker: none eligible → the earliest until / reset and its account; a lookup function works too', E2E, () => {
  const s1 = st({}, { hold: { until: NOW + 600_000, reason: 'usage limit reached' } });
  const s2 = st({ five_hour: 0.95 }); // resets at AHEAD (1 h)
  const s3 = st({ seven_day: 1 }, { hold: { until: NOW + 60_000, reason: 'x' } }, AHEAD + 7200); // hold ends first, the window later
  const p = pickAccounts([a1, a2, a3], [s1, s2, s3], 0.9, NOW);
  assert.deepEqual(p.eligible, []);
  assert.deepEqual(p.earliest, { account: a1, until: NOW + 600_000 });
  assert.equal(blockedUntil(s3, 0.9, NOW), (AHEAD + 7200) * 1000, 'both the hold and the window must pass');
  const byName = new Map([['acc1', s2], ['acc2', s1]]);
  assert.deepEqual(pickAccounts([a1, a2], (a) => byName.get(a.name), 0.9, NOW).earliest, { account: a2, until: NOW + 600_000 });
  assert.equal(pickAccounts([a1], [undefined], 0.9, NOW).earliest, undefined);
  assert.deepEqual(pickAccounts([], [], 0.9, NOW), { eligible: [] });
});

// --- the state files ---

test('state: two spellings of one folder map to one file; the folder and the last name are kept for display', E2E, () => {
  const a = { name: 'acc1', configDir: '~/.claude-st1' };
  assert.equal(accountStateFile('~/.claude-st1'), accountStateFile(path.join(HOME, 'x', '..', '.claude-st1') + path.sep));
  if (process.platform === 'win32') assert.equal(accountStateFile('~/.CLAUDE-st1'), accountStateFile('~/.claude-st1'));
  assert.match(path.basename(accountStateFile('~/.claude-st1')), /^[0-9a-f]{16}\.json$/);
  recordReading(a, 'five_hour', { utilization: 0.4, resetsAt: AHEAD }, NOW);
  recordReading({ name: 'renamed', configDir: path.join(HOME, '.claude-st1') }, 'seven_day', { utilization: 0.2, resetsAt: AHEAD + 10 }, NOW + 1);
  const s = readAccountState('~/.claude-st1');
  assert.equal(s.configDir, path.join(HOME, '.claude-st1'));
  assert.equal(s.name, 'renamed');
  assert.deepEqual(s.windows, { five_hour: { utilization: 0.4, resetsAt: AHEAD, at: NOW }, seven_day: { utilization: 0.2, resetsAt: AHEAD + 10, at: NOW + 1 } });
  assert.deepEqual(readdirSync(accountsStateDir()).filter((f) => f.endsWith('.json') && readFileSync(path.join(accountsStateDir(), f), 'utf8').includes('claude-st1')).length, 1);
});

test('state: a hold is never shortened; an expired hold reads as none; a missing file is an empty state', E2E, () => {
  const a = { name: 'acc2', configDir: '~/.claude-st2' };
  assert.deepEqual(readAccountState(a.configDir), { configDir: path.join(HOME, '.claude-st2'), windows: {} });
  assert.equal(readAccountHold(a.configDir, NOW), null);
  assert.equal(writeAccountHold(a, { until: NOW + 60_000, reason: 'usage limit reached' }), true);
  assert.equal(writeAccountHold(a, { until: NOW + 1_000, reason: 'shorter' }), false);
  assert.deepEqual(readAccountHold(a.configDir, NOW), { until: NOW + 60_000, reason: 'usage limit reached' });
  assert.equal(writeAccountHold(a, { until: NOW + 120_000, reason: 'usage 92% on the five_hour window' }), true);
  assert.deepEqual(readAccountHold(a.configDir, NOW + 60_000), { until: NOW + 120_000, reason: 'usage 92% on the five_hour window' });
  assert.equal(readAccountHold(a.configDir, NOW + 120_000), null, 'expired');
  assert.equal(readAccountHold(a.configDir, NOW + 999_999), null);
});

test('state: written through a temp file renamed over it, no temp file left; only the known fields are written', E2E, () => {
  const a = { name: 'acc3', configDir: '~/.claude-st3' };
  const file = accountStateFile(a.configDir);
  mkdirSync(path.dirname(file), { recursive: true });
  writeAccountState(a.configDir, { configDir: 'ignored', windows: {}, token: 'SECRET-MARKER', hold: { until: NOW, reason: 'r', extra: 1 } } as any);
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes('SECRET-MARKER') && !raw.includes('extra'), raw);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['configDir', 'hold', 'windows']);
  assert.deepEqual(readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')), []);
  // the write goes through `<file>.<pid>.tmp`: a directory squatting on that name makes the write fail and leaves the old file whole
  const tmp = `${file}.${process.pid}.tmp`;
  mkdirSync(tmp);
  assert.throws(() => writeAccountHold(a, { until: NOW + 9e9, reason: 'new' }));
  assert.equal(readFileSync(file, 'utf8'), raw, 'the old file is untouched');
  assert.ok(existsSync(tmp));
  // a file that cannot be parsed reads as an empty state
  writeFileSync(accountStateFile('~/.claude-st4'), '{not json');
  assert.deepEqual(readAccountState('~/.claude-st4').windows, {});
});

test('accountsSet: unset, null and [] are "no accounts"; a list with one entry (valid or not) or a non-list is set', E2E, () => {
  for (const v of [undefined, null, []]) assert.equal(accountsSet(v), false, String(v));
  for (const v of [[{ name: 'a', configDir: '~/x' }], [{}], 'x', {}]) assert.equal(accountsSet(v), true, JSON.stringify(v));
  assert.deepEqual(startAccounts({ accounts: null as any }), { accounts: [], skipped: [] });
});

// --- a run's accounts and the pick before each session (#491) ---

const B1: Account = { name: 'acc1', configDir: '~/.claude-acc1' }, B2: Account = { name: 'acc2', configDir: '~/.claude-acc2' };
const T491 = 1_800_000_000_000;
const st491 = (u5: number, u7 = 0, hold?: number): AccountState => ({ configDir: 'x', windows: {
  five_hour: { utilization: u5, resetsAt: T491 / 1000 + 3600, at: T491 }, seven_day: { utilization: u7, resetsAt: T491 / 1000 + 7 * 86400, at: T491 } },
  ...(hold ? { hold: { until: hold, reason: 'r' } } : {}) });

test('runAccounts: none without accounts; non-claude ignores them with one line; the shell\'s CLAUDE_CONFIG_DIR is one line', E2E, () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const withAcc = { name: 'claude', accountEnv: () => ({}) };
  assert.deepEqual(runAccounts([], withAcc, { CLAUDE_CONFIG_DIR: 'x' }, log), []);
  assert.deepEqual(lines, [], 'no accounts: no line, even with the shell variable set');
  assert.deepEqual(runAccounts([B1, B2], withAcc, {}, log), [B1, B2]);
  assert.deepEqual(lines, []);
  assert.deepEqual(runAccounts([B1], { name: 'other' }, { CLAUDE_CONFIG_DIR: 'x' }, log), []);
  assert.deepEqual(lines, ['accounts: ignored — agentCli is other, accounts work with claude only']);
  lines.length = 0;
  assert.deepEqual(runAccounts([B1], withAcc, { CLAUDE_CONFIG_DIR: 'C:\shell' }, log), [B1]);
  assert.deepEqual(lines, ['accounts: CLAUDE_CONFIG_DIR is set in this shell (C:\shell) — each session gets its account\'s folder instead']);
});

test('claude agent: an account\'s env is CLAUDE_CONFIG_DIR = its folder', E2E, async () => {
  const { claude } = await import('../src/agents/claude.ts');
  assert.deepEqual(claude.accountEnv!('D:\a'), { CLAUDE_CONFIG_DIR: 'D:\a' });
});

test('accountPicker: the less used account first; prefer when still eligible; a blocked account after the eligible ones', E2E, () => {
  const states: Record<string, AccountState> = { acc1: st491(0.6), acc2: st491(0.1, 0.2) };
  const p = accountPicker([B1, B2], 0.9, () => {}, { exists: () => true, state: (a) => states[a.name], now: () => T491 });
  assert.deepEqual(p.order().map((a) => a.name), ['acc2', 'acc1']);
  assert.equal(p.pick()?.name, 'acc2');
  assert.equal(p.pick('acc1')?.name, 'acc1', 'the budget gate\'s fit wins while eligible');
  states.acc1 = st491(0.95); // at usagePauseAt: not eligible
  assert.equal(p.pick('acc1')?.name, 'acc2');
  states.acc2 = st491(0.1, 0, T491 + 60_000); // held too: none eligible, the one free first leads
  assert.deepEqual(p.order().map((a) => a.name), ['acc2', 'acc1']);
  assert.equal(p.pick()?.name, 'acc2');
});

test('accountPicker: a folder deleted while hx runs is skipped with one line, again after it came back and went', E2E, () => {
  const lines: string[] = [];
  const there = new Set([accountDir(B1), accountDir(B2)]);
  const p = accountPicker([B1, B2], 0.9, (l) => lines.push(l), { exists: (d) => there.has(d), state: () => st491(0), now: () => T491 });
  assert.equal(p.pick()?.name, 'acc1');
  there.delete(accountDir(B1));
  assert.equal(p.pick()?.name, 'acc2');
  assert.equal(p.pick()?.name, 'acc2');
  assert.deepEqual(p.order().map((a) => a.name), ['acc2']);
  assert.deepEqual(lines, [`account acc1 skipped: its folder ${accountDir(B1)} no longer exists`]);
  there.add(accountDir(B1));
  assert.equal(p.pick()?.name, 'acc1');
  there.delete(accountDir(B1)); there.delete(accountDir(B2));
  assert.equal(p.pick(), undefined, 'no folder left: no account');
  assert.equal(lines.length, 3);
});

test('accountPicker: reads the account state files (temporary hx home) when no lookup is given', E2E, () => {
  for (const a of [B1, B2]) mkdirSync(accountDir(a), { recursive: true });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  recordReading(B1, 'five_hour', { utilization: 0.7, resetsAt: reset });
  recordReading(B2, 'five_hour', { utilization: 0.2, resetsAt: reset });
  assert.equal(accountPicker([B1, B2], 0.9, () => {}).pick()?.name, 'acc2');
  assert.ok(under(accountStateFile(B1.configDir), HOME));
});

test('docs: the guide\'s "Several Claude accounts" says how a session\'s account is chosen and where it shows', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('## Several Claude accounts'), d.indexOf('## Agent CLIs'));
  for (const w of ["How a session's account is chosen", 'CLAUDE_CONFIG_DIR', 'Where the account shows', 'impl session: account acc1',
    '.hx/live.json', '.hx/usage.jsonl', 'usage-readings.jsonl', 'it fits no account', 'agentCli'])
    assert.ok(sec.includes(w), w);
});

test('readAccountState: a state file that starts with a BOM is read', E2E, () => {
  const a = { name: 'bom', configDir: '~/.claude-bom' };
  mkdirSync(accountsStateDir(), { recursive: true });
  writeFileSync(accountStateFile(a.configDir), '\uFEFF' + JSON.stringify({ windows: { five_hour: { utilization: 0.9, resetsAt: 4102444800, at: 1 } } }));
  assert.equal(readAccountState(a.configDir).windows.five_hour?.utilization, 0.9);
});

test('accountPicker.earliest (#492): undefined while one is eligible; when every account is held, the one free first and when', E2E, () => {
  const states: Record<string, AccountState> = { acc1: st491(0.1), acc2: st491(0.2) };
  const p = accountPicker([B1, B2], 0.9, () => {}, { exists: () => true, state: (a) => states[a.name], now: () => T491 });
  assert.equal(p.earliest(), undefined);
  states.acc1 = st491(0.1, 0, T491 + 120_000);
  assert.equal(p.earliest(), undefined, 'acc2 is still eligible');
  states.acc2 = st491(0.2, 0, T491 + 60_000);
  assert.deepEqual(p.earliest(), { account: B2, until: T491 + 60_000 });
  states.acc2 = st491(0.95); // at usagePauseAt: blocked until its five-hour window resets, an hour away
  assert.deepEqual(p.earliest(), { account: B1, until: T491 + 120_000 });
  states.acc1 = st491(0.1, 0, T491 + 2 * 3_600_000);
  assert.deepEqual(p.earliest(), { account: B2, until: T491 + 3_600_000 });
});

test('accountPicker skip (#492): a skipped account is never picked nor ordered, with no line; every one skipped: nothing to pick', E2E, () => {
  const lines: string[] = [];
  const out = new Set<string>();
  const p = accountPicker([B1, B2], 0.9, (l) => lines.push(l), { exists: () => true, state: () => st491(0), now: () => T491, skip: (a) => out.has(a.name) });
  assert.equal(p.pick()?.name, 'acc1');
  out.add('acc1');
  assert.equal(p.pick()?.name, 'acc2');
  assert.deepEqual(p.order().map((a) => a.name), ['acc2']);
  out.add('acc2');
  assert.equal(p.pick(), undefined);
  assert.deepEqual(p.order(), []);
  assert.equal(p.earliest(), undefined);
  assert.deepEqual(lines, []);
});

test('claude agent (#492): a 401 or 403 result is fatal and an auth failure; a 400 or 404 is fatal only', E2E, async () => {
  const { claude } = await import('../src/agents/claude.ts');
  for (const [status, auth] of [[401, true], [403, true], [400, false], [404, false]] as const) {
    const res: any = {};
    claude.turn({ timeoutMs: 600_000 } as any).line(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: status, num_turns: 0, result: 'x' }), res);
    assert.equal(res.fatal, true, String(status));
    assert.equal(!!res.authFailed, auth, String(status));
  }
});

test('docs (#492): the guide describes per-account holds, the all-held wait and the login-failed hold', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('## Several Claude accounts'), d.indexOf('## Agent CLIs'));
  for (const w of ['Holds per account', 'usage limit reached', '~/.hx/accounts/', 'all accounts at their limit — no new claims until',
    'login failed', 'held until restart', 'accountHolds', 'hold.json', 'github-hold.json'])
    assert.ok(sec.includes(w), w);
});

// --- resume on another account (#495) ---

test('accountPicker.eligible: the eligible accounts in pick order, none when every one is blocked', E2E, () => {
  const states: Record<string, AccountState> = { acc1: st491(0.6), acc2: st491(0.1) };
  const p = accountPicker([B1, B2], 0.9, () => {}, { exists: () => true, state: (a) => states[a.name], now: () => T491 });
  assert.deepEqual(p.eligible().map((a) => a.name), ['acc2', 'acc1']);
  states.acc2 = st491(0.1, 0, T491 + 60_000); // held
  assert.deepEqual(p.eligible().map((a) => a.name), ['acc1']);
  states.acc1 = st491(0.95); // at usagePauseAt
  assert.deepEqual(p.eligible(), []);
  const skipped = accountPicker([B1, B2], 0.9, () => {}, { exists: () => true, state: () => st491(0), now: () => T491, skip: (a) => a.name === 'acc1' });
  assert.deepEqual(skipped.eligible().map((a) => a.name), ['acc2'], 'an account whose login failed is never eligible');
});

test('transcriptVisible: both accounts\' projects resolve to one folder (junction or symlink to the store); otherwise not', E2E, () => {
  const root = path.join(HOME, 'tv495');
  const store = path.join(root, 'store'), a1 = path.join(root, 'acc1'), a2 = path.join(root, 'acc2'), a3 = path.join(root, 'acc3'), a4 = path.join(root, 'acc4');
  for (const d of [path.join(store, 'projects'), a1, a2, path.join(a3, 'projects'), a4]) mkdirSync(d, { recursive: true });
  symlinkSync(path.join(store, 'projects'), path.join(a1, 'projects'), 'junction');
  symlinkSync(path.join(store, 'projects'), path.join(a2, 'projects'), 'junction');
  assert.equal(transcriptVisible(a1, a2), true);
  assert.equal(transcriptVisible(a1, store), true, 'the store itself sees the shared transcripts');
  assert.equal(transcriptVisible(a1, a3), false, 'a real projects folder of its own');
  assert.equal(transcriptVisible(a1, a4), false, 'no projects folder');
  assert.equal(transcriptVisible(a4, a4), false, 'missing on both sides: not visible');
  assert.equal(transcriptVisible('~/tv495/acc1', '~/tv495/acc2'), true, '~ expands from the hx home');
  // the resolved paths compare case-insensitively on Windows only
  const real = (p: string) => p.includes('acc1') ? 'C:\\Store\\projects' : 'c:\\store\\PROJECTS';
  assert.equal(transcriptVisible(a1, a2, real), process.platform === 'win32');
  assert.equal(transcriptVisible(a1, a2, () => { throw new Error('EACCES'); }), false, 'unreadable: not visible');
});

test('docs (#495): the guide describes resume on another account; design.md account choice, holds and resume', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('### Resume on another account'), d.indexOf('## Agent CLIs'));
  for (const w of ['resuming the session on', 'starting the session on', 'not visible from', '`projects`', 'new session id',
    'first prompt', 'One account at a time', 'Checkpoint', 'checkpoint skipped', 'handed back'])
    assert.ok(sec.includes(w), w);
  const design = readFileSync(path.join(here, '..', 'docs', 'design.md'), 'utf8');
  const ds = design.slice(design.indexOf('## Several Claude accounts'));
  for (const w of ['Account choice', 'Holds per account', 'Resume on another account']) assert.ok(ds.includes(w), w);
});
