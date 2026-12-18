// Processes left by a dead runner (#494): the startup sweep of hx run with a fake process list and a fake kill,
// and the "N process(es) left by a dead runner" line of hx status and the dashboard state.
import { E2E } from './isolate.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Proc } from '../src/exec.ts';
import { countOrphans, namesInside, orphanCache, orphanLines, orphansLine, orphansOf, procName, runnerAlive, sweepOrphans } from '../src/orphans.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hx-orph-'));
process.env.HX_GH_BIN = path.join(here, 'fakes', 'gh.mjs');
process.env.HX_FAKE_STATE = path.join(tmp, 'board.json');
writeFileSync(process.env.HX_FAKE_STATE, JSON.stringify({ login: 'me', comments: [], prs: [], issues: [] }));
const { status } = await import('../src/cli.ts');
const { dashboardState } = await import('../src/dashboard.ts');
const { DEFAULTS } = await import('../src/config.ts');

const SELF = 100, PARENT = 50, RUNNER = 4242;
const wt = path.join(tmp, 'hx-wt');
const root = path.join(wt, 'Hx'), other = path.join(wt, 'Other');
for (const d of [path.join(root, 'i7'), path.join(other, 'i12')]) mkdirSync(d, { recursive: true });
const long = `node --test ${path.join(root, 'i8', 'test', 'a.test.ts')} ${'x'.repeat(200)}`;
const procs: Proc[] = [
  { pid: PARENT, ppid: 1, cmd: `node hx.mjs run --watch ${path.join(root, 'i3')}` }, // an ancestor of this process: spared
  { pid: SELF, ppid: PARENT, cmd: `node ${path.join(root, 'i4', 'x.mjs')}` }, // this process: spared
  { pid: 201, ppid: 1, cmd: `"C:\\Program Files\\claude\\claude.exe" -p --cwd "${path.join(root, 'i7')}"` },
  { pid: 202, ppid: 201, cmd: long },
  { pid: 301, ppid: 1, cmd: `node ${path.join(other, 'i12', 'x.mjs')}` }, // another repo's worktree root
  { pid: 302, ppid: 1, cmd: 'node D:\\hx-wt\\Other\\i12\\x.mjs' },
  { pid: 303, ppid: 1, cmd: `node ${path.join(wt, 'Hx2', 'i7', 'x.mjs')}` }, // a sibling root that starts like this one
  { pid: 304, ppid: 1, cmd: `node ${path.join(tmp, 'elsewhere', 'x.mjs')}` }, // outside the worktree root
  { pid: 305, ppid: 1, cmd: `git -C ${root} worktree prune` }, // the root itself, not a path inside it
  { pid: 306, ppid: 1, cmd: '' },
];

let n = 0;
function repo(live?: object): string {
  const sd = path.join(tmp, `state-${++n}`);
  mkdirSync(sd);
  if (live) writeFileSync(path.join(sd, 'live.json'), JSON.stringify(live));
  return sd;
}
function fakes(alive = false) {
  const killed: number[] = [], lines: string[] = [];
  let listed = 0;
  return { killed, lines, get listed() { return listed; },
    deps: { self: SELF, alive: () => alive, list: async () => { listed++; return procs; },
      kill: async (pid: number) => { killed.push(pid); }, log: (l: string) => lines.push(l) } };
}

test('startup sweep: a dead runner — only the processes inside this repo\'s worktree root are killed and logged', E2E, async () => {
  const f = fakes(false);
  const found = await sweepOrphans({ root, stateDir: repo({ pid: RUNNER, sessions: [] }), ...f.deps });
  assert.deepEqual(found.map((p) => p.pid), [201, 202]);
  assert.deepEqual(f.killed, [201, 202], 'not this process, its ancestor, another repo, a sibling root, the root itself or outside');
  assert.equal(f.lines.length, 3);
  assert.equal(f.lines[0], 'startup sweep: killed 2 process(es) left by a dead runner');
  assert.equal(f.lines[1], `  pid 201 claude.exe — ${procs[2].cmd.slice(0, 80)}`);
  assert.equal(f.lines[2], `  pid 202 node — ${long.slice(0, 80)}`);
  assert.ok(f.lines[2].endsWith(long.slice(0, 80)) && !f.lines[2].includes(long.slice(0, 81)), 'the first 80 characters only');
});

test('startup sweep: a live runner in live.json — nothing is listed or killed', E2E, async () => {
  const f = fakes(true);
  assert.deepEqual(await sweepOrphans({ root, stateDir: repo({ pid: RUNNER, sessions: [] }), ...f.deps }), []);
  assert.deepEqual(f.killed, []);
  assert.deepEqual(f.lines, []);
  assert.equal(f.listed, 0);
});

test('startup sweep: no live.json, or one naming this process, is no runner alive', E2E, async () => {
  for (const sd of [repo(), repo({ pid: SELF, sessions: [] }), repo({ nopid: true })]) {
    const f = fakes(true); // `alive` true for any pid: live.json's own pid (or its absence) decides
    await sweepOrphans({ root, stateDir: sd, ...f.deps });
    assert.deepEqual(f.killed, [201, 202]);
  }
});

test('startup sweep: a failed listing, a failed kill or a missing root never throws', E2E, async () => {
  const lines: string[] = [];
  assert.deepEqual(await sweepOrphans({ root, stateDir: repo(), self: SELF, list: async () => { throw new Error('wmi busy'); },
    kill: async () => { throw new Error('x'); }, log: (l) => lines.push(l) }), []);
  assert.deepEqual(lines, []);
  const f = fakes(false);
  const found = await sweepOrphans({ root, stateDir: repo(), ...f.deps, kill: async () => { throw new Error('access denied'); } });
  assert.equal(found.length, 2);
  const g = fakes(false);
  assert.deepEqual(await sweepOrphans({ root: path.join(tmp, 'no-such-root'), stateDir: repo(), ...g.deps }), []);
  assert.equal(g.listed, 0);
});

