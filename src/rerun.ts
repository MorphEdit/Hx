// The alone-rerun of failed test files (#500, PRD #486): a red run's failed files are run again one at a time,
// alone (HX_TEST_CONCURRENCY=1), before the failure counts. A file green alone failed only under the machine's
// load; a file red alone is a real failure. More than MAX_RERUN failed files: red with no rerun (a real break is
// likely). Pure helpers, and the runner that spawns each alone-run.
import { statSync } from 'node:fs';
import path from 'node:path';
import { runShell } from './exec.ts';
import { failingTests } from './held.ts';

/** At most this many failed files are run again; more means red with no rerun. */
export const MAX_RERUN = 5;

/** `name` as a file path under `cwd` (relative, `/` separators), or '' when it is not an existing file there. */
function fileUnder(name: string, cwd: string): string {
  let p = name.trim().replace(/^['"]|['"]$/g, '');
  if (!p || p.includes('\0')) return '';
  if (p.startsWith('file://')) { try { p = decodeURIComponent(new URL(p).pathname.replace(/^\/([A-Za-z]:)/, '$1')); } catch { return ''; } }
  const abs = path.resolve(cwd, p);
  const rel = path.relative(path.resolve(cwd), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  try { if (!statSync(abs).isFile()) return ''; } catch { return ''; }
  return rel.split(path.sep).join('/');
}

/** `path:line:col` → `path` (a Windows drive letter's colon kept). */
const stripLoc = (s: string) => s.replace(/:\d+(?::\d+)?$/, '');

/**
 * The test files that failed in a node --test run's `output`, as paths relative to `cwd` (`/` separators), in
 * order of first mention, without duplicates. Read from the spec reporter (`✖ <path> (…ms)` for a file that
 * failed as a whole, e.g. one that threw or timed out, and `test at <path>:L:C` above each entry of its
 * `failing tests:` summary) and from TAP (`not ok N - <path>`, and the `location:` of a `not ok` entry). A name
 * counts only when it is an existing file under `cwd`.
 */
export function failedFiles(output: string, cwd: string): string[] {
  const out = new Set<string>();
  const add = (name: string) => { const f = fileUnder(name, cwd); if (f) out.add(f); };
  const text = output.replace(/\r\n?/g, '\n'); // any of LF, CRLF and lone CR ends a line
  const known = new Set(failingTests(text));
  let inNotOk = false; // inside a TAP `not ok` entry: its `location:` names the file
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    let m: RegExpExecArray | null;
    if ((m = /^[✖✕×]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/.exec(l)) && known.has(m[1])) add(m[1]);
    else if ((m = /^not ok \d+ - (.+?)(?:\s+#.*)?$/i.exec(l))) { inNotOk = !/#\s*(TODO|SKIP)\b/i.test(l); if (inNotOk && known.has(m[1])) add(m[1]); continue; }
    else if ((m = /^test at (.+)$/.exec(l))) add(stripLoc(m[1]));
    else if (inNotOk && (m = /^location:\s*'(.+)'$/.exec(l))) add(stripLoc(m[1].replace(/\\\\/g, '\\').replace(/\\'/g, "'")));
    if (/^(ok \d+|# Subtest:|1\.\.\d+)/.test(l)) inNotOk = false;
  }
  return [...out];
}

/** The command that runs only `file`: `npm test` / `npm run test` with no `--` yet gets ` -- "<file>"`, any other ` "<file>"`. */
export function aloneCommand(command: string, file: string): string {
  const c = command.trimEnd();
  const npm = /^npm(?:\.cmd)?\s+(?:test|t|run\s+test)(?:\s|$)/.test(c.trimStart()) && !/(?:^|\s)--(?:\s|$)/.test(c);
  return `${c}${npm ? ' --' : ''} "${file}"`;
}

/** The files to run again alone, or null (no rerun) for none or more than MAX_RERUN. */
export function planRerun(files: string[]): string[] | null {
  return files.length > 0 && files.length <= MAX_RERUN ? [...files] : null;
}

export interface RerunResult { green: string[]; red: { file: string; output: string }[]; aborted?: boolean }

/**
 * Runs each of `files` alone, one at a time: `aloneCommand(command, file)` with the same environment plus
 * HX_TEST_CONCURRENCY=1. A run that exits 0 is green; a fail or a timeout (`timeoutMs` per file, the tree killed)
 * is red with its output. An abort through `signal` kills the running file's tree and stops: `aborted: true`.
 * Spawned through runShell (src/exec.ts): a shell without a window, the whole tree killed on timeout or abort.
 */
export async function rerunAlone(files: string[], command: string,
  o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): Promise<RerunResult> {
  const res: RerunResult = { green: [], red: [] };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env ?? process.env)) if (v !== undefined) env[k] = v;
  env.HX_TEST_CONCURRENCY = '1';
  for (const file of files) {
    if (o.signal?.aborted) { res.aborted = true; break; }
    const r = await runShell(aloneCommand(command, file), { cwd: o.cwd, env, timeoutMs: o.timeoutMs, signal: o.signal });
    if (r.aborted) { res.aborted = true; break; }
    if (r.code === 0 && !r.timedOut) res.green.push(file);
    else res.red.push({ file, output: r.timedOut ? `${r.output.trim()}\n(timed out after ${+(o.timeoutMs / 60_000).toFixed(2)} min, process tree killed)` : r.output });
  }
  return res;
}
