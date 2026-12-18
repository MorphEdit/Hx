// Synced files and the run-time sync of the shared accounts (#498): planSync (pure), hx accounts share with differing
// copies, and sharedSyncer (what hx run does at its start and before each session). Every folder is under the
// temporary HX_HOME that isolate.ts sets: never a real account folder.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

process.env.HX_GH_BIN = path.join(import.meta.dirname, 'fakes', 'gh.mjs');
const share = await import('../src/accounts-share.ts');
const { SHARE_BACKUP_DIR, planSync, syncText, badContent, readShared, recordedHash, sharedSyncer, defaultOps, syncedRels } = share;
const { accountsShareCmd } = await import('../src/cli.ts');
const { DEFAULTS } = await import('../src/config.ts');

const HOME = process.env.HX_HOME!;
const MARKER = 'SECRET-MARKER-498-do-not-print';
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const put = (p: string, body: string, mtime?: number) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, body);
  if (mtime !== undefined) utimesSync(p, mtime / 1000, mtime / 1000);
};
const txt = (p: string) => readFileSync(p, 'utf8');
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const T1 = Date.parse('2026-12-01T00:00:00Z'), T2 = T1 + 3600_000, T3 = T2 + 3600_000;

let n = 0;
function layout() {
  const base = path.join(HOME, `s${++n}`);
  const store = path.join(base, 'store'), acc1 = path.join(base, 'acc1'), acc2 = path.join(base, 'acc2');
  for (const d of [store, acc1, acc2]) mkdirSync(d, { recursive: true });
  for (const a of [acc1, acc2]) { put(path.join(a, '.credentials.json'), `{"token":"${MARKER}"}`); put(path.join(a, '.claude.json'), `{"id":"${MARKER}"}`); }
  const root = path.join(base, 'repo'), stateDir = path.join(root, '.hx');
  mkdirSync(stateDir, { recursive: true });
  const accounts = [{ name: 'acc1', configDir: acc1 }, { name: 'acc2', configDir: acc2 }];
  const config: any = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', sharedStore: store, accounts };
  return { base, store, acc1, acc2, accounts, p: { root, stateDir, config } };
}
const outputs: string[] = [];
async function share1(args: string[], p: any) {
  const lines: string[] = [], err: string[] = [], e = console.error;
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try {
    const rc = await accountsShareCmd(args, p, { log: (l) => lines.push(l), ask: async () => true });
    outputs.push(...lines, ...err);
    return { rc, out: lines.join('\n'), err: err.join('\n') };
  } finally { console.error = e; }
}
/** Every file under dir (links not followed): size, mtime, content hash. */
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name), r = path.join(rel, name), st = lstatSync(p);
      if (st.isSymbolicLink()) out[r] = `link ${readlinkSync(p)} ${st.mtimeMs}`;
      else if (st.isDirectory()) { out[r] = `dir ${st.mtimeMs}`; walk(p, r); }
      else out[r] = `file ${st.mtimeMs} ${sha(readFileSync(p))}`;
    }
  };
  walk(dir, '');
  return out;
}
const copy = (side: string, body: string | null, mtimeMs = T1, bad?: string) =>
  body === null ? { side, file: side, state: 'none' as const } : { side, file: side, state: 'file' as const, hash: sha(body), mtimeMs, bad };

test('badContent: empty or white space only, a .json that does not parse; a BOM is not content', E2E, () => {
  assert.equal(badContent('CLAUDE.md', Buffer.from('')), 'empty');
  assert.equal(badContent('CLAUDE.md', Buffer.from(' \r\n\t\r')), 'empty');
  assert.equal(badContent('settings.json', Buffer.from('﻿')), 'empty');
  assert.equal(badContent('settings.json', Buffer.from('{"a":')), 'not valid JSON');
  assert.equal(badContent('plugins/x.JSON', Buffer.from('nope')), 'not valid JSON');
  assert.equal(badContent('settings.json', Buffer.from('﻿{"a":1}\r\n')), undefined);
  assert.equal(badContent('CLAUDE.md', Buffer.from('{ not json, fine in markdown')), undefined);
  assert.equal(badContent('CLAUDE.md', Buffer.from([0xff, 0xfe, 0x41])), undefined, 'invalid UTF-8 is still content');
});