test('orphansOf: none while a runner is up; the match is strictly inside the root, never self or an ancestor', E2E, () => {
  assert.deepEqual(orphansOf(procs, root, true, SELF), []);
  assert.deepEqual(orphansOf(procs, root, false, SELF).map((p) => p.pid), [201, 202]);
  assert.deepEqual(orphansOf(procs, root, false, 999).map((p) => p.pid), [50, 100, 201, 202], 'another self spares other pids');
  assert.equal(namesInside(`x ${root}${path.sep}`, root), false, 'a trailing separator alone names the root');
  assert.equal(namesInside(`x ${root.replace(/\\/g, '/')}/i1/a`, root), true, 'the / form');
  assert.equal(namesInside(`x "${path.join(root, 'i1')}"`, root), true);
});

test('runnerAlive: live.json\'s pid, alive and not this process', E2E, () => {
  assert.equal(runnerAlive(repo({ pid: RUNNER }), SELF, () => true), true);
  assert.equal(runnerAlive(repo({ pid: RUNNER }), SELF, () => false), false);
  assert.equal(runnerAlive(repo({ pid: SELF }), SELF, () => true), false);
  assert.equal(runnerAlive(repo(), SELF, () => true), false);
  const bad = repo(); writeFileSync(path.join(bad, 'live.json'), '{not json');
  assert.equal(runnerAlive(bad, SELF, () => true), false);
});

test('procName and orphanLines: the executable\'s name, a command line on one line', E2E, () => {
  assert.equal(procName('"C:\\Program Files\\nodejs\\node.exe" a.mjs'), 'node.exe');
  assert.equal(procName('/usr/bin/git status'), 'git');
  assert.equal(procName('  node.exe'), 'node.exe');
  assert.equal(procName(''), '?');
  assert.deepEqual(orphanLines([]), []);
  assert.deepEqual(orphanLines([{ pid: 7, ppid: 1, cmd: 'a\r\nb' }]), ['startup sweep: killed 1 process(es) left by a dead runner', '  pid 7 a — a b']);
  assert.equal(orphansLine(0), null);
  assert.equal(orphansLine(3), '3 process(es) left by a dead runner');
});

test('countOrphans and orphanCache: 0 with a runner up (not listed), 0 for a failed listing, else the count', E2E, async () => {
  let listed = 0;
  const list = async () => { listed++; return procs; };
  assert.equal(await countOrphans({ root, stateDir: repo({ pid: RUNNER }), self: SELF, alive: () => true, list }), 0);
  assert.equal(listed, 0);
  assert.equal(await countOrphans({ root, stateDir: repo(), self: SELF, list }), 2);
  assert.equal(await countOrphans({ root, stateDir: repo(), list: async () => { throw new Error('x'); } }), 0);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const cached = orphanCache({ root, stateDir: repo(), list: async () => { await gate; return procs; } });
  assert.equal(cached(), 0, 'before the first count');
  release();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(cached(), 4, 'this test process is none of the four: 50, 100, 201, 202');
});

function project(live?: object) {
  const r = path.join(tmp, `app-${++n}`), stateDir = path.join(r, '.hx');
  mkdirSync(stateDir, { recursive: true });
  if (live) writeFileSync(path.join(stateDir, 'live.json'), JSON.stringify(live));
  return { root: r, stateDir, config: { ...DEFAULTS, repo: 'me/app', defaultBranch: 'main', worktreeRoot: root } as any };
}
async function statusOut(p: ReturnType<typeof project>): Promise<string> {
  const out: string[] = [], log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  try { assert.equal(await status(p, { github: false, procs: async () => procs }), 0); } finally { console.log = log; }
  return out.join('\n');
}

test('hx status: "N process(es) left by a dead runner" with no runner alive, not with one alive', E2E, async () => {
  const dead = await statusOut(project({ pid: 2 ** 22 + 1, startedAt: new Date().toISOString(), workers: 1, sessions: [] }));
  assert.match(dead, /^runner {3}4 process\(es\) left by a dead runner — hx run kills them at start$/m, dead); // self is this test process: 50 and 100 count
  assert.match(await statusOut(project()), /^runner {3}4 process\(es\) left by a dead runner/m, 'no live.json: no runner');
  const up = await statusOut(project({ pid: process.ppid, startedAt: new Date().toISOString(), workers: 1, sessions: [] }));
  assert.match(up, /runner {3}running · pid/);
  assert.doesNotMatch(up, /left by a dead runner/);
  const none = project();
  const out: string[] = [], log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  try { await status(none, { github: false, procs: async () => { throw new Error('wmi busy'); } }); } finally { console.log = log; }
  assert.doesNotMatch(out.join('\n'), /left by a dead runner/, 'a failed listing shows nothing');
});

test('dashboard state: the count from the server\'s cache with no runner up, 0 while one is', E2E, () => {
  const s = dashboardState(project() as any, () => ({}), Date.now(), () => 3) as any;
  assert.equal(s.orphans, 3);
  assert.equal((dashboardState(project() as any, () => ({})) as any).orphans, 0, 'no cache: 0');
  let asked = 0;
  const up = dashboardState(project({ pid: process.ppid, startedAt: new Date().toISOString(), workers: 1, sessions: [] }) as any, () => ({}), Date.now(),
    () => { asked++; return 3; }) as any;
  assert.equal(up.orphans, 0);
  assert.equal(asked, 0, 'not counted while a runner is up');
});
