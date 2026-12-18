// The agent-CLI seam (src/agents): a registry by name, runTurn driven by any adapter, claude by default.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGoal, runTurn, type GoalAccount, type RateLimit, type TurnOptions, type TurnResult } from '../src/agent.ts';
import { agentFor, registerAgent, type AgentCli } from '../src/agents/index.ts';
import { claude } from '../src/agents/claude.ts';
import { DEFAULTS, saveConfig, type Config } from '../src/config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-agents-'));

/** A line-based fake: `args=<json>` (what the process got), `said=<stdin>`, `limit=<utilization>`. */
const fake: AgentCli = {
  name: 'fake',
  bin: () => 'never-called',
  args: (o) => ['--fake-model', o.model, '--sid', o.sessionId],
  turn: () => ({
    line(line, res) {
      const i = line.indexOf('=');
      const k = line.slice(0, i), v = line.slice(i + 1);
      if (k === 'args') return { event: { kind: 'args', args: JSON.parse(v) } };
      if (k === 'said') res.text = v;
      if (k === 'limit') return { rateLimit: { status: 'allowed_warning', utilization: Number(v) } };
    },
    finish(res, code, stderr) {
      res.ok = code === 0;
      res.numTurns = 1;
      if (!res.ok) res.error = `fake exited ${code}: ${stderr}`;
    },
  }),
  interactiveArgs: (model, _effort, prompt) => ['--fake-model', model, prompt],
};

const base = (o: Partial<TurnOptions>): TurnOptions => ({ bin: path.join(here, 'fakes', 'agent.mjs'), cwd: tmp, prompt: 'hello',
  sessionId: 's-1', resume: false, model: 'm1', extraArgs: [], timeoutMs: 60_000, ...o });

test('a fake adapter drives one turn: its args reach the process, line/finish fill the result, event → onEvent, rateLimit → onRateLimit', E2E, async () => {
  const events: any[] = [];
  const limits: RateLimit[] = [];
  const r = await runTurn(base({ agent: fake, onEvent: (e) => events.push(e), onRateLimit: (rl) => limits.push(rl) }));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'hello');
  assert.equal(r.numTurns, 1);
  assert.deepEqual(events, [{ kind: 'args', args: ['--fake-model', 'm1', '--sid', 's-1'] }]);
  assert.deepEqual(limits, [{ status: 'allowed_warning', utilization: 0.95 }]);
});

test('a fake adapter: finish sees the exit code and stderr; nothing claude-specific is added', E2E, async () => {
  const r = await runTurn(base({ agent: fake, env: { FAKE_AGENT_EXIT: '3' } }));
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /^fake exited 3/);
  assert.equal(r.limited, undefined);
});

test('runTurn without agent uses the claude adapter (the stream-json fake still works)', E2E, async () => {
  const events: any[] = [];
  const limits: RateLimit[] = [];
  const r = await runTurn(base({ bin: path.join(here, 'fakes', 'claude.mjs'), prompt: 'Issue: #1', sessionId: crypto.randomUUID(),
    env: { FAKE_CLAUDE_MODE: 'limit' }, onEvent: (e) => events.push(e), onRateLimit: (rl) => limits.push(rl) }));
  assert.deepEqual(events.map((e) => e.type), ['rate_limit_event', 'result'], 'raw stream-json events reach onEvent');
  assert.deepEqual(limits, [{ status: 'rejected', utilization: undefined, resetsAt: 4102444800, type: undefined }]);
  assert.equal(r.ok, false);
  assert.equal(r.numTurns, 1);
  assert.equal(r.text, "You've hit your session limit");
  assert.deepEqual(r.limited, { resetsAt: 4102444800 });
});

test('the claude adapter: text is every text block of the turn, final the result alone (else the last text block)', E2E, () => {
  const feed = (evs: any[]) => {
    const t = claude.turn(base({}));
    const res: any = { ok: false, text: '', usage: {}, costUsd: 0, durationMs: 0, numTurns: 0 };
    for (const e of evs) t.line(JSON.stringify(e), res);
    t.finish(res, 0, '');
    return res;
  };
  const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }, { type: 'tool_use', id: text, name: 'Bash', input: {} }] } });
  const r = feed([said('narration one'), said('narration two'), { type: 'assistant', message: { content: [{ type: 'text', text: 'the question' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'the question', num_turns: 3 }]);
  assert.equal(r.text, 'narration one\nnarration two\nthe question');
  assert.equal(r.final, 'the question');
  assert.equal(feed([said('a'), said('b')]).final, 'b', 'no result: the last text block');
  assert.equal(feed([said('a'), { type: 'result', subtype: 'success', result: 'only in result' }]).final, 'only in result');
});

test('the claude adapter: argv for a headless turn and an interactive session, bin = config.claudeBin', E2E, () => {
  const o = base({ model: 'claude-opus-5-5', effort: 'medium', extraArgs: ['--x'] });
  assert.deepEqual(claude.args(o), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions',
    '--model', 'claude-opus-5-5', '--effort', 'medium', '--session-id', 's-1', '--x']);
  assert.deepEqual(claude.args({ ...o, resume: true, effort: '' }).slice(6), ['--model', 'claude-opus-5-5', '--resume', 's-1', '--x']);
  assert.deepEqual(claude.interactiveArgs('m', 'high', 'P'), ['--model', 'm', '--effort', 'high', 'P']);
  assert.deepEqual(claude.interactiveArgs('m', '', 'P'), ['--model', 'm', 'P']);
  assert.equal(claude.bin({ ...DEFAULTS, claudeBin: 'my-claude' } as Config), 'my-claude');
});