test('planSync on a share (no record): identical = in sync; the newest valid copy wins, the others backed up, a missing side filled', E2E, () => {
  assert.equal(planSync('x', [copy('store', null), copy('acc1', null)]), null, 'no copy anywhere');
  const same = planSync('s.json', [copy('store', '{}', T1), copy('acc1', '{}', T3), copy('acc2', '{}', T2)])!;
  assert.equal(same.action, 'in-sync');
  assert.equal(same.hash, sha('{}'));
  assert.equal(syncText(same), 'in sync');
  const s = planSync('s.json', [copy('store', '{"s":1}', T1), copy('acc1', '{"a":1}', T2), copy('acc2', '{"b":1}', T3)])!;
  assert.deepEqual([s.action, s.from, s.targets, s.backups, s.hash], ['sync', 'acc2', ['store', 'acc1'], ['store', 'acc1'], sha('{"b":1}')]);
  assert.equal(syncText(s), "to sync: acc2's copy to store, acc1");
  // empty or invalid: never wins over a non-empty valid copy, even the newest; reported
  const b = planSync('s.json', [copy('store', '{"s":1}', T1), copy('acc1', '', T3, 'empty'), copy('acc2', '{bad', T3 + 1, 'not valid JSON')])!;
  assert.deepEqual([b.action, b.from, b.targets, b.backups], ['sync', 'store', ['acc1', 'acc2'], ['acc1', 'acc2']]);
  assert.deepEqual(b.bad, [{ side: 'acc1', why: 'empty' }, { side: 'acc2', why: 'not valid JSON' }]);
  assert.match(syncText(b), /^to sync: store's copy to acc1, acc2 \(acc1's copy is empty — not used; acc2's copy is not valid JSON — not used\)$/);
  // missing sides get the copy, nothing backed up there
  const m = planSync('CLAUDE.md', [copy('store', null), copy('acc1', '# x', T1), copy('acc2', null)])!;
  assert.deepEqual([m.action, m.from, m.targets, m.backups], ['sync', 'acc1', ['store', 'acc2'], []]);
  // no valid copy at all: left as is
  const l = planSync('s.json', [copy('store', '', T1, 'empty'), copy('acc1', '{x', T2, 'not valid JSON'), copy('acc2', null)])!;
  assert.deepEqual([l.action, l.targets, l.hash], ['left', [], undefined]);
  assert.match(syncText(l), /^left as is \(store's copy is empty — not used; acc1's copy is not valid JSON — not used\)$/);
  // a tie keeps the earlier side (the store first)
  assert.equal(planSync('s.json', [copy('store', '{"s":1}', T2), copy('acc1', '{"a":1}', T2)])!.from, 'store');
  // a skipped side (a link, a folder) is left out and noted
  const k = planSync('s.json', [copy('store', '{}', T1), { side: 'acc1', file: 'x', state: 'skip', note: 'a link — left as is' }])!;
  assert.equal(k.action, 'in-sync');
  assert.equal(syncText(k), "in sync (acc1's is a link — left as is)");
});

test('planSync at run time (a record): the changed copy wins over newer unchanged ones; two changed: the newest, the other backed up; a bad change replaces nothing', E2E, () => {
  const R = sha('{"v":0}');
  const one = planSync('s.json', [copy('store', '{"v":0}', T3), copy('acc1', '{"v":1}', T1), copy('acc2', '{"v":0}', T3)], R)!;
  assert.deepEqual([one.from, one.targets, one.backups, one.hash], ['acc1', ['store', 'acc2'], [], sha('{"v":1}')], 'unchanged copies are replaced without a backup');
  const two = planSync('s.json', [copy('store', '{"v":0}', T1), copy('acc1', '{"v":1}', T2), copy('acc2', '{"v":2}', T3)], R)!;
  assert.deepEqual([two.from, two.targets, two.backups], ['acc2', ['store', 'acc1'], ['acc1']]);
  const bad = planSync('s.json', [copy('store', '{"v":0}', T1), copy('acc1', '{"v":0}', T1), copy('acc2', '', T3, 'empty')], R)!;
  assert.deepEqual([bad.action, bad.targets, bad.hash], ['left', [], undefined]);
  assert.deepEqual(bad.bad, [{ side: 'acc2', why: 'empty' }]);
  const fill = planSync('s.json', [copy('store', '{"v":0}', T1), copy('acc1', '{x', T3, 'not valid JSON'), copy('acc2', null)], R)!;
  assert.deepEqual([fill.action, fill.from, fill.targets, fill.backups], ['sync', 'store', ['acc2'], []], 'a valid unchanged copy fills a missing side only');
  const mix = planSync('s.json', [copy('store', '{"v":0}', T1), copy('acc1', '{"v":1}', T2), copy('acc2', '', T3, 'empty')], R)!;
  assert.deepEqual([mix.from, mix.targets, mix.backups], ['acc1', ['store', 'acc2'], ['acc2']], 'the bad changed copy is backed up, then replaced');
});

test('hx accounts share: a settings.json differing in the store and both accounts ends as the newest everywhere, the others in their sides\' backups; an empty or invalid copy never wins; a second run changes nothing', E2E, async () => {
  const { store, acc1, acc2, p } = layout();
  put(path.join(store, 'settings.json'), '{"from":"store"}', T1);
  put(path.join(acc1, 'settings.json'), '{"from":"acc1"}', T3);  // the newest
  put(path.join(acc2, 'settings.json'), '{"from":"acc2"}', T2);
  put(path.join(store, 'CLAUDE.md'), '# store', T1);
  put(path.join(acc1, 'CLAUDE.md'), '', T3);                     // newest but empty
  put(path.join(acc2, 'settings.local.json'), '{"a":', T3);     // newest but invalid
  put(path.join(acc1, 'settings.local.json'), '{"a":1}', T1);
  put(path.join(acc2, 'plugins', 'known.json'), '{"k":1}', T2);  // only in acc2: copied to the others
  put(path.join(acc1, 'plugins', '.dot.json'), 'dot');
  put(path.join(acc1, 'plugins', 'synced', 'x.json'), 'mine');
  const creds = [acc1, acc2].flatMap((a) => ['.credentials.json', '.claude.json'].map((f) => [path.join(a, f), sha(readFileSync(path.join(a, f)))]));

  const dry = await share1(['--dry-run'], p);
  assert.equal(dry.rc, 0, dry.err);
  assert.match(dry.out, /synced files \(the store and the accounts above\):\n {2}CLAUDE\.md +to sync: store's copy to acc1, acc2 \(acc1's copy is empty — not used\)\n/);
  assert.match(dry.out, /\n {2}settings\.json +to sync: acc1's copy to store, acc2\n/);
  assert.match(dry.out, /\n {2}settings\.local\.json +to sync: acc1's copy to store, acc2 \(acc2's copy is not valid JSON — not used\)\n/);
  assert.match(dry.out, /\n {2}plugins\/known\.json +to sync: acc2's copy to store, acc1\n/);
  assert.doesNotMatch(dry.out, /\.dot\.json|plugins\/synced|credentials|\.claude\.json/);

  const r = await share1(['--yes'], p);
  assert.equal(r.rc, 0, r.err + r.out);
  for (const d of [store, acc1, acc2]) {
    assert.equal(txt(path.join(d, 'settings.json')), '{"from":"acc1"}', d);
    assert.equal(txt(path.join(d, 'CLAUDE.md')), '# store', `${d}: the empty copy never wins`);
    assert.equal(txt(path.join(d, 'settings.local.json')), '{"a":1}', `${d}: the invalid copy never wins`);
    assert.equal(txt(path.join(d, 'plugins', 'known.json')), '{"k":1}', d);
    for (const f of ['settings.json', 'CLAUDE.md']) assert.ok(!isLink(path.join(d, f)) && statSync(path.join(d, f)).isFile(), `${d} ${f}: a real file`);
    assert.equal(statSync(path.join(d, 'settings.json')).mtimeMs, T3, 'the winner\'s modification time kept');
  }
  // the copies replaced, each in its own side's backup, at the same relative path
  const [stamp] = readdirSync(path.join(store, SHARE_BACKUP_DIR));
  const bk = (root: string, rel: string) => path.join(root, SHARE_BACKUP_DIR, stamp, ...rel.split('/'));
  assert.equal(txt(bk(store, 'settings.json')), '{"from":"store"}');
  assert.equal(txt(bk(acc2, 'settings.json')), '{"from":"acc2"}');
  assert.ok(!existsSync(bk(acc1, 'settings.json')), 'the winner is not backed up');
  assert.equal(txt(bk(acc1, 'CLAUDE.md')), '');
  assert.equal(txt(bk(acc2, 'settings.local.json')), '{"a":');
  assert.match(r.out, /settings\.json: acc1's copy to store, acc2 — the copies replaced are in \.hx-share-backup.* of store, acc2/);
  assert.match(r.out, /CLAUDE\.md: acc1's copy is empty — not used/);
  // untouched: dot names, plugins/synced, the credentials
  assert.ok(!existsSync(path.join(acc2, 'plugins', '.dot.json')) && !existsSync(path.join(store, 'plugins', 'synced')));
  for (const [f, h] of creds) assert.equal(sha(readFileSync(f)), h, f);
  // the hashes recorded
  const rec = readShared();
  assert.equal(recordedHash(rec, store, 'settings.json'), sha('{"from":"acc1"}'));
  assert.equal(recordedHash(rec, store, 'plugins/known.json'), sha('{"k":1}'));

  // a second run: no file, link or modification time changes
  const before = { store: snap(store), acc1: snap(acc1), acc2: snap(acc2), rec: txt(path.join(HOME, '.hx', 'accounts-shared.json')) };
  const again = await share1([], p);
  assert.equal(again.rc, 0, again.err);
  assert.deepEqual({ store: snap(store), acc1: snap(acc1), acc2: snap(acc2), rec: txt(path.join(HOME, '.hx', 'accounts-shared.json')) }, before);
  assert.match(again.out, /\n {2}settings\.json +in sync\n/);
  assert.match(again.out, /nothing to change: every item is already shared and every synced file in sync/);
});

test('hx accounts share: an account already shared before #498 gets its synced files synced and their hashes recorded, no question', E2E, async () => {
  const { store, acc1, acc2, p } = layout();
  const r0 = await share1(['--yes'], p);
  assert.equal(r0.rc, 0, r0.out);
  put(path.join(acc2, 'CLAUDE.md'), '# acc2', T2);
  const r = await share1([], p);
  assert.equal(r.rc, 0, r.out);
  for (const d of [store, acc1]) assert.equal(txt(path.join(d, 'CLAUDE.md')), '# acc2');
  assert.equal(recordedHash(readShared(), store, 'CLAUDE.md'), sha('# acc2'));
});

test('sharedSyncer: only accounts recorded as shared; a changed file carried over, a bad one reported once, new skill and plugin folders linked, a merge left', E2E, async () => {
  const { base, store, acc1, acc2, accounts, p } = layout();
  const acc3 = path.join(base, 'acc3');
  put(path.join(acc3, 'settings.json'), '{"acc3":1}', T3);
  put(path.join(store, 'settings.json'), '{"v":0}', T1);
  const r0 = await share1(['--yes'], p);  // shares acc1 and acc2 (acc3 is not in the config then)
  assert.equal(r0.rc, 0, r0.out);
  const lines: string[] = [];
  const sync = sharedSyncer({ accounts: [...accounts, { name: 'acc3', configDir: acc3 }], store, log: (l) => lines.push(l) });
  sync();
  assert.deepEqual(lines, [], 'nothing changed since the share: nothing done');

  put(path.join(acc2, 'settings.json'), '{"v":1}', T2);
  sync();
  for (const d of [store, acc1, acc2]) assert.equal(txt(path.join(d, 'settings.json')), '{"v":1}');
  assert.equal(txt(path.join(acc3, 'settings.json')), '{"acc3":1}', 'an account never shared is never touched');
  assert.deepEqual(lines, ["accounts sync: settings.json — acc2's copy to store, acc1"]);
  assert.equal(recordedHash(readShared(), store, 'settings.json'), sha('{"v":1}'));

  // an empty or invalid copy never replaces a valid one, reported once however many times it is seen
  lines.length = 0;
  put(path.join(acc1, 'settings.json'), '', T3);
  sync(); sync();
  assert.equal(txt(path.join(store, 'settings.json')), '{"v":1}');
  assert.equal(txt(path.join(acc2, 'settings.json')), '{"v":1}');
  assert.deepEqual(lines, ["accounts sync: settings.json — acc1's copy is empty: it never replaces a non-empty valid copy"]);
  lines.length = 0;
  put(path.join(acc1, 'settings.json'), '{"v":', T3);
  sync();
  assert.equal(txt(path.join(store, 'settings.json')), '{"v":1}');
  assert.deepEqual(lines, ["accounts sync: settings.json — acc1's copy is not valid JSON: it never replaces a non-empty valid copy"]);
  // fixed: the valid change carries over
  lines.length = 0;
  put(path.join(acc1, 'settings.json'), '{"v":2}', T3);
  sync();
  assert.equal(txt(path.join(acc2, 'settings.json')), '{"v":2}');

  // two copies changed: the newest wins, the other copy in its side's backup first
  put(path.join(store, 'settings.json'), '{"v":"store"}', T3 + 1000);
  put(path.join(acc2, 'settings.json'), '{"v":"acc2"}', T3 + 5000);
  sync();
  for (const d of [store, acc1, acc2]) assert.equal(txt(path.join(d, 'settings.json')), '{"v":"acc2"}');
  const stamps = readdirSync(path.join(store, SHARE_BACKUP_DIR)).sort();
  assert.equal(txt(path.join(store, SHARE_BACKUP_DIR, stamps.at(-1)!, 'settings.json')), '{"v":"store"}');

  // new children: a skill folder in an account moves to the store and is linked; one in the store is linked; a plugin too
  lines.length = 0;
  put(path.join(acc1, 'skills', 'mine', 'SKILL.md'), 'mine');
  put(path.join(store, 'skills', 'theirs', 'SKILL.md'), 'theirs');
  put(path.join(acc2, 'plugins', 'pl', 'p.json'), '{}');
  put(path.join(acc2, 'skills', 'synced', 'y.md'), 'per account');
  put(path.join(acc2, 'skills', '.hidden', 'h.md'), 'h');
  sync();
  for (const a of [acc1, acc2]) for (const [c, body] of [['skills/mine', 'mine'], ['skills/theirs', 'theirs']]) {
    assert.ok(isLink(path.join(a, ...c.split('/'))), `${a} ${c}`);
    assert.equal(txt(path.join(a, ...c.split('/'), 'SKILL.md')), body);
  }
  assert.ok(isLink(path.join(acc1, 'plugins', 'pl')) && isLink(path.join(acc2, 'plugins', 'pl')));
  assert.ok(!isLink(path.join(acc2, 'skills', 'synced')) && !isLink(path.join(acc2, 'skills', '.hidden')) && !existsSync(path.join(store, 'skills', 'synced')));
  assert.ok(!existsSync(path.join(acc3, 'skills')), 'never shared: never touched');
  // a folder on both sides: reported once, left for hx accounts share
  lines.length = 0;
  put(path.join(acc1, 'skills', 'both', 'a.md'), 'a');
  put(path.join(store, 'skills', 'both', 'b.md'), 'b');
  sync(); sync();
  assert.ok(!isLink(path.join(acc1, 'skills', 'both')));
  assert.equal(lines.filter((l) => l === 'accounts sync: acc1 skills/both is in the account and in the store — left for hx accounts share to merge').length, 1, lines.join('\n'));
  assert.ok(isLink(path.join(acc2, 'skills', 'both')), 'the store\'s folder is linked into the other account');
});

test('sharedSyncer: an error on one item is logged once, the other items still synced, tried again until it works; it never throws', E2E, async () => {
  const { store, acc1, acc2, accounts, p } = layout();
  put(path.join(store, 'settings.json'), '{"v":0}', T1);
  put(path.join(store, 'CLAUDE.md'), '# a', T1);
  assert.equal((await share1(['--yes'], p)).rc, 0);
  let busy = true;
  const ops = { ...defaultOps(), copyFile: (a: string, b: string) => {
    if (busy && b.startsWith(acc2) && path.basename(b).startsWith('settings.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    defaultOps().copyFile(a, b);
  } };
  const lines: string[] = [];
  const sync = sharedSyncer({ accounts, store, log: (l) => lines.push(l), ops });
  put(path.join(acc1, 'settings.json'), '{"v":1}', T2);
  put(path.join(acc1, 'CLAUDE.md'), '# b', T2);
  sync(); sync();
  assert.equal(lines.filter((l) => l === 'accounts sync: settings.json skipped (EBUSY) — the session starts anyway; tried again before the next one').length, 1, lines.join('\n'));
  assert.equal(txt(path.join(acc2, 'CLAUDE.md')), '# b', 'the other item synced');
  assert.equal(txt(path.join(acc2, 'settings.json')), '{"v":0}');
  assert.ok(!readdirSync(acc2).some((f) => f.includes('.hx-sync-')), 'no temp file left');
  busy = false;
  sync();
  assert.equal(txt(path.join(acc2, 'settings.json')), '{"v":1}', 'tried again and done');
  // the record unreadable, the store gone: nothing thrown
  writeFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), '{nope');
  assert.doesNotThrow(() => sync());
  const s2 = sharedSyncer({ accounts, store: path.join(store, 'gone'), log: (l) => lines.push(l) });
  assert.doesNotThrow(() => s2());
});

test('syncedRels: the synced list, then the file children of plugins on any side (no dot names, no synced, no folders)', E2E, () => {
  const { store, acc1 } = layout();
  put(path.join(store, 'plugins', 'b.json'), '{}');
  put(path.join(acc1, 'plugins', 'a.json'), '{}');
  put(path.join(acc1, 'plugins', '.x.json'), '{}');
  put(path.join(acc1, 'plugins', 'folder', 'f.json'), '{}');
  mkdirSync(path.join(acc1, 'plugins', 'synced'), { recursive: true });
  assert.deepEqual(syncedRels([{ side: 'store', root: store }, { side: 'acc1', root: acc1 }]),
    ['CLAUDE.md', 'settings.json', 'settings.local.json', 'plugins/a.json', 'plugins/b.json']);
});

test('the credentials marker appears in no output of the sync', E2E, () => {
  assert.ok(outputs.length > 10);
  for (const l of outputs) assert.ok(!l.includes(MARKER), l);
  assert.ok(!txt(path.join(HOME, '.hx', 'accounts-shared.json')).includes(MARKER));
});

test('docs: the guide describes the synced files and the run-time sync', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('### Sharing one Claude state'), d.indexOf('## Agent CLIs'));
  for (const w of ['synced files', 'newest', 'empty', 'not parse', 'hx run', 'before each session', 'recorded hash', 'skills', 'once', 'in sync'])
    assert.ok(sec.includes(w), w);
});
