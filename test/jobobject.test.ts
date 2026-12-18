// #493: on Windows the runner puts itself in a kill-on-close Job Object, so whatever it started ends with it however it
// ends; the setup is optional and logs one line when it cannot be done. A self-update's new runner is in the old
// runner's job, which stays, holding it, while the new runner lives.
import './tmp.ts'; // first: this file's temp folders are removed when it exits (#484)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const jobUrl = pathToFileURL(path.join(here, '..', 'src', 'jobobject.ts')).href;
const selfUpdateUrl = pathToFileURL(path.join(here, '..', 'src', 'selfupdate.ts')).href;
const { setupJobObject, helperScript, helperArgs, holdForSuccessor, adoptJob, jobHolder, jobHandle, resetJob, firstLine, JOB_ENV } = await import('../src/jobobject.ts');
const { handover } = await import('../src/selfupdate.ts');
const { writeExit, writeLive, setPause, readPause, pidAlive } = await import('../src/runstate.ts');

const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-493-'));
const WIN = process.platform === 'win32';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Waits for ok(), far below the 60 s sleepers (CLAUDE.md Testing rule 3); `ms` is the bound the issue names. */
const until = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (ok()) return true; await sleep(50); }
  return ok();
};
/** The text a fake wrote to `file`, once it is there. */
const textIn = async (file: string): Promise<string> => {
  for (let i = 0; i < 1200; i++) {
    const s = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (s) return s;
    await sleep(50);
  }
  throw new Error(`nothing in ${file}`);
};
const reap = (...pids: number[]) => { for (const p of pids) try { process.kill(p); } catch {} };
// a child that starts a 60 s grandchild (detached: its own process group, so only the job reaches it), writes
// "<own pid> <grandchild pid>" to the file named in argv[1], and sleeps 60 s
const CHILD = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60e3)'], { stdio: 'ignore', detached: true });
require('node:fs').writeFileSync(process.argv[1], process.pid + ' ' + g.pid);
setTimeout(() => {}, 60e3);`;

test('a runner killed hard (no tree kill) takes its child and grandchild with it', { timeout: 120_000 }, async (t) => {
  if (!WIN) { t.skip('Job Objects are Windows-only'); return; }
  const dir = mkdtempSync(path.join(tmp, 'kill-'));
  const pids = path.join(dir, 'pids'), log = path.join(dir, 'setup.log');
  const runner = path.join(dir, 'runner.mjs');
  // the fake runner: an earlier child first (Node's own job exists before ours, as in hx run), then the setup, then the child
  writeFileSync(runner, `import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
spawnSync(process.execPath, ['-e', '0']);
const { setupJobObject } = await import(${JSON.stringify(jobUrl)});
await setupJobObject({ log: (l) => appendFileSync(${JSON.stringify(log)}, l + '\\n') });
spawn(process.execPath, ['-e', ${JSON.stringify(CHILD)}, ${JSON.stringify(pids)}], { stdio: 'ignore' });
setTimeout(() => {}, 60e3);
`);
  const r = spawn(process.execPath, [runner], { stdio: 'ignore' });
  let child = 0, grand = 0;
  try {
    [child, grand] = (await textIn(pids)).split(' ').map(Number);
    assert.equal(readFileSync(log, 'utf8'), 'job object: on — every process this runner starts ends with it\n');
    assert.ok(pidAlive(child) && pidAlive(grand), 'both running before the kill');
    process.kill(r.pid!); // TerminateProcess on the runner only: no taskkill /T
    assert.ok(await until(() => !pidAlive(child) && !pidAlive(grand), 5000), `child ${pidAlive(child) ? 'alive' : 'gone'}, grandchild ${pidAlive(grand) ? 'alive' : 'gone'} 5 s after the kill`);
  } finally { reap(r.pid!, child, grand); }
});

test('a helper that exits non-zero: one line, no throw, ok false', async () => {
  const lines: string[] = [];
  const r = await setupJobObject({ log: (l) => lines.push(l), platform: 'win32',
    spawn: async () => ({ code: 1, stdout: '', stderr: '#< CLIXML\n<Objs Version="1.1.0.1"></Objs>\nAssignProcessToJobObject: Access is denied\n' }) });
  assert.deepEqual(r, { ok: false, reason: 'the helper exited with code 1: AssignProcessToJobObject: Access is denied' });
  assert.deepEqual(lines, ['job object: unavailable — the helper exited with code 1: AssignProcessToJobObject: Access is denied']);
  assert.equal(jobHandle(), undefined, 'no job is remembered');
});

test('a bad helper path: one line, no throw, and the runner carries on', async () => {
  const lines: string[] = [];
  const r = await setupJobObject({ log: (l) => lines.push(l), platform: 'win32', helper: path.join(tmp, 'no-such-helper.exe') });
  assert.equal(r.ok, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^job object: unavailable — the helper could not start: .*ENOENT/);
  // the runner goes on: a fake runner with the same bad helper still starts its child after the setup
  const dir = mkdtempSync(path.join(tmp, 'bad-'));
  const out = path.join(dir, 'out');
  writeFileSync(path.join(dir, 'runner.mjs'), `import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const { setupJobObject } = await import(${JSON.stringify(jobUrl)});
