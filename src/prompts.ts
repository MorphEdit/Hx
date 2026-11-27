import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from './state.ts';

export const PROMPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts');

/** The shared parts a role prompt places with a placeholder, each one file read fresh for each session:
 *  {{HOSTILE_INPUTS}} is prompts/hostile-inputs.md, the hostile-input list impl and audit both try (#483). */
export function promptParts(dir = PROMPTS): Record<string, string> {
  return { HOSTILE_INPUTS: readFileSync(path.join(dir, 'hostile-inputs.md'), 'utf8').trimEnd() };
}

/** prompts/<file> rendered: the shared parts, then vars (a var of the same name wins). */
export function renderPrompt(file: string, vars: Record<string, string | number>, dir = PROMPTS): string {
  return render(readFileSync(path.join(dir, file), 'utf8'), { ...promptParts(dir), ...vars });
}
