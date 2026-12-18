// hx accounts unshare (#499): each account's links into the store replaced by full real copies; the store unchanged.
// Every folder here is under the temporary HX_HOME that isolate.ts sets: never a real account folder.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

process.env.HX_GH_BIN = path.join(import.meta.dirname, 'fakes', 'gh.mjs');
const share = await import('../src/accounts-share.ts');
const { planUnshare, sizeText, removeLink, unshareTemp, readShared, defaultUnshareOps } = share;
const { accountsShareCmd, accountsUnshareCmd, accountsCmd, main } = await import('../src/cli.ts');
const { DEFAULTS } = await import('../src/config.ts');

const HOME = process.env.HX_HOME!;
const MARKER = 'SECRET-MARKER-5b1e-unshare-do-not-print';
const isWin = process.platform === 'win32';
const linkDir = (target: string, link: string) => symlinkSync(target, link, isWin ? 'junction' : 'dir');
const put = (p: string, body: string | Buffer = 'x') => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, body); };
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

let n = 0;
function layout() {
  const base = path.join(HOME, `u${++n}`);
  const store = path.join(base, 'store'), acc1 = path.join(base, 'acc1'), acc2 = path.join(base, 'acc2');
  for (const d of [store, acc1, acc2]) mkdirSync(d, { recursive: true });
  for (const a of [acc1, acc2]) { put(path.join(a, '.credentials.json'), `{"token":"${MARKER}"}`); put(path.join(a, '.claude.json'), `{"id":"${MARKER}"}`); }
  const root = path.join(base, 'repo'), stateDir = path.join(root, '.hx');
  mkdirSync(stateDir, { recursive: true });
  const config: any = { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', sharedStore: store,
    accounts: [{ name: 'acc1', configDir: acc1 }, { name: 'acc2', configDir: acc2 }] };
  writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify(config));
  return { base, store, acc1, acc2, p: { root, stateDir, config } };
}