await setupJobObject({ log: (l) => appendFileSync(${JSON.stringify(out)}, l + '\\n'), platform: 'win32', helper: ${JSON.stringify(path.join(dir, 'nope.exe'))} });
spawnSync(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], "child ran\\\\n")', ${JSON.stringify(out)}]);
`);
  const code = await new Promise((res) => spawn(process.execPath, [path.join(dir, 'runner.mjs')], { stdio: 'ignore' }).on('exit', res));
  assert.equal(code, 0);
  const got = readFileSync(out, 'utf8').trim().split('\n');
  assert.equal(got.length, 2, got.join('\n'));
  assert.match(got[0], /^job object: unavailable — /);
  assert.equal(got[1], 'child ran');
});

test('a helper that never answers: one line after the timeout, startup goes on', async () => {
  const lines: string[] = [];
  const r = await setupJobObject({ log: (l) => lines.push(l), platform: 'win32', timeoutMs: 50, spawn: () => new Promise(() => {}) });
  assert.equal(r.ok, false);
  assert.deepEqual(lines, ['job object: unavailable — the helper did not answer in 0 s']);
  const lines2: string[] = [];
  await setupJobObject({ log: (l) => lines2.push(l), platform: 'win32', timeoutMs: 2000, spawn: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }) });
  assert.deepEqual(lines2, ['job object: unavailable — the helper did not answer in 2 s']);
});

test('a helper that answers without a handle, or throws: one line each', async () => {
  const a: string[] = [], b: string[] = [];
  assert.equal((await setupJobObject({ log: (l) => a.push(l), platform: 'win32', spawn: async () => ({ code: 0, stdout: 'hello\n', stderr: '' }) })).ok, false);
  assert.deepEqual(a, ['job object: unavailable — the helper gave no handle: hello']);
  assert.equal((await setupJobObject({ log: (l) => b.push(l), platform: 'win32', spawn: async () => { throw new Error('spawn blew up'); } })).ok, false);
  assert.deepEqual(b, ['job object: unavailable — spawn blew up']);
});

test('another OS: one line naming it, the helper never started', async () => {
  const lines: string[] = [];
  let spawned = 0;
  const r = await setupJobObject({ log: (l) => lines.push(l), platform: 'linux', spawn: async () => { spawned++; return { code: 0, stdout: 'ok 1', stderr: '' }; } });
  assert.deepEqual(r, { ok: false, reason: 'Job Objects are Windows-only (linux)' });
  assert.deepEqual(lines, ['job object: unavailable — Job Objects are Windows-only (linux)']);
  assert.equal(spawned, 0);
});

test('a helper that answers ok: one line, the handle remembered, the pid and no shell in what it was given', async () => {
  const lines: string[] = [];
  const calls: { exe: string; args: string[]; timeoutMs: number }[] = [];
  try {
    const r = await setupJobObject({ log: (l) => lines.push(l), platform: 'win32', helper: 'C:\\ps.exe',
      spawn: async (exe, args, timeoutMs) => { calls.push({ exe, args, timeoutMs }); return { code: 0, stdout: 'ok 1234\r\n', stderr: '' }; } });
    assert.deepEqual(r, { ok: true, handle: '1234' });
    assert.deepEqual(lines, ['job object: on — every process this runner starts ends with it']);
    assert.equal(jobHandle(), '1234');
    assert.equal(jobHolder(), process.pid, 'the runner that made the job holds it');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].exe, 'C:\\ps.exe');
    assert.equal(calls[0].timeoutMs, 20_000);
    const enc = calls[0].args[calls[0].args.indexOf('-EncodedCommand') + 1];
    assert.equal(Buffer.from(enc, 'base64').toString('utf16le'), helperScript(process.pid));
    assert.ok(calls[0].args.includes('-NoProfile') && calls[0].args.includes('-NonInteractive'));
  } finally { resetJob(); }
});

test('helperScript: only the pid goes in; anything but a positive integer is refused', () => {
  const s = helperScript(4321);
  assert.match(s, /\[HxJob\]::Create\(4321\)/);
  assert.match(s, /0x2000/, 'kill on job close');
  assert.match(s, /DuplicateHandle\(GetCurrentProcess\(\), job, proc, out dst, 0, false, SAME_ACCESS\)/, 'the runner\'s handle is not inheritable');
  for (const bad of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2]) assert.throws(() => helperScript(bad), /bad pid/);
  const args = helperArgs('x');
  assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  assert.equal(firstLine('#< CLIXML\n<Objs/>\n\n  boom  \nmore'), 'boom');
});

test('handover(): the job holder a self-update passes on, never left for the sessions', () => {
  Object.assign(process.env, { HX_SELFUPDATE_FROM: '11', HX_SELFUPDATE_READY: 'r', [JOB_ENV]: '77' });
  assert.deepEqual(handover(), { from: 11, ready: 'r', job: 77 });
  assert.equal(process.env[JOB_ENV], undefined);
  Object.assign(process.env, { HX_SELFUPDATE_FROM: '11', HX_SELFUPDATE_READY: 'r', [JOB_ENV]: 'x' });
  assert.deepEqual(handover(), { from: 11, ready: 'r' });
  Object.assign(process.env, { HX_SELFUPDATE_FROM: '11', HX_SELFUPDATE_READY: 'r' });
  assert.deepEqual(handover(), { from: 11, ready: 'r' });
  const lines: string[] = [];
  try {
    adoptJob(77, (l) => lines.push(l));
    assert.equal(jobHolder(), 77);
    assert.equal(jobHandle(), undefined, 'an adopted job is not held here: this runner does not stay after its own handover');
    assert.deepEqual(lines, ['job object: on — in the job of pid 77, which stays until this runner ends']);
  } finally { resetJob(); }
});

test('holdForSuccessor: held while the new runner lives; its recorded exit 0 ends the hold with 0', async () => {
  const sd = mkdtempSync(path.join(tmp, 'hold-'));
  const liveSet = new Set<number>([500]);
  const lines: string[] = [];
  const steps = [() => {}, () => { writeExit(sd, 0, 500); liveSet.delete(500); }];
  let i = 0;
  const code = await holdForSuccessor({ stateDir: sd, successor: 500, log: (l) => lines.push(l), alive: (p) => liveSet.has(p),
    sleep: async () => { const s = steps[i++]; if (!s) throw new Error('held past the script'); s(); } });
  assert.equal(code, 0);
  assert.equal(i, 2, 'it waited while pid 500 lived');
  assert.equal(lines[0], 'job object: holding the job open while pid 500 runs (this process exits when it ends)');
  assert.equal(lines.at(-1), 'job object: pid 500 ended (stopped) — the job closes');
});

test('holdForSuccessor: follows each handover; a runner that died leaving its run lock ends it with 1', async () => {
  const sd = mkdtempSync(path.join(tmp, 'hold-'));
  const liveSet = new Set<number>([500]);
  const lines: string[] = [];
  const steps = [
    () => { writeLive(sd, { pid: 600, startedAt: '', repo: 'me/app', workers: 1, sessions: [] } as any); liveSet.add(600); liveSet.delete(500); },
    () => {},
    () => { liveSet.delete(600); }, // 600 dies hard: live.json still names it
  ];
  let i = 0;
  const code = await holdForSuccessor({ stateDir: sd, successor: 500, log: (l) => lines.push(l), alive: (p) => liveSet.has(p),
    sleep: async () => { const s = steps[i++]; if (!s) throw new Error('held past the script'); s(); } });
  assert.equal(code, 1);
  assert.equal(i, 3, 'it held through the second runner');
  assert.equal(lines.at(-1), 'job object: pid 600 ended (crashed or exited non-zero) — the job closes');
});

test('holdForSuccessor: no record but a pause is 0, no record and no pause is 1, Ctrl+C pauses the runner held', async () => {
  const run = async (prep: (sd: string) => void) => {
    const sd = mkdtempSync(path.join(tmp, 'hold-'));
    prep(sd);
    const liveSet = new Set<number>([500]);
    return holdForSuccessor({ stateDir: sd, successor: 500, log: () => {}, alive: (p) => liveSet.has(p), sleep: async () => { liveSet.delete(500); } });
  };
  assert.equal(await run((sd) => setPause(sd, 'now')), 0);
  assert.equal(await run(() => {}), 1);
  assert.equal(await run((sd) => writeExit(sd, 3, 500)), 3);
  // Ctrl+C: a `now` pause for the runner held; once it stopped, the pause is gone again and the hold ends with 0
  const sd = mkdtempSync(path.join(tmp, 'hold-'));
  const ac = new AbortController();
  ac.abort();
  const lines: string[] = [];
  const liveSet = new Set<number>([500]);
  const seen: (string | null)[] = [];
  const code = await holdForSuccessor({ stateDir: sd, successor: 500, log: (l) => lines.push(l), signal: ac.signal, alive: (p) => liveSet.has(p),
    sleep: async () => { seen.push(readPause(sd)); if (seen.length === 2) liveSet.delete(500); } });
  assert.equal(code, 0);
  assert.deepEqual(seen, ['now', 'now'], 'paused once, while it lived');
  assert.equal(readPause(sd), null, 'the pause it wrote is removed');
  assert.ok(lines.includes('job object: asking pid 500 to checkpoint and stop (a pause --now, removed once it has)'));
  // a pause someone else wrote is theirs: kept
  const sd2 = mkdtempSync(path.join(tmp, 'hold-'));
  setPause(sd2, 'now');
  const live2 = new Set<number>([500]);
  await holdForSuccessor({ stateDir: sd2, successor: 500, log: () => {}, signal: ac.signal, alive: (p) => live2.has(p), sleep: async () => { live2.delete(500); } });
  assert.equal(readPause(sd2), 'now');
});

test("a self-update inside the job: the new runner outlives the old one's handover; killed hard, what it started goes with it", { timeout: 120_000 }, async (t) => {
  if (!WIN) { t.skip('Job Objects are Windows-only'); return; }
  const dir = mkdtempSync(path.join(tmp, 'su-'));
  const root = path.join(dir, 'hx'), stateDir = path.join(dir, '.hx');
  mkdirSync(path.join(root, 'bin'), { recursive: true }); mkdirSync(stateDir);
  const pids = path.join(dir, 'pids'), envFile = path.join(dir, 'env'), oldOut = path.join(dir, 'old.out');
  // the new runner: records the job holder it was given, ready at once, then a child with a grandchild
  writeFileSync(path.join(root, 'bin', 'hx.mjs'), `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(envFile)}, String(process.env.${JOB_ENV}));
