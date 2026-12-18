// The Windows Job Object of `hx run` (#493). A runner that dies without running its own exit path (its console
// closed, `taskkill /F` without `/T`, a crash past its handlers) used to leave everything it started running: the
// claude sessions, their test runs, their node and git children. At start the runner puts itself in one Job Object
// with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; every process it starts after that is created in the job (no breakaway is
// allowed), children of children included. The runner holds the job's only handle: when its process ends for any
// reason, Windows closes that handle and ends every process in the job.
//
// Node has no API for this, so a helper does it once: Windows PowerShell compiles a few lines of C# (Add-Type) that
// call CreateJobObject / SetInformationJobObject / AssignProcessToJobObject on the runner's pid, then duplicate the
// job handle into the runner (not inheritable, so no child holds it) and exit. The helper is not in the job and
// keeps no handle, so the runner's handle is the last one. The script goes through argv (-EncodedCommand) with
// nothing in it but numbers this module made; the helper is spawned without a shell and without a window.
//
// Optional: on another OS, or when the helper fails or times out, the runner logs one line and goes on as today.
//
// A self-update's new runner (#253) is created inside the old runner's job (Node cannot ask for a breakaway), and the
// job cannot outlive the runner that made it: Node puts that runner in a kill-on-close job of its own (libuv's, whose
// handle no other process can get), and ours is nested in it. So the runner that made the job does not exit when it
// hands over: it stays, idle and holding the job, until the runner after it ends (holdForSuccessor), and exits with the
// code a supervisor expects. The new runner and every later one adopt the job instead of making one (HX_SELFUPDATE_JOB).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { clearPause, pidAlive, readExit, readLive, readPause, setPause } from './runstate.ts';

/** What the helper did: its exit code (null when it did not exit by itself), its output, why it could not run. */
export interface HelperResult { code: number | null; stdout: string; stderr: string; timedOut?: boolean; error?: string }
/** Runs the helper program with argv, no shell, no window; killed after timeoutMs. Injectable for the tests. */
export type HelperSpawn = (exe: string, args: string[], timeoutMs: number) => Promise<HelperResult>;

export interface JobOptions {
  log: (line: string) => void;
  pid?: number; // the process put in the job (default this one)
  platform?: string; // default process.platform
  helper?: string; // the helper program (default Windows PowerShell under %SystemRoot%)
  spawn?: HelperSpawn;
  timeoutMs?: number; // default JOB_TIMEOUT_MS
}

export type JobResult = { ok: true; handle: string } | { ok: false; reason: string };

/** The helper's limit: Add-Type compiles in 1-3 s; a startup is never held up longer than this. */
export const JOB_TIMEOUT_MS = 20_000;

let made: string | undefined; // the job handle's value, in the runner that made the job
let adopted: number | undefined; // the pid of the runner that made the job and holds it, in a runner that adopted it

/** The job handle's value in this process, once setupJobObject made a job for it. */
export const jobHandle = (): string | undefined => made;

/** The env var a self-update passes to the new runner: the pid of the runner holding the job it is created in. */
export const JOB_ENV = 'HX_SELFUPDATE_JOB';

/** The pid of the runner that holds this runner's job (itself, when it made it), or undefined without a job. */
export const jobHolder = (): number | undefined => made !== undefined ? process.pid : adopted;

/** For a test: forget the job (this process is still in it). */
export function resetJob(): void { made = undefined; adopted = undefined; }

/** A self-update's new runner: it is in the job of the runner `holder`, which holds it until this runner ends. One line. */
export function adoptJob(holder: number, log: (line: string) => void): void {
  adopted = holder;
  log(`job object: on — in the job of pid ${holder}, which stays until this runner ends`);
}

