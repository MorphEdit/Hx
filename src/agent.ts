// Drives a headless agent CLI (Claude Code by default, see src/agents/) — no tmux, no screen scraping.
// The Ralph loop lives here: re-prompt the same session with --resume until the reply carries the
// completion promise or the iteration budget runs out.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { PROMISE_RE } from './state.ts';
import { hideWindow, killByPath, killTree, resolveCmd } from './exec.ts';
import { claude } from './agents/claude.ts';
import type { AgentCli } from './agents/types.ts';
import { transcriptVisible } from './accounts.ts';

export { rateLimitOf } from './agents/claude.ts';

export interface Usage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export interface TurnResult {
  ok: boolean; // the turn ran to a result without an error
  text: string; // everything the model said this turn
  final?: string; // the turn's final message alone (the CLI's result), without the narration before it
  usage: Usage;
  costUsd: number;
  durationMs: number;
  numTurns: number;
  error?: string;
  limited?: { resetsAt?: number }; // usage limit hit — the pool should stop claiming
  fatal?: boolean; // the setup is wrong (unknown model, auth): every session would fail the same way
  authFailed?: boolean; // the fatal one is an auth failure (API 401/403): with accounts, only the session's account is held (#492)
  timedOut?: boolean;
  stalled?: boolean; // killed after stallMs without a line on stdout
  actualModel?: string; // the model that did the turn's work, as the CLI reported it (unset = not reported)
}

export interface TurnOptions {
  agent?: AgentCli; // the CLI driven (unset = claude); bin is still the exact binary spawned
  bin: string;
  cwd: string;
  prompt: string;
  sessionId: string;
  resume: boolean;
  model: string;
  effort?: string;
  extraArgs: string[];
  timeoutMs: number;
  stallMs?: number; // kill the turn after this long without a line on stdout (0 / unset = off)
  onEvent?: (ev: any) => void; // every event the agent parsed (claude: each stream-json line), for the per-issue log
  onRateLimit?: (rl: RateLimit) => void; // the agent reported its usage window
  signal?: AbortSignal;
  env?: Record<string, string>; // added to this process's env for the session (e.g. HX_TRUSTED)
  // the worktree root holding cwd: a turn that is killed or fails also kills every process whose command line names
  // a path in cwd (#328), before it resolves. Unset, or cwd outside it: only the agent's own process tree.
  sweepRoot?: string;
}

