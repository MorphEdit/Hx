// `hx accounts share` for folders (PRD #487, #497): each account's Claude state folders become links to the shared
// store — a junction on Windows, a symlink on POSIX — after a full backup (first share only) and a merge, idempotently.
// The plan is pure over a snapshot of entries (planEntry); the scan, the merge, the backup and the links are below it.
// Hard rules: .credentials.json and .claude.json are never read, parsed, printed, moved or linked — the backup copies
// them byte for byte with copyFileSync and nothing else touches them; nothing is deleted (a conflict's losing copy
// goes to the side's .hx-share-backup/<timestamp>/ folder; only a byte-identical duplicate is dropped).
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { type Account, accountDir, accountsSharedFile, backupsDir, normPath, samePath } from './accounts.ts';
import { STATE_DIR } from './config.ts';
import { readFleet, readRepos } from './fleet.ts';
import { otherRunner } from './runstate.ts';

/** What `hx accounts share` does with each name in an account folder. The docs and the tests read this one list.
 *  - linked: whole folders replaced by a link to the store's folder;
 *  - childByChild: folders whose folder children are linked one by one (except `childSkip` and names starting with `.`);
 *  - synced: single files kept in sync by copying the newest over the others (a later release; left alone for now);
 *  - neverTouched: per-account files, never read, moved, linked or synced (only copied byte for byte into the backup).
 *  Every other name in an account folder is never touched either. */
export const SHARE_ITEMS = {
  linked: ['projects', 'file-history', 'agents', 'commands', 'output-styles', 'plans', 'hooks'],
  childByChild: ['skills', 'plugins'],
  childSkip: ['synced'],
  synced: ['CLAUDE.md', 'settings.json', 'settings.local.json'],
  neverTouched: ['.credentials.json', '.claude.json'],
} as const;

/** The folder a conflict's losing copy goes to, inside the account folder or the store. */
export const SHARE_BACKUP_DIR = '.hx-share-backup';

// --- the plan (pure over entries) ---

/** One path as the planner sees it. `real`: the resolved path (through links); `target`: a link's own text. */
export type Entry =
  | { kind: 'none' }
  | { kind: 'dir'; real: string }
  | { kind: 'file'; real: string }
  | { kind: 'link'; target: string; real?: string; isDir?: boolean }; // real undefined: the link is broken

export type Action = 'already' | 'elsewhere' | 'link' | 'merge' | 'move' | 'conflict';
export interface PlanItem { rel: string; action: Action; note?: string }

/** What to do with one item (rel, e.g. `projects` or `skills/x`) given the account's and the store's entries; null when
 *  neither side has it. A store item that is a link counts as the folder it resolves to. Paths compare by `real`
 *  (case-insensitive on Windows), so an account item that already is the store's folder is `already` whatever its kind. */
export function planEntry(rel: string, acct: Entry, store: Entry, platform: string = process.platform): PlanItem | null {
  const same = (a?: string, b?: string) => !!a && !!b && samePath(a, b, platform);
  const storeReal = store.kind === 'dir' ? store.real : store.kind === 'link' && store.isDir ? store.real : undefined;
  const acctReal = acct.kind === 'none' ? undefined : acct.real;
  if (acct.kind === 'none' && store.kind === 'none') return null;
  if (storeReal && same(acctReal, storeReal)) return { rel, action: 'already' };
  if (store.kind === 'file' || (store.kind === 'link' && !store.isDir))
    return acct.kind === 'none' ? null : { rel, action: 'conflict', note: 'not a folder in the store — left as is' };
  if (acct.kind === 'link') return { rel, action: 'elsewhere', note: acct.real ?? acct.target };
  if (acct.kind === 'file') return { rel, action: 'conflict', note: 'not a folder in the account — left as is' };
  if (acct.kind === 'none') return { rel, action: 'link' };
  return { rel, action: storeReal ? 'merge' : 'move' };
}

/** The plan's words for an item. */
export function actionText(i: PlanItem): string {
  switch (i.action) {
    case 'already': return 'already shared';
    case 'elsewhere': return `linked elsewhere: ${i.note}`;
    case 'link': return 'link to the store';
    case 'merge': return 'merge into the store, then link';
    case 'move': return 'move to the store, then link';
    case 'conflict': return i.note ?? 'left as is';
  }
}

