// hx accounts share (#497): the accounts' Claude folders linked to the shared store after a full backup and a merge.
// Every folder here is under the temporary HX_HOME that isolate.ts sets: never a real account folder.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

process.env.HX_GH_BIN = path.join(import.meta.dirname, 'fakes', 'gh.mjs');
const share = await import('../src/accounts-share.ts');
const { SHARE_ITEMS, SHARE_BACKUP_DIR, planEntry, planAccount, actionText, conflictWinner, liveRunnerRepo, readShared, sharedChild } = share;
const { accountsShareCmd, accountsCmd, main } = await import('../src/cli.ts');
const { DEFAULTS } = await import('../src/config.ts');

const HOME = process.env.HX_HOME!;
const MARKER = 'SECRET-MARKER-7f3a9c-do-not-print';
const isWin = process.platform === 'win32';
const linkDir = (target: string, link: string) => symlinkSync(target, link, isWin ? 'junction' : 'dir');
const put = (p: string, body: string | Buffer = 'x', mtime?: number) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, body);
  if (mtime !== undefined) utimesSync(p, mtime / 1000, mtime / 1000);
};
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const same = (a: string, b: string) => realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();

let n = 0;
/** A fresh home layout: <base>/store, <base>/acc1, <base>/acc2 and a repo whose config lists both accounts. */
function layout(o: { accounts?: unknown } = {}) {
  const base = path.join(HOME, `l${++n}`);
  const store = path.join(base, 'store'), acc1 = path.join(base, 'acc1'), acc2 = path.join(base, 'acc2');
  for (const d of [store, acc1, acc2]) mkdirSync(d, { recursive: true });
  for (const a of [acc1, acc2]) { put(path.join(a, '.credentials.json'), `{"token":"${MARKER}"}`); put(path.join(a, '.claude.json'), `{"id":"${MARKER}"}`); }
  const root = path.join(base, 'repo'), stateDir = path.join(root, '.hx');
  mkdirSync(stateDir, { recursive: true });
  const config: any = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', sharedStore: store,
    accounts: o.accounts ?? [{ name: 'acc1', configDir: acc1 }, { name: 'acc2', configDir: acc2 }] };
  writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(config));
  return { base, store, acc1, acc2, p: { root, stateDir, config } };
}

/** Every path under dir (links not followed): kind, size, mtime, link target, content hash. */
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name), r = path.join(rel, name), st = lstatSync(p);
      if (st.isSymbolicLink()) out[r] = `link ${readlinkSync(p)} ${st.mtimeMs}`;
      else if (st.isDirectory()) { out[r] = `dir ${st.mtimeMs}`; walk(p, r); }
      else out[r] = `file ${st.size} ${st.mtimeMs} ${sha(p)}`;
    }
  };
  walk(dir, '');
  return out;
}
const files = (dir: string) => Object.values(snap(dir)).filter((v) => v.startsWith('file ')).length;

const outputs: string[] = [];
async function run(args: string[], p: any, o: { ask?: boolean; ops?: any } = {}) {
  const lines: string[] = [], err: string[] = [], log = console.log, error = console.error;
  let asked = 0;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try {
    const rc = await accountsShareCmd(args, p, { log: (l) => lines.push(l), ops: o.ops, ask: async () => { asked++; return o.ask ?? false; } });
    outputs.push(...lines, ...err);
    return { rc, out: lines.join('\n'), err: err.join('\n'), asked };
  } finally { console.log = log; console.error = error; }
}

test('SHARE_ITEMS: one constant with the linked, child-by-child, synced and never-touched lists', E2E, () => {
  assert.deepEqual([...SHARE_ITEMS.linked], ['projects', 'file-history', 'agents', 'commands', 'output-styles', 'plans', 'hooks']);
  assert.deepEqual([...SHARE_ITEMS.childByChild], ['skills', 'plugins']);
  assert.deepEqual([...SHARE_ITEMS.childSkip], ['synced']);
  assert.deepEqual([...SHARE_ITEMS.synced], ['CLAUDE.md', 'settings.json', 'settings.local.json']);
  assert.deepEqual([...SHARE_ITEMS.syncedChildren], ['plugins']);
  assert.deepEqual([...SHARE_ITEMS.neverTouched], ['.credentials.json', '.claude.json']);
  assert.ok(!sharedChild('synced') && !sharedChild('.git') && sharedChild('my-skill'));
});

