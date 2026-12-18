// Each account in hx doctor and hx accounts (#501): the sharing state over a folder snapshot (from the share planner),
// the per-account doctor checks (folder, logged in by .credentials.json's size only, shared), none of them required,
// and the sharing state in hx accounts. Every folder is a temporary one under the HX_HOME test/isolate.ts sets.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-accdoc-'));
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_FAKE_STATE = path.join(tmp, 'board.json');
writeFileSync(process.env.HX_FAKE_STATE, JSON.stringify({ login: 'me', comments: [], prs: [], issues: [] }));
const { accountSharing, sharingOf, sharingText, syncedState, unsharedItems, shareAccounts } = await import('../src/accounts-share.ts');
const { accountChecks, checkAccountFolder, checkAccountLogin, checkAccountShared, credentialsStat, exitCode, render } = await import('../src/doctor.ts');
const { accountsCmd } = await import('../src/cli.ts');
const { DEFAULTS, labelSpecs } = await import('../src/config.ts');

const HOME = process.env.HX_HOME!;
const isWin = process.platform === 'win32';
const linkDir = (target: string, link: string) => fs.symlinkSync(target, link, isWin ? 'junction' : 'dir');
let n = 0;

/** A fresh layout under HX_HOME: <base>/store and the account folders named (made unless missing). */
function layout(names: string[], missing: string[] = []) {
  const base = `l${++n}`;
  const store = path.join(HOME, base, 'store');
  mkdirSync(store, { recursive: true });
  const accounts = names.map((name) => ({ name, configDir: `~/${base}/${name}` }));
  const dir = (name: string) => path.join(HOME, base, name);
  for (const a of names) if (!missing.includes(a)) mkdirSync(dir(a), { recursive: true });
  return { base, store, accounts, dir, sharedStore: `~/${base}/store` };
}
const put = (file: string, body: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, body); };

/** A fully shared account: projects and skills/s1 linked to the store's, settings.json and CLAUDE.md the store's bytes. */
function shareFully(store: string, dir: string) {
  mkdirSync(path.join(store, 'projects', 'p'), { recursive: true });
  mkdirSync(path.join(store, 'skills', 's1'), { recursive: true });
  put(path.join(store, 'settings.json'), '{"a":1}');
  put(path.join(store, 'CLAUDE.md'), '# notes\n');
  linkDir(path.join(store, 'projects'), path.join(dir, 'projects'));
  mkdirSync(path.join(dir, 'skills'), { recursive: true });
  linkDir(path.join(store, 'skills', 's1'), path.join(dir, 'skills', 's1'));
  put(path.join(dir, 'settings.json'), '{"a":1}');
  put(path.join(dir, 'CLAUDE.md'), '# notes\n');
}

// --- the sharing state (pure) ---

test('syncedState: in sync, through a link, differing, missing on a side, a link file; neither side → null', E2E, () => {
  const f = (state: 'none' | 'file' | 'skip', hash?: string, note?: string) => ({ side: 'x', file: 'f', state, hash, note });
  assert.deepEqual(syncedState('settings.json', f('file', 'h'), f('file', 'h')), { rel: 'settings.json', state: 'shared' });
  assert.deepEqual(syncedState('settings.json', f('file', 'h'), f('skip')), { rel: 'settings.json', state: 'shared' }, 'the store\'s file through a link');
  assert.equal(syncedState('settings.json', f('file', 'h'), f('file', 'g'))!.state, 'missing');
  assert.match(syncedState('settings.json', f('file', 'h'), f('file', 'g'))!.note!, /differs/);
  assert.match(syncedState('CLAUDE.md', f('file', 'h'), f('none'))!.note!, /not in the account/);
  assert.match(syncedState('CLAUDE.md', f('none'), f('file', 'h'))!.note!, /not in the store/);
  assert.match(syncedState('CLAUDE.md', f('file', 'h'), f('skip', undefined, 'a link — left as is'))!.note!, /a link/);
  assert.equal(syncedState('CLAUDE.md', f('none'), f('none')), null);
});

