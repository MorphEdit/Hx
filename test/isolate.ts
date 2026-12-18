// Imported first by every end-to-end test file: nothing from a live `hx run` on the same machine (its
// environment, inherited by the worker that runs these tests) or from the user's git setup reaches them.
// A hung test fails at E2E.timeout instead of blocking `node --test`.
// first: every temp folder made below (and by the test file, the code under test and its children) is in this
// process's private temp folder, removed at exit (#484)
import { realTmpdir } from './tmp.ts';
import { afterEach } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// HX_GH_BIN, HX_GIT_BIN, HX_SHIP_*, HX_FAKE_*, FAKE_CLAUDE_* … each test file sets the ones it needs
for (const k of Object.keys(process.env)) if (/^(HX_|FAKE_)/i.test(k)) delete process.env[k];
// HX_HOME: hx init and hx run record their repo in <HX_HOME>/.hx/repos.json; never the real home
process.env.HX_HOME = mkdtempSync(path.join(os.tmpdir(), 'hx-home-'));
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) delete process.env[k];
// git config passed in the environment, like `-c`: a Claude Code session sets safe.bareRepository=explicit, and git
// then refuses to run in the tests' bare origins (#417)
for (const k of Object.keys(process.env)) if (/^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/i.test(k)) delete process.env[k];

// git: no user/system config (signing, hooks, credential helpers, pagers), never a prompt. Only the settings that
// cost time and change nothing a test checks: no auto gc / maintenance after each fetch, commit and push (a full PRD
// test ran `git maintenance run --auto` 41 times), no fsync of every object.
export const GIT_TEST_CONFIG = '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n'
  + '[fetch]\n\twriteCommitGraph = false\n[core]\n\tfsync = none\n';
const gitHome = mkdtempSync(path.join(os.tmpdir(), 'hx-git-'));
writeFileSync(path.join(gitHome, 'config'), GIT_TEST_CONFIG);
// every node the tests start (hx, ship.mjs, the fake gh and claude: hundreds of processes per run) reuses the
// compiled code of the one before instead of compiling the same files again
// children share this console instead of each getting a hidden one of its own (~200 ms per spawn on Windows)
process.env.HX_SHARE_CONSOLE = '1';
// the fake gh answers hx's and the scripts' calls in-process (test/fakes/gh.mjs): a full PRD run made ~110 gh calls,
// each a node start, most of its time
// schtasks: hx run's autoStart check and hx doctor query this repo's logon task; no test reaches the real Task Scheduler
const schtasksDir = mkdtempSync(path.join(os.tmpdir(), 'hx-schtasks-'));
export const FAKE_SCHTASKS = { HX_SCHTASKS_BIN: path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'schtasks.mjs'),
  FAKE_SCHTASKS_LOG: path.join(schtasksDir, 'schtasks.log') };
Object.assign(process.env, FAKE_SCHTASKS);
// autoWorkers off in every hx run a test starts, in-process and in child hx processes: the machine's real load never
// changes a test's claims (a test of auto-scaling deletes it and injects its own load reader)
process.env.HX_AUTO_WORKERS = '0';
// no Windows Job Object in an hx run a test starts (#493): the in-process pools would put the test process itself in a
// kill-on-close job, each a PowerShell start; the job's own tests inject the setup or run it in a child
process.env.HX_JOB_OBJECT = '0';
// the 2 s board re-read after a pass that only closed a PRD or labelled a child: every PRD run ends with one (#354)
process.env.HX_ENGINE_RETRY_MS = '50';
process.env.HX_GH_INPROC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes', 'gh.mjs');
process.env.NODE_COMPILE_CACHE ??= path.join(realTmpdir, 'hx-test-compile-cache');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(gitHome, 'config'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  GIT_EDITOR: 'true', GIT_PAGER: 'cat',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
});

// 10 min: a test that takes 10-25 s alone runs past 2 min when the gate shares the machine with busy workers, and a
// full PRD run (decompose, four impl + audit sessions, two reviews: ~50 s alone) ran past 5 min in the full suite
export const E2E = { timeout: 600_000 };

// A pool a test starts stops when the test ends. A test that times out leaves its function running: without
// this, its pool would go on claiming and building on the board the next test writes, failing that test too.
let testEnded = new AbortController();
const pools = new Set<Promise<unknown>>();

/** Run a pool (or anything that takes a stop signal) on a signal aborted when the current test ends, a timeout
 *  included; `also` (a test's own Ctrl+C) aborts it too. The next test starts once it has stopped. */
export function pooled<T>(start: (signal: AbortSignal) => Promise<T>, also?: AbortSignal): Promise<T> {
  const p = start(also ? AbortSignal.any([testEnded.signal, also]) : testEnded.signal);
  pools.add(p);
  p.then(() => pools.delete(p), () => pools.delete(p));
  return p;
}

// only in a test file: a hook registered elsewhere (a script importing this file) would start a test harness
if (/\.test\.ts$/.test(process.argv[1] ?? '')) afterEach(async () => {
  testEnded.abort();
  await Promise.allSettled([...pools]);
  testEnded = new AbortController();
}, E2E);

/** A pid no process can have: a crashed runner. The pid of a process that has exited is not enough: Windows
 *  reuses pids within seconds while the full suite spawns hundreds of processes, and a reused pid reads as a
 *  runner that is still alive. A small made-up number may be live too (Windows ignores the low two bits of a
 *  pid, so 999999 is 999996). 0x7ffffffc is a multiple of four far above any pid Windows hands out, and above
 *  Linux's pid_max (2^22). */
export const deadPid = (): number => 0x7ffffffc;

/** Whether a process is still running. */
export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** What the fake claude recorded of every session turn in fakeDir: its role, whether it was a checkpoint, its HX_TRUSTED, PATH, --model and --effort. */
export function sessionEnvs(fakeDir: string): { role: string; checkpoint: boolean; trusted: string | null; testConcurrency: string | null; testedTrees?: string | null; flakyFile?: string | null; path: string | null; model: string | null; effort: string | null }[] {
  return readdirSync(fakeDir).filter((f) => /\.env-\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(fakeDir, f), 'utf8')));
}
