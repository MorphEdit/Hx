// tmpsweep.mjs — the stale temp folders a killed test run left (#484). Every test file's temp folders live in one
// private hx-tp-* folder removed when its process exits (test/tmp.ts); a run killed outright (Ctrl+C, a crash, a power
// loss) leaves it, and older runs left hx-* folders of every kind. scripts/test.mjs calls sweepTemp on the temp
// directory before it starts node --test.
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

/** 24 hours: a folder newer than this may belong to a run still going (the gate beside a worker's ship). */
export const STALE_MS = 24 * 60 * 60 * 1000;
/** The compile cache the tests share is meant to stay. */
export const KEEP = new Set(['hx-test-compile-cache']);

/** Remove dir and everything in it; throws when a part of it is in use. */
const removeTree = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });

/** Remove the hx-* folders in dir last modified more than maxAge ms before now; newer ones, the compile cache and
 *  anything not a folder stay. A folder still in use (EPERM / EBUSY on Windows) or one that vanished meanwhile is
 *  skipped with no error. Returns the names removed. `rm` removes one folder (a test's stand-in). */
export function sweepTemp(dir, now = Date.now(), maxAge = STALE_MS, rm = removeTree) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const removed = [];
  for (const name of names) {
    if (!name.startsWith('hx-') || KEEP.has(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = statSync(p);
      if (!st.isDirectory() || now - st.mtimeMs <= maxAge) continue;
      rm(p);
      removed.push(name);
    } catch { /* in use, gone, or not ours to read: left as it is */ }
  }
  return removed;
}