writeFileSync(process.env.HX_SELFUPDATE_READY, String(process.pid));
spawn(process.execPath, ['-e', ${JSON.stringify(CHILD)}, ${JSON.stringify(pids)}], { stdio: 'ignore' });
setTimeout(() => {}, 60e3);
`);
  // the old runner: makes the job, restarts into the new runner, then holds the job until it ends
  writeFileSync(path.join(dir, 'old.mjs'), `import { appendFileSync } from 'node:fs';
const say = (l) => appendFileSync(${JSON.stringify(oldOut)}, l + '\\n');
const { setupJobObject, holdForSuccessor } = await import(${JSON.stringify(jobUrl)});
const { restart } = await import(${JSON.stringify(selfUpdateUrl)});
await setupJobObject({ log: say });
const r = await restart({ root: ${JSON.stringify(root)}, args: [], cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(stateDir)}, timeoutMs: 30_000 });
say('restart ' + JSON.stringify(r));
if (!r.ok) process.exit(5);
process.exit(await holdForSuccessor({ stateDir: ${JSON.stringify(stateDir)}, successor: r.pid, log: say, pollMs: 100 }));
`);
  const old = spawn(process.execPath, [path.join(dir, 'old.mjs')], { stdio: 'ignore' });
  const oldExit = new Promise<number | null>((res) => old.on('exit', (c) => res(c)));
  let child = 0, grand = 0, next = 0;
  try {
    [child, grand] = (await textIn(pids)).split(' ').map(Number);
    next = Number(/restart \{"ok":true,"pid":(\d+)\}/.exec(await (async () => { await until(() => /restart/.test(existsSync(oldOut) ? readFileSync(oldOut, 'utf8') : ''), 30_000); return readFileSync(oldOut, 'utf8'); })())?.[1]);
    assert.ok(next, readFileSync(oldOut, 'utf8'));
    assert.equal(readFileSync(envFile, 'utf8'), String(old.pid), 'the new runner is told who holds its job');
    await sleep(1000);
    assert.ok(pidAlive(old.pid!) && pidAlive(next) && pidAlive(child) && pidAlive(grand), 'the old runner holds the job; the new one and its processes run');
    process.kill(next); // the new runner dies hard
    assert.equal(await oldExit, 1, 'the holder ends with the code of a crash');
    assert.ok(await until(() => !pidAlive(child) && !pidAlive(grand), 5000), 'the new runner\'s child and grandchild end with the job');
  } finally { reap(old.pid!, next, child, grand); }
});