test('planEntry: already, elsewhere, link, merge, move, conflicts; a store link counts as its resolved folder', E2E, () => {
  const S = '/s/projects', P = 'linux';
  assert.equal(planEntry('projects', { kind: 'none' }, { kind: 'none' }, P), null);
  assert.equal(planEntry('projects', { kind: 'link', target: S, real: S, isDir: true }, { kind: 'dir', real: S }, P)?.action, 'already');
  assert.equal(planEntry('projects', { kind: 'link', target: 'X', real: '/real', isDir: true }, { kind: 'link', target: 'x', real: '/real', isDir: true }, P)?.action, 'already');
  assert.equal(planEntry('p', { kind: 'link', target: 'C:\\S\\P', real: 'C:\\S\\P', isDir: true }, { kind: 'dir', real: 'c:\\s\\p' }, 'win32')?.action, 'already', 'case-insensitive on Windows');
  assert.deepEqual(planEntry('projects', { kind: 'link', target: '/o', real: '/o', isDir: true }, { kind: 'dir', real: S }, P), { rel: 'projects', action: 'elsewhere', note: '/o' });
  assert.deepEqual(planEntry('projects', { kind: 'link', target: '/gone' }, { kind: 'dir', real: S }, P), { rel: 'projects', action: 'elsewhere', note: '/gone' });
  assert.equal(planEntry('projects', { kind: 'none' }, { kind: 'dir', real: S }, P)?.action, 'link');
  assert.equal(planEntry('projects', { kind: 'dir', real: '/a/projects' }, { kind: 'dir', real: S }, P)?.action, 'merge');
  assert.equal(planEntry('projects', { kind: 'dir', real: '/a/projects' }, { kind: 'none' }, P)?.action, 'move');
  assert.equal(planEntry('projects', { kind: 'dir', real: '/a/projects' }, { kind: 'link', target: '/gone' }, P)?.action, 'conflict', 'a broken store link: left');
  assert.equal(planEntry('projects', { kind: 'dir', real: S }, { kind: 'dir', real: S }, P)?.action, 'already', 'the store item is the account folder: never merged into itself');
  assert.equal(planEntry('projects', { kind: 'file', real: '/a/projects' }, { kind: 'dir', real: S }, P)?.action, 'conflict');
  assert.equal(planEntry('projects', { kind: 'dir', real: '/a/projects' }, { kind: 'file', real: S }, P)?.action, 'conflict');
  assert.equal(planEntry('projects', { kind: 'none' }, { kind: 'file', real: S }, P), null);
  assert.equal(actionText({ rel: 'x', action: 'elsewhere', note: '/o' }), 'linked elsewhere: /o');
  assert.equal(actionText({ rel: 'x', action: 'already' }), 'already shared');
});

