// test/isolate.ts: what a live `hx run` or the user's git setup leaves in the environment never reaches the tests.
import './tmp.ts'; // first: this file's temp folders are removed when it exits (#484)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('isolate: HX_* / FAKE_* / GIT_DIR from the caller are dropped, HX_HOME is a fresh temp dir, children share the console, the fake gh runs in-process, the engine-only re-read waits 50 ms, schtasks is the fake, git gets only the speed settings (no gc, maintenance, fsync)', () => {
  const code = `await import(${JSON.stringify(pathToFileURL(path.join(here, 'isolate.ts')).href)});
    const homeEntries = (await import('node:fs')).readdirSync(process.env.HX_HOME).length; // the folder is gone once the child exits (#484)
    console.log(JSON.stringify({ homeEntries, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(HX_|FAKE_|GIT_|NODE_COMPILE_CACHE)/.test(k))) }));`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { encoding: 'utf8',
    env: { ...process.env, HX_GH_BIN: 'real-gh', HX_SHIP_TEST_TIMEOUT_MS: '1', FAKE_CLAUDE_DELAY_MS: '99999', HX_HOME: 'C:/real-home', GIT_DIR: 'C:/elsewhere/.git' } });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(env).filter((k) => /^(HX_|FAKE_)/.test(k)), ['FAKE_SCHTASKS_LOG', 'HX_AUTO_WORKERS', 'HX_ENGINE_RETRY_MS', 'HX_GH_INPROC', 'HX_HOME', 'HX_JOB_OBJECT', 'HX_SCHTASKS_BIN', 'HX_SHARE_CONSOLE']);
  assert.equal(env.HX_SCHTASKS_BIN, path.join(here, 'fakes', 'schtasks.mjs'), 'no test reaches the real Task Scheduler');
  assert.ok(env.FAKE_SCHTASKS_LOG.startsWith(os.tmpdir()), env.FAKE_SCHTASKS_LOG);
  assert.equal(env.HX_GH_INPROC, path.join(here, 'fakes', 'gh.mjs'), 'the fake gh answers in-process');
  assert.equal(env.HX_SHARE_CONSOLE, '1');
  assert.equal(env.HX_AUTO_WORKERS, '0', 'autoWorkers off: the real load never changes the claims of a test');
  assert.equal(env.HX_JOB_OBJECT, '0', 'no Windows Job Object in the hx runs of a test: its own tests inject the setup (#493)');
  assert.equal(env.HX_ENGINE_RETRY_MS, '50', 'a PRD run ends without the 2 s board re-read (#354)');
  assert.ok(env.NODE_COMPILE_CACHE);
  assert.ok(env.HX_HOME.startsWith(os.tmpdir()) && env.homeEntries === 0, env.HX_HOME);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(env.GIT_CONFIG_GLOBAL);
});

test('isolate: git config the caller passes in the environment (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT) is dropped: safe.bareRepository=explicit from a Claude Code session never stops a test reading its bare origin (#417)', () => {
  const bare = path.join(mkdtempSync(path.join(os.tmpdir(), 'hx-iso-')), 'origin.git');
  const code = `await import(${JSON.stringify(pathToFileURL(path.join(here, 'isolate.ts')).href)});
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', ${JSON.stringify(bare)}], { stdio: 'pipe' });
    const head = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: ${JSON.stringify(bare)}, encoding: 'utf8', stdio: 'pipe' }).trim();
    console.log(JSON.stringify({ head, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^GIT_CONFIG_(PARAMETERS|COUNT|KEY_|VALUE_)/.test(k))) }));`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit' 'core.fsmonitor='",
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
  assert.equal(out.head, 'refs/heads/main', 'git runs with a bare repo as its cwd');
  assert.deepEqual(out.env, {});
});

