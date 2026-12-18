// #483: impl and audit try the hostile inputs the issue does not mention (one shared list, prompts/hostile-inputs.md),
// and the auditor fails a crash, hang, traceback or wrong exit on a valid one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROMPTS, promptParts, renderPrompt } from '../src/prompts.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIST = readFileSync(path.join(PROMPTS, 'hostile-inputs.md'), 'utf8').trimEnd();
const flat = (s: string) => s.replace(/\r\n/g, '\n').replace(/\s+/g, ' ');
const rendered = (f: string) => renderPrompt(f, {});

test('the list: every group and input the issue names, and the platform defaults where the issue is silent', () => {
  const l = flat(LIST);
  for (const w of ['text or file input: LF, CRLF and lone-CR', 'a missing final newline', 'a UTF-8 BOM', 'invalid UTF-8', 'an empty file',
    'a file of only blank or comment lines', 'a very long line',
    'command line: an argument that starts with `-`', '`--`', 'an unknown option', 'an option missing its value', '`-` for stdin',
    'output: stdout closed early (`| head -0`, `| head -1`)', 'stdout not a terminal',
    'numbers and dates: zero, negative, very large, many decimals, an invalid date',
    'Only the groups that match what the change touches apply: a change with no file input skips the file group',
    'any of LF, CRLF and lone CR ends a line', 'a closed stdout ends the program quietly with exit 0'])
    assert.ok(l.includes(w), w);
});

test('rendered impl and audit prompts both hold the list, from the one file; no placeholder left', () => {
  assert.equal(promptParts().HOSTILE_INPUTS, LIST);
  for (const f of ['impl.md', 'audit.md']) {
    const p = rendered(f);
    assert.ok(p.includes(LIST), f);
    assert.doesNotMatch(p, /\{\{HOSTILE_INPUTS\}\}/, f);
    assert.equal(readFileSync(path.join(PROMPTS, f), 'utf8').split('{{HOSTILE_INPUTS}}').length, 2, `${f}: the placeholder once`);
  }
  // one source, not copies: no other prompt file spells the list out
  for (const f of readdirSync(PROMPTS, { recursive: true }).map(String).filter((f) => f.endsWith('.md') && f !== 'hostile-inputs.md'))
    assert.doesNotMatch(readFileSync(path.join(PROMPTS, f), 'utf8'), /lone-CR|head -0/, f);
  // a var of the same name wins (an eval or test can blank it)
  assert.doesNotMatch(renderPrompt('audit.md', { HOSTILE_INPUTS: '' }), /lone-CR/);
});

test('impl prompt: tries the groups that apply before shipping, fixes crashes, follows the platform, lists them in the PR body', () => {
  const p = flat(rendered('impl.md'));
  assert.match(p, /Before shipping, run the change against the hostile-input groups below that apply, by hand, and fix whatever crashes, hangs, prints a traceback or exits non-zero on a valid input/);
  assert.match(p, /Where the issue is silent, follow the platform's usual behaviour/);
  assert.match(p, /The PR body \(in the `--body-file`\) lists under `## Hostile inputs tried` each group tried with the command run and what it printed/);
  // at the end of step 3, before the ship call
  assert.ok(p.indexOf('Hostile inputs:') > p.indexOf('3. While working') && p.indexOf('Hostile inputs:') < p.indexOf('4. Ship in one call'));
});

test('audit prompt: step 4 runs the groups by hand; a crash / hang / traceback / wrong exit is a FAIL; robustness is not an extra', () => {
  const p = flat(rendered('audit.md'));
  assert.match(p, /Also run the hostile-input groups below that apply, by hand, even when the issue does not mention them/);
  assert.ok(p.indexOf('Hostile inputs:') > p.indexOf('4. Check every criterion') && p.indexOf('Hostile inputs:') < p.indexOf('5. Check the change fits'));
  assert.match(p, /Not for style, naming, or extras the issue did not ask for; robustness against the hostile inputs is not an extra/);
  assert.match(p, /A crash, a hang, a traceback or a wrong \(non-zero\) exit on a valid input is a defect even when the issue does not mention that input: VERDICT: FAIL/);
  assert.match(p, /A different but reasonable choice where the issue is silent \(for example, how an error message is worded\) is not a defect/);
});

test('audit prompt: a PASS lists the hostile-input groups tried, each with its command and output', () => {
  const p = flat(rendered('audit.md'));
  assert.match(p, /On a PASS, FINDINGS also lists each hostile-input group tried, with the command you ran and what it printed/);
  assert.match(p, /- hostile inputs: <group> — <command you ran> → <what it printed> \(PASS: one line per group tried\)/);
});

test('design.md: the audit section describes the hostile-input sweep; the audit eval renders the same prompt', () => {
  const d = readFileSync(path.join(root, 'docs', 'design.md'), 'utf8');
  const s = d.slice(d.indexOf('## Hostile inputs (#483)'));
  assert.ok(d.includes('## Hostile inputs (#483)'));
  assert.ok(d.indexOf('## Hostile inputs (#483)') > d.indexOf('## Audit depth (#233)'));
  assert.match(flat(s.slice(0, s.indexOf('\n## ', 5))), /prompts\/hostile-inputs\.md/);
  assert.match(readFileSync(path.join(root, 'bench', 'audit-eval.mjs'), 'utf8'), /renderPrompt\('audit\.md'/);
});