test('share: first share backs up and asks (n changes nothing), --dry-run changes nothing, --yes links; a second run changes nothing', E2E, async () => {
  const { base, store, acc1, acc2, p } = layout();
  const T = Date.parse('2026-12-01T00:00:00Z');
  put(path.join(store, 'projects', 'p1', 's.jsonl'), 'line1\n', T);
  mkdirSync(path.join(store, 'file-history'), { recursive: true });
  put(path.join(store, 'skills', 's1', 'SKILL.md'), 's1');
  put(path.join(store, 'skills', 'synced', 'store-only.md'));
  put(path.join(store, 'plugins', 'pl1', 'p.json'));
  put(path.join(store, 'plugins', 'installed.json'), '{}');
  put(path.join(acc1, 'projects', 'p2', 't.jsonl'), 'acc1 line\n', T);
  put(path.join(acc1, 'agents', 'a.md'), 'agent');
  put(path.join(acc1, 'skills', 's2', 'SKILL.md'), 's2');
  put(path.join(acc1, 'skills', 'synced', 'y.md'), 'mine');
  put(path.join(acc1, 'skills', '.hidden', 'h.md'));
  put(path.join(acc1, 'plugins', 'pl2', 'p.json'));
  put(path.join(acc1, 'plugins', 'synced', 'z.json'));
  put(path.join(acc1, 'plugins', 'config.json'), '{"a":1}');
  put(path.join(acc1, 'cache', 'c.bin'));
  put(path.join(acc1, 'CLAUDE.md'), '# mine');
  linkDir(path.join(store, 'file-history'), path.join(acc2, 'file-history')); // acc2 already shares file-history
  const creds = [acc1, acc2].flatMap((a) => ['.credentials.json', '.claude.json'].map((f) => [path.join(a, f), sha(path.join(a, f))]));
  const before = { store: snap(store), acc1: snap(acc1), acc2: snap(acc2) };

  // the plan, printed per account
  const dry = await run(['--dry-run'], p);
  assert.equal(dry.rc, 0, dry.err);
  assert.equal(dry.asked, 0);
  assert.match(dry.out, /acc1 \(.*acc1\)\n {2}projects +merge into the store, then link\n {2}file-history +link to the store\n {2}agents +move to the store, then link/);
  assert.match(dry.out, /acc2 \(.*\)\n {2}projects +link to the store\n {2}file-history +already shared/);
  assert.match(dry.out, /skills\/s2 +move to the store, then link/);
  assert.match(dry.out, /skills\/s1 +link to the store/);
  // the folder items never name the synced files, the skipped children or the files never touched (#498: the synced
  // files are listed in their own block after the accounts)
  const [folderPart, syncPart = ''] = dry.out.split('synced files (the store and the accounts above):');
  assert.doesNotMatch(folderPart, /synced|\.hidden|installed\.json|config\.json|cache|CLAUDE\.md|credentials|\.claude\.json/);
  assert.match(syncPart, /\n {2}CLAUDE\.md +to sync: acc1's copy to store, acc2\n/);
  assert.match(syncPart, /\n {2}plugins\/config\.json +to sync: acc1's copy to store, acc2\n/);
  assert.match(syncPart, /\n {2}plugins\/installed\.json +to sync: store's copy to acc1, acc2\n/);
  assert.doesNotMatch(syncPart, /settings|credentials|\.claude\.json|cache|\.hidden|plugins\/synced|plugins\/pl\d/);
  assert.match(dry.out, /first share of acc1, acc2: a full backup .* would be made first\ndry run: nothing changed/);
  assert.deepEqual({ store: snap(store), acc1: snap(acc1), acc2: snap(acc2) }, before, '--dry-run changes nothing');
  assert.ok(!existsSync(path.join(HOME, '.hx', 'backups')), 'no backup on a dry run');

  // answer n: the backup is made, nothing in the accounts or the store changes, nothing recorded
  const no = await run([], p, { ask: false });
  assert.equal(no.rc, 0, no.err);
  assert.equal(no.asked, 1);
  assert.match(no.out, /not shared: nothing changed/);
  assert.deepEqual({ store: snap(store), acc1: snap(acc1), acc2: snap(acc2) }, before, 'n changes nothing');
  assert.equal(readShared().accounts.length, 0);
  const backups = readdirSync(path.join(HOME, '.hx', 'backups'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^accounts-\d{4}-\d\d-\d\dT/);
  const bk = path.join(HOME, '.hx', 'backups', backups[0]);
  // the backup: the whole folder, credentials byte for byte, links copied as links (the store not copied through them)
  for (const a of ['acc1', 'acc2']) for (const f of ['.credentials.json', '.claude.json'])
    assert.equal(sha(path.join(bk, a, f)), sha(path.join(base, a, f)), `${a}/${f}`);
  assert.ok(existsSync(path.join(bk, 'acc1', 'cache', 'c.bin')) && existsSync(path.join(bk, 'acc1', 'skills', 'synced', 'y.md')));
  assert.ok(isLink(path.join(bk, 'acc2', 'file-history')), 'a junction is copied as a link');
  assert.ok(same(path.join(bk, 'acc2', 'file-history'), path.join(store, 'file-history')));
  assert.deepEqual(Object.keys(snap(path.join(bk, 'acc2'))).sort(), ['.claude.json', '.credentials.json', 'file-history']);

  // --yes: shared
  const yes = await run(['--yes'], p);
  assert.equal(yes.rc, 0, yes.err + yes.out);
  assert.equal(yes.asked, 0);
  for (const a of [acc1, acc2]) {
    for (const item of ['projects', 'file-history', 'agents', 'skills/s1', 'skills/s2', 'plugins/pl1', 'plugins/pl2']) {
      assert.ok(isLink(path.join(a, item)), `${a} ${item} is a link`);
      assert.ok(same(path.join(a, item), path.join(store, item)), `${a} ${item} points at the store`);
    }
    assert.ok(!isLink(path.join(a, 'skills')) && !isLink(path.join(a, 'plugins')), 'skills and plugins: child by child');
  }
  assert.equal(readFileSync(path.join(store, 'projects', 'p2', 't.jsonl'), 'utf8'), 'acc1 line\n');
  assert.equal(readFileSync(path.join(store, 'agents', 'a.md'), 'utf8'), 'agent');
  assert.equal(readFileSync(path.join(acc2, 'skills', 's2', 'SKILL.md'), 'utf8'), 's2', 'the new skill reaches acc2');
  // untouched: synced, dot children, plugin files, everything not listed, the credentials
  assert.ok(!isLink(path.join(acc1, 'skills', 'synced')) && readFileSync(path.join(acc1, 'skills', 'synced', 'y.md'), 'utf8') === 'mine');
  assert.ok(!isLink(path.join(acc1, 'plugins', 'synced')) && !isLink(path.join(acc1, 'skills', '.hidden')));
  assert.ok(!existsSync(path.join(acc2, 'skills', 'synced')) && !existsSync(path.join(acc2, 'plugins', 'synced')));
  // the plugin files and CLAUDE.md are synced files (#498): real files, the same everywhere
  for (const a of [acc1, acc2, store]) for (const [f, body] of [['plugins/installed.json', '{}'], ['plugins/config.json', '{"a":1}'], ['CLAUDE.md', '# mine']]) {
    assert.ok(!isLink(path.join(a, f)), `${a} ${f} is a real file`);
    assert.equal(readFileSync(path.join(a, f), 'utf8'), body, `${a} ${f}`);
  }
  assert.equal(readFileSync(path.join(acc1, 'plugins', 'config.json'), 'utf8'), '{"a":1}');
  assert.ok(existsSync(path.join(acc1, 'cache', 'c.bin')) && !isLink(path.join(acc1, 'cache')) && !existsSync(path.join(store, 'cache')));
  assert.equal(readFileSync(path.join(acc1, 'CLAUDE.md'), 'utf8'), '# mine');
  for (const [f, h] of creds) { assert.ok(!isLink(f)); assert.equal(sha(f), h, f); }
  assert.ok(!existsSync(path.join(store, '.credentials.json')) && !existsSync(path.join(store, '.claude.json')));
  const rec = readShared();
  assert.deepEqual(rec.accounts.map((r) => r.name), ['acc1', 'acc2']);
  assert.ok(rec.accounts.every((r) => same(r.configDir, r.name === 'acc1' ? acc1 : acc2) && same(r.store, store)));

  // second run: nothing changes, every item already shared, no new backup, no question
  const recBefore = readFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), 'utf8');
  const nBackups = readdirSync(path.join(HOME, '.hx', 'backups')).length;
  assert.equal(nBackups, 2, 'the declined run and the --yes run each made a backup');
  const after = { store: snap(store), acc1: snap(acc1), acc2: snap(acc2) };
  const again = await run([], p);
  assert.equal(again.rc, 0, again.err);
  assert.equal(again.asked, 0);
  assert.deepEqual({ store: snap(store), acc1: snap(acc1), acc2: snap(acc2) }, after, 'the second run changes nothing');
  assert.equal(readFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), 'utf8'), recBefore);
  assert.equal(readdirSync(path.join(HOME, '.hx', 'backups')).length, nBackups, 'no backup on a later run');
  const [folderOut, syncOut] = again.out.split('synced files (the store and the accounts above):');
  const items = folderOut.split('\n').filter((l) => l.startsWith('  '));
  assert.equal(items.length, 14, again.out);
  assert.ok(items.every((l) => /already shared$/.test(l)), again.out);
  const synced = syncOut.split('\n').filter((l) => l.startsWith('  '));
  assert.equal(synced.length, 3, again.out);
  assert.ok(synced.every((l) => /in sync$/.test(l)), again.out);
  assert.match(again.out, /nothing to change: every item is already shared and every synced file in sync/);
});