test('sharingOf: already → shared, elsewhere → linked elsewhere with its target, link / merge / move / conflict → missing; skipped folders', E2E, () => {
  const account = { name: 'a', configDir: '/x' };
  const s = sharingOf({ account, dir: '/x', items: [
    { rel: 'projects', action: 'already' }, { rel: 'agents', action: 'elsewhere', note: '/other/agents' },
    { rel: 'commands', action: 'link' }, { rel: 'hooks', action: 'merge' }, { rel: 'skills/s', action: 'move' },
    { rel: 'plans', action: 'conflict', note: 'not a folder in the account — left as is' },
  ] }, [{ rel: 'settings.json', store: { side: 'store', file: 'f', state: 'file', hash: 'h' }, account: { side: 'a', file: 'g', state: 'file', hash: 'h' } }]);
  assert.deepEqual(s.items.map((i) => [i.rel, i.state]), [['projects', 'shared'], ['agents', 'elsewhere'], ['commands', 'missing'],
    ['hooks', 'missing'], ['skills/s', 'missing'], ['plans', 'missing'], ['settings.json', 'shared']]);
  assert.equal(s.items[1].note, '/other/agents');
  assert.equal(unsharedItems(s).length, 5);
  assert.equal(sharingText(s), '5 items not shared');
  assert.equal(sharingText({ ...s, items: s.items.slice(0, 1) }), 'shared');
  assert.equal(sharingText({ ...s, items: s.items.slice(0, 3) }), '2 items not shared');
  assert.equal(sharingText({ ...s, items: [s.items[0], s.items[2]] }), '1 item not shared');
  const gone = sharingOf({ account, dir: '/x', items: [], skipped: 'its folder /x does not exist — skipped' }, []);
  assert.deepEqual([gone.skipped, sharingText(gone)], ['missing', 'sharing not checked']);
  const store = sharingOf({ account, dir: '/x', items: [], skipped: 'it is the shared store — skipped' }, []);
  assert.deepEqual([store.skipped, sharingText(store)], ['store', 'shared (the store)']);
});

test('accountSharing on fake folders: fully shared; unshared items; linked elsewhere; the store; no folder', E2E, () => {
  const L = layout(['acc1', 'acc2', 'acc3', 'acc4'], ['acc4']);
  shareFully(L.store, L.dir('acc1'));
  // acc2: a real projects folder, no CLAUDE.md, a different settings.json, a new skill only in the account
  mkdirSync(path.join(L.dir('acc2'), 'projects', 'q'), { recursive: true });
  put(path.join(L.dir('acc2'), 'settings.json'), '{"a":2}');
  mkdirSync(path.join(L.dir('acc2'), 'skills', 'mine'), { recursive: true });
  // acc3: projects linked to another folder
  const other = path.join(HOME, L.base, 'other-projects');
  mkdirSync(other, { recursive: true });
  linkDir(other, path.join(L.dir('acc3'), 'projects'));
  const store = L.store;
  const a1 = accountSharing(L.accounts[0], store);
  assert.deepEqual(unsharedItems(a1), [], JSON.stringify(a1.items));
  assert.deepEqual(a1.items.map((i) => i.rel).sort(), ['CLAUDE.md', 'projects', 'settings.json', 'skills/s1']);
  const a2 = accountSharing(L.accounts[1], store);
  assert.deepEqual(unsharedItems(a2).map((i) => i.rel).sort(), ['CLAUDE.md', 'projects', 'settings.json', 'skills/mine', 'skills/s1']);
  assert.ok(unsharedItems(a2).every((i) => i.state === 'missing'));
  const a3 = accountSharing(L.accounts[2], store);
  const p3 = a3.items.find((i) => i.rel === 'projects')!;
  assert.equal(p3.state, 'elsewhere');
  assert.equal(path.resolve(p3.note!).toLowerCase(), fs.realpathSync(other).toLowerCase());
  assert.equal(accountSharing(L.accounts[3], store).skipped, 'missing');
  assert.equal(accountSharing({ name: 's', configDir: L.sharedStore }, store).skipped, 'store');
  // never touched: the credentials are not an item
  put(path.join(L.dir('acc1'), '.credentials.json'), 'x');
  put(path.join(L.dir('acc1'), '.claude.json'), '{}');
  assert.ok(!accountSharing(L.accounts[0], store).items.some((i) => /credentials|claude\.json/.test(i.rel)));
});

// --- the doctor checks (pure) ---