/** Windows PowerShell by its full path: never a `powershell` found first on PATH. */
export const defaultHelper = (): string =>
  path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const CSHARP = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class HxJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long A; public long B; public uint LimitFlags; public UIntPtr MinWs; public UIntPtr MaxWs; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic Basic; public Io Io; public UIntPtr A; public UIntPtr B; public UIntPtr C; public UIntPtr D; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref Ext info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr srcProc, IntPtr src, IntPtr dstProc, out IntPtr dst, uint access, bool inherit, uint options);
  const uint SET_QUOTA = 0x0100, TERMINATE = 0x0001, DUP_HANDLE = 0x0040, QUERY_LIMITED = 0x1000, SAME_ACCESS = 2;
  static Exception Fail(string what) { return new Exception(what + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message); }
  static IntPtr Open(uint pid, uint access) { IntPtr p = OpenProcess(access, false, pid); if (p == IntPtr.Zero) throw Fail("OpenProcess " + pid); return p; }
  public static long Create(uint pid) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw Fail("CreateJobObject");
    Ext info = new Ext();
    info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, and no breakaway
    if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(Ext)))) throw Fail("SetInformationJobObject");
    IntPtr proc = Open(pid, SET_QUOTA | TERMINATE | DUP_HANDLE | QUERY_LIMITED);
    if (!AssignProcessToJobObject(job, proc)) throw Fail("AssignProcessToJobObject");
    // the runner's own handle, not inheritable (no child holds the job open); this helper's closes as it exits
    IntPtr dst;
    if (!DuplicateHandle(GetCurrentProcess(), job, proc, out dst, 0, false, SAME_ACCESS)) throw Fail("DuplicateHandle");
    return dst.ToInt64();
  }
}`;

/** The helper's PowerShell script: compile the C# above, run Create, print `ok <handle>`; on an error, its message
 *  on stderr and exit 1. Nothing but the pid (an integer) is put in it. */
export function helperScript(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`bad pid ${pid}`);
  const call = `[HxJob]::Create(${pid})`;
  return `$ErrorActionPreference = 'Stop'\ntry {\nAdd-Type -TypeDefinition @'\n${CSHARP}\n'@\n`
    + `[Console]::Out.WriteLine('ok ' + ${call})\nexit 0\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\n`;
}

/** The argv for Windows PowerShell: no profile, no prompt, the script UTF-16LE base64 (-EncodedCommand). */
export function helperArgs(script: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

const realSpawn: HelperSpawn = (exe, args, timeoutMs) => new Promise((resolve) => {
  try {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      if (e?.killed) return resolve({ code: null, stdout: stdout ?? '', stderr: stderr ?? '', timedOut: true });
      if (e && typeof e.code !== 'number') return resolve({ code: null, stdout: '', stderr: '', error: e.message });
      resolve({ code: e ? Number(e.code) : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  } catch (e: any) { resolve({ code: null, stdout: '', stderr: '', error: String(e?.message ?? e) }); }
});

/** The first line of the helper's output that is text: PowerShell's progress records (`#< CLIXML`, `<Objs …>`) skipped. */
export const firstLine = (s: string): string =>
  s.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#< CLIXML') && !l.startsWith('<Objs')) ?? '';

/**
 * Put this process (or o.pid) in a kill-on-close Job Object. Never throws; logs exactly one line: `job object: on …`
 * or `job object: unavailable — <reason>`.
 */
export async function setupJobObject(o: JobOptions): Promise<JobResult> {
  const r = await attempt(o);
  if (r.ok) {
    if (o.pid === undefined) made = r.handle;
    o.log('job object: on — every process this runner starts ends with it');
  } else o.log(`job object: unavailable — ${r.reason}`);
  return r;
}

async function attempt(o: JobOptions): Promise<JobResult> {
  const platform = o.platform ?? process.platform;
  if (platform !== 'win32') return { ok: false, reason: `Job Objects are Windows-only (${platform})` };
  const timeoutMs = o.timeoutMs ?? JOB_TIMEOUT_MS;
  try {
    const args = helperArgs(helperScript(o.pid ?? process.pid));
    // a spawn that never settles still ends here: the startup is not held up past timeoutMs (+1 s)
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<HelperResult>((r) => { timer = setTimeout(() => r({ code: null, stdout: '', stderr: '', timedOut: true }), timeoutMs + 1000); });
    const res = await Promise.race([(o.spawn ?? realSpawn)(o.helper ?? defaultHelper(), args, timeoutMs), late]).finally(() => clearTimeout(timer));
    if (res.error) return { ok: false, reason: `the helper could not start: ${res.error}` };
    if (res.timedOut) return { ok: false, reason: `the helper did not answer in ${Math.round(timeoutMs / 1000)} s` };
    if (res.code !== 0) return { ok: false, reason: `the helper exited with code ${res.code}${firstLine(res.stderr) ? `: ${firstLine(res.stderr).slice(0, 200)}` : ''}` };
    const m = /^ok (\d+)\s*$/m.exec(res.stdout);
    if (!m) return { ok: false, reason: `the helper gave no handle${firstLine(res.stdout) ? `: ${firstLine(res.stdout).slice(0, 200)}` : ''}` };
    return { ok: true, handle: m[1] };
  } catch (e: any) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

export interface HoldOptions {
  stateDir: string;
  successor: number; // the pid of the runner this one handed over to
  log: (line: string) => void;
  signal?: AbortSignal; // Ctrl+C in this runner's console: the runner it holds checkpoints and stops (as hx pause --now)
  pollMs?: number;
  // test seams (default the run-state files and a real check)
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The runner that made the job, after a self-update handed its run lock over: stay (idle, holding the job open) while
 * the runner after it lives, and the runner each one hands over to, as `hx supervise` follows them. The exit code is
 * the one a supervisor would read for the last runner: 0 for a stop it recorded as 0 or a pause, 1 for a crash.
 * Ctrl+C here (the console the run was started in) writes a `now` pause, so the runner held checkpoints its sessions and
 * stops; the pause is removed again once it has, as after a Ctrl+C in that runner itself. A second Ctrl+C is the
 * caller's force quit: this process exits and the job ends everything in it.
 */
export async function holdForSuccessor(o: HoldOptions): Promise<number> {
  const alive = o.alive ?? pidAlive, pollMs = o.pollMs ?? 1000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let watched = o.successor, paused = false;
  o.log(`job object: holding the job open while pid ${watched} runs (this process exits when it ends)`);
  for (;;) {
    while (alive(watched)) {
      if (o.signal?.aborted && !paused && !readPause(o.stateDir)) {
        paused = true;
        try { setPause(o.stateDir, 'now'); } catch {}
        o.log(`job object: asking pid ${watched} to checkpoint and stop (a pause --now, removed once it has)`);
      }
      await sleep(pollMs);
    }
    const next = readLive(o.stateDir);
    if (next && next.pid !== process.pid && next.pid !== watched && alive(next.pid)) { watched = next.pid; continue; }
    const code = next?.pid === watched ? 1 : readExit(o.stateDir, watched) ?? (readPause(o.stateDir) ? 0 : 1);
    if (paused && readPause(o.stateDir) === 'now') try { clearPause(o.stateDir); } catch {}
    o.log(`job object: pid ${watched} ended (${code ? 'crashed or exited non-zero' : 'stopped'}) — the job closes`);
    return code;
  }
}