test("share: the owner's layout (junctions to the store already) is detected and skipped, unchanged", E2E, async () => {
  const { store, acc1, acc2, p } = layout();
  for (const d of ['projects', 'file-history', 'agents', 'commands', 'skills/s1']) put(path.join(store, d, 'f.txt'), d);
  for (const a of [acc1, acc2]) {
    for (const d of ['projects', 'file-history', 'agents', 'commands']) linkDir(path.join(store, d), path.join(a, d));
    mkdirSync(path.join(a, 'skills'));
    linkDir(path.join(store, 'skills', 's1'), path.join(a, 'skills', 's1'));
  }
  put(path.join(acc1, 'hooks', 'h.sh'), 'hook'); // not yet shared: moves to the store
  const before = { acc1: snap(acc1), acc2: snap(acc2) };
  const r = await run(['--yes'], p);
  assert.equal(r.rc, 0, r.err + r.out);
  for (const a of ['acc1', 'acc2']) for (const d of ['projects', 'file-history', 'agents', 'commands', 'skills/s1'])
    assert.match(r.out, new RegExp(`${a} \\(.*\\)[^]*?\\n {2}${d.replace('/', '\\/')} +already shared`), `${a} ${d}`);
  for (const [k, a] of [['acc1', acc1], ['acc2', acc2]] as const) {
    const now = snap(a);
    for (const d of ['projects', 'file-history', 'agents', 'commands', path.join('skills', 's1')]) assert.equal(now[d], before[k][d], `${k} ${d} unchanged`);
  }
  assert.ok(isLink(path.join(acc1, 'hooks')) && isLink(path.join(acc2, 'hooks')));
  assert.equal(readFileSync(path.join(store, 'hooks', 'h.sh'), 'utf8'), 'hook');
});