/** Every path under dir, links not followed: kind, size, mtime, link target, content hash. */
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name), r = path.join(rel, name), st = lstatSync(p);
      if (st.isSymbolicLink()) out[r] = `link ${readlinkSync(p)}`;
      else if (st.isDirectory()) { out[r] = `dir ${st.mtimeMs}`; walk(p, r); }
      else out[r] = `file ${st.size} ${st.mtimeMs} ${sha(p)}`;
    }
  };
  walk(dir, '');
  return out;
}
/** Every file reachable under dir, links followed (a folder already on the path is not entered again): rel → hash. */
function reach(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string, stack: string[]) => {
    const real = realpathSync(d).toLowerCase();
    if (stack.includes(real)) return;
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name), r = path.join(rel, name);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, r, [...stack, real]); else out[r] = sha(p);
    }
  };
  walk(dir, '', []);
  return out;
}
/** The links under dir (not followed) whose resolved path is in the store. */
function storeLinks(dir: string, store: string): string[] {
  const s = realpathSync(store).toLowerCase(), out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (isLink(p)) { try { const r = realpathSync(p).toLowerCase(); if (r === s || r.startsWith(s + path.sep)) out.push(p); } catch {} }
      else if (lstatSync(p).isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

const outputs: string[] = [];
async function run(cmd: 'share' | 'unshare', args: string[], p: any, o: { ask?: boolean; ops?: any } = {}) {
  const lines: string[] = [], err: string[] = [], log = console.log, error = console.error;
  let asked = 0;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try {
    const io = { log: (l: string) => lines.push(l), unshareOps: o.ops, ask: async () => { asked++; return o.ask ?? false; } };
    const rc = await (cmd === 'share' ? accountsShareCmd(args, p, io) : accountsUnshareCmd(args, p, io));
    outputs.push(...lines, ...err);
    return { rc, out: lines.join('\n'), err: err.join('\n'), asked };
  } finally { console.log = log; console.error = error; }
}

/** A shared layout: the store with transcripts, agents, skills (one holding a link back into the store), plugins;
 *  acc1's own data merged in by hx accounts share; acc2's skills folder linked whole (as another tool did), and a link
 *  elsewhere in acc2. */
async function sharedLayout() {
  const l = layout();
  const { base, store, acc1, acc2, p } = l;
  put(path.join(store, 'projects', 'p1', 's.jsonl'), 'line1\n');
  put(path.join(store, 'projects', 'p1', 'memory', 'm.md'), 'memory');
  put(path.join(store, 'agents', 'a.md'), 'agent');
  put(path.join(store, 'skills', 's1', 'SKILL.md'), 's1');
  put(path.join(store, 'skills', 'synced', 'x.md'), 'store synced');
  put(path.join(store, 'plugins', 'pl1', 'p.json'), '{}');
  put(path.join(store, 'shared-docs', 'd.md'), 'doc');
  linkDir(path.join(store, 'shared-docs'), path.join(store, 'skills', 's1', 'docs')); // a link inside an item, into the store
  put(path.join(store, 'settings.json'), '{"store":1}');
  put(path.join(acc1, 'projects', 'p2', 't.jsonl'), 'acc1 line\n');
  put(path.join(acc1, 'skills', 's2', 'SKILL.md'), 's2');
  put(path.join(acc1, 'skills', 'synced', 'mine.md'), 'acc1 synced');
  put(path.join(acc1, 'settings.json'), '{"acc1":1}');
  linkDir(path.join(store, 'skills'), path.join(acc2, 'skills'));
  const other = path.join(base, 'other');
  put(path.join(other, 'c.md'), 'other');
  linkDir(other, path.join(acc2, 'commands'));
  const s = await run('share', ['--yes'], p);
  assert.equal(s.rc, 0, s.out + s.err);
  assert.ok(isLink(path.join(acc1, 'projects')) && isLink(path.join(acc1, 'skills', 's1')) && isLink(path.join(acc2, 'agents')));
  return { ...l, other };
}

test('unshare: n changes nothing; --yes replaces every link into the store with a real copy; the store is unchanged; a second run changes nothing', E2E, async () => {
  const { store, acc1, acc2, other, p } = await sharedLayout();
  const before = { acc1: reach(acc1), acc2: reach(acc2) };
  const cred = [acc1, acc2].flatMap((a) => ['.credentials.json', '.claude.json'].map((f) => sha(path.join(a, f))));
  const storeBefore = snap(store), otherBefore = snap(other);
  assert.equal(readShared().accounts.filter((r) => r.name === 'acc1' || r.name === 'acc2').length >= 2, true);
  const rec = readFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), 'utf8');

  // n: nothing changes
  const all = () => ({ a1: snap(acc1), a2: snap(acc2), s: snap(store) });
  const untouched = all();
  const no = await run('unshare', [], p, { ask: false });
  assert.equal(no.rc, 0);
  assert.equal(no.asked, 1);
  assert.match(no.out, /not unshared: nothing changed/);
  assert.deepEqual(all(), untouched);
  assert.equal(readFileSync(path.join(HOME, '.hx', 'accounts-shared.json'), 'utf8'), rec);

  // the plan: each link to replace with its size, the link elsewhere reported
  assert.match(no.out, /acc1 \(.*acc1\): \d+(\.\d)? (B|KB) to copy/);
  assert.match(no.out, /\n {2}projects +replace the link with a copy of .*projects \(\d+ B\)/);
  assert.match(no.out, /\n {2}skills\/s1 +replace the link with a copy of .*s1 \(\d+ B\)/);
  assert.match(no.out, /\n {2}skills +replace the link with a copy of .*skills \(\d+ B\)/, 'acc2: the whole skills link');
  assert.match(no.out, new RegExp(`\\n {2}commands +linked elsewhere: ${realpathSync(other).replace(/\\/g, '\\\\')} — left as is`));

  // yes
  const r = await run('unshare', ['--yes'], p);
  assert.equal(r.rc, 0, r.out + r.err);
  assert.equal(r.asked, 0, '--yes: no question');
  assert.match(r.out, /acc1 projects: copied \(\d+ B\), the link replaced/);
  assert.match(r.out, /no longer recorded as shared: acc1, acc2/);
  assert.match(r.out, /done$/);
  for (const a of [acc1, acc2]) assert.deepEqual(storeLinks(a, store), [], `no link into the store in ${a}`);
  assert.deepEqual({ acc1: reach(acc1), acc2: reach(acc2) }, before, 'every file reachable before is there with the same content');
  assert.ok(!isLink(path.join(acc1, 'projects')) && statSync(path.join(acc1, 'projects')).isDirectory());
  assert.equal(readFileSync(path.join(acc1, 'projects', 'p2', 't.jsonl'), 'utf8'), 'acc1 line\n', 'acc1 own transcript, moved to the store by share, back');
  assert.equal(readFileSync(path.join(acc2, 'skills', 's1', 'docs', 'd.md'), 'utf8'), 'doc', 'a link back into the store copied as real files');
  assert.ok(!isLink(path.join(acc2, 'skills', 's1', 'docs')));
  assert.equal(readFileSync(path.join(acc1, 'skills', 'synced', 'mine.md'), 'utf8'), 'acc1 synced', 'synced untouched');
  assert.equal(readFileSync(path.join(acc1, 'settings.json'), 'utf8'), '{"acc1":1}', 'synced files stay');
  assert.ok(isLink(path.join(acc2, 'commands')) && realpathSync(path.join(acc2, 'commands')) === realpathSync(other), 'linked elsewhere: left');
  assert.deepEqual(snap(store), storeBefore, 'the store is unchanged');
  assert.deepEqual(snap(other), otherBefore);
  assert.deepEqual([acc1, acc2].flatMap((a) => ['.credentials.json', '.claude.json'].map((f) => sha(path.join(a, f)))), cred);
  for (const a of [acc1, acc2]) assert.deepEqual(readdirSync(a).filter((x) => x.endsWith('.hx-unshare')), [], 'no temp copy left');
  assert.ok(!readShared().accounts.some((x) => x.configDir === acc1 || x.configDir === acc2));

  // again: nothing changes, no question
  const after = all();
  const again = await run('unshare', [], p);
  assert.equal(again.rc, 0);
  assert.equal(again.asked, 0);
  assert.match(again.out, /nothing to change: no account has a link into the store/);
  assert.match(again.out, /acc1 \(.*\): no link into the store/);
  assert.deepEqual(all(), after);
});

