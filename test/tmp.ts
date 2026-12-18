// Imported first by every test file that makes temp folders (test/isolate.ts imports it, so every end-to-end test
// file does): the suite leaves nothing in the temp directory (#484). At import it makes one private folder,
// <temp>/hx-tp-XXXXXX, and points TEMP, TMP and TMPDIR at it, so every os.tmpdir() / mkdtempSync of this test file
// (its own, the code under test's, and every child process's, which inherit the variables) lands inside it. The
// folder is removed when the process exits, a failed or timed-out test included. A process killed outright leaves it:
// scripts/test.mjs removes hx-* folders older than 24 hours before a run (scripts/tmpsweep.mjs).
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The temp directory before this file redirected it: where the shared compile cache lives. */
export const realTmpdir = os.tmpdir();

/** This process's private temp folder, removed at exit. */
export const privateTmp = mkdtempSync(path.join(realTmpdir, 'hx-tp-'));
for (const k of ['TEMP', 'TMP', 'TMPDIR']) process.env[k] = privateTmp;

/** Remove dir and everything in it; a folder still in use (EPERM / EBUSY on Windows) is left, with no error. */
export function removeTree(dir: string): boolean {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); return true; } catch { return false; }
}

process.on('exit', () => {
  // the folder's own cwd cannot be removed on Windows: a test that chdir'd into it is moved out first
  if (path.resolve(process.cwd()).toLowerCase().startsWith(path.resolve(privateTmp).toLowerCase())) {
    try { process.chdir(realTmpdir); } catch { /* left as it is */ }
  }
  removeTree(privateTmp);
});