test('merge: a .jsonl prefix keeps the longer, other files the newer, the other copy in its side backup; nothing deleted', E2E, async () => {
  const { store, acc1, acc2, p } = layout({ accounts: undefined });
  const OLD = Date.parse('2026-11-01T00:00:00Z'), NEW = Date.parse('2026-12-01T00:00:00Z');
  const S = (f: string) => path.join(store, 'projects', f), A = (f: string) => path.join(acc1, 'projects', f);
  put(S('a.jsonl'), 'l1\nl2\nl3\n', OLD); put(A('a.jsonl'), 'l1\n', NEW);           // store longer (account newer): store kept
  put(S('d/b.jsonl'), 'l1\n', NEW); put(A('d/b.jsonl'), 'l1\nl2\n', OLD);           // account longer: account kept
  put(S('c.txt'), 'store', OLD); put(A('c.txt'), 'account', NEW);                    // account newer
  put(S('e.txt'), 'store', NEW); put(A('e.txt'), 'account', OLD);                    // store newer
  put(S('f.jsonl'), 'x1\n', OLD); put(A('f.jsonl'), 'y1\ny2\n', NEW);                // not a prefix: the newer
  put(S('same.txt'), 'same', OLD); put(A('same.txt'), 'same', NEW);                  // identical: kept once
  put(A('only/acc.txt'), 'only');                                                    // only in the account: moved
  const count = () => files(acc1) + files(acc2) + files(store) - 4; // the credentials of both accounts
  const before = count();
  const r = await run(['--yes'], p);
  assert.equal(r.rc, 0, r.err + r.out);
  assert.match(r.out, /acc1 projects: merged \(\d+ moved, 1 identical kept once, 5 conflicts\) and linked/);
  assert.ok(isLink(path.join(acc1, 'projects')) && same(path.join(acc1, 'projects'), path.join(store, 'projects')));
  const txt = (f: string) => readFileSync(f, 'utf8');
  assert.equal(txt(S('a.jsonl')), 'l1\nl2\nl3\n');
  assert.equal(txt(S('d/b.jsonl')), 'l1\nl2\n');
  assert.equal(txt(S('c.txt')), 'account');
  assert.equal(txt(S('e.txt')), 'store');
  assert.equal(txt(S('f.jsonl')), 'y1\ny2\n');
  assert.equal(txt(S('same.txt')), 'same');
  assert.equal(txt(S('only/acc.txt')), 'only');
  const [stamp] = readdirSync(path.join(acc1, SHARE_BACKUP_DIR));
  const AB = (f: string) => path.join(acc1, SHARE_BACKUP_DIR, stamp, 'projects', f), SB = (f: string) => path.join(store, SHARE_BACKUP_DIR, stamp, 'projects', f);
  assert.equal(txt(AB('a.jsonl')), 'l1\n');
  assert.equal(txt(SB('d/b.jsonl')), 'l1\n');
  assert.equal(txt(SB('c.txt')), 'store');
  assert.equal(txt(AB('e.txt')), 'account');
  assert.equal(txt(SB('f.jsonl')), 'x1\n');
  assert.equal(count(), before - 1, 'nothing deleted: only the identical duplicate is kept once');
  // the backup folders are never shared or merged on a rerun
  const again = await run([], p);
  assert.equal(again.rc, 0);
  assert.doesNotMatch(again.out, /hx-share-backup/);
});

