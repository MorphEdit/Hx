# Hx — notes for Claude sessions working on this repo

Hx is a Windows-native rewrite of the ideas in [VocanicZ/Harness](https://github.com/VocanicZ/Harness):
a pool of headless Claude Code workers (`claude -p --output-format stream-json`) driving a GitHub-issues
board. Read `README.md` (what it does), `docs/guide.md` (every command and setting) and `docs/design.md` (why it is built this way, the
roadmap and the agreed order of the next features) before changing anything.

## Where things are
- `src/` — TypeScript run directly by Node ≥ 23.6 (type stripping): no build, no dependencies.
  Erasable syntax only (no enums, no parameter properties); imports end in `.ts`.
  `state.ts` pure board logic · `pool.ts` runner + sessions · `agent.ts` agent process + Ralph loop ·
  `agents/` the agent-CLI seam (`AgentCli`, registry by `config.agentCli`; `claude.ts` argv + stream-json) ·
  `runstate.ts` live.json / pause / exit.json: the exit recorder of `hx run --watch` (crash, signal, normal end), a runner that died without a record · `github.ts` gh wrapper (rate-limited calls waited out during `hx run`) · `ghlimit.ts` the GitHub API budget: `rate_limit` parsing, the `github` line, limit kinds and waits (pure; the scripts import it too) · `worktree.ts` · `setup.ts` copy + setup command for each new worktree · `release.ts` `hx release` / autoRelease: version, notes, the gated tag and GitHub release · `config.ts` · `cli.ts`
  · `dashboard.ts` `hx dashboard` server (localhost, GET only) · `dashboard.html` its page (text only, no `innerHTML`) · `dashboard-fleet.html` the `hx dashboard --fleet` overview · `controlroom.ts` the control-room data (PRD #367): run.log lines parsed, claim lines, an issue's current claim, a live impl session's stage, today's `events`, the `timeline`, the `issues` (status, group, facts) (pure) · `health.ts` the health pass: pure checks over one snapshot, their repairs, `.hx/health.json` · `selfreview.ts` the self-review session's state file (`.hx/selfreview.json`), when it is due, its findings parsed ·
  `issuetext.ts` an issue as text: the formatter `scripts/issue.mjs` prints with (trusted comments only), the inlined block between token marker lines, its cap, step 1 of `impl.md` for what was inlined (pure but the token) ·
  `question.ts` needs-human: the `<!-- hx-question -->` question on an issue and the trusted owner's answer (pure) ·
  `rerun.ts` the alone-rerun of failed test files (#500): the failed files in a node --test output, the alone command, the plan (at most `MAX_RERUN` = 5), `rerunAlone` (one file at a time, `HX_TEST_CONCURRENCY=1`); ship.mjs uses it before exit 4, `runGate` before a red gate counts (#502) ·
  `flaky.ts` `.hx/flaky.json`: the files that failed only under load (`recordUnderLoad`: `{ file, sha, at }`, a missing or unreadable file reads as empty) ·
  `held.ts` a held merge: the failing-test names in a test output, held or not against a red gate, `.hx/held.json` ·
  `bar.ts` the quality bar's pure round helpers: `.hx/bar/<prd>/` paths, the A/B `.mapping`, the judge reply, the `<!-- hx-bar round=N -->` markers, the gap issue body ·
  `size.ts` the size session's pure helpers: its reply parsed (`SIZE: fits` / `split` / `narrow`, `=== CHILD k:` and `=== SCOPE` blocks), the `<!-- hx-size … -->` markers, the split trailers (`withTrailers`, `addBlockers`) ·
  `selfupdate.ts` the self-update of `hx run --watch`: `.hx/selfupdate.json`, the code-path filter, the git / release check, the restart with its ready marker and rollback, the watch window after it (#316) ·
  `concurrency.ts` `HX_TEST_CONCURRENCY`: the formula, the `testConcurrency` key, the n = 1 value outside `hx run` (pure) ·
  `outcomes.ts` run.log → outcome numbers · `timing.ts` test time: the test-command matcher, per-turn test time from stream-json events, the stats over usage.jsonl and gate-runs.jsonl · `machine.ts` the Machine panel's analysis over load.jsonl, gate-runs.jsonl, run.log and usage: use, throughput by worker count, slowdown, test share per role, the recommendation (pure) · `doctor.ts` `hx doctor`: the prerequisite checks and their ✓ ✗ – ? marks (hx start's first step, hx run's startup gate) ·
  `supervise.ts` `hx supervise`: restarts a crashed `hx run --watch`, `.hx/supervise.json` · `service.ts` `hx service`: the logon task (schtasks XML) or the launchd / systemd unit ·
  `jobobject.ts` the Windows Job Object of `hx run` (#493): the PowerShell helper that puts the runner in a kill-on-close job, the one line when it cannot, the hold after a self-update ·
  `orphans.ts` the startup sweep of `hx run` (#494): the processes a dead runner left inside the worktree root (pure match over a given list), their kill and log lines, the count `hx status` and the dashboard show ·
  `prompts.ts` a role prompt rendered with its shared parts (`{{HOSTILE_INPUTS}}` from `prompts/hostile-inputs.md`) ·
  `fleet.ts` `hx fleet`: ~/.hx/fleet.json, file slots (shared worker cap), hold.json (shared usage hold), the child runners
  · `accounts.ts` several Claude accounts (PRD #487): the config, the one path resolver, ~/.hx/accounts/ state, the picker and a run's pick before each session (CLAUDE_CONFIG_DIR through `AgentCli.accountEnv`)
  · `accounts-share.ts` `hx accounts share` (#497): `SHARE_ITEMS` (what is linked, child by child, synced, never touched), the plan (pure over entries), the full backup, the merge, the junctions / symlinks, `~/.hx/accounts-shared.json`; the synced files (`planSync`, newest valid copy over the others) and `sharedSyncer`, the sync `hx run` does at its start and before each session (#498)
- `prompts/` — one per role (`impl`, `decompose`, `review`, `continue`, `checkpoint`, `grill`, `issue`, `audit`, `critic`, `revise`, `security`, `triage`, `size`, `selfreview`, `bar`, `bar-judge`), `{{VAR}}` placeholders; `skills` holds the note appended after a skill (`prompts/skills/<name>.md`, inserted verbatim, never rendered); `hostile-inputs` the hostile-input list impl and audit both place with `{{HOSTILE_INPUTS}}` (#483)
- `bin/` — `hx.mjs` the entry (Node check first, then `install` / `update` or the type-strip hook and `src/cli.ts`) ·
  `install.mjs` the `npx github:MorphEdit/Hx install` / `hx update` installer (ends with the checks of `src/doctor.ts`) · `node-check.mjs` · `strip-hook.mjs`
  the `module.registerHooks` load hook that strips hx's `.ts` under `node_modules`
- `templates/` — `hx-skill.md`, the `/hx` Claude Code skill `hx install-skill` writes to `~/.claude/skills/hx/SKILL.md`
- `scripts/issue.mjs` — prints an issue with comments from untrusted accounts removed (`HX_TRUSTED`); the only way agents read issues
- `scripts/ghwait.mjs` — the gh caller both scripts share: short rate limits waited out, capped by `HX_GH_WAIT_MAX_SECONDS`
- `scripts/ship.mjs` — the one-call commit → rebase → test → push → PR → merge → close routine workers use
- `scripts/test.mjs` — `npm test`: node --test over the suite, or only the files given (`npm test -- <files>`), at most `HX_TEST_CONCURRENCY` files at once; first it removes `hx-*` temp folders older than 24 h (`scripts/tmpsweep.mjs`)
- `test/` — `npm test`. End-to-end tests use real git (local bare origin) with fake `gh` and `claude`
  in `test/fakes/` (`HX_GH_BIN`, `claudeBin` pointing at a `.mjs` run under node; `test/isolate.ts` sets `HX_GH_INPROC`, so the fake gh answers in-process).
  `test/tmp.ts` (imported first by every test file that makes temp folders, by isolate.ts too) moves TEMP / TMP / TMPDIR into a private `hx-tp-*` folder removed at exit, so the suite leaves nothing behind (#484).
  `test/fakedom.ts` is the fake DOM the dashboard page's script runs in (the page's static markup, tabs, clicks); `test/fixtures/control-room-state.ts` is the design reference's sample in `dashboardState`'s shape, for the same-look test (`test/dashboard-look.test.ts`)
- `bench/` — the six-issue benchmark (`node bench/run.mjs chat|hx1|hx3`, then `node bench/figures.mjs`), and the project benchmark (`node bench/project.mjs chat|hx1|hx3 --runs N`: one brief
  through the whole PRD flow, graded by hidden tests, each run to `bench/results/project/<arm>-<stamp>-<i>.json` (the old `bench/results/project-<arm>.json` still read);
  `bench/project-fuzz.mjs` the differential fuzz against the reference, its blind case generator `bench/project-fuzz-gen.mjs`; `bench/project-coverage.mjs` the own tests' line and branch coverage;
  `figures.mjs` renders its table in `docs/benchmark.md` via `bench/project-table.mjs`; `bench/project-results.mjs` reads project results as runs and sets, with the shared accessors;
  `bench/project-review.mjs` the blind review of two runs by judge sessions, its prompt and rubric in `bench/project/review-prompt.md`; `bench/shiprule.mjs` the ship rule, a change's runs against the baseline's; `bench/project-fixtures.mjs` the fixtures (`--fixture`, default `tally` at `bench/project/`; others `bench/fixtures/<name>/`, e.g. the medium `ledge`); `bench/crossover.mjs` the size × arm table).
  It creates private GitHub repos and spends real usage: run it only when asked.

## Conventions
- Everything in the repo is English (code, docs, commits). Talk to the user in Thai.
- `npm test` must pass before every commit; never push with a failing test.
- User docs: `README.md` is a short landing page (what Hx is, how it works, quick start, everyday
  commands, links), kept under ~150 lines. Every detail (a command's flags, a setting, a section about a
  feature, a config row) goes in `docs/guide.md`; benchmark results go in `docs/benchmark.md`. Add to the
  README only what a first-time reader needs. Tests that check a feature is documented read all three
  (`test/docs-text.ts`).
- A change that can affect quality or tokens is re-measured with the benchmark, and the benchmark numbers
  and figures are regenerated from the new results — never edited by hand.
- Defaults: model `claude-opus-5-5` (full id; the `opus` alias resolved to an older Opus), effort `medium`.
- Windows: keep paths short (worktrees), spawn without a shell, pass prompts and bodies via stdin.
- Role prompts (all but `grill` and `issue`) tell workers to run every command in the foreground and wait for it: never start a command
  in the background, never poll for its output in a loop. A turn with no stdout for `stallMinutes` is killed.
- Workers run with bypassPermissions. Anything that lets text from GitHub reach a prompt is a security
  question first. Agents read issues only through `scripts/issue.mjs` (never `gh issue view --comments`); the issue and
  parent PRD hx inlines in an impl session's first prompt pass the same trusted-author filter (`src/issuetext.ts`);
  only issues opened by trusted accounts (the `gh` login + `trustedAuthors`) are claimed.

## Testing
- No test asserts a tight wall-clock upper bound: the gate runs `npm test` beside busy workers, and a missed
  timing bound turns `main` red for nothing (#285). In order of preference: (1) assert the order of events, not
  the time between them (a fake that records calls, a promise that resolves only if the code waits on it);
  (2) inject the clock or the delay and check the computed value; (3) where a real-time bound is the point, make
  it at least 10× the expected time and far below what must not be waited for (`< 20_000` against a 60 s sleeper).
  Lower bounds (`>= N`) are fine when both ends are measured at the right event.

## Next up
The auditor (#1), the CI gate (#4), the grill session (#2, `hx grill`), the gauntlet (#3: a critic →
reviser loop before decompose, a security pass before a PRD closes), rtdd (#5, #34: skills per role via
`roleSkills`), the bug lane (#6, PRD #78: `hx bug`, triage sessions, bugs built first),
inject (#7, PRD #97: `hx issue`, filing wakes `hx run --watch`) and multi-repo / multi-CLI (#10, PRD #98:
`hx fleet` with a shared worker cap and usage hold, the `AgentCli` seam in `src/agents/`) and the
quality bar (PRD #254: a blind A/B against a named product after review, `barRounds`, `quality-bar-passed`) are done.
Every item on the roadmap is built. New work starts as a PRD (`hx grill` or `hx issue`); run
`hx run --watch` on this repo and review the merged PRs. Re-run the benchmark and the audit eval
(`node bench/audit-eval.mjs`) after changes to prompts, roles or the merge path.