test('every end-to-end test file (fake gh / claude, ship.mjs, runPool) imports isolate.ts first and gives each test() E2E', () => {
  const e2e = readdirSync(here).filter((f) => f.endsWith('.test.ts') && f !== 'isolate.test.ts')
    .map((f) => ({ f, src: readFileSync(path.join(here, f), 'utf8') }))
    .filter(({ src }) => /fakes|ship\.mjs|runPool/.test(src));
  assert.ok(e2e.some(({ f }) => f === 'cleanup.test.ts'), e2e.map(({ f }) => f).join());
  for (const { f, src } of e2e) {
    const firstImport = src.split(/\r?\n/).find((l) => /^import /.test(l));
    assert.match(firstImport ?? '', /from '\.\/isolate\.ts'/, `${f}: isolate.ts is not the first import`);
    const tests = src.split(/\r?\n/).filter((l) => /^test\(/.test(l));
    assert.ok(tests.length > 0, f);
    for (const t of tests) assert.match(t, /, E2E, /, `${f}: no E2E timeout: ${t}`);
  }
});

test('every runPool in a test runs through pooled(), so it stops when its test ends', () => {
  const calls = readdirSync(here).filter((f) => f.endsWith('.test.ts'))
    .flatMap((f) => readFileSync(path.join(here, f), 'utf8').split(/\r?\n/).filter((l) => /\brunPool\(/.test(l)).map((l) => ({ f, l })));
  assert.ok(calls.length >= 15, `${calls.length}`);
  for (const { f, l } of calls) assert.match(l, /pooled\(\(signal\) => runPool\(/, `${f}: ${l.trim()}`);
});

test('pooled: a test that times out stops its pool before the next test starts; a passing test is left alone', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hx-iso-'));
  const isolate = JSON.stringify(pathToFileURL(path.join(here, 'isolate.ts')).href);
  // a "pool" that runs until its signal aborts, then takes 300 ms to wind down (a checkpoint turn)
  writeFileSync(path.join(dir, 'cascade.test.ts'), `import { E2E, pooled } from ${isolate};
import { test } from 'node:test';
let state = 'idle';
const pool = (signal: AbortSignal) => new Promise<void>((r) => {
  state = 'running';
  signal.addEventListener('abort', () => setTimeout(() => { state = 'stopped'; r(); }, 300), { once: true });
});
test('slow', { timeout: 200 }, async () => { await pooled(pool); });
test('next', E2E, () => { console.log('NEXT SAW ' + state); });
test('own signal', E2E, async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await pooled(pool, ac.signal);
  console.log('OWN ' + state);
});
test('passes', E2E, async () => {
  let seen = '';
  await pooled(async (signal) => { await new Promise((r) => setTimeout(r, 50)); seen = String(signal.aborted); });
  console.log('PASSING ABORTED ' + seen);
});
`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a node --test of its own, not a child of this one
  const r = spawnSync(process.execPath, ['--test', '--disable-warning=ExperimentalWarning', path.join(dir, 'cascade.test.ts')], { encoding: 'utf8', env });
  const out = r.stdout + r.stderr;
  assert.match(out, /✖ slow/, out);
  assert.match(out, /NEXT SAW stopped/, out);
  assert.match(out, /OWN stopped/, out);
  assert.match(out, /PASSING ABORTED false/, out);
  assert.match(out, /ℹ pass 3/, out);
});

test('deadPid is a pid no process can have, not an exited one Windows may already have handed out again', () => {
  const code = `const { deadPid } = await import(${JSON.stringify(pathToFileURL(path.join(here, 'isolate.ts')).href)});
    const p = deadPid(); let alive = true; try { process.kill(p, 0); } catch (e) { alive = e.code === 'EPERM'; }
    console.log(JSON.stringify({ p, alive }));`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { encoding: 'utf8' });
  const { p, alive } = JSON.parse(r.stdout.trim().split('\n').pop()!);
  assert.equal(alive, false);
  assert.ok(p > 2 ** 22, `pid ${p} is in the range the OS hands out`);
  assert.equal(p % 4, 0, 'Windows ignores the low two bits of a pid');
});
