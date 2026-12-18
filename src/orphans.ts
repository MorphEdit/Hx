// Processes left by a dead runner (#494): what names a path inside this repo's worktree root while no runner is
// alive for the repo. hx run kills their trees at start, before claiming anything; hx status and the dashboard
// count them. The match is killByPath's (namesDir in exec.ts), narrowed to paths strictly inside the root.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { killTree, listProcesses, procsInDir, type Proc } from './exec.ts';
import { pidAlive, readLive } from './runstate.ts';

/** Whether a runner is alive for the repo of `stateDir`: live.json names a live pid that is not `self`. A missing
 *  or unreadable live.json, or one whose pid is dead or is this process, is no runner. */
export function runnerAlive(stateDir: string, self = process.pid, alive: (pid: number) => boolean = pidAlive): boolean {
  const live = readLive(stateDir);
  return !!live && typeof live.pid === 'number' && live.pid !== self && alive(live.pid);
}

/** Whether a command line names a path strictly inside `root`: the root, a separator, then a name (the root alone
 *  is not inside it). `\` and `/` forms; case-insensitive on Windows, like namesDir. */
export function namesInside(cmd: string, root: string): boolean {
  const d = path.resolve(root).replace(/[\\/]+$/, '');
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [...new Set([d.replace(/\//g, '\\'), d.replace(/\\/g, '/')])].map(esc).join('|');
  return new RegExp(`(?:${forms})[\\\\/]+[^\\\\/"' ]`, process.platform === 'win32' ? 'i' : '').test(cmd);
}

/** The processes left by a dead runner, given the process list, the worktree root and whether a runner is alive:
 *  none while one is; else those naming a path inside `root`, never `self` or one of its ancestors (pure). */
export function orphansOf(procs: Proc[], root: string, runnerUp: boolean, self = process.pid): Proc[] {
  if (runnerUp) return [];
  const pids = new Set(procsInDir(procs, root, self));
  return procs.filter((p) => pids.has(p.pid) && namesInside(p.cmd, root));
}

/** The executable's file name in a command line: its first token (quoted or not), without the directory. */
export function procName(cmd: string): string {
  const t = cmd.trim();
  const first = t.startsWith('"') ? t.slice(1).split('"')[0] : t.split(/\s+/)[0];
  return first.split(/[\\/]/).pop() || '?';
}

/** The lines the startup sweep logs: how many, then one per process with its pid, name and the first 80 characters
 *  of its command line. None for no process. */
export function orphanLines(killed: Proc[]): string[] {
  if (!killed.length) return [];
  return [`startup sweep: killed ${killed.length} process(es) left by a dead runner`,
    ...killed.map((p) => `  pid ${p.pid} ${procName(p.cmd)} — ${p.cmd.replace(/[\r\n]+/g, ' ').slice(0, 80)}`)];
}

/** The line hx status and the dashboard show; null for none. */
export function orphansLine(n: number): string | null {
  return n > 0 ? `${n} process(es) left by a dead runner` : null;
}

export interface SweepDeps {
  list?: () => Promise<Proc[]>;
  kill?: (pid: number) => Promise<void>;
  alive?: (pid: number) => boolean;
  self?: number;
}

/** hx run's startup sweep: with no runner alive for the repo, kill the trees of the processes naming a path inside
 *  the worktree root, and log them (orphanLines). A missing root or a failed listing kills nothing. Returns what
 *  it killed. */
export async function sweepOrphans(o: { root: string; stateDir: string; log: (line: string) => void } & SweepDeps): Promise<Proc[]> {
  const self = o.self ?? process.pid;
  if (runnerAlive(o.stateDir, self, o.alive) || !existsSync(o.root)) return [];
  let procs: Proc[];
  try { procs = await (o.list ?? (() => listProcesses()))(); } catch { return []; }
  const found = orphansOf(procs, o.root, false, self);
  const kill = o.kill ?? ((pid: number) => new Promise<void>((gone) => killTree(pid, false, gone)));
  await Promise.all(found.map((p) => kill(p.pid).catch(() => {})));
  for (const l of orphanLines(found)) o.log(l);
  return found;
}

/** How many processes a dead runner left (hx status, the dashboard): 0 while a runner is alive, without listing;
 *  0 for a missing root or a listing that fails. Never throws. */
export async function countOrphans(o: { root: string; stateDir: string } & Omit<SweepDeps, 'kill'>): Promise<number> {
  try {
    const self = o.self ?? process.pid;
    if (runnerAlive(o.stateDir, self, o.alive) || !existsSync(o.root)) return 0;
    return orphansOf(await (o.list ?? (() => listProcesses()))(), o.root, false, self).length;
  } catch { return 0; }
}

/** The dashboard's count: the last one counted, refreshed in the background at most once per `ttl`, so a page
 *  poll never waits on a process listing. 0 before the first count. */
export function orphanCache(o: { root: string; stateDir: string; ttl?: number; list?: () => Promise<Proc[]> }): () => number {
  let n = 0, at = -Infinity, busy = false;
  return () => {
    if (!busy && Date.now() - at >= (o.ttl ?? 30_000)) {
      busy = true;
      countOrphans(o).then((c) => { n = c; at = Date.now(); busy = false; });
    }
    return n;
  };
}