test('checkAccountLogin: missing and empty .credentials.json → – not logged in with the login fix; a folder named so → –; macOS → – not checked; non-empty → ✓', E2E, () => {
  const a = { name: 'acc1', configDir: '/x' };
  const miss = checkAccountLogin(a, '/x', 'missing', 'win32');
  assert.deepEqual([miss.mark, miss.required, miss.detail], ['–', false, 'not logged in: no .credentials.json']);
  assert.match(miss.fix!, /\$env:CLAUDE_CONFIG_DIR="\/x"; claude {3}then \/login/);
  const empty = checkAccountLogin(a, '/x', { size: 0, isFile: true }, 'linux');
  assert.deepEqual([empty.mark, empty.detail], ['–', 'not logged in: .credentials.json is empty']);
  assert.match(empty.fix!, /^log in: CLAUDE_CONFIG_DIR="\/x" claude/);
  assert.equal(checkAccountLogin(a, '/x', { size: 10, isFile: false }, 'linux').mark, '–');
  assert.match(checkAccountLogin(a, '/x', { error: 'EACCES' }, 'linux').detail!, /not checked.*EACCES/);
  const mac = checkAccountLogin(a, '/x', null, 'darwin');
  assert.deepEqual([mac.mark, mac.required], ['–', false]);
  assert.match(mac.detail!, /^not checked/);
  assert.equal(checkAccountLogin(a, '/x', { size: 1, isFile: true }, 'darwin').detail, mac.detail, 'macOS never looks');
  const ok = checkAccountLogin(a, '/x', { size: 412, isFile: true }, 'win32');
  assert.deepEqual([ok.mark, ok.required], ['✓', false]);
  assert.equal(exitCode([miss, empty, mac, ok]), 0);
});

test('checkAccountFolder and checkAccountShared: – with their fixes, ✓ when shared; none required', E2E, () => {
  const a = { name: 'acc1', configDir: '/x' };
  const gone = checkAccountFolder(a, '/x', false, 'linux');
  assert.deepEqual([gone.mark, gone.required], ['–', false]);
  assert.match(gone.detail!, /does not exist — hx run skips this account/);
  assert.match(gone.fix!, /configDir/);
  assert.deepEqual([checkAccountFolder(a, '/x', true, 'linux').mark, checkAccountFolder(a, '/x', true, 'linux').detail], ['✓', '/x']);
  const s = (items: any[]) => checkAccountShared({ account: a, dir: '/x', items });
  const bad = s([{ rel: 'projects', state: 'shared' }, { rel: 'skills/s', state: 'missing' }, { rel: 'agents', state: 'elsewhere', note: '/y' }]);
  assert.deepEqual([bad.mark, bad.required], ['–', false]);
  assert.equal(bad.detail, 'not shared: skills/s; linked elsewhere: agents → /y');
  assert.match(bad.fix!, /^hx accounts share/);
  assert.equal(s([{ rel: 'settings.json', state: 'missing' }]).fix, 'hx accounts share');
  assert.deepEqual([s([{ rel: 'projects', state: 'shared' }]).mark, s([{ rel: 'projects', state: 'shared' }]).detail], ['✓', '1 item']);
  assert.deepEqual([s([]).mark, s([]).detail], ['✓', 'nothing to share yet']);
  assert.equal(checkAccountShared({ account: a, dir: '/x', items: [], skipped: 'store' }).mark, '✓');
  assert.equal(exitCode([gone, bad]), 0);
  assert.match(render([bad]), /^– account acc1 shared — not shared: skills\/s; .*\n {4}fix: hx accounts share/);
});

test('credentialsStat: only stat is called (a stub records it); missing → missing, other errors → their code', E2E, () => {
  const calls: string[] = [];
  const st = credentialsStat('/acc', (p) => { calls.push(p); return { size: 7, isFile: () => true }; });
  assert.deepEqual(st, { size: 7, isFile: true });
  assert.deepEqual(calls, [path.join('/acc', '.credentials.json')]);
  const err = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(credentialsStat('/acc', err('ENOENT')), 'missing');
  assert.deepEqual(credentialsStat('/acc', err('EACCES')), { error: 'EACCES' });
});

