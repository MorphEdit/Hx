// .hx/flaky.json (#502, PRD #486): the test files that failed only under the machine's load — red in the gate's
// full run, green when run again alone (src/rerun.ts). One entry per such failure, with the gated sha and the time.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface FlakyEntry { file: string; sha: string; at: string }
export interface FlakyState { underLoad: FlakyEntry[] }

export const FLAKY_FILE = 'flaky.json';
const flakyPath = (stateDir: string) => path.join(stateDir, FLAKY_FILE);

const isEntry = (e: any): e is FlakyEntry => !!e && typeof e.file === 'string' && !!e.file && typeof e.sha === 'string' && typeof e.at === 'string';

/** The file's entries; a missing or unreadable file, or one that is not this shape, reads as empty. Bad entries are skipped. */
export function readFlaky(stateDir: string): FlakyState {
  try {
    const j = JSON.parse(readFileSync(flakyPath(stateDir), 'utf8').replace(/^﻿/, ''));
    return { underLoad: Array.isArray(j?.underLoad) ? j.underLoad.filter(isEntry).map((e: FlakyEntry) => ({ file: e.file, sha: e.sha, at: e.at })) : [] };
  } catch { return { underLoad: [] }; }
}

export function writeFlaky(stateDir: string, s: FlakyState): void {
  writeFileSync(flakyPath(stateDir), JSON.stringify(s, null, 2) + '\n');
}

/** Appends one `{ file, sha, at }` entry per file (none for an empty list) and returns the new state. */
export function recordUnderLoad(stateDir: string, files: string[], sha: string, at: string): FlakyState {
  const s = readFlaky(stateDir);
  if (!files.length) return s;
  for (const file of files) s.underLoad.push({ file, sha, at });
  writeFlaky(stateDir, s);
  return s;
}