/** Whether a child of a child-by-child folder is shared: not `synced`, not a dot name. */
export const sharedChild = (name: string) => !name.startsWith('.') && !(SHARE_ITEMS.childSkip as readonly string[]).includes(name);

// --- the scan ---

/** The entry at p, never following a link to decide what p itself is. */
export function scanEntry(p: string): Entry {
  let st;
  try { st = lstatSync(p); } catch { return { kind: 'none' }; }
  if (st.isSymbolicLink()) {
    let target = '';
    try { target = readlinkSync(p); } catch {}
    try { const real = realpathSync(p); return { kind: 'link', target, real, isDir: statSync(real).isDirectory() }; }
    catch { return { kind: 'link', target }; }
  }
  const real = (() => { try { return realpathSync(p); } catch { return p; } })();
  return st.isDirectory() ? { kind: 'dir', real } : { kind: 'file', real };
}

/** The folder children (sharedChild) of a folder entry; [] for anything else. */
function folderChildren(dir: string, e: Entry): string[] {
  const real = e.kind === 'dir' ? e.real : e.kind === 'link' && e.isDir ? e.real : undefined;
  if (!real) return [];
  let names: string[] = [];
  try { names = readdirSync(real); } catch { return []; }
  return names.filter(sharedChild).filter((n) => { const k = scanEntry(path.join(dir, n)).kind; return k === 'dir' || k === 'link'; });
}

export interface AccountPlan { account: Account; dir: string; items: PlanItem[]; skipped?: string }

/** Store items an earlier account's plan moves into the store: rel → that account's name. */
export type Incoming = Map<string, string>;

/** One account's plan against the store: the linked folders, then the children of skills and plugins. A skills or
 *  plugins folder that is itself a link is one item (already shared, or linked elsewhere). `incoming`: items another
 *  account moves into the store first, planned as if the store had them (the plan of the whole run). */
export function planAccount(account: Account, store: string, incoming: Incoming = new Map()): AccountPlan {
  const dir = accountDir(account);
  if (!existsSync(dir)) return { account, dir, items: [], skipped: `its folder ${dir} does not exist — skipped` };
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  if (samePath(dir, store) || samePath(real(dir), real(store))) return { account, dir, items: [], skipped: 'it is the shared store — skipped' };
  const storeEntry = (rel: string): Entry => {
    const e = scanEntry(path.join(store, rel));
    const owner = incoming.get(rel);
    return e.kind === 'none' && owner !== undefined && owner !== account.name ? { kind: 'dir', real: path.join(store, rel) } : e;
  };
  const items: PlanItem[] = [];
  for (const name of SHARE_ITEMS.linked) {
    const i = planEntry(name, scanEntry(path.join(dir, name)), storeEntry(name));
    if (i) items.push(i);
  }
  for (const name of SHARE_ITEMS.childByChild) {
    const a = scanEntry(path.join(dir, name)), s = scanEntry(path.join(store, name));
    if (a.kind === 'link' || a.kind === 'file') { const i = planEntry(name, a, s); if (i) items.push(i); continue; }
    if (s.kind === 'file' || (s.kind === 'link' && !s.isDir)) {
      if (a.kind !== 'none') items.push({ rel: name, action: 'conflict', note: 'not a folder in the store — left as is' });
      continue;
    }
    const coming = [...incoming.keys()].filter((r) => r.startsWith(`${name}/`)).map((r) => r.slice(name.length + 1));
    const children = [...new Set([...folderChildren(path.join(store, name), s), ...coming, ...folderChildren(path.join(dir, name), a)])].sort();
    for (const c of children) {
      const i = planEntry(`${name}/${c}`, scanEntry(path.join(dir, name, c)), storeEntry(`${name}/${c}`));
      if (i) items.push(i);
    }
  }
  return { account, dir, items };
}

/** The plan of the whole run: each account against the store as the accounts before it leave it (an item the first
 *  account moves into the store is linked into the others; a later account's is linked into the earlier ones). */
export function planAll(accounts: Account[], store: string): AccountPlan[] {
  const incoming: Incoming = new Map();
  for (const p of accounts.map((a) => planAccount(a, store)))
    for (const i of p.items) if (i.action === 'move' && !incoming.has(i.rel)) incoming.set(i.rel, p.account.name);
  return accounts.map((a) => planAccount(a, store, incoming));
}