test('unshare: an EBUSY link is skipped and reported, its account stays recorded, the rest goes on; a rerun finishes it', E2E, async () => {
  const { store, acc1, acc2, p } = await sharedLayout();
  const busy = path.join(acc1, 'agents');
  const ops = { ...defaultUnshareOps(), removeLink: (l: string) => {
    if (l === busy) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    removeLink(l);
  } };
  const r = await run('unshare', ['--yes'], p, { ops });
  assert.equal(r.rc, 1);
  assert.match(r.out, /acc1 agents: skipped \(EBUSY: in use\) — run hx accounts unshare again to finish it/);
  assert.match(r.out, /1 item not done — run hx accounts unshare again/);
  assert.match(r.out, /no longer recorded as shared: acc2$/m);
  assert.ok(isLink(busy), 'the link is left');
  assert.ok(!existsSync(unshareTemp(busy)), 'its copy removed');
  assert.ok(!isLink(path.join(acc1, 'projects')) && !isLink(path.join(acc2, 'agents')), 'the others are done');
  assert.ok(readShared().accounts.some((x) => x.configDir === acc1));
  assert.ok(existsSync(path.join(store, 'agents', 'a.md')), 'the store is intact');
  const again = await run('unshare', ['--yes'], p);
  assert.equal(again.rc, 0, again.out);
  assert.ok(!isLink(busy));
  assert.equal(readFileSync(path.join(busy, 'a.md'), 'utf8'), 'agent');
  assert.deepEqual(storeLinks(acc1, store), []);
  assert.ok(!readShared().accounts.some((x) => x.configDir === acc1));
});

test('unshare: a run cut off after removing a link puts the copy it left in place on the next run', E2E, async () => {
  const { acc1, p } = await sharedLayout();
  const link = path.join(acc1, 'skills', 's1');
  const ops = { ...defaultUnshareOps(), rename: (a: string, b: string) => {
    if (b === link) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    defaultUnshareOps().rename(a, b);
  } };
  const r = await run('unshare', ['--yes'], p, { ops });
  assert.equal(r.rc, 1);
  assert.ok(!existsSync(link) && existsSync(unshareTemp(link)), 'cut off: the link gone, the copy beside it');
  const plan = planUnshare({ name: 'acc1', configDir: acc1 }, p.config.sharedStore);
  assert.ok(!plan.items.some((i) => i.rel.includes('hx-unshare')), 'the temp copy is no skill');
  const again = await run('unshare', [], p);
  assert.equal(again.rc, 0, again.out);
  assert.match(again.out, /acc1 skills\/s1: the copy left by an earlier run put in place/);
  assert.equal(readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 's1');
  assert.ok(!existsSync(unshareTemp(link)));
});

