// .hx/flaky.json (#502, PRD #486): the test files that failed only under the machine's load — red in the gate's
// full run, green when run again alone (src/rerun.ts). One entry per such failure, with the gated sha and the time.
// scripts/ship.mjs appends its own such files when HX_FLAKY_FILE names the file (#503). A file with UNDER_LOAD_COUNT
// entries within UNDER_LOAD_WINDOW_MS gets one "test <file> fails under load" issue, filed by the gate and recorded
// in `filed`, so a later failure files no second one (#503).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface FlakyEntry { file: string; sha: string; at: string }
export interface FiledEntry { file: string; issue: number; at: string }
export interface FlakyState { underLoad: FlakyEntry[]; filed?: FiledEntry[] }

export const FLAKY_FILE = 'flaky.json';
/** Failures within the window that make a file due for a "fails under load" issue (#503). */
export const UNDER_LOAD_COUNT = 3;
export const UNDER_LOAD_WINDOW_MS = 7 * 24 * 3_600_000;
const flakyPath = (stateDir: string) => path.join(stateDir, FLAKY_FILE);

const isEntry = (e: any): e is FlakyEntry => !!e && typeof e.file === 'string' && !!e.file && typeof e.sha === 'string' && typeof e.at === 'string';
const isFiled = (e: any): e is FiledEntry => !!e && typeof e.file === 'string' && !!e.file && Number.isInteger(e.issue) && e.issue > 0 && typeof e.at === 'string';

/** The entries of the file at `file`; a missing or unreadable file, or one that is not this shape, reads as empty. Bad entries are skipped. */
export function readFlakyFile(file: string): FlakyState {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const underLoad = Array.isArray(j?.underLoad) ? j.underLoad.filter(isEntry).map((e: FlakyEntry) => ({ file: e.file, sha: e.sha, at: e.at })) : [];
    const filed = Array.isArray(j?.filed) ? j.filed.filter(isFiled).map((e: FiledEntry) => ({ file: e.file, issue: e.issue, at: e.at })) : [];
    return { underLoad, ...(filed.length ? { filed } : {}) };
  } catch { return { underLoad: [] }; }
}

export function writeFlakyFile(file: string, s: FlakyState): void {
  writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

/** Appends one `{ file, sha, at }` entry per file (none for an empty list) to the file at `file` and returns the new state. */
export function appendUnderLoad(file: string, files: string[], sha: string, at: string): FlakyState {
  const s = readFlakyFile(file);
  if (!files.length) return s;
  for (const f of files) s.underLoad.push({ file: f, sha, at });
  writeFlakyFile(file, s);
  return s;
}

export const readFlaky = (stateDir: string): FlakyState => readFlakyFile(flakyPath(stateDir));
export const writeFlaky = (stateDir: string, s: FlakyState): void => writeFlakyFile(flakyPath(stateDir), s);
/** Appends one `{ file, sha, at }` entry per file to `<stateDir>/flaky.json` and returns the new state. */
export const recordUnderLoad = (stateDir: string, files: string[], sha: string, at: string): FlakyState =>
  appendUnderLoad(flakyPath(stateDir), files, sha, at);

export interface DueFile { file: string; entries: FlakyEntry[] }

/** The files due for a "fails under load" issue at `now` (pure): UNDER_LOAD_COUNT or more entries with `at` within
 *  UNDER_LOAD_WINDOW_MS before `now` (an unparsable or future `at` does not count), and no issue filed for the file yet.
 *  Each with its entries in that window, in the order recorded; the files in the order of their first such entry. */
export function dueUnderLoad(s: FlakyState, now: number): DueFile[] {
  if (!Number.isFinite(now)) return [];
  const filed = new Set((s.filed ?? []).map((f) => f.file));
  const by = new Map<string, FlakyEntry[]>();
  for (const e of s.underLoad) {
    if (filed.has(e.file)) continue;
    const t = Date.parse(e.at);
    if (!Number.isFinite(t) || t > now || now - t > UNDER_LOAD_WINDOW_MS) continue;
    by.set(e.file, [...(by.get(e.file) ?? []), e]);
  }
  return [...by].filter(([, es]) => es.length >= UNDER_LOAD_COUNT).map(([file, entries]) => ({ file, entries }));
}

/** Records in `<stateDir>/flaky.json` that issue #`issue` was filed for `file`. */
export function recordFiled(stateDir: string, file: string, issue: number, at: string): FlakyState {
  const s = readFlaky(stateDir);
  s.filed = [...(s.filed ?? []), { file, issue, at }];
  writeFlaky(stateDir, s);
  return s;
}

export const underLoadIssueTitle = (file: string) => `test ${file} fails under load`;

const BODY_ROWS = 30;

/** The "fails under load" issue's body: the failures (date and sha; the newest BODY_ROWS), what they mean, and no blockers. */
export function underLoadIssueBody(d: DueFile): string {
  const shown = d.entries.slice(-BODY_ROWS); // a backlog of failed filings must not outgrow an issue body
  const more = d.entries.length - shown.length;
  const rows = shown.map((e) => `- ${e.at} at \`${e.sha.slice(0, 12) || '(unknown)'}\``).join('\n') + (more ? `\n- … and ${more} earlier` : '');
  return `\`${d.file}\` failed ${d.entries.length} times within ${UNDER_LOAD_WINDOW_MS / 86_400_000} days in the parallel suite under the machine's load, `
    + `and passed each time when run again alone (recorded in \`.hx/flaky.json\`):\n\n${rows}\n\n`
    + `The file passes alone but fails in the parallel suite under load: it is slow or racy when the machine is busy. `
    + `Make it robust under load (no tight timing bounds, no shared state between files) without weakening what it checks.\n\n`
    + `This is not a red default branch: it blocks no other work.\n\n## Blocked by\nNone\n`;
}

/** The env entry hx sets for sessions and its ship --resume (#503): HX_FLAKY_FILE = `<stateDir>/flaky.json`, absolute. */
export function flakyEnv(stateDir: string): { HX_FLAKY_FILE: string } {
  return { HX_FLAKY_FILE: path.resolve(stateDir, FLAKY_FILE) };
}