export function emptyUsage(): Usage {
  return { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
}

// Every claude process still running, so a force-quit can take them down instead of orphaning them.
const live = new Set<number>();

/** Kill every running claude session now (force quit). Synchronous: safe right before process.exit. */
export function killAllSessions(): void {
  for (const pid of live) killTree(pid, true);
  live.clear();
}

export interface RateLimit {
  status: string; // allowed | allowed_warning | rejected
  utilization?: number; // 0..1 when the CLI reports it
  resetsAt?: number; // unix seconds
  type?: string; // five_hour, seven_day, ...
}

export function runTurn(o: TurnOptions): Promise<TurnResult> {
  const agent = o.agent ?? claude;
  const args = agent.args(o);
  const turn = agent.turn(o);
  const started = Date.now();
  return new Promise((resolve) => {
    const [cmd, argv] = resolveCmd(o.bin, args);
    const extra = { ...agent.env?.(o, process.env), ...o.env };
    const child = spawn(cmd, argv, { cwd: o.cwd, windowsHide: hideWindow(), stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', ...(Object.keys(extra).length ? { env: { ...process.env, ...extra } } : {}) });
    if (child.pid) live.add(child.pid);
    const res: TurnResult = { ok: false, text: '', usage: emptyUsage(), costUsd: 0, durationMs: 0, numTurns: 0 };
    let stderr = '';

    // what the agent started outlives a kill of its tree once the step between them has exited: swept by path after
    const sweep = () => o.sweepRoot ? killByPath(o.cwd, o.sweepRoot).catch(() => 0) : Promise.resolve(0);
    let killed: Promise<unknown> | undefined;
    const kill = () => { killed ??= new Promise<void>((gone) => killTree(child.pid, false, gone)).then(sweep); };
    const timer = setTimeout(() => { res.timedOut = true; kill(); }, o.timeoutMs);
    // a turn that stops printing (a stuck background command, a poll loop) is killed long before the timeout
    let stall: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (!o.stallMs) return;
      clearTimeout(stall);
      stall = setTimeout(() => { res.stalled = true; kill(); }, Math.max(o.stallMs, turn.waitMs?.() ?? 0));
    };
    armStall();
    const onAbort = () => kill();
    o.signal?.addEventListener('abort', onAbort, { once: true });

    createInterface({ input: child.stdout! }).on('line', (line) => {
      const out = turn.line(line, res);
      armStall(); // after the line: a tool call it starts may need longer
      if (!out) return;
      if (out.event !== undefined) o.onEvent?.(out.event);
      if (out.rateLimit) o.onRateLimit?.(out.rateLimit);
    });
    child.stderr!.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on('error', (e) => { stderr += String(e); });
    child.on('close', (code) => {
      if (child.pid) live.delete(child.pid);
      clearTimeout(timer);
      clearTimeout(stall);
      o.signal?.removeEventListener('abort', onAbort);
      res.durationMs = Date.now() - started;
      turn.finish(res, code, stderr);
      // a turn that failed on its own may have left processes too; the worktree is removed or kept only after
      const after = killed ?? (res.ok ? null : sweep());
      if (after) after.then(() => resolve(res)); else resolve(res);
    });
    child.stdin!.end(o.prompt); // prompt via stdin: no Windows command-line length or quoting limits
  });
}

/** An account a goal's session can run on (accounts set, PRD #487): its name, its folder and the env that selects it. */
export interface GoalAccount { name: string; configDir: string; env: Record<string, string> }

export interface GoalOptions extends Omit<TurnOptions, 'prompt' | 'sessionId' | 'resume'> {
  prompt: string;
  promise: string;
  altPromise?: string; // a second promise that also stops the loop (impl: NEEDS_HUMAN <n>); reported as promiseSeen 'alt'
  maxIterations: number;
  continuePrompt: string;
  // account: the turn's account name (accounts set), after a switch (#495) the new one
  onTurn?: (iteration: number, sessionId: string, r: TurnResult, account?: string) => void;
  resumeSession?: string; // an earlier session to go on with: every turn, the first too, resumes it (unset = a new session)
  // --- several accounts (#495): all unset = no switch, a cut-off turn stops the loop as before ---
  account?: GoalAccount; // the account the session starts on (its env is in `env` already)
  /** A turn ended at its account's usage limit or with an auth failure, its process has exited: the account the session
   *  goes on with (another eligible one), or undefined (the loop stops as without it). */
  nextAccount?: (current: GoalAccount, t: TurnResult) => GoalAccount | undefined;
  /** Whether the session's transcript, written under `from`, is visible from `to` (default: transcriptVisible on the folders). */
  transcriptVisible?: (from: GoalAccount, to: GoalAccount) => boolean;
  onAccount?: (to: GoalAccount, sessionId: string) => void; // the session now runs on `to` (sessionId: a new one when started afresh)
  log?: (line: string) => void; // the switch's line
}

export interface GoalResult {
  done: boolean;
  sessionId: string;
  iterations: number;
  usage: Usage;
  costUsd: number;
  last?: TurnResult;
  stopReason: 'promise' | 'max-iterations' | 'error' | 'limited' | 'aborted' | 'fatal';
  promiseSeen?: 'main' | 'alt'; // which promise stopped the loop (stopReason 'promise'); 'alt' is not a completion: done is false
}

/** The Ralph loop: same session, re-prompted until the promise shows up. With accounts (#495), a turn cut off by its
 *  account's limit or login goes on with the same session on another account (one account at a time: the switch
 *  happens only after the turn's process has exited). */
export async function runGoal(o: GoalOptions): Promise<GoalResult> {
  let sessionId = o.resumeSession ?? randomUUID();
  const promiseRe = PROMISE_RE(o.promise);
  const altRe = o.altPromise ? PROMISE_RE(o.altPromise) : null;
  const total = emptyUsage();
  let costUsd = 0;
  let last: TurnResult | undefined;
  let errors = 0;
  let account = o.account;
  let first = true; // the next turn sends the first prompt
  let resume = !!o.resumeSession; // the next turn resumes sessionId
  const visible = o.transcriptVisible ?? ((a: GoalAccount, b: GoalAccount) => transcriptVisible(a.configDir, b.configDir));
  for (let i = 1; i <= o.maxIterations; i++) {
    if (o.signal?.aborted) return { done: false, sessionId, iterations: i - 1, usage: total, costUsd, last, stopReason: 'aborted' };
    const turnAccount = account, firstTurn = first, resumed = resume;
    last = await runTurn({ ...o, prompt: first ? o.prompt : o.continuePrompt, sessionId, resume,
      ...(account && account !== o.account ? { env: { ...o.env, ...account.env } } : {}) });
    first = false; resume = true;
    for (const k of Object.keys(total) as (keyof Usage)[]) total[k] += last.usage[k];
    costUsd += last.costUsd;
    o.onTurn?.(i, sessionId, last, turnAccount?.name);
    if (o.signal?.aborted) return { done: false, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'aborted' };
    // cut off by its account: go on on another one while a turn is left (the last iteration stops as before: handed back)
    const cut = last.limited ? 'hit its usage limit' : last.fatal && last.authFailed ? 'login failed' : '';
    const next = cut && account && o.nextAccount && i < o.maxIterations ? o.nextAccount(account, last) : undefined;
    if (next && account) {
      // a first turn of a new session that processed nothing left nothing to resume: start afresh, with a new id
      const fresh = firstTurn && !resumed && last.numTurns === 0;
      if (fresh || visible(account, next)) {
        if (fresh) sessionId = randomUUID();
        first = firstTurn && last.numTurns === 0; // the first prompt was never processed: send it again
        resume = !fresh;
        o.log?.(`${account.name} ${cut} — ${fresh ? 'starting' : 'resuming'} the session on ${next.name}`);
        account = next;
        o.onAccount?.(next, sessionId);
        continue;
      }
      o.log?.(`${account.name} ${cut} — not resuming the session on ${next.name}: its transcript is not visible from ${next.name} (the two accounts' projects folders differ)`);
    }
    if (last.limited) return { done: false, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'limited' };
    if (last.fatal) return { done: false, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'fatal' };
    if (promiseRe.test(last.text)) return { done: true, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'promise', promiseSeen: 'main' };
    if (altRe?.test(last.text)) return { done: false, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'promise', promiseSeen: 'alt' };
    // A first turn that never started (bad flag, auth) cannot be resumed; two failed turns in a row is not transient.
    if (!last.ok && (firstTurn && last.numTurns === 0 || ++errors >= 2))
      return { done: false, sessionId, iterations: i, usage: total, costUsd, last, stopReason: 'error' };
    if (last.ok) errors = 0;
  }
  return { done: false, sessionId, iterations: o.maxIterations, usage: total, costUsd, last, stopReason: 'max-iterations' };
}