test('conflictWinner: identical, the longer .jsonl of a prefix pair, else the newer (a tie keeps the store)', E2E, () => {
  const d = path.join(HOME, 'cw'), a = path.join(d, 'a'), s = path.join(d, 's');
  const T = Date.parse('2026-12-01T00:00:00Z');
  put(`${a}.jsonl`, 'x\n', T); put(`${s}.jsonl`, 'x\n', T + 5000);
  assert.equal(conflictWinner(`${a}.jsonl`, `${s}.jsonl`), 'same');
  put(`${a}.jsonl`, 'x\ny\n', T); assert.equal(conflictWinner(`${a}.jsonl`, `${s}.jsonl`), 'account', 'longer wins over newer');
  put(`${a}.txt`, 'x\ny\n', T); put(`${s}.txt`, 'x\n', T + 5000);
  assert.equal(conflictWinner(`${a}.txt`, `${s}.txt`), 'store', 'not a .jsonl: the newer');
  put(`${a}.txt`, 'aa', T); put(`${s}.txt`, 'bb', T);
  assert.equal(conflictWinner(`${a}.txt`, `${s}.txt`), 'store', 'a tie keeps the store');
  const big = Buffer.alloc(200_000, 7);
  put(`${a}.jsonl`, Buffer.concat([big, Buffer.from('more\n')]), T); put(`${s}.jsonl`, big, T + 5000);
  assert.equal(conflictWinner(`${a}.jsonl`, `${s}.jsonl`), 'account', 'a prefix longer than one read chunk');
});

