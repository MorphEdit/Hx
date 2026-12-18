// `hx accounts share` for folders (PRD #487, #497): each account's Claude state folders become links to the shared
// store — a junction on Windows, a symlink on POSIX — after a full backup (first share only) and a merge, idempotently.
// The plan is pure over a snapshot of entries (planEntry); the scan, the merge, the backup and the links are below it.
// Single files (#498) are synced, never linked: the newest valid copy is copied over the others (planSync, pure over
// a snapshot of copies), on every share and, through sharedSyncer, at hx run start and before each session.
// Hard rules: .credentials.json and .claude.json are never read, parsed, printed, moved or linked — the backup copies
// them byte for byte with copyFileSync and nothing else touches them; nothing is deleted (a conflict's losing copy
// goes to the side's .hx-share-backup/<timestamp>/ folder; only a byte-identical duplicate is dropped).
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { type Account, accountDir, accountsSharedFile, backupsDir, normPath, samePath } from './accounts.ts';
import { STATE_DIR } from './config.ts';
import { readFleet, readRepos } from './fleet.ts';
import { otherRunner } from './runstate.ts';

/** What `hx accounts share` does with each name in an account folder. The docs and the tests read this one list.
 *  - linked: whole folders replaced by a link to the store's folder;
 *  - childByChild: folders whose folder children are linked one by one (except `childSkip` and names starting with `.`);
 *  - synced: single files kept in sync by copying the newest valid copy over the others (never linked: a file link
 *    needs admin rights on Windows, and a hardlink breaks when Claude Code rewrites the file);
 *  - syncedChildren: folders whose file children (except dot names) are synced files too;
 *  - neverTouched: per-account files, never read, moved, linked or synced (only copied byte for byte into the backup).
 *  Every other name in an account folder is never touched either. */