test('the claude adapter: a rate_limit_event is both an event and a rate limit; a rejected one limits the turn', E2E, () => {
  const t = claude.turn(base({}));
  const res: any = { ok: false, text: '', usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, costUsd: 0, durationMs: 0, numTurns: 0 };
  const ev = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', utilization: 100, resetsAt: 42, rateLimitType: 'five_hour' } };
  assert.deepEqual(t.line(JSON.stringify(ev), res), { event: ev, rateLimit: { status: 'rejected', utilization: 1, resetsAt: 42, type: 'five_hour' } });
  assert.equal(t.line('not json', res), undefined);
  t.finish(res, 1, '');
  assert.deepEqual(res.limited, { resetsAt: 42 });
  assert.match(res.error, /^claude exited 1 with no result/);
});

test('registry: agentCli defaults to claude; registerAgent then agentFor returns it; an unknown name throws with the known list', E2E, () => {
  assert.equal(DEFAULTS.agentCli, 'claude');
  assert.equal(agentFor('claude'), claude);
  registerAgent(fake);
  assert.equal(agentFor('fake'), fake);
  assert.throws(() => agentFor('nope'), (e: Error) => e.message.startsWith('unknown agentCli "nope" — known: claude'));
});

test('hx run with agentCli "nope" exits non-zero with the message and makes no board read', E2E, () => {
  const root = path.join(tmp, 'app');
  mkdirSync(root);
  saveConfig(path.join(root, '.hx'), { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: path.join(tmp, 'wt'), agentCli: 'nope' });
  const ghLog = path.join(tmp, 'gh.log');
  const state = path.join(tmp, 'board.json');
  writeFileSync(state, JSON.stringify({ comments: [], prs: [], issues: [] }));
  writeFileSync(ghLog, '');
  const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'hx.mjs'), 'run'], { cwd: root, encoding: 'utf8',
    env: { ...process.env, HX_GH_BIN: path.join(here, 'fakes', 'gh.mjs'), HX_FAKE_STATE: state, HX_FAKE_GH_LOG: ghLog } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown agentCli "nope" — known: claude/);
  assert.equal(readFileSync(ghLog, 'utf8'), '', 'no gh call');
});

test('src/pool.ts reads no stream-json: no rateLimitOf, no event fields', E2E, () => {
  const src = readFileSync(path.join(here, '..', 'src', 'pool.ts'), 'utf8');
  assert.doesNotMatch(src, /rateLimitOf/);
  assert.doesNotMatch(src, /ev\.(type|message|result|usage|rate_limit_info)|rate_limit_event|stream-json/);
});

test('runGoal with resumeSession goes on with that session: every turn, the first too, resumes it; without it a new session is started', E2E, async () => {
  const resuming: AgentCli = { ...fake, args: (o) => ['--sid', o.sessionId, o.resume ? '--resume' : '--new'] };
  const goal = (more: object) => {
    const events: any[] = [];
    const r = runGoal({ agent: resuming, bin: path.join(here, 'fakes', 'agent.mjs'), cwd: tmp, model: 'm1', extraArgs: [], timeoutMs: 60_000,
      prompt: 'go on', continuePrompt: '<promise>DONE</promise>', promise: 'DONE', maxIterations: 3, onEvent: (e) => events.push(e), ...more });
    return r.then((res) => ({ res, args: events.map((e) => e.args) }));
  };
  const resumed = await goal({ resumeSession: 'earlier-session' });
  assert.equal(resumed.res.stopReason, 'promise');
  assert.equal(resumed.res.sessionId, 'earlier-session');
  assert.deepEqual(resumed.args, [['--sid', 'earlier-session', '--resume'], ['--sid', 'earlier-session', '--resume']]);
  const fresh = await goal({});
  assert.notEqual(fresh.res.sessionId, 'earlier-session');
  assert.deepEqual(fresh.args, [['--sid', fresh.res.sessionId, '--new'], ['--sid', fresh.res.sessionId, '--resume']]);
});