test('share: an EBUSY item is skipped and reported, the rest goes on, and a rerun finishes it', E2E, async () => {
  const { store, acc1, acc2, p } = layout();
  put(path.join(store, 'agents', 'a.md'));
  put(path.join(store, 'commands', 'c.md'));
  put(path.join(acc1, 'commands', 'mine.md'), 'mine');
  const busy = path.join(acc1, 'commands');
  const ops = { ...share.defaultOps(), symlink: (t: string, l: string) => {
    if (l === busy) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    share.defaultOps().symlink(t, l);
  } };
  const r = await run(['--yes'], p, { ops });
  assert.equal(r.rc, 1);
  assert.match(r.out, /acc1 commands: skipped \(EBUSY: in use\) — run hx accounts share again to finish it/);
  assert.match(r.out, /1 item not done — run hx accounts share again/);
  assert.ok(isLink(path.join(acc1, 'agents')) && isLink(path.join(acc2, 'agents')) && isLink(path.join(acc2, 'commands')), 'the others are done');
  assert.ok(!isLink(busy));
  assert.equal(readFileSync(path.join(store, 'commands', 'mine.md'), 'utf8'), 'mine', 'merged before the link failed: nothing lost');
  const again = await run([], p);
  assert.equal(again.rc, 0, again.out);
  assert.equal(again.asked, 0, 'already recorded: no second question');
  assert.ok(isLink(busy) && same(busy, path.join(store, 'commands')));
});

test('share: linked elsewhere is left and reported; a store item that is a link is linked by its resolved path; the store account is skipped', E2E, async () => {
  const { base, store, acc1, acc2, p } = layout();
  const other = path.join(base, 'other'), realHooks = path.join(base, 'real-hooks');
  put(path.join(other, 'x.md')); put(path.join(realHooks, 'h.sh'));
  put(path.join(store, 'commands', 'c.md'));
  linkDir(other, path.join(acc1, 'commands'));
  linkDir(realHooks, path.join(store, 'hooks'));
  p.config.accounts = [...p.config.accounts, { name: 'main', configDir: store }, { name: 'gone', configDir: path.join(base, 'nope') }];
  const r = await run(['--yes'], p);
  assert.equal(r.rc, 0, r.err + r.out);
  assert.match(r.out, new RegExp(`\\n {2}commands +linked elsewhere: ${realpathSync(other).replace(/\\/g, '\\\\')}`));
  assert.equal(realpathSync(path.join(acc1, 'commands')), realpathSync(other), 'left as is');
  for (const a of [acc1, acc2]) assert.equal(realpathSync(path.join(a, 'hooks')).toLowerCase(), realpathSync(realHooks).toLowerCase());
  assert.match(r.out, /main \(.*\): it is the shared store — skipped/);
  assert.match(r.out, /gone \(.*nope\): its folder .* does not exist — skipped/);
  assert.ok(!readShared().accounts.some((x) => x.name === 'main' || x.name === 'gone'));
});