/** Whether the plan changes something (an item to link, merge or move). */
export const planChanges = (plans: AccountPlan[]) => plans.some((p) => p.items.some((i) => i.action === 'link' || i.action === 'merge' || i.action === 'move'));

/** The plan as printed: one block per account, an item per line. */
export function planLines(plans: AccountPlan[]): string[] {
  const out: string[] = [];
  for (const p of plans) {
    out.push(`${p.account.name} (${p.dir})${p.skipped ? `: ${p.skipped}` : p.items.length ? '' : ': nothing to share'}`);
    const w = Math.max(0, ...p.items.map((i) => i.rel.length));
    for (const i of p.items) out.push(`  ${i.rel.padEnd(w)}  ${actionText(i)}`);
  }
  return out;
}

// --- the record: ~/.hx/accounts-shared.json ---

export interface SharedRecord { configDir: string; name: string; store: string; sharedAt: string }
export interface SharedFile { accounts: SharedRecord[] }

export function readShared(): SharedFile {
  try {
    const raw = JSON.parse(readFileSync(accountsSharedFile(), 'utf8').replace(/^﻿/, ''));
    return { ...raw, accounts: Array.isArray(raw?.accounts) ? raw.accounts.filter((r: any) => r && typeof r.configDir === 'string') : [] };
  } catch { return { accounts: [] }; }
}

/** Write the record through a temp file renamed over it (the temp file is removed when the rename fails). */
export function writeShared(f: SharedFile): void {
  const file = accountsSharedFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n');
  try { renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}

export const isShared = (f: SharedFile, dir: string) => f.accounts.some((r) => samePath(r.configDir, dir));

// --- a runner up anywhere on the machine ---

/** The first repo with a live runner (other than this process): the current repo, then repos.json, then fleet.json. */
export function liveRunnerRepo(currentRoot?: string): { root: string; pid: number } | null {
  const roots: string[] = currentRoot ? [currentRoot] : [];
  try { for (const r of readRepos()?.repos ?? []) if (r && typeof r.root === 'string' && r.root) roots.push(r.root); } catch {}
  try { for (const r of readFleet().repos) if (r && typeof r.root === 'string' && r.root) roots.push(r.root); } catch {}
  const seen = new Set<string>();
  for (const root of roots) {
    const key = normPath(root);
    if (seen.has(key)) continue;
    seen.add(key);
    const live = otherRunner(path.join(path.resolve(root), STATE_DIR));
    if (live) return { root: path.resolve(root), pid: live.pid };
  }
  return null;
}

// --- the file operations ---

/** The fs calls that change the folders, swappable in tests (an EBUSY on one item). */
export interface ShareOps {
  rename(from: string, to: string): void;
  symlink(target: string, link: string): void;
}
export const defaultOps = (platform: string = process.platform): ShareOps => ({
  rename: (a, b) => renameSync(a, b),
  symlink: (target, link) => symlinkSync(target, link, platform === 'win32' ? 'junction' : 'dir'),
});

/** Copy a tree, links as links (a junction on Windows for a folder or broken link): nothing behind a link is read.
 *  Files are copied byte for byte (copyFileSync), their modification time kept. */
export function copyTree(src: string, dst: string, platform: string = process.platform): void {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(src);
    let dir = true;
    try { dir = statSync(src).isDirectory(); } catch {}
    symlinkSync(target, dst, platform === 'win32' ? (dir ? 'junction' : 'file') : undefined);
  } else if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const n of readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n), platform);
  } else {
    copyFileSync(src, dst);
    try { utimesSync(dst, st.atime, st.mtime); } catch {}
  }
}

/** Move src to dst (dst's folder made); across drives, a copy then the source removed. */
function move(ops: ShareOps, src: string, dst: string): void {
  mkdirSync(path.dirname(dst), { recursive: true });
  try { ops.rename(src, dst); }
  catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    copyTree(src, dst);
    rmSync(src, { recursive: true, force: true });
  }
}