test('accountChecks on fake folders: missing folder, missing / empty credentials, unshared → –; fully shared → ✓ ✓ ✓; .credentials.json never opened', E2E, () => {
  const L = layout(['gone', 'nocred', 'empty', 'full'], ['gone']);
  put(path.join(L.dir('empty'), '.credentials.json'), '');
  mkdirSync(path.join(L.dir('empty'), 'projects'), { recursive: true });
  shareFully(L.store, L.dir('full'));
  put(path.join(L.dir('full'), '.credentials.json'), 'SECRET-DO-NOT-READ');
  // the file is unreadable where the OS allows it; and every way to open it throws while the checks run
  if (!isWin) chmodSync(path.join(L.dir('full'), '.credentials.json'), 0o000);
  const orig = { openSync: fs.openSync, readFileSync: fs.readFileSync, createReadStream: fs.createReadStream, readSync: fs.readSync };
  const opened: string[] = [];
  const guard = (name: keyof typeof orig) => (p: any, ...rest: any[]) => {
    if (typeof p === 'string' && p.includes('.credentials.json')) { opened.push(`${name} ${p}`); throw new Error('opened .credentials.json'); }
    return (orig[name] as any)(p, ...rest);
  };
  for (const k of Object.keys(orig) as (keyof typeof orig)[]) (fs as any)[k] = guard(k);
  syncBuiltinESMExports();
  let checks;
  try { checks = accountChecks({ accounts: L.accounts, sharedStore: L.sharedStore }, 'linux'); }
  finally { Object.assign(fs, orig); syncBuiltinESMExports(); if (!isWin) chmodSync(path.join(L.dir('full'), '.credentials.json'), 0o600); }
  assert.deepEqual(opened, []);
  const by = Object.fromEntries(checks.map((c) => [c.label, c]));
  assert.deepEqual(checks.map((c) => `${c.mark} ${c.label}`), [
    '– account gone folder',
    '✓ account nocred folder', '– account nocred logged in', '– account nocred shared', // the store has items it lacks
    '✓ account empty folder', '– account empty logged in', '– account empty shared',
    '✓ account full folder', '✓ account full logged in', '✓ account full shared',
  ]);
  assert.match(by['account nocred logged in'].detail!, /no \.credentials\.json/);
  assert.match(by['account empty logged in'].detail!, /is empty/);
  assert.match(by['account empty shared'].detail!, /^not shared: projects, skills\/s1, CLAUDE\.md, settings\.json$/);
  assert.equal(by['account empty shared'].fix, 'hx accounts share');
  assert.ok(checks.every((c) => !c.required));
  assert.equal(exitCode(checks), 0);
  assert.ok(!render(checks).includes('SECRET-DO-NOT-READ'));
  // macOS: logged in reads not checked, and stat is not even asked
  const mac = accountChecks({ accounts: L.accounts, sharedStore: L.sharedStore }, 'darwin', { stat: () => { throw new Error('stat on macOS'); } });
  assert.ok(mac.filter((c) => / logged in$/.test(c.label)).every((c) => c.mark === '–' && /^not checked/.test(c.detail!)));
  // a sharing scan that fails is a note, not a crash
  const broken = accountChecks({ accounts: [L.accounts[3]], sharedStore: L.sharedStore }, 'linux', { sharing: () => { throw Object.assign(new Error('x'), { code: 'EBUSY' }); } });
  assert.match(broken[2].detail!, /not checked.*EBUSY/);
});

test('hx accounts share --yes then accountChecks: every account ✓ for all three checks', E2E, async () => {
  const L = layout(['acc1', 'acc2']);
  for (const a of ['acc1', 'acc2']) {
    put(path.join(L.dir(a), '.credentials.json'), 'x');
    mkdirSync(path.join(L.dir(a), 'projects', a), { recursive: true });
    put(path.join(L.dir(a), 'settings.json'), `{"from":"${a}"}`);
    mkdirSync(path.join(L.dir(a), 'skills', `skill-${a}`), { recursive: true });
  }
  const before = accountChecks({ accounts: L.accounts, sharedStore: L.sharedStore }, 'win32');
  assert.ok(before.filter((c) => / shared$/.test(c.label)).every((c) => c.mark === '–'));
  const rc = await shareAccounts({ accounts: L.accounts, store: L.store, yes: true, ask: async () => true, log: () => {} });
  assert.equal(rc, 0);
  const after = accountChecks({ accounts: L.accounts, sharedStore: L.sharedStore }, 'win32');
  assert.deepEqual(after.map((c) => c.mark), Array(6).fill('✓'), render(after));
});