test('share: refused with the repo named while a runner is up (this repo, repos.json, fleet.json); --dry-run is not; none proceeds', E2E, async () => {
  const { base, acc1, p } = layout();
  put(path.join(acc1, 'agents', 'a.md'));
  const live = (root: string, pid: number) => put(path.join(root, '.hx', 'live.json'), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
  const hxDir = path.join(HOME, '.hx');
  // the current repo
  live(p.root, process.ppid);
  let r = await run(['--yes'], p);
  assert.equal(r.rc, 1);
  assert.ok(r.err.includes(`a runner is up in ${path.resolve(p.root)}`), r.err);
  assert.match(r.err, /hx pause --now/);
  assert.ok(!isLink(path.join(acc1, 'agents')), 'nothing changed');
  const d = await run(['--dry-run'], p);
  assert.equal(d.rc, 0, d.err);
  assert.match(d.out, /agents +move to the store/);
  rmSync(path.join(p.root, '.hx', 'live.json'));
  // a repo in repos.json, then one in fleet.json
  for (const [file, name] of [['repos.json', 'seen'], ['fleet.json', 'fleet']] as const) {
    const other = path.join(base, name);
    live(other, process.ppid);
    put(path.join(hxDir, file), JSON.stringify({ repos: [{ root: path.join(base, 'idle') }, { root: other, repo: 'me/x' }] }));
    assert.equal(liveRunnerRepo(p.root)?.root, path.resolve(other));
    r = await run(['--yes'], p);
    assert.equal(r.rc, 1, file);
    assert.ok(r.err.includes(`a runner is up in ${path.resolve(other)}`), r.err);
    rmSync(path.join(hxDir, file));
  }
  // a dead pid in live.json, our own pid, and an unreadable repos.json are not a runner
  live(p.root, 2 ** 22 + 12345);
  put(path.join(hxDir, 'repos.json'), '{nope');
  assert.equal(liveRunnerRepo(p.root), null);
  live(p.root, process.pid);
  r = await run(['--yes'], p);
  assert.equal(r.rc, 0, r.err);
  assert.ok(isLink(path.join(acc1, 'agents')));
  rmSync(path.join(hxDir, 'repos.json'));
});

test('hx accounts share: options, --, help, no accounts, an invalid list; main routes it', E2E, async () => {
  const { p } = layout();
  for (const bad of [['--nope'], ['-x'], ['x'], ['--', '--yes'], ['-']]) {
    const r = await run(bad, p);
    assert.equal(r.rc, 2, bad.join(' '));
    assert.match(r.err, /usage: hx accounts share \[--dry-run\] \[--yes\]/);
  }
  const h = await run(['--help'], p);
  assert.equal(h.rc, 0);
  assert.equal(h.out, 'usage: hx accounts share [--dry-run] [--yes]');
  assert.equal((await run(['--', ], p)).asked, 1, 'a lone -- ends the options: a share (first share asks)');
  const none = await run([], { ...p, config: { ...p.config, accounts: undefined } });
  assert.match(none.out, /^no accounts set/);
  const inv = await run([], { ...p, config: { ...p.config, accounts: [{ name: 'Bad', configDir: '~/x' }] } });
  assert.equal(inv.rc, 1);
  assert.match(inv.err, /invalid: account name "Bad"/);
  const viaAccounts = await (async () => { const e = console.error; console.error = () => {}; try { return await accountsCmd(['share', '--nope'], p as any); } finally { console.error = e; } })();
  assert.equal(viaAccounts, 2);
  const log = console.log; const out: string[] = []; console.log = (...a) => { out.push(a.join(' ')); };
  try { await main(['help']); } finally { console.log = log; }
  assert.match(out.join('\n'), /^ {2}accounts share \[--dry-run\] \[--yes\]$/m);
});

test('the credentials marker appears in no output of hx accounts share', E2E, () => {
  assert.ok(outputs.length > 20, 'the other tests ran first');
  for (const l of outputs) assert.ok(!l.includes(MARKER), l);
  assert.ok(!readFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), 'utf8').includes(MARKER));
});

test('planAccount: a skills folder that is itself a link to the store is one item, already shared', E2E, () => {
  const { store, acc1 } = layout();
  put(path.join(store, 'skills', 's1', 'SKILL.md'));
  linkDir(path.join(store, 'skills'), path.join(acc1, 'skills'));
  const plan = planAccount({ name: 'acc1', configDir: acc1 }, store);
  assert.deepEqual(plan.items, [{ rel: 'skills', action: 'already' }]);
});

test('docs: the guide describes hx accounts share, every item of SHARE_ITEMS and the backups', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('### Sharing one Claude state'), d.indexOf('## Agent CLIs'));
  assert.ok(sec.length > 200, 'the section exists');
  for (const w of ['hx accounts share', '--dry-run', '--yes', 'hx pause --now', 'accounts-shared.json', 'backups/accounts-', SHARE_BACKUP_DIR,
    'already shared', 'linked elsewhere', 'junction', 'symlink', 'synced'])
    assert.ok(sec.includes(w), w);
  for (const item of [...SHARE_ITEMS.linked, ...SHARE_ITEMS.childByChild, ...SHARE_ITEMS.childSkip, ...SHARE_ITEMS.synced, ...SHARE_ITEMS.neverTouched])
    assert.ok(sec.includes(`\`${item}\``), item);
});