const CHUNK = 1 << 16;
/** Whether the first n bytes of a and b are equal, read in chunks (never a whole file in memory). */
function samePrefix(a: string, b: string, n: number): boolean {
  const fa = openSync(a, 'r'), fb = openSync(b, 'r');
  try {
    const ba = Buffer.alloc(CHUNK), bb = Buffer.alloc(CHUNK);
    for (let pos = 0; pos < n;) {
      const len = Math.min(CHUNK, n - pos);
      const ra = readSync(fa, ba, 0, len, pos), rb = readSync(fb, bb, 0, len, pos);
      if (ra !== len || rb !== len || !ba.subarray(0, len).equals(bb.subarray(0, len))) return false;
      pos += len;
    }
    return true;
  } finally { closeSync(fa); closeSync(fb); }
}

/** Which copy a conflict keeps: identical files are one (`same`); a .jsonl that is a byte prefix of the other loses to
 *  the longer; otherwise the newer by modification time wins (a tie keeps the store's). */
export function conflictWinner(acctFile: string, storeFile: string): 'same' | 'account' | 'store' {
  const a = statSync(acctFile), s = statSync(storeFile);
  if (a.size === s.size && samePrefix(acctFile, storeFile, a.size)) return 'same';
  if (acctFile.toLowerCase().endsWith('.jsonl') && samePrefix(acctFile, storeFile, Math.min(a.size, s.size)))
    return a.size > s.size ? 'account' : 'store';
  return a.mtimeMs > s.mtimeMs ? 'account' : 'store';
}

export interface MergeCount { moved: number; same: number; conflicts: number }

interface MergeCtx { ops: ShareOps; acctRoot: string; storeRoot: string; stamp: string; count: MergeCount }

/** The side's backup path for the item at rel (relative to the account folder or the store). */
const backupPath = (root: string, stamp: string, rel: string) => path.join(root, SHARE_BACKUP_DIR, stamp, rel);

/** Merge the real folder acct into the folder store, rel being acct's path relative to the account folder (also the
 *  store's relative path). Afterwards acct holds only empty folders. */
function mergeDir(ctx: MergeCtx, acct: string, store: string, rel: string): void {
  for (const n of readdirSync(acct)) {
    const a = path.join(acct, n), s = path.join(store, n), r = path.join(rel, n);
    const ae = lstatSync(a);
    let se;
    try { se = lstatSync(s); } catch {}
    if (!se) { move(ctx.ops, a, s); ctx.count.moved++; continue; }
    if (ae.isDirectory() && !ae.isSymbolicLink() && se.isDirectory() && !se.isSymbolicLink()) { mergeDir(ctx, a, s, r); continue; }
    if (ae.isFile() && se.isFile()) {
      const w = conflictWinner(a, s);
      if (w === 'same') { unlinkSync(a); ctx.count.same++; continue; }
      ctx.count.conflicts++;
      if (w === 'store') { move(ctx.ops, a, backupPath(ctx.acctRoot, ctx.stamp, r)); continue; }
      move(ctx.ops, s, backupPath(ctx.storeRoot, ctx.stamp, r));
      move(ctx.ops, a, s);
      continue;
    }
    // kinds differ (a folder against a file, or a link): the store's copy stays, the account's goes to its backup
    ctx.count.conflicts++;
    move(ctx.ops, a, backupPath(ctx.acctRoot, ctx.stamp, r));
  }
}

/** Remove a tree of empty folders (fails, leaving what is there, when anything but a folder is in it). */
function removeEmptyTree(dir: string): void {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    const st = lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Object.assign(new Error(`${p} is still there after the merge`), { code: 'ENOTEMPTY' });
    removeEmptyTree(p);
  }
  rmdirSync(dir);
}

/** Do one planned item; the line that reports it. */
function applyItem(ops: ShareOps, dir: string, store: string, i: PlanItem, stamp: string): string {
  const link = path.join(dir, i.rel), item = path.join(store, i.rel);
  if (i.action === 'link') {
    mkdirSync(path.dirname(link), { recursive: true });
    ops.symlink(realpathSync(item), link);
    return 'linked';
  }
  if (i.action === 'move') {
    move(ops, link, item);
    ops.symlink(realpathSync(item), link);
    return 'moved to the store and linked';
  }
  // merge
  const count: MergeCount = { moved: 0, same: 0, conflicts: 0 };
  const storeReal = realpathSync(item);
  mergeDir({ ops, acctRoot: dir, storeRoot: store, stamp, count }, link, storeReal, i.rel);
  removeEmptyTree(link);
  ops.symlink(storeReal, link);
  const parts = [`${count.moved} moved`, `${count.same} identical kept once`, `${count.conflicts} conflict${count.conflicts === 1 ? '' : 's'}`];
  return `merged (${parts.join(', ')}) and linked${count.conflicts ? ` — the copies not kept are in ${SHARE_BACKUP_DIR}${path.sep}${stamp}` : ''}`;
}