// --- resume on another account (#495): runGoal's switch, driven by a scripted adapter ---

type Call = { sid: string; resume: boolean; prompt: string; dir: string | null };
/** An adapter whose turns end as `script` says, one entry per turn (default: ok, one turn processed, no promise). */
const scripted = (script: Partial<TurnResult>[], calls: Call[]): AgentCli => ({
  ...fake,
  args: (o) => { calls.push({ sid: o.sessionId, resume: o.resume, prompt: o.prompt, dir: o.env?.CLAUDE_CONFIG_DIR ?? null }); return []; },
  turn: () => ({ line() {}, finish(res) { Object.assign(res, { ok: true, numTurns: 1 }, script.shift() ?? {}); } }),
});
const acc = (name: string): GoalAccount => ({ name, configDir: `/acc/${name}`, env: { CLAUDE_CONFIG_DIR: `/acc/${name}` } });
const LIMITED: Partial<TurnResult> = { ok: false, numTurns: 1, limited: { resetsAt: 1 }, error: "You've hit your session limit" };
const AUTH: Partial<TurnResult> = { ok: false, numTurns: 1, fatal: true, authFailed: true, error: 'API Error: 401' };
const DONE: Partial<TurnResult> = { text: '<promise>DONE</promise>' };

/** One goal on acc1 with `script`; `next` names the accounts nextAccount hands out in order (none left: undefined). */
async function switching(script: Partial<TurnResult>[], o: { next?: string[]; visible?: boolean; resumeSession?: string; max?: number; noSwitch?: boolean } = {}) {
  const calls: Call[] = [], lines: string[] = [], moved: [string, string][] = [], turns: [number, string, string | undefined][] = [], asked: string[] = [], seen: string[] = [];
  const next = [...(o.next ?? ['acc2'])];
  const res = await runGoal({ agent: scripted([...script], calls), bin: path.join(here, 'fakes', 'agent.mjs'), cwd: tmp, model: 'm1', extraArgs: [],
    timeoutMs: 60_000, prompt: 'FIRST', continuePrompt: 'CONTINUE', promise: 'DONE', maxIterations: o.max ?? 5, env: { ...acc('acc1').env, KEEP: '1' },
    ...(o.resumeSession ? { resumeSession: o.resumeSession } : {}),
    ...(o.noSwitch ? {} : {
      account: acc('acc1'),
      nextAccount: (cur: GoalAccount) => { asked.push(cur.name); const n = next.shift(); return n ? acc(n) : undefined; },
      transcriptVisible: (a: GoalAccount, b: GoalAccount) => { seen.push(`${a.name}>${b.name}`); return o.visible ?? true; },
      onAccount: (to: GoalAccount, sid: string) => moved.push([to.name, sid]),
      log: (l: string) => lines.push(l),
    }),
    onTurn: (i, sid, _t, name) => turns.push([i, sid, name]) });
  return { res, calls, lines, moved, turns, asked, seen };
}

test('runGoal (#495): a turn limited mid-session goes on with --resume and the same session id on the next account, the continue prompt, the count going on', E2E, async () => {
  const g = await switching([{}, LIMITED, DONE]);
  assert.equal(g.res.stopReason, 'promise');
  assert.equal(g.res.iterations, 3);
  const sid = g.calls[0].sid;
  assert.deepEqual(g.calls.map((c) => [c.sid, c.resume, c.prompt, c.dir]),
    [[sid, false, 'FIRST', '/acc/acc1'], [sid, true, 'CONTINUE', '/acc/acc1'], [sid, true, 'CONTINUE', '/acc/acc2']]);
  assert.deepEqual(g.lines, ['acc1 hit its usage limit — resuming the session on acc2']);
  assert.deepEqual(g.moved, [['acc2', sid]]);
  assert.deepEqual(g.seen, ['acc1>acc2'], 'the transcript is checked before resuming');
  assert.deepEqual(g.turns.map((t) => t[2]), ['acc1', 'acc1', 'acc2'], 'each turn names the account it ran on');
  assert.equal(g.res.sessionId, sid);
});

test('runGoal (#495): an auth failure mid-session resumes on the next account the same way', E2E, async () => {
  const g = await switching([AUTH, DONE]);
  assert.equal(g.res.stopReason, 'promise');
  const sid = g.calls[0].sid;
  assert.deepEqual(g.calls.map((c) => [c.sid, c.resume, c.prompt, c.dir]), [[sid, false, 'FIRST', '/acc/acc1'], [sid, true, 'CONTINUE', '/acc/acc2']]);
  assert.deepEqual(g.lines, ['acc1 login failed — resuming the session on acc2']);
});