// --- hx doctor end to end ---

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

test('hx doctor: per-account lines (missing folder, not logged in, unshared → – with fixes; fully shared ✓), exit 0', E2E, () => {
  const L = layout(['acc1', 'acc2', 'acc3'], ['acc1']);
  put(path.join(L.dir('acc2'), '.credentials.json'), '');
  mkdirSync(path.join(L.dir('acc2'), 'projects'), { recursive: true });
  shareFully(L.store, L.dir('acc3'));
  put(path.join(L.dir('acc3'), '.credentials.json'), '{}');
  const dir = path.join(tmp, `repo${++n}`);
  mkdirSync(path.join(dir, '.hx'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, '.hx', 'config.json'), JSON.stringify({ repo: 'me/app', defaultBranch: 'main', claudeBin: path.join(here, 'fakes', 'claude.mjs'),
    gateCommand: 'npm test', accounts: L.accounts, sharedStore: L.sharedStore }));
  const board = path.join(tmp, `board-${n}.json`);
  writeFileSync(board, JSON.stringify({ login: 'me', comments: [], prs: [], issues: [], labels: labelSpecs(DEFAULTS.labels).map((l) => l.name) }));
  const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'hx.mjs'), 'doctor'], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, HX_FAKE_STATE: board, HX_RTDD_BIN: path.join(tmp, 'no-rtdd.mjs'), HX_NODE_VERSION: '23.6.0' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split('\n');
  const line = (label: string) => lines.find((l) => l.includes(` ${label}`)) ?? '';
  assert.match(line('accounts'), /^✓ accounts — 3 listed/);
  assert.match(line('account acc1 folder'), /^– account acc1 folder — .+ does not exist/);
  assert.ok(!lines.some((l) => /account acc1 (logged in|shared)/.test(l)));
  const mac = process.platform === 'darwin';
  assert.match(line('account acc2 logged in'), mac ? /^– .*not checked/ : /^– account acc2 logged in — not logged in: \.credentials\.json is empty/);
  assert.match(line('account acc2 shared'), /^– account acc2 shared — not shared: projects, skills\/s1, CLAUDE\.md, settings\.json$/);
  assert.match(lines[lines.indexOf(line('account acc2 shared')) + 1], /^ {4}fix: hx accounts share/);
  assert.match(line('account acc3 folder'), /^✓/);
  assert.match(line('account acc3 logged in'), mac ? /^– / : /^✓ account acc3 logged in$/);
  assert.match(line('account acc3 shared'), /^✓ account acc3 shared — 4 items$/);
});

// --- hx accounts ---

async function capture(f: () => unknown): Promise<{ out: string; err: string; rc: unknown }> {
  const out: string[] = [], err: string[] = [], log = console.log, error = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try { const rc = await f(); return { out: out.join('\n'), err: err.join('\n'), rc }; } finally { console.log = log; console.error = error; }
}

test('hx accounts: each row ends with its sharing state (shared, N items not shared, sharing not checked)', E2E, async () => {
  const L = layout(['acc1', 'acc2', 'acc3'], ['acc3']);
  shareFully(L.store, L.dir('acc1'));
  mkdirSync(path.join(L.dir('acc2'), 'projects'), { recursive: true });
  const root = path.join(tmp, `app${++n}`), stateDir = path.join(root, '.hx');
  mkdirSync(stateDir, { recursive: true });
  const config = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', accounts: L.accounts, sharedStore: L.sharedStore };
  const r = await capture(() => accountsCmd([], { root, stateDir, config } as any));
  assert.equal(r.rc, 0, r.err);
  const lines = r.out.split('\n');
  assert.equal(lines.length, 3, r.out);
  assert.match(lines[0], /^acc1 {2}5h – · 7d – · not held · no session · shared$/);
  assert.match(lines[1], /^acc2 {2}.* · no session · 4 items not shared$/);
  assert.match(lines[2], /^acc3 {2}.* · no session · sharing not checked$/);
});

test('docs: the guide has the per-account doctor rows and the sharing state of hx accounts', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  for (const w of ['account acc1 folder', 'account acc1 logged in', 'account acc1 shared', 'not logged in: .credentials.json is empty',
    'items not shared', 'sharing not checked', 'never opened'])
    assert.ok(d.includes(w), w);
});