test('removeLink: removes a junction / symlink and nothing behind it; refuses a real folder', E2E, () => {
  const base = path.join(HOME, `rl${++n}`);
  put(path.join(base, 'target', 'keep.md'), 'keep');
  linkDir(path.join(base, 'target'), path.join(base, 'link'));
  removeLink(path.join(base, 'link'));
  assert.ok(!existsSync(path.join(base, 'link')));
  assert.equal(readFileSync(path.join(base, 'target', 'keep.md'), 'utf8'), 'keep');
  assert.throws(() => removeLink(path.join(base, 'target')), /is not a link/);
  assert.ok(existsSync(path.join(base, 'target', 'keep.md')));
});

test('sizeText: bytes, KB, MB, GB', E2E, () => {
  assert.equal(sizeText(0), '0 B');
  assert.equal(sizeText(1023), '1023 B');
  assert.equal(sizeText(1536), '1.5 KB');
  assert.equal(sizeText(5 * 1024 * 1024), '5.0 MB');
  assert.equal(sizeText(3 * 1024 ** 3), '3.0 GB');
});

test('unshare: refused while a runner is up (the same check as share); none proceeds', E2E, async () => {
  const { acc1, p } = await sharedLayout();
  put(path.join(p.root, '.hx', 'live.json'), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
  const r = await run('unshare', ['--yes'], p);
  assert.equal(r.rc, 1);
  assert.ok(r.err.includes(`a runner is up in ${path.resolve(p.root)}`), r.err);
  assert.match(r.err, /hx pause --now/);
  assert.ok(isLink(path.join(acc1, 'projects')), 'nothing changed');
  rmSync(path.join(p.root, '.hx', 'live.json'));
  const ok = await run('unshare', ['--yes'], p);
  assert.equal(ok.rc, 0, ok.err);
  assert.ok(!isLink(path.join(acc1, 'projects')));
});

test('hx accounts unshare: options, --, help, no accounts, an invalid list; hx accounts and main route it', E2E, async () => {
  const { p } = layout();
  for (const bad of [['--nope'], ['-x'], ['x'], ['--', '--yes'], ['-'], ['--dry-run']]) {
    const r = await run('unshare', bad, p);
    assert.equal(r.rc, 2, bad.join(' '));
    assert.match(r.err, /usage: hx accounts unshare \[--yes\]/);
  }
  const h = await run('unshare', ['-h'], p);
  assert.equal(h.rc, 0);
  assert.equal(h.out, 'usage: hx accounts unshare [--yes]');
  const ended = await run('unshare', ['--'], p);
  assert.equal(ended.rc, 0);
  assert.match(ended.out, /nothing to change/);
  const none = await run('unshare', [], { ...p, config: { ...p.config, accounts: undefined } });
  assert.match(none.out, /^no accounts set: nothing to unshare/);
  const inv = await run('unshare', [], { ...p, config: { ...p.config, accounts: [{ name: 'Bad', configDir: '~/x' }] } });
  assert.equal(inv.rc, 1);
  assert.match(inv.err, /hx accounts unshare: the accounts list in .hx\/config.json is invalid: account name "Bad"/);
  const viaAccounts = await (async () => { const e = console.error; console.error = () => {}; try { return await accountsCmd(['unshare', '--nope'], p as any); } finally { console.error = e; } })();
  assert.equal(viaAccounts, 2);
  const log = console.log; const out: string[] = []; console.log = (...a) => { out.push(a.join(' ')); };
  try { await main(['help']); } finally { console.log = log; }
  assert.match(out.join('\n'), /^ {2}accounts unshare \[--yes\] +replace/m);
});

test('the credentials marker appears in no output of hx accounts unshare', E2E, () => {
  assert.ok(outputs.length > 20, 'the other tests ran first');
  for (const l of outputs) assert.ok(!l.includes(MARKER), l);
});

test('docs: the guide describes hx accounts unshare', E2E, async () => {
  const { docsText } = await import('./docs-text.ts');
  const d = docsText();
  const sec = d.slice(d.indexOf('### Undoing the share'), d.indexOf('## Agent CLIs'));
  assert.ok(sec.length > 200, 'the section exists');
  for (const w of ['hx accounts unshare', '--yes', 'y/N', 'hx pause --now', 'accounts-shared.json', 'linked elsewhere', 'EBUSY',
    'store is not changed', '.hx-unshare', '`.credentials.json`'])
    assert.ok(sec.includes(w), w);
});