test('runGoal (#495): the first turn of a new session limited (or 401) with nothing processed starts afresh on the next account: new id, --session-id, the first prompt, no visibility check', E2E, async () => {
  for (const [cut, why] of [[{ ...LIMITED, numTurns: 0 }, 'hit its usage limit'], [{ ...AUTH, numTurns: 0 }, 'login failed']] as const) {
    const g = await switching([cut, DONE]);
    assert.equal(g.res.stopReason, 'promise');
    assert.equal(g.res.iterations, 2);
    const [a, b] = g.calls;
    assert.notEqual(a.sid, b.sid, 'a new session id');
    assert.deepEqual([b.resume, b.prompt, b.dir], [false, 'FIRST', '/acc/acc2']);
    assert.deepEqual(g.lines, [`acc1 ${why} — starting the session on acc2`]);
    assert.deepEqual(g.seen, [], 'nothing to see: no visibility check');
    assert.deepEqual(g.moved, [['acc2', b.sid]]);
    assert.equal(g.res.sessionId, b.sid, 'the new id is the session\'s from then on');
    assert.deepEqual(g.turns.map((t) => t[1]), [a.sid, b.sid]);
  }
});

test('runGoal (#495): started afresh and cut off again before anything ran: afresh again on the next account', E2E, async () => {
  const g = await switching([{ ...LIMITED, numTurns: 0 }, { ...LIMITED, numTurns: 0 }, DONE], { next: ['acc2', 'acc3'] });
  assert.equal(g.res.stopReason, 'promise');
  assert.equal(new Set(g.calls.map((c) => c.sid)).size, 3);
  assert.deepEqual(g.calls.map((c) => [c.resume, c.prompt, c.dir]), [[false, 'FIRST', '/acc/acc1'], [false, 'FIRST', '/acc/acc2'], [false, 'FIRST', '/acc/acc3']]);
  assert.deepEqual(g.asked, ['acc1', 'acc2']);
});

test('runGoal (#495): a first turn that resumed an earlier session and processed nothing resumes it on the next account with the first prompt, under the visibility check', E2E, async () => {
  const g = await switching([{ ...LIMITED, numTurns: 0 }, DONE], { resumeSession: 'earlier' });
  assert.equal(g.res.stopReason, 'promise');
  assert.deepEqual(g.calls.map((c) => [c.sid, c.resume, c.prompt, c.dir]), [['earlier', true, 'FIRST', '/acc/acc1'], ['earlier', true, 'FIRST', '/acc/acc2']]);
  assert.deepEqual(g.lines, ['acc1 hit its usage limit — resuming the session on acc2']);
  assert.deepEqual(g.seen, ['acc1>acc2']);
  const hidden = await switching([{ ...LIMITED, numTurns: 0 }, DONE], { resumeSession: 'earlier', visible: false });
  assert.equal(hidden.res.stopReason, 'limited');
  assert.equal(hidden.calls.length, 1);
});

test('runGoal (#495): the transcript not visible from the next account: the session stops limited (fatal for a 401), the line says why', E2E, async () => {
  const g = await switching([LIMITED, DONE], { visible: false });
  assert.equal(g.res.stopReason, 'limited');
  assert.equal(g.calls.length, 1);
  assert.deepEqual(g.moved, []);
  assert.equal(g.lines.length, 1);
  assert.match(g.lines[0], /^acc1 hit its usage limit — not resuming the session on acc2: its transcript is not visible from acc2/);
  const a = await switching([AUTH, DONE], { visible: false });
  assert.equal(a.res.stopReason, 'fatal');
  assert.match(a.lines[0], /^acc1 login failed — not resuming the session on acc2: its transcript is not visible from acc2/);
});

test('runGoal (#495): no eligible account, no turn left, a setup error that is no auth failure, or no switch options: stops as before', E2E, async () => {
  const none = await switching([LIMITED, DONE], { next: [] });
  assert.equal(none.res.stopReason, 'limited');
  assert.deepEqual([none.calls.length, none.lines], [1, []]);
  const last = await switching([{}, LIMITED, DONE], { max: 2 });
  assert.equal(last.res.stopReason, 'limited', 'the last iteration hands back instead of failing at max-iterations');
  assert.deepEqual(last.asked, []);
  const fatal = await switching([{ ok: false, numTurns: 1, fatal: true, error: 'API Error: 400 unknown model' }, DONE]);
  assert.equal(fatal.res.stopReason, 'fatal');
  assert.deepEqual(fatal.asked, []);
  const off = await switching([LIMITED, DONE], { noSwitch: true });
  assert.equal(off.res.stopReason, 'limited');
  assert.equal(off.calls.length, 1);
  assert.deepEqual(off.turns.map((t) => t[2]), [undefined], 'no account without the options');
  assert.equal(off.calls[0].dir, '/acc/acc1', 'the env is passed through untouched');
});