export const SHARE_ITEMS = {
  linked: ['projects', 'file-history', 'agents', 'commands', 'output-styles', 'plans', 'hooks'],
  childByChild: ['skills', 'plugins'],
  childSkip: ['synced'],
  synced: ['CLAUDE.md', 'settings.json', 'settings.local.json'],
  syncedChildren: ['plugins'],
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
/** `synced`: the store (normPath) → each synced file's relative path → the sha256 of its content when last in sync. */
export interface SharedFile { accounts: SharedRecord[]; synced?: Record<string, Record<string, string>> }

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

/** The hash recorded for a synced file of the store; undefined when none. */
export function recordedHash(f: SharedFile, store: string, rel: string): string | undefined {
  const h = f.synced?.[normPath(store)]?.[rel];
  return typeof h === 'string' ? h : undefined;
}

/** f with the hashes given for the store's synced files (the others kept). */
export function withHashes(f: SharedFile, store: string, hashes: Map<string, string>): SharedFile {
  if (!hashes.size) return f;
  const key = normPath(store);
  const synced = f.synced && typeof f.synced === 'object' ? { ...f.synced } : {};
  const mine = synced[key] && typeof synced[key] === 'object' ? { ...synced[key] } : {};
  for (const [rel, h] of hashes) mine[rel] = h;
  synced[key] = mine;
  return { ...f, synced };
}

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
  copyFile(from: string, to: string): void;
}
export const defaultOps = (platform: string = process.platform): ShareOps => ({
  rename: (a, b) => renameSync(a, b),
  copyFile: (a, b) => copyFileSync(a, b),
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

/** The share after the runner check: plan, backup (first share), question, merge and links, synced files, record. 0 when done
 *  (or nothing to do, or declined), 1 when an item could not be done (rerun to finish). */
export async function shareAccounts(o: ShareOptions): Promise<number> {
  const store = o.store, ops = o.ops ?? defaultOps(), now = o.now ?? new Date(), stamp = stampOf(now);
  const plans = planAll(o.accounts, store);
  const shared = readShared();
  const todo = plans.filter((p) => !p.skipped);
  // the synced files (#498) over the store and the accounts shared now; every copy counts as changed on a share
  const sides = syncSides(store, todo.map((p) => ({ name: p.account.name, dir: p.dir })));
  const syncs = todo.length ? planSyncAll(sides) : [];
  o.log(`shared store: ${store}`);
  for (const l of [...planLines(plans), ...syncLines(syncs.map((s) => s.plan))]) o.log(l);
  const first = todo.filter((p) => !isShared(shared, p.dir));
  const changes = planChanges(todo) || syncs.some((s) => s.plan.action === 'sync');
  if (o.dryRun) {
    if (first.length) o.log(`first share of ${first.map((p) => p.account.name).join(', ')}: a full backup to ${path.join(backupsDir(), `accounts-<time>`)} would be made first`);
    o.log('dry run: nothing changed');
    return 0;
  }
  if (!changes && !first.length) {
    // in sync: only the hashes of a share before #498 (none recorded yet) are written
    const hashes = new Map(syncs.filter((s) => s.plan.hash && s.plan.hash !== recordedHash(shared, store, s.plan.rel)).map((s) => [s.plan.rel, s.plan.hash!]));
    if (hashes.size) writeShared(withHashes(shared, store, hashes));
    const inSync = syncs.length && syncs.every((s) => s.plan.action === 'in-sync');
    o.log(`nothing to change: every item is already shared${inSync ? ' and every synced file in sync' : ''}`);
    return 0;
  }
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
  // the synced files, planned again from the files as they are now: the newest valid copy over the others
  const hashes = new Map<string, string>();
  for (const { plan: s, copies } of planSyncAll(sides)) {
    try {
      if (s.action === 'sync') {
        applySync(s, copies, sides, stamp, ops);
        o.log(`${s.rel}: ${s.from}'s copy to ${s.targets.join(', ')}${s.backups.length ? ` — the copies replaced are in ${SHARE_BACKUP_DIR}${path.sep}${stamp} of ${s.backups.join(', ')}` : ''}`);
      }
      if (s.bad.length) o.log(`${s.rel}: ${s.bad.map((b) => `${b.side}'s copy is ${b.why}`).join(', ')} — not used${s.action === 'left' ? ': no non-empty valid copy, left as is' : ''}`);
      if (s.hash) hashes.set(s.rel, s.hash);
    } catch (e: any) {
      failedItems.add(`file ${s.rel}`);
      o.log(`${s.rel}: skipped (${e?.code ?? 'error'}${e?.code === 'EPERM' || e?.code === 'EBUSY' ? ': in use' : ''}) — run hx accounts share again to finish it`);
    }
  }
  const failed = failedItems.size;
  const missing = todo.filter((p) => !isShared(shared, p.dir));
  const record = withHashes(missing.length ? { ...shared, accounts: [...shared.accounts,
    ...missing.map((p) => ({ configDir: p.dir, name: p.account.name, store, sharedAt: now.toISOString() }))] } : shared, store, hashes);
  if (JSON.stringify(record) !== JSON.stringify(shared)) writeShared(record);
  o.log(failed ? `${failed} item${failed === 1 ? '' : 's'} not done — run hx accounts share again` : 'done');
  return failed ? 1 : 0;
}

// --- synced files (#498): single files kept in sync by copying, never linked ---

/** One side of a sync: the store (`store`) or an account (its name), and its folder. */
export interface SyncSide { side: string; root: string }

/** One side's copy of a synced file as the planner sees it. `none`: missing (copied there); `skip`: left as is (a link,
 *  a folder; `note` says why; no note: the same file as an earlier side's, through a link); `bad`: an empty file or a
 *  `.json` that does not parse, which never wins over a non-empty valid copy. */
export interface SyncCopy { side: string; file: string; state: 'none' | 'file' | 'skip'; hash?: string; mtimeMs?: number; bad?: string; note?: string }

/** `in-sync`: every copy identical (nothing to do); `sync`: `from`'s copy goes to `targets`, the `backups` among them
 *  first copied to their side's backup folder; `left`: nothing copied (no non-empty valid copy to copy). `hash`: the
 *  hash to record (undefined: leave the record). */
export interface SyncPlan {
  rel: string; action: 'in-sync' | 'sync' | 'left'; from?: string; targets: string[]; backups: string[];
  bad: { side: string; why: string }[]; skipped: { side: string; note: string }[]; hash?: string;
}

/** Why a copy can never win: empty (only white space), or a .json that does not parse; undefined when it can. */
export function badContent(rel: string, body: Buffer): string | undefined {
  const text = body.toString('utf8').replace(/^﻿/, '');
  if (!text.trim()) return 'empty';
  if (rel.toLowerCase().endsWith('.json')) { try { JSON.parse(text); } catch { return 'not valid JSON'; } }
  return undefined;
}

/** The plan for one synced file over its copies (the store's first, then the accounts' in config order).
 *  `recorded`: the hash recorded when last in sync (the run-time sync); undefined (a share run, or none recorded):
 *  every copy counts as changed. The newest changed non-empty valid copy wins (a tie: the earlier side) and goes to
 *  every side whose copy differs or is missing; a changed copy it replaces is backed up first. When no changed copy
 *  is valid, nothing is overwritten: a copy equal to the record only fills the missing sides. null: no copy anywhere. */
export function planSync(rel: string, copies: SyncCopy[], recorded?: string): SyncPlan | null {
  const files = copies.filter((c) => c.state === 'file');
  const skipped = copies.filter((c) => c.state === 'skip' && c.note).map((c) => ({ side: c.side, note: c.note! }));
  if (!files.length) return null;
  const missing = copies.filter((c) => c.state === 'none');
  const base = { rel, targets: [] as string[], backups: [] as string[], skipped };
  if (new Set(files.map((c) => c.hash)).size === 1 && !missing.length) return { ...base, action: 'in-sync', bad: [], hash: files[0].hash };
  const changed = recorded === undefined ? files : files.filter((c) => c.hash !== recorded);
  const newest = (cs: SyncCopy[]) => cs.reduce<SyncCopy | undefined>((w, c) => (!w || (c.mtimeMs ?? 0) > (w.mtimeMs ?? 0) ? c : w), undefined);
  const from = newest(changed.filter((c) => !c.bad));
  const bad = changed.filter((c) => c.bad && c.hash !== from?.hash).map((c) => ({ side: c.side, why: c.bad! }));
  if (!from) {
    const steady = recorded === undefined ? undefined : newest(files.filter((c) => !c.bad && c.hash === recorded));
    if (!steady || !missing.length) return { ...base, action: 'left', bad };
    return { ...base, action: 'sync', from: steady.side, targets: missing.map((c) => c.side), bad };
  }
  const targets = copies.filter((c) => c.state === 'none' || (c.state === 'file' && c.hash !== from.hash));
  return { ...base, action: 'sync', from: from.side, targets: targets.map((c) => c.side),
    backups: targets.filter((c) => c.state === 'file' && c.hash !== recorded).map((c) => c.side), bad, hash: from.hash };
}

/** The plan's words for a synced file. */
export function syncText(s: SyncPlan): string {
  const main = s.action === 'in-sync' ? 'in sync' : s.action === 'left' ? 'left as is' : `to sync: ${s.from}'s copy to ${s.targets.join(', ')}`;
  const notes = [...s.bad.map((b) => `${b.side}'s copy is ${b.why} — not used`), ...s.skipped.map((k) => `${k.side}'s is ${k.note}`)];
  return notes.length ? `${main} (${notes.join('; ')})` : main;
}

/** The synced files' relative paths (with `/`) over the sides: the synced list, then the file children of the
 *  syncedChildren folders found on any side (not dot names, not `synced`), sorted. */
export function syncedRels(sides: SyncSide[]): string[] {
  const children = new Set<string>();
  for (const f of SHARE_ITEMS.syncedChildren) for (const s of sides) {
    let names: string[] = [];
    try { names = readdirSync(path.join(s.root, f)); } catch { continue; }
    for (const n of names.filter(sharedChild)) {
      try { if (lstatSync(path.join(s.root, f, n)).isFile()) children.add(`${f}/${n}`); } catch {}
    }
  }
  return [...SHARE_ITEMS.synced, ...[...children].sort()];
}

const realOr = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** Every side's copy of rel. A copy that is the same file as an earlier side's (a folder linked to the store's) is
 *  skipped without a note; a link or a folder is left as is, with a note. */
export function scanCopies(rel: string, sides: SyncSide[], platform: string = process.platform): SyncCopy[] {
  const seen: string[] = [];
  return sides.map((s): SyncCopy => {
    const file = path.join(s.root, ...rel.split('/'));
    let st;
    try { st = lstatSync(file); } catch { return { side: s.side, file, state: 'none' }; }
    const real = realOr(file);
    if (seen.some((r) => samePath(r, real, platform))) return { side: s.side, file, state: 'skip' };
    if (st.isSymbolicLink()) return { side: s.side, file, state: 'skip', note: 'a link — left as is' };
    if (!st.isFile()) return { side: s.side, file, state: 'skip', note: 'not a file — left as is' };
    seen.push(real);
    const body = readFileSync(file);
    return { side: s.side, file, state: 'file', hash: createHash('sha256').update(body).digest('hex'), mtimeMs: st.mtimeMs, bad: badContent(rel, body) };
  });
}

/** Do a sync plan: the backups first (`<root>/.hx-share-backup/<stamp>/<rel>`), then `from`'s copy written over each
 *  target through a temp file renamed over it, its modification time kept. */
export function applySync(s: SyncPlan, copies: SyncCopy[], sides: SyncSide[], stamp: string, ops: ShareOps): void {
  const copy = (side: string) => copies.find((c) => c.side === side)!;
  const root = (side: string) => sides.find((x) => x.side === side)!.root;
  const src = copy(s.from!).file, st = statSync(src);
  for (const side of s.backups) {
    const b = path.join(backupPath(root(side), stamp, ''), ...s.rel.split('/'));
    mkdirSync(path.dirname(b), { recursive: true });
    ops.copyFile(copy(side).file, b);
    try { const bs = statSync(copy(side).file); utimesSync(b, bs.atime, bs.mtime); } catch {}
  }
  for (const side of s.targets) {
    const dst = copy(side).file, tmp = `${dst}.hx-sync-${process.pid}.tmp`;
    mkdirSync(path.dirname(dst), { recursive: true });
    try {
      ops.copyFile(src, tmp);
      utimesSync(tmp, st.atime, st.mtime);
      ops.rename(tmp, dst);
    } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  }
}

/** The sides of a sync: the store, then the accounts given (their folders). */
export const syncSides = (store: string, accounts: { name: string; dir: string }[]): SyncSide[] =>
  [{ side: 'store', root: store }, ...accounts.map((a) => ({ side: a.name, root: a.dir }))];

/** Every synced file's plan over the sides (null plans left out); `recorded`: see planSync. */
export function planSyncAll(sides: SyncSide[], recorded?: (rel: string) => string | undefined): { plan: SyncPlan; copies: SyncCopy[] }[] {
  const out: { plan: SyncPlan; copies: SyncCopy[] }[] = [];
  for (const rel of syncedRels(sides)) {
    const copies = scanCopies(rel, sides);
    const plan = planSync(rel, copies, recorded?.(rel));
    if (plan) out.push({ plan, copies });
  }
  return out;
}

/** The synced files' lines of the printed plan. */
export function syncLines(plans: SyncPlan[]): string[] {
  if (!plans.length) return [];
  const w = Math.max(...plans.map((s) => s.rel.length));
  return ['synced files (the store and the accounts above):', ...plans.map((s) => `  ${s.rel.padEnd(w)}  ${syncText(s)}`)];
}

// --- the run-time sync (#498): at hx run start and before each session ---

export interface SyncerOptions { accounts: Account[]; store: string; log: (line: string) => void; ops?: ShareOps; now?: () => Date }

/** The sync hx run does at its start and before each session, for the accounts recorded as shared with this store
 *  (never a first share): synced files by their recorded hash (planSync), then the skill and plugin folder children
 *  that appeared on one side (a real folder in an account moves to the store and is linked; one in the store is
 *  linked into each account; one on both sides is left for hx accounts share). It never throws: an error is logged
 *  once per item (again only after that item worked) and the caller goes on. It touches only the listed items. */
export function sharedSyncer(o: SyncerOptions): () => void {
  const said = new Set<string>();
  const once = (key: string, line: string) => { if (!said.has(key)) { said.add(key); o.log(line); } };
  const ok = (key: string) => said.delete(key);
  const ops = o.ops ?? defaultOps(), store = o.store;
  return () => {
    try {
      const rec = readShared();
      const shared = o.accounts.map((a) => ({ name: a.name, dir: accountDir(a), account: a }))
        .filter((a) => existsSync(a.dir) && !samePath(a.dir, store) && !samePath(realOr(a.dir), realOr(store))
          && rec.accounts.some((r) => samePath(r.configDir, a.dir) && (typeof r.store !== 'string' || samePath(r.store, store))));
      if (!shared.length || !existsSync(store)) return;
      const stamp = stampOf(o.now?.() ?? new Date());
      const sides = syncSides(store, shared);
      const hashes = new Map<string, string>();
      for (const rel of syncedRels(sides)) {
        const key = `file ${rel}`;
        try {
          const recorded = recordedHash(rec, store, rel);
          const copies = scanCopies(rel, sides);
          const s = planSync(rel, copies, recorded);
          if (!s) continue;
          const badKey = `bad ${rel} ${s.bad.map((b) => `${b.side}:${b.why}`).join(',')}`;
          if (s.bad.length) once(badKey, `accounts sync: ${rel} — ${s.bad.map((b) => `${b.side}'s copy is ${b.why}`).join(', ')}: it never replaces a non-empty valid copy`);
          if (s.action === 'sync') {
            applySync(s, copies, sides, stamp, ops);
            o.log(`accounts sync: ${rel} — ${s.from}'s copy to ${s.targets.join(', ')}${s.backups.length ? ` (the copies replaced are in ${SHARE_BACKUP_DIR}${path.sep}${stamp} of ${s.backups.join(', ')})` : ''}`);
          }
          if (s.hash && s.hash !== recorded) hashes.set(rel, s.hash);
          ok(key);
        } catch (e: any) {
          once(key, `accounts sync: ${rel} skipped (${e?.code ?? e?.message ?? 'error'}) — the session starts anyway; tried again before the next one`);
        }
      }
      // new skill and plugin folders: twice, so a folder one account moved into the store is linked into the earlier ones
      const failed = new Set<string>();
      for (let pass = 0; pass < 2; pass++) for (const a of shared) {
        for (const i of planAccount(a.account, store).items) {
          if (!/^(skills|plugins)\//.test(i.rel)) continue;
          const key = `item ${a.name} ${i.rel}`;
          if (i.action === 'merge') { once(`merge ${a.name} ${i.rel}`, `accounts sync: ${a.name} ${i.rel} is in the account and in the store — left for hx accounts share to merge`); continue; }
          if ((i.action !== 'link' && i.action !== 'move') || failed.has(key)) continue;
          try { o.log(`accounts sync: ${a.name} ${i.rel}: ${applyItem(ops, a.dir, store, i, stamp)}`); ok(key); }
          catch (e: any) {
            failed.add(key);
            once(key, `accounts sync: ${a.name} ${i.rel} skipped (${e?.code ?? e?.message ?? 'error'}) — the session starts anyway; tried again before the next one`);
          }
        }
      }
      if (hashes.size) {
        try { writeShared(withHashes(readShared(), store, hashes)); ok('record'); }
        catch (e: any) { once('record', `accounts sync: ${accountsSharedFile()} not written (${e?.code ?? 'error'})`); }
      }
      ok('sync');
    } catch (e: any) {
      once('sync', `accounts sync: failed (${e?.code ?? e?.message ?? 'error'}) — the session starts anyway`);
    }
  };
}