/** A timestamp for folder names: 2026-12-19T10-00-00-000Z. */
export const stampOf = (d: Date) => d.toISOString().replace(/[:.]/g, '-');

export interface ShareOptions {
  accounts: Account[];
  store: string;            // the resolved shared store
  dryRun?: boolean;
  yes?: boolean;
  ask: (question: string) => Promise<boolean>;
  log: (line: string) => void;
  now?: Date;
  ops?: ShareOps;
}

/** The share after the runner check: plan, backup (first share), question, merge and links, record. 0 when done
 *  (or nothing to do, or declined), 1 when an item could not be done (rerun to finish). */
export async function shareAccounts(o: ShareOptions): Promise<number> {
  const store = o.store, ops = o.ops ?? defaultOps(), now = o.now ?? new Date(), stamp = stampOf(now);
  const plans = planAll(o.accounts, store);
  o.log(`shared store: ${store}`);
  for (const l of planLines(plans)) o.log(l);
  const shared = readShared();
  const todo = plans.filter((p) => !p.skipped);
  const first = todo.filter((p) => !isShared(shared, p.dir));
  const changes = planChanges(todo);
  if (o.dryRun) {
    if (first.length) o.log(`first share of ${first.map((p) => p.account.name).join(', ')}: a full backup to ${path.join(backupsDir(), `accounts-<time>`)} would be made first`);
    o.log('dry run: nothing changed');
    return 0;
  }
  if (!changes && !first.length) { o.log('nothing to change: every item is already shared'); return 0; }
  if (first.length) {
    const root = path.join(backupsDir(), `accounts-${stamp}`);
    for (const p of first) {
      const dst = path.join(root, p.account.name);
      try { copyTree(p.dir, dst); }
      catch (e: any) { o.log(`backup of ${p.account.name} failed (${e?.code ?? 'error'}) — nothing changed`); return 1; }
    }
    o.log(`backup: ${first.map((p) => p.account.name).join(', ')} copied in full to ${root}`);
    if (!o.yes && !(await o.ask('Share these folders as planned above? [y/N] '))) { o.log('not shared: nothing changed'); return 0; }
  }
  if (!existsSync(store)) mkdirSync(store, { recursive: true });
  // each account planned again from the folders as they are now, twice: the second pass links into the earlier
  // accounts what a later one moved into the store; an item that failed is not tried again in this run
  const failedItems = new Set<string>();
  for (let pass = 0; pass < 2; pass++) for (const a of todo.map((p) => p.account)) {
    const p = planAccount(a, store);
    for (const i of p.items) {
      const key = `${a.name} ${i.rel}`;
      if ((i.action !== 'link' && i.action !== 'merge' && i.action !== 'move') || failedItems.has(key)) continue;
      try { o.log(`${a.name} ${i.rel}: ${applyItem(ops, p.dir, store, i, stamp)}`); }
      catch (e: any) {
        failedItems.add(key);
        o.log(`${a.name} ${i.rel}: skipped (${e?.code ?? 'error'}${e?.code === 'EPERM' || e?.code === 'EBUSY' ? ': in use' : ''}) — run hx accounts share again to finish it`);
      }
    }
  }
  const failed = failedItems.size;
  const missing = todo.filter((p) => !isShared(shared, p.dir));
  if (missing.length) {
    writeShared({ ...shared, accounts: [...shared.accounts,
      ...missing.map((p) => ({ configDir: p.dir, name: p.account.name, store, sharedAt: now.toISOString() }))] });
  }
  o.log(failed ? `${failed} item${failed === 1 ? '' : 's'} not done — run hx accounts share again` : 'done');
  return failed ? 1 : 0;
}
