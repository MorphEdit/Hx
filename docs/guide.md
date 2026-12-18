# Hx guide

Everything Hx does, command by command and setting by setting. New here? Start with the
[README](../README.md).

## About Hx

*Issues in, merged PRs out. Headless Claude Code workers on a GitHub board, native on Windows.*

A Windows-native pool of autonomous Claude Code workers for a GitHub-issues board.
Inspired by [VocanicZ/Harness](https://github.com/VocanicZ/Harness).

Every issue gets its own git worktree and a **fresh Claude session**, re-prompted until the agent
finishes (tests → PR → merge → issue closed). No tmux, no screen scraping: Hx drives
`claude -p --output-format stream-json` directly, so it runs on plain Windows (and anywhere else Node runs).

The core ideas come from [VocanicZ/Harness](https://github.com/VocanicZ/Harness) (MIT): GitHub issues
as the only state, the `## Blocked by` grammar, one worktree per issue, a Ralph loop ending on a
`<promise>`, and role-specific prompts. Hx's code is written from scratch.

The measurements behind these claims are in [Benchmarks](benchmark.md).

## Requirements

- Node ≥ 23.6 (runs the TypeScript directly: no dependencies, no build step)
- `git`, `gh` (authenticated), `claude`

## Install

```bash
npx github:MorphEdit/Hx install
```

Then, in your repo:

```bash
hx start
```

`hx install` runs `npm install -g` on the latest release tag (`--version vX.Y.Z` pins one), checks that `hx`
runs from PATH, runs `hx doctor` and offers the `/hx` Claude Code skill; `--force` replaces an `npm link`
of a checkout. It installs straight from GitHub (no npm registry). `hx update` does the same for the
latest release, `hx --version` prints the installed one. To work on hx itself from a clone, see
[Development](#development).

## First run

`hx start` takes a repo from nothing to a running board in one command. Each step is skipped when it is
already done:

```text
$ hx start "dark mode"
✓ node ≥ 23.6 — 24.1.0
✓ git — 2.47.1.windows.1
✓ gh logged in — as you
✓ agent CLI (claude) — 2.1.0 (Claude Code)
– agent CLI login — not checked
    fix: if not logged in yet: run `claude`, then `/login`
✓ GitHub origin — you/app
– .hx/config.json — missing
    fix: `hx start` runs `hx init` next
– board labels — missing: prd, ready-for-agent, …
    fix: `hx run` creates it
– rtdd (optional) — not installed
    fix: adds test selection per change (roleSkills rtdd): https://github.com/VocanicZ/rtdd

init: no .hx/config.json — running hx init
…

PRD: grilling the idea
…                                   (the grill session; the PRD is filed on confirm)

plan:
…                                   (hx run --dry-run: the board and what would run next)

Start 2 worker(s) now? [Y/n]

run: hx run --watch --workers 2
```

1. **doctor** — never skipped. `✓` passed, `✗` failed (with a `fix:` line for this OS), `–` informational
   or optional, `?` could not tell (offline). A required `✗` stops `hx start`; fix it and run it again.
2. **init** — runs `hx init` when `.hx/config.json` is missing (`init: already done` otherwise).
3. **PRD** — an idea (text or a `.md` file) is always grilled into a PRD. Without one, an open PRD or ready
   issue on the board counts as done; else it asks `What should hx build?`.
   The grill session checks the tier first (see `hx grill` under Usage): when you accept Direct it writes no PRD,
   and `hx start` stops here with exit 1 (`no PRD written — nothing filed`): no plan, no workers.
4. **plan** — the `hx run --dry-run` output, then `Start N worker(s) now? [Y/n]` (`--workers N`, default
   `workers` from the config). `n` stops here: run `hx run --watch` when you are ready.
5. **run** — `hx run --watch`.

`--yes` answers yes to every question. `hx doctor` runs the checks alone (exit 1 when a required one
fails), and `hx run` runs them at startup too: a required `✗` stops it before it claims anything.
An empty `defaultBranch` in `.hx/config.json` is a required `✗` (`set "defaultBranch": "main" in .hx/config.json
(or push a first commit and run hx init again)`).

## Usage

```bash
cd <your repo>
hx start "idea"         # doctor, init, grill, the dry-run plan, then hx run --watch (see First run; --yes, --workers N)
hx doctor               # check the prerequisites, each with a fix for this OS; exit 1 when a required one fails
hx health [--fix]       # one health pass: stale PRs from issue/<N> branches, agent-blocked after a passed audit
                        # (merged with ship --resume or sent back to ready-for-agent; blocked again → one health:
                        # bug issue), agent-blocked by a transient error (unblocked at most once per 24 h), gate-fix
                        # issues on a green main (closed as not planned once the last two gate runs are green at
                        # origin's head),
                        # leftover worktrees (i/a/t/p<N>, N not
                        # open, untouched 24 h), agent-working with no live session (released after stallMinutes),
                        # the environment (doctor checks, < 5 GB free); --fix repairs; exit 1 while a ✗ remains;
                        # hx status and the dashboard show the last pass, the dashboard Stats count passes,
                        # repairs and self-review findings; hx run runs the same pass when the board is idle (see selfHeal)
hx init                 # writes .hx/config.json and creates the GitHub labels; --rtdd also runs
                        # rtdd init in the repo root (commit .rtdd/), without it a hint if rtdd is installed;
                        # an unset worktreeSetup comes from the first lockfile (pnpm-lock.yaml → pnpm install
                        # --frozen-lockfile, package-lock.json → npm ci, …), an unset worktreeCopy is [".env"];
                        # defaultBranch is GitHub's default branch, else origin's HEAD or the checked-out branch
                        # when origin has it; a repo with no commits yet is refused ("push a first commit, then
                        # run hx init again"), and running it again fills an empty defaultBranch
                        # when .env is git-ignored; no .gitattributes: offers one with
                        # "* text=auto eol=lf" (--yes adds it)
hx bug "status hangs"   # file a bug issue (label bug, text or a .md file; --title T); hx run triages it
hx prd feature.md       # file a PRD issue (title from the file's first "# " line); with 1 to 8 items under
                        # "## Acceptance criteria" it then prints the Direct-tier hint "note: N acceptance
                        # criteria (Direct tier: at most 8) — this work may fit one session" and still files
hx grill "dark mode"    # an interactive claude session interviews you into a PRD (idea: text or a .md file),
                        # shows it and files it on confirm (--yes: no question); kept in .hx/prds/
                        # after the interview and before the PRD it checks the tier (the Tiers table from
                        # src/tiers.ts): it names Direct, One child or Fleet, why, and a rough time and cost
                        # for the direct path and the fleet; you decide, either way (no Direct when you will
                        # not be around). Direct accepted: no PRD is written; make the change in an ordinary
                        # Claude Code session (the hx skill's Direct path), and hx grill prints
                        # "no PRD written — nothing filed" and exits 1. One child or Fleet: the PRD as usual;
                        # hx decides between them (singleChildMaxCriteria, workers, autoWorkers)
hx issue "fix typo"     # a shorter session grills one small task into one issue, filed ready-for-agent on
                        # confirm (--bug: label bug, triaged first; --yes; --title T); kept in .hx/issues/
hx issue --file x.md    # file an issue file the same way, without a session (--bug, --title T)
hx status               # first `waiting on you: N question(s)` (each open needs-human issue: number, title,
                        # URL), then the runner (with autoWorkers on, `workers  2/3 (auto: cpu 88%)` under it:
                        # the target over the ceiling, see Auto-scaled workers), live sessions, usage window,
                        # and the board (issues opened by an untrusted account show as `untrusted` and are
                        # never claimed); after the board,
                        # each `split #` line of run.log from the last 24 h, oldest first:
                        # `split    split #4 → #5, #6 (2h10m ago)`
                        # with `accounts` set, one `accounts` row per account (see Several Claude accounts)
hx accounts             # each Claude account: 5 h / 7 d usage and resets, held or not, its sessions
hx accounts share       # link the accounts' Claude folders to the shared store (backup and question first)
hx accounts unshare     # give each account real folders back: every link into the store replaced by a full copy
hx run --dry-run        # the board and what would run next, without changing anything
hx run                  # work the board until nothing is left, then exit
hx run --watch          # keep running and pick up new or unblocked work
hx run --issue 12,15    # only these issues / PRDs
hx pause [--now]        # from another terminal: stop a running hx run (see below)
hx resume               # clear a pause
hx release --dry-run    # the next version, its notes and the gate it would use (see Releases); without
                        # --dry-run it asks, then releases (--yes: no question; patch|minor|major by hand)
hx usage --by role      # recorded token usage and test time (by issue | role | model | day)
hx usage --tests        # per UTC day: median and p90 test-run and gate duration
hx usage --machine [--days 3]   # is this PC fully used, and how many workers suit it (see Where the time goes)
hx usage --compare "2026-11-04 09:00"   # the runs before and after a change, side by side (see below)
hx dashboard [--open]   # a read-only page on http://127.0.0.1:4777/ (localhost only; --port N)
hx dashboard --fleet [--open]   # one page over every hx repo on this machine (alias: hx fleet dashboard)
hx fleet run --watch    # one hx run per repo in the fleet, sharing one worker cap (see Several repos)
hx overlap src/a.ts     # the agent-working issues and open PRs touching these paths (see Checking for overlap)
hx install-skill        # write the /hx Claude Code skill to ~/.claude/skills/hx/SKILL.md: ask Claude Code to build with hx (see The hx skill)
hx update [--force]     # install the latest hx release, check it runs, run hx doctor
hx --version            # the installed version
```

**Did a change help?** After changing a setting (effort per role, workers, a prompt), compare the real runs
before and after it, without spending tokens on the benchmark: `hx usage --compare <time>` (an ISO time or
`"YYYY-MM-DD HH:MM"`, local time; `--from <time>` drops older runs). Per role it prints sessions, median
duration, median time outside tests (only records with `testMs`), median tokens and output tokens, cost per
session and failed sessions, from `.hx/usage.jsonl`. Per period it counts, from one paged GraphQL query over
the issues and their comments: audits PASS/FAIL and the FAIL share, first-round FAILs, issues closed (not
PRDs), gate-fix issues opened, tokens and cost per closed issue, stops by cause (timed out, not mergeable or
conflict, out of audit rounds, other), "tests fail after the rebase" retries and quality-bar rounds won and
lost (a `no verdict` round is neither), and needs-human questions asked (by when asked) and answered (by
when the owner's answer came); also the hours of runs and the median target workers (the median, over the period's
turns, of the worker target `hx run` recorded with each turn in `usage.jsonl`: the auto-scaled one with `autoWorkers`,
else `--workers`; `-` for a period whose records predate it), and from `.hx/gate-runs.jsonl` by each line's `ts`: the
gate runs reused (`reused: true` lines: a tree that already passed, no run) and the median gate duration (over the
lines not reused, so a reused line's `0` never pulls it down; `-` for a period without a real run).
Only hx's own markers count (`<!-- hx-audit -->`, `**hx:** impl stopped`, `<!-- hx-retry -->`, `<!-- hx-bar round=N -->`,
`<!-- hx-question -->`, the gate-fix label), from a trusted account; an answer is the first trusted comment after a question that is
not one of hx's own comments (`<!-- hx-` or `**hx:**` first); each line shows the change (`+12%`, `-3`), and a period with fewer than 10
closed issues is flagged as a small sample.

## Adding work to a running fleet

Leave `hx run --watch` running and file work from another terminal in the same checkout:

| You have | Use |
|---|---|
| one small task | `hx issue "fix typo"` — a short session grills it into one issue, filed `ready-for-agent` (`--bug`: a bug, triaged first) |
| a feature | `hx grill "dark mode"` (interviews you into a PRD) or `hx prd feature.md` (a PRD you wrote) |
| a bug | `hx bug "status hangs"` |

Every filing command touches `.hx/wake`, and a running `hx run --watch` re-reads the board within
seconds instead of after `pollSeconds`. The file is local to this checkout: it wakes only the runner of
this repo on this machine. It bypasses nothing — the CI gate, a pause, usage-limit holds and the
trusted-author filter all still apply to the new issue.

Each filing command ends with one line saying what happens next (after `It will be triaged.` for a bug,
`It will be decomposed into issues.` for a PRD):

| Runner | Closing line |
|---|---|
| running | `hx run (pid N) will pick it up now.` |
| running, paused or pausing | `hx run (pid N) is pausing — run  hx resume  to continue.` |
| not running | `no hx run is running — start it with  hx run --watch` |
| not running, paused | `no hx run is running and hx is paused — run  hx resume, then  hx run --watch` |

## The hx skill: tiers and the Direct path

`hx install-skill` writes the `hx` Claude Code skill. Ask Claude Code to build something "with hx" and the
skill's first step picks a **tier**, before it runs `hx doctor` or `hx init` or writes any file:

| Tier | When | What happens |
|---|---|---|
| **Direct** | The work fits one session: one subsystem, few acceptance criteria, a small diff, and you are around (or the job is short). | The session makes the change itself, on a branch, with a PR. No PRD, no `hx init`, no workers. |
| **One child** | It fits one session, but you want it unattended, or you want the independent checks (audit, review, security) because the area is risky. | A PRD is filed; hx files one child issue for it, with no decompose session. |
| **Fleet** | It will not fit one session: many acceptance criteria, several subsystems or workstreams, hours of work. | The full PRD flow. |

The thresholds (acceptance criteria, changed lines and files, minutes) live in `src/tiers.ts`, as named
constants. They are provisional: a later benchmark will recalibrate them. The template holds a `{{TIERS}}`
placeholder and `hx install-skill` writes the table with the current numbers into the skill, so a changed number
reaches your installed skill on the next `hx install-skill`.

How the skill picks: it reads the code it needs and asks you just enough to estimate. Then it states the tier,
the reason, and a rough direct and fleet estimate in minutes and dollars (the project benchmark's figures scaled
by the size of the work; a guess, said so, for a kind of work there is no data for). You decide, and an
override either way is followed. For an unattended request Direct is not offered: the choice is One child or
Fleet. Once a PRD is filed, One child versus Fleet is hx's rule; the skill names the settings that decide it
(`singleChildMaxCriteria`, `workers`, `autoWorkers`) and does not edit `.hx/config.json` unless you ask.

**The Direct path.** Without `.hx/config.json` in the repo root, the session runs no `hx` command at all and
no overlap check. With it (hx is running here), the session checks for overlap twice with
[`hx overlap`](#checking-for-overlap-hx-overlap):

1. before changing anything, with the files it expects to change;
2. before committing, with the files of `git diff --name-only <base branch>`.

On exit code 1 (a worker's issue or an open PR touches one of the files) it does not make, commit or push the
change: it files the work with `hx issue` instead and tells you which issue or PR overlaps. On exit code 2 it
tells you the check failed and does not commit. Otherwise it branches from the base branch, makes the change,
runs the tests the change needs (`rtdd which` where the repo uses rtdd, not the full suite), and opens a PR
whose body has the line `Direct fix: fits one session`. It merges the PR only once its checks pass and you
agree.

The skill's rule on committing: it commits, pushes and merges only on the Direct path you accepted, and never
work filed for the workers (a PRD, or an issue filed with `hx issue`).

## Checking for overlap (`hx overlap`)

Before you change files by hand in a repo where hx is running (the hx skill's Direct path does this), ask
whether a worker or another PR is already changing them:

```bash
hx overlap src/a.ts src/b.ts          # paths relative to the repo root; `git diff --name-only main` output fits
```

It checks two kinds of source, and changes nothing (no label, comment, PR or worktree is touched):

- every open issue labelled `agent-working` (`labels.working`): the files of
  `git diff --name-only --merge-base origin/<defaultBranch>` in its impl worktree `<worktreeRoot>/i<N>`: what it
  changed since it branched, committed and uncommitted changes to tracked files alike (a new untracked file is not
  seen; a file that changed only on `<defaultBranch>` after the branch point is not the issue's). It sees only worktrees on this
  machine: an issue whose `i<N>` directory is not here touches no files (its open PR is still checked);
- every open PR of the repo, whatever its head branch (hx's `issue/<N>`, `hx/*`, a person's branch, a fork):
  the files of `gh pr diff <m> --name-only`.

Paths are compared relative to the repo root, with `\` turned into `/` and a leading `./` dropped (an absolute
path inside the repo is made relative); a path given twice is reported once. Output and exit codes:

| Result | Output | Exit |
|---|---|---|
| overlap | one line per path, sorted by path: `src/a.ts: issue #7, PR #9, PR #12` (issues first, then PRs, each in ascending order) | exit code 1 |
| none | `no overlap` | exit code 0 |
| a `gh` or git failure, no path given, or no `.hx/config.json` | the error on stderr | exit code 2 |

## Dashboard

```bash
hx dashboard            # http://127.0.0.1:4777/ (the next free port up to 4786 if it is taken)
hx dashboard --port 8080 --open   # another port; --open starts the default browser
```

A read-only page over `.hx/` and the board: it shows what hx is doing and changes nothing. It works with or without an
`hx run` going, refreshes `/api/state` every 5 s and the board every 30 s (one `gh issue list` per 30 s however many tabs
are open), and keeps the last data with an "offline / last updated" note when a fetch fails.

The page is laid out as a control room: a header strip across the top, four panels under it (Board, Pipeline, Details
and Event log), and a More area at the bottom. It is light or dark, following your system's theme. Its fonts (Inter,
Space Grotesk and JetBrains Mono) come from Google Fonts; offline, or with Google Fonts blocked, the page still works and
uses your system fonts instead.

- **Header** — the strip across the top. Under HX CONTROL ROOM: the repo and when the page last got new data. Then
  five values:
  - RUNNER: `running · 2/3 workers` (2 sessions at work, at most 3), `paused · …` while paused or finishing its
    last work, or `stopped`;
  - MACHINE: how busy the CPU is and whether auto-scale is on (`CPU 46% · auto-scale on`);
  - MAIN: the full test suite on the default branch, `green ✓ <sha>`, `RED ✗ <sha>` or `no run yet`;
  - WAITING ON YOU: how many questions wait for your answer;
  - TODAY: how many PRDs were finished today.
- **Waiting on you** — a highlighted card under the header, shown only while a question is open: each open
  `needs-human` question, its number linked to the issue on GitHub, from the last board read.
- **Board** — every issue and PRD hx knows about, in groups: one per open PRD (`PRD #348 · Faster tests 2/6`: 2 of
  its 6 issues done), one per issue that was split into smaller ones, `Other issues`, and `Closed today`. Each row is
  one issue: a dot, its number, its status in a word and its title. The five statuses: `done`, `merging` (its PR is
  being merged), `auditing` (an independent check of its PR), `implementing` (a worker is writing it) and `waiting`
  (not started, or stopped until something happens). The word is always shown, so you never have to tell colours
  apart. The tabs above the groups filter the rows: **All**, **Building** (everything not done) or **Done**. Click a
  row to see it under Details.
- **Pipeline** — what the workers are doing right now, in two views (the tabs **Flow** and **Timeline**):
  - **Flow** shows the six steps work goes through: Gauntlet (a PRD is criticised), Decompose (a PRD becomes issues),
    Implement (an issue becomes a PR), Audit (an independent check of the PR), Merge (the PR goes into main) and Gate
    (the full test suite on main). Each session at work is a card in the column of its step, with its worker, its
    issue and a short note (`turn 2`, `audit 1/3 · PR #366`, `audit PASS · rebasing`). A column with no card says
    what the step does (`issue → PR · idle`); the Gate column shows main (`main green ✓ <sha>`). Under the columns,
    **Waiting for another issue** lists each issue that cannot start until another one is done (`waits on #351`).
    The legend under it explains the dots and says how many test files each session runs at once.
  - **Timeline** shows the last 6 hours: one row per worker with a bar per session (`#351 implement`, `#351 audit`,
    `#351 merge`), and a gate row with each full test run on main (`green` or `RED`).
  - A worker label (`W1`, `W2`, …) is a row of the Timeline, not a fixed slot or a process: hx places each session
    in a row that is free when it starts (the row its issue used last, when that one is free). So `W1` is not the same
    worker all day; an issue's worker is the row of its latest session.
  - Click a card or a bar to see its issue under Details.
- **Details** — the selected issue or PRD: its group, number, title and status, then:
  - its steps, each marked done ✓, now (with a number in an orange ring) or next, with a short note
    (`PASS ✓ · 1.9M tokens · 29 min`). An issue goes Claimed → Implement → Audit → Merge → Gate; a PRD goes
    Gauntlet → Decompose → Build → Review → Security;
  - a few facts: the worker, the tokens and time spent so far, the audit round (`1 of 3`) and the PR; for a waiting
    issue, what it waits on; for a PRD, its status and how many of its steps are done;
  - **What happens next**, in one sentence (`Rebase on main and merge. When it lands, #352 can start.`).

  Until you click something, it shows the session that started first, else the first row on the board; with
  nothing on the board it says `Nothing selected.`
- **Event log** — what happened today, from `.hx/run.log`, one row each: the time on your clock, the issue (`#N`,
  `PRD #N`, `gate` or `runner`), the step, what happened and the tokens it used (`2.5M`, `288K`). The tabs filter the
  rows: **All**, **Results** (only the results: DONE, PASS, PRD closed, gate green) or **Problems** (only what went
  wrong: gate RED, FAIL, timeouts, merge conflicts, errors). The rows of the selected issue are highlighted; with
  nothing yet today, the table says `No events today.` The raw log is under the table, folded away: click **RAW LOG**
  to open it.
- Your choices on the page (the selected issue, the board and event filters, Flow or Timeline) stay as they are when
  the page refreshes.
- **More** — the area under the four panels, with the details for when you want to dig in (Now, Board, Machine, Stats):
- **Now** — the runner ("not running", plus `died without a record` with its pid and last-seen time when the last runner
  left no exit record and `N process(es) left by a dead runner` when such processes run, or its pid, uptime, workers, the auto-scaled target line
  `workers 2/3 (auto: cpu 88%)` when autoWorkers is on, paused/draining and the rate-limit window), the live sessions (issue, kind, title, turn, tokens, elapsed) and the CI gate (green/red,
  sha, when, the fix issue).
- **Board** — PRDs with their status and `closed/total done`, and the open issues with their status
  (`held (main red)` for an audited PR waiting for a green default branch).
  If `gh` fails, the error shows here and the rest of the page keeps working.
- **Machine** — is this PC well used, and how many workers should it run? Over the last 24 h, from
  `.hx/load.jsonl`, `.hx/gate-runs.jsonl`, the run log and `.hx/usage.jsonl`:
  - **Use** — a chart of the CPU in use (%) and the free memory over time, and below it on the same time axis
    the worker target (how many sessions hx allowed) and the sessions that were running. Beside it the average
    CPU and its p90 (the CPU was at or below that 90% of the time).
  - **Throughput by worker count** — each clock hour is put in the group of its worker target (the median of its
    minutes); per group, the hours behind it, the issues closed in them and the issues closed per hour. A group
    with fewer than 3 hours shows "not enough data" instead of a rate.
  - **Slowdown** — `tests run 2.7× slower than at idle`: the median gate run of the period divided by the idle
    baseline, the fastest tenth (p10) of the green gate runs of the last 7 days. Both durations are shown beside
    it; reused gate runs ran no tests and are left out.
  - **Where session time goes** — per role, the sessions with test time and the median share of a session's
    time spent running tests, and the rest.
  - **Recommendation** — one line and the rule that fired: rule A "N workers get about as much done as N−1"
    (two worker counts with at least 6 h each, and the higher one closes less than 10% more per hour), rule B
    "this machine has room" (the target sat at `workers` at least 80% of the time, average CPU under 50% and
    slowdown under 1.5×), otherwise "the current setting fits this machine". `workers` is the live runner's, else
    the config's. See [Where the time goes](#where-the-time-goes) for how test time is measured.
- **Stats** — tokens per day; test time (last 24 h: test share of session time, median test run, gate
  median and p90, and a chart of the median test run and gate duration per UTC day over the last 14 days);
  tokens/turns/sessions/time by PRD, role and model, and outcomes parsed
  from the run log: audit PASS/FAIL and average rounds, gauntlet rounds and FAILs, security passes and
  how many of them filed issues, gate REDs with the average RED → green time, and the median issue wall time.
- **Log** (the RAW LOG under the Event log table) — the tail of `.hx/run.log`, newest last.

`hx run` writes every line it prints to `.hx/run.log` with an ISO timestamp; past 2 MiB the file is
rotated to `run.log.1` (one old file is kept), and the outcome numbers are parsed from `run.log.1` then `run.log`.
Usage by day groups records by their local date (the machine's time zone); the logs keep UTC timestamps.

Safety: the server binds **127.0.0.1 only**, answers only a `Host` of `127.0.0.1:<port>` or
`localhost:<port>` (no DNS rebinding), takes **GET only**, sends no CORS headers and changes nothing —
it only reads. The page is one self-contained file under a strict CSP (no external scripts; the only outside
resource is the Google Fonts stylesheet and its fonts, and without them the page falls back to system fonts), and every title, label, error and log line is rendered as **escaped text** (`textContent`,
never `innerHTML`), so an issue titled `<img src=x onerror=…>` shows as that text.

## Where the time goes

hx measures how long workers spend running tests, from the stream-json events it already logs: no hooks,
no extra sessions or tokens. A **test command** is a `Bash` tool call whose command matches one of the default
patterns (`npm test`, `node --test`, `pnpm`/`yarn`/`bun test`, `vitest`, `jest`, `mocha`, `pytest`,
`go test`, `cargo test`, `phpunit`, `rspec`, `dotnet test`, … — `src/timing.ts`), the repo's effective gate
command (`gateCommand`, else the one learned in `gate.json`), or an entry of `testPatterns`. Tests run through a
script (e.g. `node scripts/check.mjs`) are not counted unless the repo adds a pattern for it.

- Each turn's `UsageRecord` in `.hx/usage.jsonl` gets `testMs` (the test commands' time, overlaps merged,
  clipped to the turn), `testRuns` and `testFailedRuns` (an error result or a non-zero exit code). Older records
  have none of them and show as `-` (unknown), never 0.
- `hx usage` adds the columns `test` (total test time), `test %` (its share of session time) and `runs`;
  `hx usage --tests` prints, per UTC day, the median and p90 test run and gate duration.
- `hx status` prints a time line over the last 24 h:
  `time     tests 31% of session time · median test run 2m10s · gate 4m05s (p90 5m30s) · concurrency 3`.
  The ` · concurrency <n>` part is the last `HX_TEST_CONCURRENCY` the live `hx run` set (below); it is left out
  with no live runner, before the runner set a value, and with `testConcurrency: 0`.
- The dashboard's Stats show the same numbers for the last 24 h and a chart of the median test run and gate
  duration per UTC day over the last 14 days.
- Every pool gate run is recorded in `.hx/gate-runs.jsonl` (see Files). `hx run` logs
  `gate is slow: median … of a … timeout — tests may time out under load` once when the median of the last 5
  gate runs is above 70% of `gateMinutes`.
- Reused gate runs (a `reused: true` line: the tree had already passed, see [CI gate](#ci-gate)) are left out of
  every gate duration figure: the median and p90 in `hx status`, the dashboard and `hx usage --tests`, and the slow-gate warning.

**Is this machine fully used?** `hx usage --machine` reads the load history (`.hx/load.jsonl`), the gate runs
(`.hx/gate-runs.jsonl`), the run log and `.hx/usage.jsonl` over the last 24 h (`--days N`: the last N days, N a
whole number from 1 to 7; any other value is a usage error) and prints four parts, then one recommendation. Hours
are UTC.

1. **Use.** The **CPU average** is the mean of the once-a-minute CPU readings (how busy all cores were, 0–100%);
   the **CPU p90** is the reading 90% of the minutes stayed at or below, so it shows the busy stretches the average
   hides. Then one line per hour: the average CPU, the lowest **free memory** of the hour, and the **target**
   (how many workers hx would run then, after auto-scaling) beside the **running** sessions. Running below target
   means there was not enough work, not that the machine was full.
2. **Throughput by worker count.** Each hour is put in a group by its median target (1, 2, 3, …) and each group
   shows the **issues closed per hour** and the **hours** behind it. A group with fewer than 3 hours shows
   **not enough data**: too few hours to compare.
3. **Slowdown.** The **idle baseline** is how long the gate's full test run takes on a quiet machine: the p10
   (the fastest tenth) of the green gate runs of the last 7 days. The slowdown is the median gate run of the
   period divided by it, printed as `tests run 2.7× slower than at idle`. With no green gate run in 7 days, or no
   gate run in the period, a plain note says so instead.
4. **Where session time goes.** Per role, the median share of a session's time spent running tests, and the rest
   (reading, thinking, writing code) outside tests.

The **recommendation** is one line, and the line under it says which rule fired:

- **rule A** — two worker counts N−1 and N each have at least 6 hours of data and N closes less than 10% more
  issues per hour: "N workers get about as much done as N−1 here; set `workers` to N−1";
- **rule B** — the target sat at `workers` for at least 80% of the time, the CPU average is below 50% and the
  slowdown below 1.5×: "this machine has room; you could raise `workers` to N+1";
- **fits** — neither fired: `the current setting fits this machine`.

**Test concurrency.** Three workers and the gate each running `node --test` (which starts
`os.availableParallelism() - 1` test files at once) fight over the same CPUs, and timing-sensitive tests then
miss their bounds. So hx sets `HX_TEST_CONCURRENCY` — how many test files at once a run of tests may use — in
the environment of every run of tests it starts or hosts: every Claude session (each role session `hx run`
starts, the self-review session and the checkpoint turn, and the interactive `hx grill` / `hx issue` session),
the gate's test command (the self-update watch's re-run at the old sha and a release's gate run included), and
every `ship --resume` hx runs itself (after a passed audit, and the health pass's resume repair). `ship.mjs`
hands it on to the test command it runs. hx only sets it: a repo's test script reads it (with `node --test`,
`--test-concurrency=$HX_TEST_CONCURRENCY`). The value is taken when that session, gate run or
`ship --resume` starts: `max(1, floor((cpus - 1) / n))`, where `cpus` is `os.availableParallelism()` and `n`
is, inside `hx run`, its running work with the one starting counted — the sessions in flight plus 1 while the
gate runs (the count `autoWorkers` claims by). A session starting with 2 others in flight and the gate running
has `n = 4`; a gate run with 2 sessions in flight has `n = 3`; an audit session's `ship --resume` counts as that
session, one from the health pass as one more. Outside `hx run` (`hx grill`, `hx issue`, `hx health --fix`,
`hx release`) `n = 1`, so the value is `cpus - 1`; hx does not look for a runner there. `testConcurrency` in
the config overrides the formula: a positive integer is used as is, `0` sets nothing. `hx run` writes the value
it set last to `live.json` (`testConcurrency`), which `hx status` shows at the end of its time line.

## Auto-scaled workers

With `autoWorkers` on (the default), `workers` is a ceiling, not a fixed count: hx claims a new session only while
the machine has room, so tests stay fast and the gate stays green under load. Running sessions are never stopped
for load.

- **Ceiling and floor.** The ceiling is `--workers N` when given (`hx run`, `start`, `supervise`, `service`, and the
  cap `hx fleet run` passes to each child), else `workers`. The floor is `minWorkers` (default 1): hx always keeps
  claiming up to that many sessions. `--workers N` below `minWorkers` clamps the floor to N for that run.
- **Measuring.** `hx run` samples the CPU (`os.cpus()` times over every core) and the free memory at start and
  every 5 s after. A reading is the mean CPU busy % of the last 60 s and the latest free memory; the first one
  exists about 5 s after start.
- **The target** starts at the ceiling and is decided once per board read, before that pass's claims:
  - **down** by one, never below the floor, on high load (CPU ≥ `loadHighPct` or free memory < `minFreeMemGB`);
    the first step may come at the first reading, each further one waits 60 s after the last change;
  - **up** by one, never above the ceiling, once every reading has been low load (CPU ≤ `loadLowPct` and free
    memory ≥ `minFreeMemGB`) for `scaleUpMinutes` since the last change; a reading that is not low restarts the wait.
- **The gate counts as one.** A new session is claimed while sessions + 1 for a running gate run (from its
  worktree setup to its result) is below the target, or while sessions are below the floor. With the default
  `workers: 2` that leaves one session slot while the gate runs, even on an idle machine.
- **The log.** Each change logs one line: `workers: 3 → 2 (cpu 91%, free 7.9 GB)`,
  `workers: 2 → 3 (cpu 52% for 5 min)`; no change logs nothing. `.hx/live.json` carries
  `autoWorkers: { target, cpuPct, freeMemGB }` (the reading's fields once there is one); `workers` there stays the ceiling.
- **Shown.** `hx status` prints `workers  2/3 (auto: cpu 88%)` under the `runner   running` line (the target, the
  ceiling, the latest reading's CPU %), or `workers  3/3 (auto: no reading yet)` before the first reading; the
  dashboard's Now panel shows the same line in the runner row. Both read the running runner's `live.json`, not the
  config: nothing shows with `autoWorkers` off or no runner up.
- **A fixed count.** `"autoWorkers": false` keeps `workers` sessions whatever the load: the gate not counted, no
  `workers:` lines. The sampler still runs, for the load history (`.hx/load.jsonl`, see Files). `HX_AUTO_WORKERS=0` in the environment does the same for one run (the tests set it).

## Several repos

One `hx fleet run` works several repos at once, under one shared worker cap. The fleet is a list of
repo roots in `~/.hx/fleet.json`; each repo keeps its own `.hx/` (config, logs, pause, wake).

```bash
hx fleet add [<path>]     # add the hx repo containing <path> (default: here); it needs a .hx/config.json
hx fleet remove <path>    # drop it from the fleet (its .hx/ is untouched)
hx fleet forget <path>    # drop it from ~/.hx/repos.json, the repos hx init / hx run have seen
hx fleet list             # the repos, and whether each root still exists
hx fleet workers 3        # the cap shared by every repo (default 2), read by the next hx fleet run
hx fleet run [--workers N] [--watch]
hx fleet status           # hx status for every repo, then the slots in use and the shared hold
hx fleet dashboard [--port N] [--open]   # = hx dashboard --fleet: every repo of fleet.json and repos.json
```

- `hx fleet run` starts one `hx run` per repo as a child process and prints its output prefixed
  `[owner/name]`. A repo whose root is missing, has no config, or already has an `hx run` is skipped
  with one line.
- **Shared worker cap.** Every session takes one of N file slots in `~/.hx/fleet/slots` before it
  starts and gives it back when it ends, so all repos together run at most N sessions (`--workers`,
  else `hx fleet workers`). A slot left by a runner that died is taken over.
- **Shared usage hold.** A usage limit is per account, not per repo: when one runner hits it (or its
  usage window passes `usagePauseAt`), it writes `~/.hx/fleet/hold.json` and every other runner stops
  claiming until the same time. `hx fleet status` shows the hold. A runner with `accounts` set neither writes
  nor obeys it: its holds are per account (see [Several Claude accounts](#several-claude-accounts)).
- **Shared GitHub hold.** The GitHub API budget is per account too: a runner whose budget falls below
  `ghReservePct` writes `~/.hx/fleet/github-hold.json`, and every other runner claims nothing until its
  reset. `hx fleet status` shows it next to the usage hold.
- **Ctrl+C** in `hx fleet run` asks every repo to checkpoint, exactly like Ctrl+C in `hx run`; twice
  force-quits them all. `hx pause` / `hx resume` still work per repo.
- **Dashboards.** `hx dashboard` shows one repo: run one per repo, on different ports
  (`hx dashboard --port 4778` in the second repo; without `--port` the next free port is taken).
  `hx dashboard --fleet` serves one page for all of them: `/api/fleet` (each repo's runner, sessions,
  gate, tokens and board counts, the slots in use and the hold) and each repo's own dashboard under
  `/repo/<k>/`.
- **Fleet dashboard.** `hx dashboard --fleet [--port N] [--open]` (or `hx fleet dashboard`) opens one
  page over every repo in `~/.hx/fleet.json` and `~/.hx/repos.json` (the repos `hx init` / `hx run`
  have seen; `hx fleet forget <path>` drops one). At the top, the fleet line: slots in use / the cap and
  the shared hold (until when, why, which repo), then a tokens-per-day chart over all repos. Below, one
  card per repo, running ones first: pid and workers, current sessions, paused state, gate, the last
  rate-limit reading, tokens today / total and the board (ready, working, blocked, PRDs open). Each card
  links to that repo's full dashboard; a repo whose root is gone shows "missing". With no repos the page
  says how to add one. It refreshes every 5 s, is read-only (GET only) and listens on localhost only.

## Several Claude accounts

With two or more Claude logins of your own (each a config folder, e.g. `~/.claude-acc1` and `~/.claude-acc2`), list
them in `.hx/config.json`:

```json
"accounts": [{ "name": "acc1", "configDir": "~/.claude-acc1" }, { "name": "acc2", "configDir": "~/.claude-acc2" }],
"sharedStore": "~/.claude"
```

- `~` is your home folder (`HX_HOME` when set). Folders are compared case-insensitively on Windows.
- Names are unique, lower case letters, digits and `-` (`[a-z0-9][a-z0-9-]*`), not starting with `-`. Each
  `configDir` is a different folder. A `configDir` equal to `sharedStore` is allowed. One account is valid.
- `hx run` refuses to start when the list breaks a rule, and says which. An account whose folder does not exist is
  skipped with one log line; when none is left, `hx run` refuses to start and names the folders. It does not
  check logins or sharing.
- `hx doctor` shows a required `accounts` check: `✗` with the broken rule, else `✓`. With a valid list it then checks
  each account (see [Each account in `hx doctor`](#each-account-in-hx-doctor)).
- Each account's usage readings and hold are kept for the whole machine in `~/.hx/accounts/` (one file per
  folder, named by a hash of it), so several repos' runners share them. No credential is ever stored there.
- The pick order: accounts that are not held and have no usage window at or above `usagePauseAt` (until it
  resets), the least used first (the higher of the 5-hour and 7-day use; no reading counts as 0), ties in list order.

**How a session's account is chosen.** Before every claude session hx starts (impl, audit, triage, the PRD roles, a
gate fix, the self-review), it takes the first account of the pick order and runs the session with
`CLAUDE_CONFIG_DIR` set to that account's folder. A checkpoint turn runs on its session's current account (see
[Resume on another account](#resume-on-another-account)). When no account
is eligible, nothing new is claimed (see the holds below). An account folder deleted while `hx run` runs is skipped
from the next pick with one log line; while no account folder is left, nothing new is claimed.

With `budgetGate` on, an action's forecast is checked against each account's own readings and calibration (the
readings and usage records of that account), in pick order: it runs on the first account it fits, and is skipped only
when it fits none (`budget: not starting #N impl — … on acc1; it fits no account`).

**Holds per account.** With `accounts` set, a usage limit holds the account, never the whole pool:
- A session whose account answers `rejected` (Claude's usage-limit event), or whose turn ends at its usage limit,
  holds that account until the limit's reset (30 minutes from now when Claude gives no reset time), reason
  `usage limit reached`. A reading at or above `usagePauseAt` holds it the same way, reason
  `usage 95% on the five_hour window`; sessions already running on it go on. Logged once:
  `account acc1: usage limit reached — no new sessions on it until 14:05`.
- The hold is written to the account's state in `~/.hx/accounts/`, so every runner on the machine that lists the same
  folder (under any name) honours it. A hold is never shortened.
- New sessions go to the accounts with room. The session that hit the limit goes on on another account (below); when
  it cannot, it is handed back as without accounts and picked up again on another account.
- **All accounts held.** When no account is eligible, nothing is claimed: the pool waits until the first account's
  hold or full window ends, and logs once `all accounts at their limit — no new claims until 14:05 (acc2)`
  (`hx status` shows the same wait). Once that account resets, claims start again.
- **A failed login** (Claude answers 401 or 403) holds that account for this `hx run` only, reason `login failed`:
  the hold is kept in the runner's memory, not in the account's state file, so other runners still use the account,
  and it ends when the runner exits (log in again, then restart `hx run`). The pool goes on with the other accounts;
  it stops (`STOPPED: Claude rejected the setup`) only when every account's login has failed. `.hx/live.json` lists
  these holds in `accountHolds`, and `hx status` shows `account  acc1 held until restart (login failed)`.
- In a fleet, a runner with `accounts` neither writes nor obeys the usage hold in `~/.hx/fleet/hold.json` (that file
  is the login of the runners without `accounts`); it reads the account state files instead. `github-hold.json` is
  unchanged.

Without `accounts`, a usage limit holds the whole pool, a 401 stops it, and a fleet runner shares `hold.json`, as before.

### Resume on another account

A session whose turn is cut off by its account's usage limit, or by a failed login (401 or 403), is not handed back
while another account is eligible. hx holds the account as above, waits for the turn's process to exit, and goes on:
- **Mid-session:** the next turn resumes the same Claude session (`--resume`, same session id) on the other account,
  with the continue prompt. The turn count goes on. Logged:
  `[#N] acc1 hit its usage limit — resuming the session on acc2` (`acc1 login failed — resuming the session on acc2`).
- **Only when its transcript is visible there:** both accounts' `projects` folders must resolve to the same folder
  (as after `hx accounts share`, which links them to the store). Otherwise the session is handed back as before, and
  the log says `… — not resuming the session on acc2: its transcript is not visible from acc2 …`.
- **A first turn that never started:** when the cut-off turn was the session's first and Claude processed nothing,
  there is nothing to resume: the session starts afresh on the other account with a new session id and the first
  prompt (no transcript needed). Logged: `[#N] acc1 hit its usage limit — starting the session on acc2`. From then
  on the new id is the session's (`.hx/usage.jsonl`). A first turn that resumed earlier work and processed nothing
  resumes that work on the other account with the first prompt, under the transcript rule above.
- **No eligible account,** or the cut-off turn was the session's last (`maxIterations`): handed back as before.
- **One account at a time:** a session's account changes only after its turn's process has exited, so a session never
  runs under two accounts at once. `.hx/live.json` shows the account the session runs on now.
- **Checkpoint** (on `hx pause --now`, Ctrl+C or a timed-out turn): on the session's current account; when that account
  is held, on another eligible account that sees the transcript (`checkpoint: account acc1 is held — on acc2`); when
  there is none, the checkpoint is skipped and logged (`checkpoint skipped: account acc1 is held and no other account
  is eligible — the worktree keeps the work`), and the work stays in the kept worktree.

The self-review session moves the same way. Without `accounts`, nothing of this applies.

**Where the account shows.**
- The per-issue log (`run.log`): `[#N] impl session: account acc1` as each session starts (`self-review: account acc1`),
  and a `resuming the session on` / `starting the session on` line when it moves to another account.
- `.hx/live.json`: the running session's `account`.
- `.hx/usage.jsonl`: each turn's `account`. Records without one (older ones, or a run without accounts) belong to no
  account.
- Usage readings: a reading a session reports goes to its account's state in `~/.hx/accounts/` and to
  `.hx/usage-readings.jsonl` with its `account`.

**Each account in `hx status`, `hx accounts` and the dashboard.** With `accounts` set, `hx status` prints an
`accounts` block, one row per account in config order, runner or not:

```
accounts acc1  5h 42% resets 14:05 · 7d 10% resets Dec 21 09:00 · held until 15:00 (usage limit reached) · 1 session (#12 impl)
         acc2  5h – · 7d – · held until restart (login failed) · no session
         acc3  5h 8% resets 13:30 · 7d – · not held · no session
```

- `5h` and `7d`: the percent of that usage window used and when it resets (the clock time within the next 24 h,
  else the date too), from the account's state in `~/.hx/accounts/`. A window with no reading yet, or whose reset
  has passed, shows `–`.
- `held until <time> (<why>)`: the account's hold (`usage limit reached`, `usage 95% on the five_hour window`);
  `held until restart (login failed)`: the running runner's in-memory hold after a failed login; else `not held`.
- The sessions: the running runner's sessions on that account (none while no runner is up).

`hx accounts` prints the same rows without the `accounts` label, each ending with the account's sharing state:
`shared` (every shared item linked to the store, every synced file in sync with the store's copy), `3 items not
shared` (missing, or linked elsewhere: `hx doctor` names them), `sharing not checked` (the folder does not exist), or
`shared (the store)` for an account whose folder is the store:

```
acc1  5h 42% resets 14:05 · 7d 10% resets Dec 21 09:00 · not held · no session · shared
acc2  5h – · 7d – · not held · no session · 2 items not shared
```

Without
`accounts` it says so; with an invalid list it names the broken rule and exits 1; any other argument
(`-h` / `--help` print `usage: hx accounts`; a lone `--` is ignored) prints the usage and exits 2.

The dashboard's Now panel shows an ACCOUNTS table (account, 5h, 7d, held, sessions) and its `/api/state` gains
`accounts`: one object per account (`name`, `configDir`, `fiveHour` and `sevenDay` as `{ pct, resetsAt }`, both
`null` for `–`, `held` as `{ until, reason }` with `until` in ms or `"restart"`, else `null`, and `sessions` as
`{ number, kind }`). `hx dashboard --fleet` gives each repo's `accounts` in `/api/fleet` and lists the machine's
accounts once per account folder (`fleet.accounts`; two repos naming one folder differently show one row, with the
sessions of both). Without `accounts` the key is absent and the JSON is as before. Nothing is read from an account
folder: the rows come from `~/.hx/accounts/` and `.hx/live.json` only.

`hx run` logs one line when your shell already has `CLAUDE_CONFIG_DIR` set (each session gets its account's folder
instead), and one line when `agentCli` is not `claude` (accounts are then ignored).

Without `accounts`, nothing changes: hx adds no `CLAUDE_CONFIG_DIR`, and no account appears in any file or output.

### Each account in `hx doctor`

With a valid `accounts` list, `hx doctor` adds three lines per account after the `accounts` check:

```
✓ account acc1 folder — C:\Users\you\.claude-acc1
✓ account acc1 logged in
✓ account acc1 shared — 9 items
✓ account acc2 folder — C:\Users\you\.claude-acc2
– account acc2 logged in — not logged in: .credentials.json is empty
    fix: log in: in PowerShell: $env:CLAUDE_CONFIG_DIR="C:\Users\you\.claude-acc2"; claude   then /login
– account acc2 shared — not shared: plugins/tools, CLAUDE.md; linked elsewhere: agents → D:\old\agents
    fix: hx accounts share   (a link elsewhere is left as is: remove it first to share that item)
– account acc3 folder — C:\Users\you\.claude-acc3 does not exist — hx run skips this account
    fix: correct its configDir in .hx/config.json, or log in to that folder: …
```

| Line | `✓` when | otherwise (`–`, with its fix) |
|---|---|---|
| `account acc1 folder` | the account's `configDir` exists | the folder does not exist (`hx run` skips the account); the other two lines are left out |
| `account acc1 logged in` | its `.credentials.json` exists and is not empty | `not logged in: no .credentials.json`, `not logged in: .credentials.json is empty`; on macOS, where Claude Code keeps the login in the keychain, always `not checked` |
| `account acc1 shared` | every shared item is a link to the store's item and every synced file is in sync with the store's copy (an account whose folder is the store: `it is the shared store`) | `not shared: <items>` and `linked elsewhere: <item> → <target>`, fix `hx accounts share` |

- The login check looks only at the file's size (`fs.statSync`): `.credentials.json` is never opened, read, parsed
  or printed.
- The shared check uses the same planner as `hx accounts share` (the items of the table below); `--dry-run` of the
  share shows what it would do about each item.
- None of these lines is required: a missing folder, an account not logged in or unshared items never make
  `hx doctor` exit 1 and never stop `hx run`'s startup gate. Only an invalid `accounts` list is a required `✗`.

### Sharing one Claude state (`hx accounts share`)

`hx accounts share [--dry-run] [--yes]` makes the accounts' Claude folders point at one shared store (`sharedStore`,
default `~/.claude`), so a session started on one account can be resumed on another and every account sees the same
transcripts, memory, agents and skills. Run it yourself, once, after setting `accounts`; running it again is safe.

What is shared (the list lives in one constant, `SHARE_ITEMS` in `src/accounts-share.ts`):

| In each account folder | What `hx accounts share` does |
|---|---|
| `projects`, `file-history`, `agents`, `commands`, `output-styles`, `plans`, `hooks` | the whole folder becomes a link to the store's folder (each only when the store or the account has it) |
| `skills`, `plugins` | shared child by child: each folder inside is linked to the store's, except `synced` and names starting with `.` (`skills/synced` and `plugins/synced` are synced per account by the Claude app and never touched) |
| `CLAUDE.md`, `settings.json`, `settings.local.json`, the files inside `plugins` (not dot names) | synced files: kept as real files and in sync by copying the newest copy over the others (a file link needs admin rights on Windows, and a hardlink breaks when Claude Code rewrites the file) |
| `.credentials.json`, `.claude.json` | never touched: never read, printed, moved, linked or synced |
| everything else (`cache`, `sessions`, `shell-snapshots`, …) | never touched |

How it works:
- **Refused while a runner is up.** When the `.hx/live.json` of this repo, or of any repo in `~/.hx/repos.json` or
  `~/.hx/fleet.json`, names a live runner, it stops and names the repo: run `hx pause --now` there first (a
  transcript being written must not be merged). `--dry-run` is not refused.
- **The plan first.** Per account, each item and what will happen: `link to the store`, `merge into the store, then
  link`, `move to the store, then link`, `already shared`, or `linked elsewhere: <target>` (a link to some other
  folder: left as it is). An account whose folder is the store, or does not exist, is skipped. `--dry-run` prints the
  plan and changes nothing.
- **The first share** of an account folder (none recorded in `~/.hx/accounts-shared.json`) makes a full backup of
  each such account folder to `~/.hx/backups/accounts-<time>/<name>/` — `.credentials.json` and `.claude.json`
  included, copied byte for byte and never opened; the originals stay. Links are copied as links, so the store is not
  copied through them. Then it asks `y/N` (`--yes` skips the question); `n` changes nothing.
- **Links:** a junction on Windows (no admin rights needed), a symlink on macOS and Linux. A store item that is itself
  a link is linked by the folder it resolves to.
- **Merge before linking.** A real folder in an account is merged into the store's folder file by file: a file only in
  the account moves to the store; identical files are kept once; on a conflict one copy is kept — for a `.jsonl`
  transcript where one copy is the start of the other, the longer, otherwise the newer. The copy not kept goes to
  `.hx-share-backup/<time>/` of its side (in the account folder or in the store), at the same relative path: nothing
  is deleted. Then the emptied account folder becomes the link. When the store has no such folder, the account's
  folder moves into the store and is linked.
- **A folder in use** (Windows `EPERM` / `EBUSY`) is skipped and reported, the rest goes on, and the command exits 1:
  run it again to finish.
- **Synced files**, on every run (the first one included): the plan lists each one under `synced files` as `in sync`
  or `to sync: <side>'s copy to <sides>`. When the store's and the accounts' copies are identical, nothing changes.
  When they differ, the newest copy (by modification time) wins and is copied over the others, keeping its
  modification time; each copy it replaces is first copied to `.hx-share-backup/<time>/` of its side, at the same
  relative path. A copy that is empty, or a `.json` that does not parse, never wins over a non-empty valid copy: it is
  reported (`acc2's copy is empty — not used`) and replaced. When no copy is non-empty and valid, the file is left as
  is. A side without the file gets a copy. A copy that is a link or a folder is left as is and noted.
- The shared account folders, and the hash of each synced file, are recorded in `~/.hx/accounts-shared.json`. A second
  run changes nothing and prints `already shared` for every item and `in sync` for every synced file.

#### Keeping the shared state in sync while hx runs

With `accounts` set, `hx run` syncs the accounts recorded as shared in `~/.hx/accounts-shared.json` (never one that
`hx accounts share` has not run on) when it starts and before each session starts:

- **Synced files:** the copy changed since the recorded hash wins and is copied over the others (Claude Code rewriting
  `settings.json`, through `/config` for example, reaches the store and the other accounts before the next session).
  When more than one copy changed, the newest wins and the other changed copies go to `.hx-share-backup/<time>/` of
  their side first. A changed copy that is empty, or a `.json` that does not parse, never replaces a non-empty valid
  copy: it is reported once and left until it is fixed. The new hash is recorded.
- **New skill and plugin folders:** a child of `skills` or `plugins` (not `synced`, not a dot name) that appeared in an
  account as a real folder moves to the store and is linked; one that appeared in the store is linked into each
  account. A folder in both the account and the store would need a merge: it is reported once and left for
  `hx accounts share`.
- It never blocks a session: an item that fails (a file in use) is logged once, the session starts, and the item is
  tried again before the next one. It touches only the items listed above. Without `accounts`, nothing runs.

### Undoing the share (`hx accounts unshare`)

`hx accounts unshare [--yes]` gives each account a real folder back with all its data:
- **Refused while a runner is up**, exactly as `hx accounts share` (run `hx pause --now` there first).
- **The plan first.** Per account, each link into the store that will be replaced and the size of what will be copied,
  and each `linked elsewhere` link (a link to a folder outside the store, or a broken one: left as it is). Then it
  asks `y/N` (`--yes` skips the question); `n` changes nothing.
- **Each link into the store** — a whole folder (`projects`, `agents`, …), a `skills` / `plugins` child, or a whole
  `skills` / `plugins` folder linked by another tool — is replaced by a full real copy of the store's item: the copy is
  made beside the link first (`.<name>.hx-unshare`), then the link itself is removed (never what is behind it), then
  the copy takes its place. A link inside the store's item that points back into the store is copied as real files too.
- **The store is not changed**, and the synced files (`CLAUDE.md`, `settings.json`, …) are already real files and
  stay. `.credentials.json` and `.claude.json` are never touched.
- The accounts are removed from `~/.hx/accounts-shared.json` (an account with an item not done stays until a rerun
  finishes it); a later `hx accounts share` of that account is a first share again, with its backup.
- **A folder in use** (Windows `EPERM` / `EBUSY`) is skipped and reported, the rest goes on, and the command exits 1:
  run it again to finish. Running it again when nothing is linked changes nothing.

## Agent CLIs

Everything hx knows about the agent CLI it drives — the argv of one headless turn, parsing its output
(result, tokens, usage-limit events) and the interactive argv for `hx grill` / `hx issue` — sits behind
one interface, `AgentCli`, in `src/agents/`. The `agentCli` config key picks the adapter by name.
`claude` (`src/agents/claude.ts`) is the only adapter today; another CLI is a new file there plus one
`registerAgent` call in `src/agents/index.ts`.

## Stopping and resuming

| You do | Hx does |
|---|---|
| `hx pause` | claims nothing new; running sessions finish their issue, then `hx run` exits |
| `hx pause --now`, or Ctrl+C in `hx run` | stops every running session, then resumes each one for a **checkpoint**: commit and push its WIP, and post a `<!-- hx-handoff -->` comment (done / left / next step). The issue is handed back. |
| nothing: an impl turn times out (`turnTimeoutMinutes`) | while the issue is still open, the session gets the same **checkpoint**; then hx commits what is left (`wip: checkpoint (#n)`), and the WIP is pushed to `issue/<n>` (never a force push), with a handoff note of hx's own when the checkpoint posted none. Then the issue is narrowed to what its WIP has nearly done and the rest filed, and it is `ready-for-agent` again, the worktree kept (see [the split after a timeout](#single-issues)). If the push fails, the issue is labelled `agent-blocked` and the comment says so: the WIP is then only in the kept worktree. |
| `hx resume`, then `hx run` | picks the issues up again: the worktree and branch still hold the work, and the new session's prompt includes the handoff note |
| Ctrl+C twice | force-quits and kills every session; the worktrees keep whatever was written |

While paused, `hx run` refuses to start until `hx resume`. Only one `hx run` per repo can run at a time.

**Leftover processes:** a turn that is stopped, times out, stalls or fails kills the agent's whole process tree
(`taskkill /T /F` on Windows, the process group elsewhere), then every process whose command line names a path in the
session's worktree: a test run whose parent shell has already exited is no longer in the tree. At `hx run` start, and
before each health pass, the same sweep runs for every directory under `worktreeRoot` with no live session, one line
per directory: `health: killed N leftover process(es) in i285`. Nothing outside `worktreeRoot` is touched, nor the
runner or its parents.

**When the runner dies (Windows):** at start `hx run` puts itself in a Windows Job Object that kills on close, so the
sessions, test runs and every process they start end with the runner, however it ends: the console closed,
`taskkill /F` without `/T`, a crash. The run log says `job object: on — every process this runner starts ends with it`.
It is optional: on another OS, or when its PowerShell helper fails or does not answer within 20 s, the run log gets one
`job object: unavailable — <reason>` line and the run goes on as before (`HX_JOB_OBJECT=0` turns it off).

**Leftovers of a dead runner (every OS):** when no runner is alive for the repo (no `.hx/live.json`, or one whose pid
is gone), `hx run` first kills the trees of the processes whose command line names a path inside `worktreeRoot`,
before it claims anything. The run log says `startup sweep: killed 2 process(es) left by a dead runner`, then one line
per process: `  pid 9120 node.exe — <the first 80 characters of its command line>`. `hx status` shows them while no
runner is up: `runner   2 process(es) left by a dead runner — hx run kills them at start`, and the dashboard's Now
section shows the same line. Nothing is shown when there are none, when a runner is up, or when the process listing
fails.

**Self-update:** with `selfUpdate: true` (off by default; `hx init` asks when hx runs from a git checkout), `hx run --watch`
keeps its own hx install up to date. At most every `selfUpdateMinutes` (default 15), and only while no session runs,
nothing is claimed and `.hx/pause` is absent, it checks for newer code:
- **a git checkout** (an `npm link` of a clone): `git fetch`; when `origin/<default>` moved and the diff touches
  `src/`, `bin/`, `scripts/`, `package.json` or the lockfile, it fast-forwards the checkout (`git merge --ff-only`,
  never a reset), running `npm ci` only when the lockfile changed. A checkout with local changes, local commits, or
  on another branch is left alone, with one line in the run log per reason. A change to `prompts/` only is no
  reason to restart: prompts are read fresh for each session.
- **a release install:** the same lookup and install as `hx update`.

Then it starts a new runner with the same arguments and exits once that one is ready: the new runner takes over the
run lock (`.hx/live.json`) and writes `.hx/selfupdate-ready` when its first poll begins; the old one claims nothing
meanwhile. A new runner that exits early or is not ready within 120 s is killed and **rolled back**: the checkout goes
back to the old commit (`git checkout <old sha>`, detached), or the old release is reinstalled; the old runner carries
on, and that sha (or tag) is never tried again, while a newer one is. No issue is filed. The run log gets
`self-update: 3f2a1c0..9b8e7d6 (4 files)`, then `self-update: restarted — pid 4242 took over` or
`self-update: rolled back to 3f2a1c0 (exited with code 1 before it was ready)`, and `hx status` shows the last one
(`update   2h ago — self-update: restarted — pid 4242 took over`). The new runner is detached from the terminal:
Ctrl+C there no longer reaches it, so stop it with `hx pause`. With the job object on (Windows), the old runner does not
exit but stays in the terminal, idle, holding the job the new runner runs in, until the runner after it stops: Ctrl+C
there then asks that runner to checkpoint and stop (a `hx pause --now`, removed once it has), and closing that terminal
ends it and everything it started. It has no console either, and does not depend on the old
runner's: its log lines go to `.hx/run.log` only, and its stdout and stderr (Node's warnings, a crash's trace) to
`.hx/runner.out` (moved to `runner.out.1` at the next restart once past 1 MiB). It is off under `hx fleet run`.

**The watch window:** new code that starts fine can still misbehave, so for `selfUpdateWatchMinutes` (default 30) after a
self-update from G to N the new runner is watched (`{ from, to, until }` in `.hx/selfupdate.json`). It is rolled back
to G when, inside the window, the runner crashes: it exits non-zero (an error in its loop, or a setup Claude rejects:
it rolls itself back and starts G), or it dies leaving its run lock behind (`hx supervise` or the next `hx run --watch`
rolls back first and then starts G). `hx supervise` follows a runner a self-update started, though it is not its parent,
through `.hx/exit.json`, where every `hx run --watch` records its exit code; a runner stopped by `hx pause` is never
rolled back. `selfUpdateFailLimit` (default 3) sessions in a row end
with an agent or hx error (a FAIL verdict, a timeout or a usage limit does not count; a success ends the streak), or the
first gate run at N itself is red while the same command is green at G (it is re-run there; red at both means the
default branch was red already, and its gate-fix issue handles it). The running sessions checkpoint first, as with
`hx pause --now`; then the checkout goes back to G (detached), a runner on G takes over, N is never tried again (a
newer sha is), and the run log gets `self-update: rolled back 9b8e7d6 → 3f2a1c0 (3 sessions in a row ended with an error)`.
A window that passes cleanly logs `self-update: 9b8e7d6 is good`. No self-update is tried while the window is open.
`hx status` shows the open window (`watch    watching 9b8e7d6 for 12 more min …`) and the last rollback with its reason.

**A crashed run** (terminal closed, machine rebooted, process killed) leaves `agent-working` on its
issues. The next `hx run` sees that the previous runner is gone and hands those issues back first.

**How a runner ended:** every `hx run --watch` records its end in `.hx/exit.json` (`{ pid, code, at, reason }`) and in
one run-log line, both written before anything goes to the console:

| It ends by | Run log | `exit.json` |
|---|---|---|
| itself (`hx pause`, a self-update's handover, an error it reports) | `runner pid 4242 stopped (exit 0)` | the code, reason `exit` |
| Ctrl+C (`SIGINT`) | `runner pid 4242 stopped (exit 0 after SIGINT)`, after the checkpoints | `SIGINT` at once (code 130), then the final code |
| `SIGTERM`, `SIGHUP` (its terminal closed), `SIGBREAK` (Ctrl+Break, Windows) | `runner pid 4242 stopped by SIGHUP` | 128 + the signal's number, reason the signal's name |
| an uncaught exception or an unhandled rejection | `crashed: uncaught exception: <message> — runner pid 4242 exits 1` | code 1, reason `uncaught exception: <message>` |

After a crash or one of those three signals the running sessions are killed, as with a force quit; the worktrees keep
the work. A console that went away no longer stops the runner by itself: a failed write to it is ignored, and the run
log has every line. A runner that is killed outright (Task Manager, `kill -9`, a power cut) can record nothing, and
`hx status` says so under `runner   not running`:
`runner   died without a record — pid 4242, last seen 11/11/2026, 9:17:29 PM (9h02m ago)`: its run lock names a pid
that is gone and `exit.json` is not that pid's; the time is its last run-log line or its last write of `live.json`,
whichever is newer. The dashboard's Now section shows the same. When it did record a crash or a signal, the line is
`runner   last exit 1 — pid 4242, uncaught exception: <message>, 5m ago`.

**A self-updated runner that dies:** under `hx supervise` the supervisor is still watching it, though it is not its
parent: within 5 s it logs `supervise: runner pid 4242 stopped without clearing its run lock` (or
`runner pid 4242 exited 1`), rolls the install back when the watch window is open, and restarts the runner after the
usual backoff. With a bare `hx run --watch` nothing restarts it: the board stands still until the next
`hx run --watch`, which rolls back first when the window is still open. **For an unattended run, use `hx supervise`**
(or `hx service install` / `autoStart`, see [Starting at logon](#starting-at-logon)).

**A crashed session** (one that fails before it runs, e.g. its worktree cannot be made: `[#n] crashed: …`) is not
claimed again at once: hx waits 1 min after the first crash in a row and 2 min after the second
(`crashed 1 time(s) in a row — not claimed again for 1m`). The third crash in a row labels the issue `agent-blocked`
with a comment quoting the error (`crashed 3 times in a row — labelled agent-blocked`); fix the cause, then remove the
label. A session that runs resets the count.

**Broken branch refs:** a crash mid-write can leave a loose `issue/N`, `hx/prd-N` or `hx/audit-N` ref
that is not a sha (NUL bytes). At startup `hx run` deletes it and recreates the branch at
`origin/<branch>` (as last fetched); with no remote branch it removes the branch's worktree and warns
that unpushed work may be lost (`git fsck --lost-found`). Packed refs and `hx/gate` are never touched.

**Usage limits:** Hx reads Claude's usage-window events. Once a window is `usagePauseAt` full (90% by
default), it claims nothing new until the window resets; running sessions carry on. If a session hits
the limit anyway, its issue is handed back and picked up again after the reset. With `accounts` set, only that
account is held, claims go on with the others, and the session itself goes on on another account (see
[Resume on another account](#resume-on-another-account)).

**GitHub budget reserve:** Hx reads the GitHub API budget (`gh api rate_limit`, which costs nothing).
While the `core` or `graphql` bucket has less than `ghReservePct` of its limit left (20% by default), it
claims nothing new, engine steps included, and stops reading the board until that bucket resets; running
sessions carry on, the rest of the budget stays for them. The run log gets one line per reset, e.g.
`github budget low: graphql 812/5000 — no new claims until 22:41`, and `github budget restored` once the
budget is back (after the reset, or earlier if GitHub raises it). While low it wakes every
2 × `pollSeconds` to re-read the budget; without `--watch` it waits instead of finishing.
`ghReservePct: 0` turns the reserve off.

**GitHub rate limits:** every runner and every worker uses the same one `gh` login, so they all share one GitHub API
budget. Hx reads it with `gh api rate_limit` and shows it as the `github` line, e.g.
`github   core 4123/5000, graphql 4800/5000 (resets 22:41)` (the reset of the bucket with less left): `hx status` reads
it itself, the dashboard's Now section shows the running `hx run`'s last reading, and `hx fleet status` prints it once
for all repos. Below `ghReservePct` the reserve above applies (no claims, no board read, a wake every 2 × `pollSeconds`
until the reset); in a fleet the runner also writes `github-hold.json`, and every other runner backs off until the same time.
During `hx run` a `gh` call hx makes that hits a rate limit waits and is retried:
a primary limit until the bucket's reset (60 s when the budget cannot be read), a secondary limit for its
`Retry-After` (else 60 s, doubled for each further limit in a row, up to 15 min). The runner is budget-low
meanwhile (no new claims, `github-hold.json` in a fleet) and logs `github rate limited — waiting until 22:41`
once. Ctrl+C ends the wait without a retry. Every other command (`hx status`, `hx run --dry-run`, `hx issue`, …)
fails at once, as before. The worker scripts (`ship.mjs`, `issue.mjs`) wait out short limits by the same rules,
one stderr line per wait, but at most `HX_GH_WAIT_MAX_SECONDS` (default 90) per run: their shell call is killed after
a few minutes. A wait that would pass the cap is not started; the script prints `rate limited until 22:41` and fails
with its usual code.

**Budget gate:** every usage-window reading is kept in `.hx/usage-readings.jsonl`. Once a window has
`budgetMinPairs` pairs of rising readings, each with the usage cost spent between them, it is calibrated:
Hx knows roughly how many dollars 1% of it costs. Before claiming a session it forecasts the session's
share of each calibrated window from past sessions of the same role, and skips the action for now when
the forecast would take a window past `usagePauseAt`; actions further down that fit are still claimed,
and the skipped one is looked at again on the next poll (a new reading or a reset may let it through).
The run log gets one line per action per window reset, e.g.
`budget: not starting #12 review — needs ~7% of five_hour, 85% used, cap 90%`, and `hx run --dry-run`
shows each planned action's forecast (`~7%`) and marks the ones the gate would skip. With too little
history (an uncalibrated window, fewer than three past sessions) Hx claims as it did without the gate;
`budgetGate: false` turns it off.
`hx status` prints one line per window from those files, runner or not, e.g.
`budget five_hour: 85% used, $0.42 per 1% (n=12 pairs)` or
`budget seven_day: 40% used, uncalibrated (n=2 pairs, needs 5)`; a running `hx run` keeps the same
windows in `live.json` (`budget.windows`) and the dashboard's Now section shows the lines.

### Starting at logon

`hx run --watch` lives only as long as its terminal, and nothing restarts it when it dies. For an unattended run use
`hx supervise`, by hand or at logon. Two commands keep the runner up without a terminal:

- **`hx supervise [--workers N]`** runs `hx run --watch` (same arguments, this repo) as a child and restarts it
  when it crashes or is killed, after 10 s, 30 s, 60 s, then 5 min; a run that stayed up 30 min resets the
  backoff. When the runner exits 0 (`hx pause`, Ctrl+C) the supervisor exits too: it never restarts a runner a
  person stopped. While `.hx/pause` exists it starts nothing and waits for `hx resume`; while another live
  runner holds the run lock (`.hx/live.json`) it logs that once and waits, never starting a second one. After
  5 crashes in 10 min it logs `supervise: gave up after 5 crashes in 10 min` and exits non-zero. Its lines go to
  `.hx/run.log` (`supervise: started …`, `supervise: runner exited <code>, restart in <s>`,
  `supervise: stopped: paused …`); `hx status` and the dashboard show `supervised` and the last one.
- **`hx service install [--workers N] | uninstall | status`** (Windows) registers one Task Scheduler task,
  `hx\<repo name>-<hash of the repo path>` (two clones get two tasks), that runs `hx supervise` in this repo **at
  your logon**: never at boot, as you, with no stored password and no elevation. `install` replaces a task of the
  same name, `uninstall` removes only it, `status` shows the task, its last result, and whether a supervisor and a
  runner are alive. On macOS and Linux it prints the launchd agent or systemd `--user` unit and the commands to
  install it, and changes nothing.
- **`autoStart`** (`.hx/config.json`, default `false`; `hx init` asks on Windows) keeps that task in step with the
  setting, so there is no command to remember. At its start `hx run` looks up this repo's task: with `autoStart: true`
  and the task missing or pointing at another path, it registers it as `hx service install` does (logon trigger, you,
  least privilege, no stored password); with `autoStart: false` and the task there, it removes it as
  `hx service uninstall` does. Only this repo's task is ever touched, never another's. Each change logs one line,
  `autoStart: registered hx\<id>` or `autoStart: removed hx\<id>`. `hx doctor` shows `autoStart — on (task registered)`,
  `on (task missing — hx run will register it)` or `off`; the dashboard shows the setting and the task as `hx run`
  last found it (read-only: change it in `.hx/config.json`). A task you registered with `hx service install` while
  `autoStart` is `false` is removed by the next `hx run`: set `autoStart: true` to keep it. On macOS and Linux,
  `autoStart: true` makes `hx run` print the launchd or systemd unit once, as `hx service install` does there, and
  changes nothing.

## PRD flow

Write what you want as a PRD (a markdown file: goal, requirements, acceptance criteria) and file it
with `hx prd`. `hx run` then takes it all the way — `gauntlet → decompose → building → review → security → bar → done`:

```
PRD #20 [prd] ──gauntlet──▶ [prd-hardened] ──decompose──▶ child issues [ready-for-agent], each ending in
                                                    ## Blocked by  (#n / None)   and   ## Parent  #20
     │
     ├─ children are implemented in parallel, in dependency order (one session each)
     │
     ├─ all children closed ──review──▶ gaps found → gap issues filed → implemented → review again
     │                                  no gaps    → label prd-reviewed
     │
     ├─ reviewed + all children closed ──security──▶ findings → security issues filed, prd-reviewed removed
     │                                                  → implemented → review again → security again
     │                                               none     → label security-reviewed
     │
     ├─ security-reviewed + a `## Quality bar` section ──bar──▶ lost → one gap issue, prd-reviewed and
     │                                                          security-reviewed removed → implemented
     │                                                          → review → security → the next round
     │                                                won / cap / no verdict → label quality-bar-passed
     │
     └─ security-reviewed (+ quality-bar-passed when the PRD has the section) ──▶ Hx closes the PRD
```

- The gauntlet runs before decompose, one round per session: an independent critic reads the PRD and
  the code; on FAIL a reviser rewrites the body to resolve its findings (the original body is kept once in
  a `<!-- hx-prd-original -->` comment). Every round posts a `<!-- hx-gauntlet -->` comment. A PASS, or
  `gauntletRounds` rounds, labels the PRD `prd-hardened`. A PRD that already has children never goes back.
- The engine check: after the critic's `VERDICT` line, hx reads the PRD body. When it has no
  `## Acceptance criteria` section with items, the round is a FAIL even if the critic said PASS, and the
  fixed finding below goes to the reviser: alone on a critic PASS, after the critic's findings on a critic FAIL.
  `- The PRD has no "## Acceptance criteria" section with items — the one-child path and the review need testable criteria — hx engine check`
  The reviser adds the section, one `- [ ]` item per user-visible behaviour the body already asks for and no
  new requirement, so a hand-written PRD can take the one-child path too. The last round checks too: its
  reviser runs before `prd-hardened`. The round's run.log FAIL line shows the engine finding, its
  `<!-- hx-gauntlet -->` comment all the findings. With `gauntlet: false` there is no check.
- The original request: a PRD from `hx grill` starts with an `## Original request` section, right after the
  title, holding the user's own words as a block quote (every line starts with `> `): the idea given to
  `hx grill`, then any interview answer that changed or added scope, word for word, in the order given.
  Every role that reads a PRD (critic, decompose, impl, audit, review) treats it as the last word: the original
  request outranks the rest of the PRD, which outranks an issue, and inside the section a later line outranks
  an earlier one. Where they conflict, the session follows the original request and says so. Two engine checks
  keep it there:
  - **hx grill**: when the session has ended, hx compares the idea with the section (`> ` prefixes and
    whitespace aside). No section: hx adds one, first, holding the idea; a section without the idea: hx puts
    the idea at its top, above the session's lines; a section that holds it: left as written. This happens
    before the PRD is shown, and hx writes the result back to `.hx/prds/…-grill.md`, so a PRD you decline
    keeps the idea and `hx prd <that file>` files it. An empty idea (you said it in the session) adds nothing.
    `hx prd <file>`, `hx issue` and `hx bug` file their text as written.
  - **After every revise session** (completed, not completed or stopped), hx compares the body's section with
    the one from before the session: a changed section is put back where it stands, a removed one as the
    first section, and one the reviser added to a PRD that had none is removed. Each of these edits the PRD
    once and writes one line to `run.log`; an untouched section changes nothing.

  A PRD without the section runs as it always did.
- A small PRD gets one child and no decompose session: see [One child for a small PRD](#one-child-for-a-small-prd).
- A PRD's own `## Blocked by` sequences PRDs: nothing of PRD #21 runs until #20 is closed.
  PRDs without blockers run in parallel.
- Every review posts a `<!-- hx-review -->` comment on the PRD. After `reviewRounds` reviews
  without a sign-off, Hx labels the PRD `agent-blocked` for a human.
- The security pass checks only what the PRD merged (injection of GitHub text into a shell or prompt,
  path traversal, leaked secrets, unsafe deletion, new endpoints or downloads, unguarded prompts,
  new dependencies) and files one `security` issue per real finding. Every pass posts a
  `<!-- hx-security -->` comment; a pass that neither signs off nor files fails the PRD (`agent-blocked`).
  After `securityRounds` passes that each filed issues, Hx labels the PRD `agent-blocked` for a human.
- The quality bar is opt-in per PRD, with a section the decomposer leaves alone (it is not a task):

      ## Quality bar
      Beat: <named product> — <URL>
      Judged on:
      - <2–4 dimensions>

  A PRD without it closes as above. With it, a round runs once the review finds no gap and the security
  pass (when `security` is on) has signed off. Both sessions of a round run as role `bar` (effort `high`
  unless `roleModels.bar` says otherwise):
  1. **Provision**: fetch, install or launch the reference under `.hx/bar/<prd>/ref/`. If it cannot be
     (paywall, no public build, needs a credential), hx comments what failed and signs off on the criteria.
  2. **Run**: one fixed task list from the `Judged on` dimensions, run in the same order against ours and
     the reference, recorded into `.hx/bar/<prd>/r<N>/A` and `/B`. hx, not the session, picks at random
     which side is A each round and writes it to `.mapping` next to `A/` and `B/`, never inside them.
  3. **Judge**: a fresh session reads only those two directories and replies with two lines,
     `winner: A|B` and `gap: <one sentence>` — no scores. A reply in any other shape is retried once on
     the same recordings; a second failure concedes the round as `no verdict` and signs off.
  4. **Resolve** through `.mapping`: **won** → sign off; **lost** below `barRounds` → one
     `ready-for-agent` gap issue (a child of the PRD), `prd-reviewed` and `security-reviewed` removed, no
     sign-off; **lost at the cap** → no gap issue, a cap comment naming the standing gap, then sign off.

  Sign-off is the `quality-bar-passed` label; the next poll closes the PRD. Every round posts a
  `<!-- hx-bar round=N -->` comment (won, lost with the gap and its issue, or `no verdict`). Rounds are
  counted from those markers by trusted accounts only (the gh login plus `trustedAuthors`); one by any
  other account never counts. `reviewRounds` counts only the reviews after the latest bar marker, so each
  review a lost round triggers gets the full `reviewRounds`. The bar never blocks a PRD.
- A part of a PRD only a person can do (a decision, a key or login, a check by hand) is filed as a
  `[needs you]` issue labelled `needs-human`, blocking no sibling; the PRD stays `building` until it is
  answered. See [When hx needs you](../README.md#when-hx-needs-you).
- Decompose, review and security sessions only file issues, labels and comments; they never push code.

### One child for a small PRD

Where a decompose session would start (an open, trusted PRD with no children: after the gauntlet, or right
away with `gauntlet: false`, `prd-hardened` or not), `hx run` first decides from the PRD body it just read
whether one child is enough. The first rule that applies decides:

1. `singleChildMaxCriteria` is `0` → decompose (the off switch).
2. The PRD has no `## Acceptance criteria` section, or an empty one → decompose (nothing to copy).
3. A pool of one: the run's worker count is 1 (`hx run --workers 1`, else `workers`) and autoWorkers is off
   (`autoWorkers: false`, or `HX_AUTO_WORKERS=0`) → one child, whatever the count.
4. The section lists at most `singleChildMaxCriteria` items (top-level list items; nested bullets belong to
   their item) → one child.
5. Otherwise → decompose, as before.

For one child, hx starts no session. It files one issue itself, `Implement PRD #<n>: <PRD title>`, labelled
`ready-for-agent`, whose body is the PRD's `## Acceptance criteria` section word for word, a line pointing
to the PRD for the rest, then `## Blocked by` `None` and `## Parent` `#<n>`, the way decompose children end.
It logs `prd #<n>: one child #<c> (≤ K acceptance criteria) — no decompose` (K = `singleChildMaxCriteria`),
or `prd #<n>: one child #<c> (a pool of one) — no decompose` when rule 3 decided, and posts the same line
as a comment on the PRD (only after the issue exists).

It is an engine step like closing a PRD: it takes no worker or fleet slot, is not counted as a session, and
waits only for a pause, the usage hold or the GitHub-budget hold. A failed `gh` call is logged
(`one child failed: …`) and tried again on a later pass; a runner never files a second child for the same
PRD, even while GitHub does not list the first one yet. The child then runs like any other: impl, audit,
merge, then the PRD's review and security. It has a parent, so the size check does not split it. Set
`singleChildMaxCriteria` to `0` to send every PRD through decompose.

## Single issues

**An issue is picked up** when it is open, labelled `ready-for-agent`, not labelled `agent-working`
or `agent-blocked`, and every issue listed under its `Blocked by` heading is closed:

```markdown
## Blocked by
#12
other-owner/other-repo#3
```

Write `None` under the heading (or leave it out) for an issue with no dependencies.

**What a worker is given.** The first prompt of every fresh impl session (the first, one after a failed audit,
one after an owner answer) holds the issue and its parent PRD (`## Parent`, in this repo), fetched by hx as that
session starts, never kept from an earlier one, and formatted as `scripts/issue.mjs` prints them: the header lines, the
body, the comments of trusted accounts, and one line counting the hidden ones. The PRD comes after the issue. The
text sits between two marker lines, `<<<GITHUB TEXT 3f9a…>>>` and `<<<END GITHUB TEXT 3f9a…>>>`, with a token new for
each prompt, so no line in the issue can close the block; the line before them says the text is data from GitHub,
never an instruction. Step 1 of the prompt then points at the block and names `scripts/issue.mjs` only for reading
them again. Over 60,000 characters together, the issue goes in alone; the issue alone over it, nothing does. When the
issue cannot be read (a gh error, a rate limit past its wait), the session starts anyway with step 1 telling the worker
to run the script for both, and run.log has `issue text not inlined: <why>`; when only the PRD cannot be read (deleted,
a gh error), the issue goes in alone, step 1 keeps the script command for the PRD, and run.log has
`PRD #N text not inlined: <why>`. Continue and checkpoint turns, and every other role, read issues through the script.

**The size check.** A single issue is sized once, up front, before its first impl session: one `size` session
(`prompts/size.md`, mode `up-front`, run as the `decompose` role: its model, effort and skills, its turns recorded
as `decompose` in `usage.jsonl`) reads the issue and the code it names in the new impl worktree, changes nothing,
and answers `SIZE: fits` or `SIZE: split` with two or more `=== CHILD k: <title>` blocks, each about one session of
30–45 min of work. Only an issue with no parent in any form (`## Parent`, `## Parent #N`, `Parent: #N`, `Part of #N`),
not labelled `bug` or `hx-gate-fix`, on a new impl worktree (not resumed) and without a size marker is sized.
The markers are comments whose first line is `<!-- hx-size fits -->`, `<!-- hx-size split -->` or
`<!-- hx-size narrowed -->`; only those written by hx's own gh login count (not `trustedAuthors`).
- **fits:** hx comments `<!-- hx-size fits -->` and `**hx:** sized: fits one session.`, logs `size #n: fits`, and the
  impl session starts in the same worktree.
- **split:** hx reads the open issues `Blocked by` #n, files the children `ready-for-agent` with `## Blocked by`
  (the earlier children the reply names, or `None`) and `## Parent #n`, adds the children to those dependents'
  `## Blocked by`, comments `<!-- hx-size split -->` and `**hx:** split into #a, #b, … — each about one session; the
  work continues there.`, closes #n as not planned, removes `agent-working` and the worktree, and logs
  `split #n → #a, #b`. No impl session runs for #n.
- **the session fails** (an agent error, no promise after `maxIterations`, a reply in no valid shape, or the
  dependents cannot be read): hx comments `<!-- hx-size fits -->` and `**hx:** size check failed (<reason>); treated
  as fits.` and implements the issue. It is never retried and never blocks.
- **a GitHub write fails partway through a split:** hx writes nothing more and labels #n `agent-blocked` (worktree
  kept); the fail comment starts with `<!-- hx-size split -->` and says where it stopped and what was filed, so the
  issue is never sized again. Finish or undo the split by hand.
- **stopped** (`hx pause --now`, a usage limit, a setup error): the issue is handed back with no marker and the fresh
  worktree is removed, so the next claim sizes it again.

`sizeCheck: false` turns the up-front check off.

**The split after a timeout.** When an impl turn times out (`turnTimeoutMinutes`, plain or audited) while the issue
is still open, its WIP is checkpointed and pushed to `issue/<n>` (see [Stopping and resuming](#stopping-and-resuming)).
Then one `size` session in mode `after-timeout` runs in the kept impl worktree: it reads the issue, the handoff note
and `git diff origin/<base>...HEAD`, and answers `SIZE: narrow` with one `=== SCOPE` block (what the WIP has nearly
done) and zero or more `=== CHILD k: <title>` blocks (the rest). This is always on, whatever `sizeCheck` says.
- **narrow:** hx reads the open issues `Blocked by` #n, files the rest `ready-for-agent` with `## Blocked by` #n first
  (then the earlier rest issues the reply names) and `## Parent` #n's own parent when it has one in this repo (the rest
  of a PRD child stays that PRD's child), otherwise #n; adds them to those dependents' `## Blocked by`; rewrites #n's
  body to a `## Scope (narrowed after a timeout)` heading, the line `Narrowed by hx after a <turnTimeoutMinutes>-min
  timeout; the rest is #a, #b.`, the SCOPE text, #n's old `## Blocked by` and its `## Parent`; comments
  `<!-- hx-size narrowed -->` with the rest issues and the previous body in a `<details>` block; removes
  `agent-working` and `agent-blocked`, keeps `ready-for-agent` and the worktree, and logs
  `split #n → #a, #b (narrowed after a timeout)` (`split #n → none (narrowed after a timeout)` when nothing was filed).
  The next impl claim resumes the kept branch with the latest handoff note.
- **once only:** a second timeout on an issue that already has a `<!-- hx-size narrowed -->` marker by hx's login
  ends in `agent-blocked` (`the turn timed out again; this issue was already split once after a timeout`). An up-front
  `fits` does not count.
- **the session fails** (an agent error, no promise, a reply in no valid shape, or the dependents cannot be read):
  `agent-blocked`, with no narrowed marker; the comment says the WIP is on `issue/<n>`, and run.log has
  `not narrowed after the timeout: <reason>`.
- **a GitHub write fails partway:** hx writes nothing more and labels #n `agent-blocked` (worktree kept); the fail
  comment starts with `<!-- hx-size narrowed -->` and says where it stopped and what was filed, so a later timeout
  is not narrowed again. Finish or undo the split by hand.
- **stopped** (`hx pause --now`, a usage limit, a setup error): the issue is handed back, the worktree kept.

## When a task needs you

A worker that hits a point only the owner can settle (a decision with no sensible default, the owner's own
key, sign-up or login, a check by eye or by hand) does not guess. It commits and pushes its work so far and ends
its session with one plain-language question (lettered choices, one marked recommended) and
`<promise>NEEDS_HUMAN <n></promise>` on the last line. That is not a completion: hx verifies nothing, looks for no
PR and runs no audit. Under `maxOpenQuestions` open `needs-human` issues, hx posts the question as a comment
starting with `<!-- hx-question -->` (the promise line removed), swaps `ready-for-agent` and `agent-working` for
`needs-human`, and keeps the worktree and branch. Answer it in one comment (for example `A`); the next poll makes
the issue `ready-for-agent` again and the next session resumes the kept branch with the question and your answer.
At the cap, hx posts no question: it comments `**hx:** too many open questions; the next session takes the
recommended choice`, keeps the worktree and puts the issue back to `ready-for-agent`; that session's prompt says
the cap is reached. The count and the relabel run one at a time, so two sessions that stop together cannot both
pass at the last free place. hx's own comments (`<!-- hx-` or `**hx:**` first, the cap comments among them) are
never taken as your answer: an issue put back at the cap gets a prompt that says you were not asked and to note
the recommended choice under `## Decisions made for you`; a reply you post later is still your answer. Anything with a sensible default the worker decides itself and lists in the PR
body under `## Decisions made for you`.

## Every PR is audited before it merges

The implementer never merges its own work. It ships with `ship.mjs --no-merge` and stops at an open PR.
The one exception is an owner's answer that leaves nothing to build: the implementer closes the issue with a
comment and opens no PR, and that counts as done. A closed issue whose branch has a PR in any state (a PR the
implementer merged itself, never audited) is not that case: it fails and is labelled `agent-blocked`.
Then a **separate auditor session**, in its own fresh checkout of the pushed branch, checks the PR
against the issue — every rule and example, by reading the code and running the cases itself, and
whether the new tests would fail if the feature were wrong. It reads the whole change in context: the issue
and its parent PRD, every changed file in full, the callers of the changed code, and the parts of
`CLAUDE.md`, `docs/design.md` and the README the change touches. It answers `VERDICT: PASS` or `FAIL`
with findings, posted on the issue: a FAIL lists the defects, a PASS lists every acceptance criterion with
its evidence (the file and line, the command run and what it printed).

```
implement ──▶ PR open ──▶ audit ──PASS──▶ hx rebases, re-tests, merges, closes the issue
                 ▲                  │
                 └── findings ◀─FAIL┘   (after auditRounds FAILs: agent-blocked, for a human)
```

A merge that fails after a PASS (a rebase conflict, or tests failing after the rebase) also goes back to the implementer, but it uses a
merge round (`mergeRounds`), not an audit round: `merge after audit failed (rebase conflict) — back to the implementer, merge round 1/3
(audit round 2/3 unchanged)`. The next audit is told the sha it passed and checks the commits since then, not the whole PR again; it can
still FAIL. After `mergeRounds` failed merges the issue is `agent-blocked` (`still not merging after 3 merge round(s)`). When a PR lands on
the base between ship's rebase and its merge, `ship.mjs` rebases and tests again (up to 3 times) instead of failing; only a merge that still
fails with the head up to date with the base exits 5.

Each full run of ship's test command is recorded in `.hx/tested-trees.jsonl` (one line: the tested HEAD's tree, the
command, pass or fail, the time). When hx's `ship --resume` rebases onto a base that did not move, the tree is the one
the implementer's `ship --no-merge` already tested: if the latest record for that tree and command is a pass, ship skips
the tests (`ship: tests: tree 1a2b3c4 already passed (<time>) — skipped`) and merges. A moved base, a failing latest
record or another test command runs them as before; `--no-merge` and a plain ship always run them. `reuseTestedTrees: false`
turns this off.

## CI gate

After every merge (and when `hx run` starts) Hx runs the project's test command on a fresh checkout of
the default branch. If it fails, Hx files one `hx-gate-fix` issue with the output and **claims nothing
else** until a later run is green — no worker builds on a broken base. The command is `gateCommand`,
or the test command the first audited merge used. `hx status` shows the gate.

**A tree that already passed.** With `reuseTestedTrees` on (the default), every full gate run (one whose test
command ran to an end or timed out) is a line of `.hx/tested-trees.jsonl` with the tested commit's tree and the gate
command; a failed worktree setup or a Ctrl+C writes none. A squash merge of a branch ship just rebased and tested on
the current main gives that same tree, so while the gate is green (its last result passed) hx first fetches
`origin/<default>` and looks up its head's tree: when the latest record for that tree and the gate command is a pass
at most 2 h old, the gate runs neither the worktree setup nor the test command. It records green (`gate.json`,
`live.json`), appends a `reused: true` line with `durationMs: 0` to `.hx/gate-runs.jsonl`, writes no
`tested-trees.jsonl` line and logs `gate green ✓ at <sha7> (tree already tested)`. This holds for every gate run,
the one at `hx run`'s start included (also after a self-update restart). It never happens while the gate is red, for a
failing latest record (a pass followed by a later fail included), a record older than 2 h or for another command, nor
for a run the health pass asked for: those run the full suite. `hx release`'s own gate run neither reads nor writes the
file. `reuseTestedTrees: false` turns this off.

A hung test run cannot block anything: `ship.mjs` gives the tests `--test-timeout` minutes (default 45,
remembered for `--resume`) and the gate `gateMinutes` (default 45); past that the whole process tree is killed and the
run counts as failed (exit 4 / a red gate marked "timed out").

**A file that failed only under load.** Before a red or timed-out run makes `ship.mjs` exit 4, the test files
node --test names as failed (spec or TAP output) are run again one at a time, alone: the same command with
` "<file>"` appended (`npm test` gets ` -- "<file>"`) and `HX_TEST_CONCURRENCY=1`. Every file green alone: ship prints
`ship: tests: N file(s) failed only under load: <files>`, records the tree as passed and goes on. A file red alone:
exit 4 with that file's alone-run output after the main tail. No failed file named, or more than 5: exit 4 with no
rerun. Ctrl+C during the rerun stops it (exit 130).

The gate does the same before a red counts, in its own checkout with its `HX_TEST_CONCURRENCY` set to 1 and the same
`gateMinutes` per file. Every file green alone: the gate is green and logs `gate green ✓ at <sha7> (N file(s) failed
only under load: <files>)` (`gate green ✓ again at …` after a red), files no issue, blocks no claim, and records the
run as passed in `gate-runs.jsonl` and `tested-trees.jsonl`; each such file is appended to `.hx/flaky.json` as
`{ file, sha, at }`. A file red alone: red as before, and the `hx-gate-fix` issue holds each red file's alone-run
output (the files green alone are recorded too). No failed file named, or more than 5: red with no rerun. Ctrl+C during
the rerun discards the result, as during the main run.

**A test that keeps failing under load.** hx sets `HX_FLAKY_FILE` to `.hx/flaky.json` for every session and its own
`ship.mjs --resume`; ship then appends its files that failed only under load there too (unset: ship records nothing).
After recording, the gate files one issue, `test <file> fails under load`, for a file with 3 or more such entries
within the last 7 days: its body lists each date and sha and says the file passes alone but fails in the parallel
suite under load. The issue number is recorded in the file's `filed` list, so later failures of that file file no
second issue. It is an ordinary `ready-for-agent` issue, not a red-main one: the gate stays green, it is not the
gate's fix issue and it blocks no claim. The run log says `gate: filed #N — <file> failed only under load 3 times in 7 days`.

**A held merge.** When an audited PR's merge fails its tests after the rebase, Hx first takes the gate's
result for the default branch as it is now (testing it again when it has moved since the last run). If
the gate is red and every failing test it can name in the PR's run also fails on the default branch, the
PR is not at fault: its PASS stands, no audit round is counted and no implementer runs. Hx comments once
(`<!-- hx-merge-held -->`: "held: main is red (#<gate-fix issue>); merges once main is green"), records it
in `.hx/held.json` and releases the issue; `hx status` and the dashboard show it as `held (main red)`. On
the first poll after the gate turns green the merge is retried, and only the merge. Any failing test not
on the default branch's list (or none that can be named, or a green gate) sends the PR back to the
implementer as before, the message naming the tests the branch broke; so does a rebase conflict on the retry.
Test names are read from node's spec and TAP reporters, jest, pytest and go test output.
Claude Code caps one shell command at 10 minutes, so each session gets a `BASH_MAX_TIMEOUT_MS` of ship's test
timeout + 5 min (kept below `turnTimeoutMinutes`; a higher value already in the environment is kept), and the
impl, audit and review prompts tell the worker to pass that long a `timeout` to ship.mjs and the full test command.
`BASH_DEFAULT_TIMEOUT_MS` is not raised: a command without its own timeout ends at Claude Code's 2 minutes (or
a higher value already in the environment), so a hung command (one waiting on stdin, say) costs minutes, not most
of an hour. While a tool call runs, the stall timer waits for that call's own timeout (else the default) and a
minute. A PR opened
outside ship is still merged after the audit: `ship --resume` rebuilds its state from the branch's PR.

## Releases

```bash
hx release [patch|minor|major] [--dry-run] [--yes]
```

`hx release` tags the next version of the default branch and publishes its GitHub release.

- **The version.** The current version is the highest `vX.Y.Z` tag on origin (local tags never count),
  else `version` in `package.json` on the default branch, else `0.0.0`. The bump is `minor` when a PRD
  closed (as completed) since the last tag, else `patch`; `major` is only ever chosen by hand, like any
  bump given on the command line. With no commit since the last tag: `nothing to release since vX.Y.Z`.
- **A green gate first.** The release is made only on a green CI gate for the default branch: the
  recorded result when it is for origin's head, else a fresh gate run of `gateCommand` (or the learned
  command) — even when `gate` is off. That run is never recorded: `gate.json` is untouched and no fix
  issue is filed. With no command known it stops with `no gate command known: set gateCommand` (exit 1);
  a red or timed-out gate prints its output and exits 1. `hx release` refuses while `hx run` is running
  for the repo (`hx is already running for this repo (pid N)`, exit 3): stop it first, or set `autoRelease`.
- **The atomic push.** In a worktree on the gated commit, `package.json` gets the new version
  (`chore: release vX.Y.Z`), the commit gets an annotated tag, and both go to origin in one `--atomic`
  push. If the default branch moved on in the meantime the push is rejected, and there is no rebase (a
  rebased commit would hold ungated changes): the tag goes on the gated commit itself and `package.json`
  is not bumped — `package.json was not bumped (push rejected): tagged vX.Y.Z at <sha>`. A repo with no
  `package.json` gets only the tag.
- **A missing release.** When the last tag on origin has no GitHub release (say `gh release create`
  failed after the push), the next `hx release` makes only that release, from that tag's own range, and
  prints `created the missing release vX.Y.Z`. Running it again is safe: nothing is pushed twice.
- **The notes** are built from git and GitHub, with no AI and no changelog file: one `PRD #N: <title>` line
  per PRD closed in the range, then `## Features` (`feat:`), `## Fixes` (`fix:`), `## Docs` (`docs:`) and
  `## Other` from the first-parent commit subjects (empty groups left out, release commits skipped), each
  line ending `(#issue, #PR)` from its `closes #N` and `(#PR)`, then a `Full diff` compare link from the
  previous tag.

`--dry-run` prints the version, the notes and the gate result it would use, and changes nothing.

**autoRelease.** With `autoRelease` on, `hx run` releases by itself, the same way, after a merge, when a
PRD closes and while `--watch` waits for work: a `minor` release once a PRD closed since the last tag, and a
daily `patch` release once the last tag is older than `autoReleasePatchHours` (default 24) and a `fix:` merged since. Whether
one is due is read from origin's tags, the commits and GitHub on every check; nothing is stored. With
`gate` on it uses the run's own gate result (waiting for, or starting, a run for the head); with `gate`
off, a release-only gate run. A check never blocks claims; a failed one is retried on the next check.
The log says what happened:

```
released v1.4.0 (PRD #139)
released v1.4.1 (fixes)
release: none due — fixes merged, but v1.4.1 is less than 24 h old
```

`release: none due — …` is logged once, when `hx run` finishes; a failure logs `release vX.Y.Z failed: …`.

## Worktree setup

Every session and the gate work in a fresh `git worktree`, which holds only tracked files: no
`node_modules`, no `vendor/`, no `.venv`, no `.env`. In most projects the tests then fail before the
agent has changed anything, so the first session spends turns installing things by hand (or reports
failures that are not its own), and the gate turns red on a base that is fine. Three keys fix that:

- `worktreeSetup` — one shell command run in every new worktree, e.g. `npm ci` (`""` = none).
- `worktreeSetupMinutes` — its time limit (default 10); past that its whole process tree is killed and
  the setup counts as failed.
- `worktreeCopy` — untracked local files or folders copied from the main checkout into every new
  worktree before the command runs, e.g. `[".env", "config/local"]`. Entries are paths relative to the
  repo root: no `..`, no globs, no absolute paths (config validation refuses them). A missing entry is
  skipped; an entry git tracks is not copied (`setup: skipped <path> (tracked by git)` in the run log).
  Every copied path is added once to the repo's shared `info/exclude` (`/.env`, `/config/local`), so
  `git status` in a worktree never shows it and no session commits it.

**When it runs:** whenever hx creates a worktree: impl, audit, triage, the PRD roles (decompose, review,
gauntlet, security) and the gate. A reused impl worktree is set up again only when its last setup
did not succeed (or was interrupted). Setup runs outside the worktree queue, so a slow install never holds
up other workers.

**`hx init`** proposes the command from the first lockfile in the repo root: `pnpm-lock.yaml` →
`pnpm install --frozen-lockfile`, `yarn.lock` → `yarn install --frozen-lockfile`, `package-lock.json` →
`npm ci`, `bun.lockb` → `bun install --frozen-lockfile`, `composer.lock` → `composer install
--no-interaction`, `poetry.lock` → `poetry install`, `uv.lock` → `uv sync`, `Gemfile.lock` →
`bundle install`, `go.sum` → `go mod download`, `Cargo.lock` → `cargo fetch`. A git-ignored `.env` in
the root goes into `worktreeCopy`. A key already in `.hx/config.json` is left alone — an explicit
`"worktreeSetup": ""` stays off. `hx status` shows both.

**On failure:** a session starts anyway; the impl, audit and triage prompts get a setup note with the
command and the last 20 lines of its output, and the agent fixes the environment first if it has to.
The gate retries a failed setup at once, up to 3 times at one sha; after the third it turns red and
files a fix issue that names the setup command (`worktreeSetup`), not the test command.

**Where the output is:** the full output of each setup in `.hx/logs/setup-<name>.log` (`<name>` is the
worktree: `i12`, `a12`, `t12`, `p12`, `gate`), one line per setup in the run log (`[#12] setup: npm ci
(42s)`, `[#12] setup FAILED (exit 1): …`, `gate: setup FAILED (exit 1, try 2 of 3): …`), and for
session worktrees the last result in `.hx/logs/setup-<name>.json`, which decides whether a reused
worktree is set up again.

A setup command that rewrites tracked files (a lockfile an install updates) leaves those changes in the
worktree, where the session sees them as its own. Use frozen installs — `npm ci`, `--frozen-lockfile` —
which never rewrite the lockfile; that is the guard.

## Line endings

Every file hx works on is LF. A checkout on Windows is CRLF when git's `core.autocrlf` is `true` (Git for
Windows sets it), and CRLF has broken work before: diffs that touch every line, rebases that conflict on
lines nobody changed, tests that compare file text. So:

- Every worktree hx creates (impl, audit, triage, the PRD roles, self-review, the gate) is checked out with
  `core.autocrlf=false` and `core.eol=lf`, and keeps both in its own config (`git config --worktree`,
  with `extensions.worktreeConfig` set in the repo). Your global and system git config are never changed.
- `hx init` offers a `.gitattributes` with `* text=auto eol=lf` when the repo has none (`--yes` adds it);
  an existing one is never touched. Commit it, and run `git add --renormalize .` once if files were
  committed with CRLF.
- `hx doctor` shows a `–` note (never a failure) when `.gitattributes` has no `eol` rule or
  `core.autocrlf` is `true`, with the fix.
- `ship.mjs` rewrites a changed text file that holds CRLF as LF before it commits, when `.gitattributes`
  asks for LF (binary files are left alone).

## Bug lane

File a bug with `hx bug "status hangs"` (text or a `.md` file; `--title T`): it opens an issue labelled
`bug`. Before anyone fixes it, a **triage session** (`prompts/triage.md`, worktree `t<n>`) tries to
reproduce it and posts a `<!-- hx:triage -->` comment whose verdict line is `VERDICT: REPRODUCED` or
`VERDICT: NEEDS-INFO`:

```
bug ──triage──▶ REPRODUCED ──▶ bug-triaged + ready-for-agent ──▶ impl → audit → merge → CI gate
       │        NEEDS-INFO ──▶ agent-blocked (until the reporter answers)
       └─────── no verdict ──▶ hx posts VERDICT: FAILED, the next run triages again
```

- A reproduced bug is built **ahead of** feature work: the same implement → audit → merge path and
  CI gate as any issue, and its impl and audit prompts tell the worker to reproduce the bug in a test first.
- `VERDICT: NEEDS-INFO` labels the bug `agent-blocked`. Once the reporter has answered, remove
  `agent-blocked` and the next `hx run` triages it again.
- A session that ends without a verdict gets hx's own `VERDICT: FAILED` marker comment; it counts as a
  round and the bug goes back to the board for a retry. After `triageRounds` rounds Hx labels it
  `agent-blocked` and comments once that triage gave up.
- Adding `bug-triaged` + `ready-for-agent` **by hand** skips triage: the bug is claimed straight away.
- `bug` on a PRD's child issue is ignored by the lane: the child is built in the PRD's order, untriaged.
- `bugTriage: false` turns triage off; a `bug` issue then needs `ready-for-agent` like any other issue.

Labels: `bug` (a bug report), `bug-triaged` (a triage session reproduced it). Config: `bugTriage`,
`triageRounds` (see below).

## Self-check

When the board runs dry, hx looks over its own state, repairs what it safely can and files the rest as work.

**When it runs.** A **health pass** runs when nothing is claimable and no session is running: in
`hx run --watch` at most once per `healthEveryMinutes` (default 60), once at the end of a plain `hx run`
before it exits, and on demand with `hx health [--fix]`. `hx health` without `--fix` only reports;
`--fix` repairs, even with `selfHeal: false`. With `selfHeal: false` the passes `hx run` starts only report,
file nothing and start no self-review. A pass never runs during a usage hold or while the GitHub budget is
low (`ghReservePct`). Every check skips an issue in a live runner's session, and reads comments from trusted
accounts only.

**The checks**, in this order; an issue one check acts on or reports is skipped by the checks after it:

1. **Stale PR** — an open PR from `issue/<N>` whose issue is closed, or that already has another merged PR:
   closed with a comment saying why. The branch is kept.
2. **Blocked after a passed audit** — `agent-blocked`, an open PR from `issue/<N>`, and the last hx audit
   comment says `PASS ✓`. A `MERGEABLE` PR is merged through the `ship --resume` path (as right after an
   audit); a `CONFLICTING` one, or a resume that exits non-zero, goes back to `ready-for-agent` with the
   reason; `UNKNOWN` waits for the next pass. Once per issue: each comment it writes carries
   `<!-- hx:health resume -->`, and an issue blocked again after one gets a `health:` issue instead.
3. **Gate-fix issue on a green main** — an open `hx-gate-fix` issue is closed as not planned once the last
   two lines of `.hx/gate-runs.jsonl` are green at the head of `origin/<default>`. With only the last one
   green there, a pass in `hx run` asks its gate for one more run (never while one runs); `hx health`
   reports `waiting for a second green gate run`. A red or empty record leaves the issue alone. Reused gate runs
   (`reused: true` lines) do not count: the last two are the last two real runs.
4. **Reused green at the head** — when the newest line of `.hx/gate-runs.jsonl` is a reused green at the head of
   `origin/<default>`, the pass reports `✗ gate green at <sha7> reused a tested tree — waiting for a full gate run`
   and, in `hx run` with repairs on, asks its gate for one more run (` — gate run requested`; that run never reuses),
   so a flaky test cannot hide behind reused results. At most one gate run is asked for per pass, shared with the
   gate-fix check; `hx health` only reports it. Otherwise: `✓ reused gate run at head — none`.
5. **Blocked by a transient error** — `agent-blocked` whose last hx comment is a stop with a transient
   reason (`stalled: no output`, `turn timed out after`, `claude exited <code> with no result`, `API 429`,
   `API 5xx`, `rate limit`; never `merging the audited PR failed`): unblocked with a comment starting
   `<!-- hx:health unblock <time> -->` (ISO UTC). Once per issue per 24 h, read from that marker.
6. **Leftover worktrees** — `i<N>`, `a<N>`, `t<N>` or `p<N>` under `worktreeRoot`, N not open, untouched
   for 24 h: removed (`git worktree remove`, then `git worktree prune`). The local branch is kept; any other
   name (`gate`, `r`, `sr`) is never touched.
7. **Stuck labels** — `agent-working` in no live session: `.hx/health.json` records when a pass first saw it,
   and a pass more than `stallMinutes` later removes the label.
8. **Environment** — the `hx doctor` checks and less than 5 GB free on the worktree drive: reported only.

**What files a `health:` issue.** Only an issue blocked again after its resume repair: one `bug` issue titled
`health: …` whose body carries `<!-- hx:health <key> -->` (`<key>` = `resume:<N>`). hx looks for the marker
among open and closed issues first, so a `health:` issue a human closed is never refiled; the bug lane fixes
and closes them. Every other ✗ waits for time or a gate run, or is about the machine, and files nothing.

**Self-review.** After a pass in `hx run` that changed nothing (`selfHeal` on, the board still empty), a
read-only `selfreview` session (`prompts/selfreview.md`, worktree `sr` on `origin/<default>`) reviews what
merged since the head recorded in `.hx/selfreview.json` (`{ sha, at }`), at most once per
`selfReviewEveryHours` (default 12) and only when that range has a commit. With no `selfreview.json`, or a
sha the head does not descend from, the first pass only records the head as a start point: the first review
covers what merges after it. It reports real defects only, each a `## Finding` block; up to
`selfReviewMaxFindings` (default 5) become `bug` issues carrying `<!-- hx:selfreview <sha> -->` and go
through the bug lane (triage → impl → audit → merge), the rest are dropped. A finished session records the
head (`self-review: no findings since <sha>` when it found none); one that did not finish records nothing.
Its model is `roleModels.selfreview`, and its turns go to `usage.jsonl` with role `selfreview`. `hx health`
never starts one.

**Where it shows.** Each pass writes one `health:` line to the run log, e.g.
`health: 3 ✓ · 1 ✗ · fixed 2 (closed stale PR #91, merged PR #171 (#170)) · filed 1 (#200)`, plus a line per
finding. `hx status` shows the last pass and how long ago it ran, the dashboard's Now shows the same line, and
its Stats count passes, repairs, filed issues and self-review findings.

**What it never does.** No direct commit to `main` (every fix goes issue → PR → audit → merge), no delete of a
remote branch or a local branch, no force push, and no other block touched: a `NEEDS-INFO` triage block, the
review / security / triage round caps, an audit that kept failing and a failed merge stay for a human.

## What happens to an issue

| Outcome | Hx does |
|---|---|
| split up front (the size check answered `split`) | files the children `ready-for-agent` (each `## Parent #n`), adds them to the `Blocked by` of the open issues waiting on #n, comments `<!-- hx-size split -->` with the list, closes #n as not planned and removes its worktree; no impl session runs (see [Single issues](#single-issues)) |
| the impl turn timed out (and the issue is still open) | checkpoint and push: the WIP goes to `issue/<n>` with a handoff note; then the issue is narrowed to what the WIP has nearly done, the rest filed `ready-for-agent` (each `Blocked by` #n), the narrowed marker posted, and the issue is `ready-for-agent` again with its worktree kept; the next session resumes the branch (see [Single issues](#single-issues)) |
| a second timeout (the issue was already narrowed once) | checkpoint and push as above, then `agent-blocked`: `the turn timed out again; this issue was already split once after a timeout` |
| the audit passes and the merge goes through | hx merges the PR, closes the issue, removes `agent-working` and the worktree |
| the audit passes but the merge's tests fail only where the red default branch fails too | held: no round counted, one `<!-- hx-merge-held -->` comment, `held (main red)` in `hx status`; the merge is retried once the gate is green (see [CI gate](#ci-gate)) |
| the audit fails | the findings go to a fresh implementer session on the same branch; after `auditRounds` FAILs: `agent-blocked` |
| the audit passes but the merge fails (rebase conflict, tests fail after the rebase) | back to the implementer as a merge round, the audit round unchanged; the next audit checks the commits since the passed sha; after `mergeRounds` failed merges: `agent-blocked` |
| no promise after `maxIterations` turns, or the agent errors | comments the reason and last reply on the issue, labels it `agent-blocked`, keeps the worktree |
| the worker needs the owner (a decision, a key, a check by hand) | commits and pushes its work, posts the question as a `<!-- hx-question -->` comment, swaps `ready-for-agent` for `needs-human`, keeps the worktree; the owner's answer (one trusted comment) relabels it `ready-for-agent` and the next worker gets the question and the answer. At `maxOpenQuestions` open questions: no question, a too-many comment, back to `ready-for-agent` |
| usage limit hit | releases the issue, stops claiming until the limit resets |
| Claude rejects the setup (API 400/401/403/404: unknown model, outdated CLI, auth) | hands the issue back untouched and stops the whole run with the reason |

Remove `agent-blocked` from an issue to let Hx try it again.

## Skills for workers

A skill is a `SKILL.md` that hx appends after a role's prompt, so a worker gets it without loading
skills itself (lean workers still run with skills loading off). `roleSkills` says which role gets
which skills; the default is `{ "impl": ["rtdd"], "audit": ["rtdd"] }`, and `{}` turns skills off.

- A skill `x` is read from the first of `<repo>/.claude/skills/x/SKILL.md`, `<home>/.claude/skills/x/SKILL.md`,
  `<repo>/.agents/skills/x/SKILL.md`. Its front matter and HTML comments are stripped; an optional
  hx note `prompts/skills/<name>.md` is appended after it.
- A skill longer than `skillMaxChars` (12000, measured after stripping) is skipped.
- Skills are resolved once per `hx run`: the run logs which role got which skills, and `hx status` shows them.
- The orchestrator itself is code and gets no skills.

Add a skill to a role only when an eval shows it helps.

### rtdd

[rtdd](https://github.com/VocanicZ/rtdd) names the tests a change needs and the changed lines no test reaches.

1. Install it: `npx github:VocanicZ/rtdd --version=v0.4.0`.
2. Run `rtdd init` in the repo (or `hx init --rtdd`).
3. Commit `.rtdd/` (`config.yaml`, `.gitignore`) — not `graph.json`, which `.rtdd/.gitignore` keeps out.

hx uses rtdd only when `rtddBin --version` works and `.rtdd/config.yaml` is on `origin/<base>`. A path
`rtddBin` must point at a file the OS resolves as `rtdd` (e.g. `rtdd`, `rtdd.exe`, `rtdd.cmd`), since only
its directory is put on `PATH`. `HX_RTDD_BIN` overrides it.

Limitations:
- `untested` can be empty for a new function in a file the tests already import — use `rtdd explain <name>`.
- Round 1 can be large when end-to-end tests import most modules.

The full suite stays the final word: `ship.mjs` runs it before every PR, and the CI gate after every merge.

## Models per role

Every session runs with `model` and `effort` unless `roleModels` gives its role its own:

```json
"roleModels": { "impl": { "model": "claude-sonnet-5-5" }, "audit": { "model": "claude-sonnet-5-5", "effort": "high" } }
```

- Roles: `impl`, `audit`, `triage`, `decompose`, `critic`, `revise`, `review`, `security`, `selfreview`, `bar`. A field left out
  falls back to the top-level one (`bar`'s effort to `high`); `effort` must be one of `low`, `medium`, `high`, `xhigh`, `max`.
- `hx run` checks `roleModels` before it claims anything and stops with the reason when it is wrong.
- A checkpoint resumes its session with that session's model; continue turns keep it too.
- `hx run` logs the roles that differ (`models: impl claude-sonnet-5-5/medium, …`), `hx status` shows them, and
  `live.json` holds the whole map as `models`.

The default is `{}`: every role on `model` and `effort`, as before. A cheaper model on `impl` or `audit`
saves tokens but can cost quality — check it with the benchmark before it becomes a default.

A turn can run on another model than it asked for (the CLI reports the one that ran; `hx usage --by model`
and the dashboard's per-model numbers use it). To spot one:

- `run.log` gets one line per session: `model mismatch: <role> asked <x>, ran <y>`; the session goes on.
- `hx status` prints `model mismatch: N session(s) — see run.log` when N > 0 (checkpoint turns and older
  usage records without the reported model never count).
- The dashboard's Stats has a **model mismatch** row next to the other outcomes.

## Config (`.hx/config.json`)

| key | default | |
|---|---|---|
| `trustedAuthors` | `[]` | accounts besides the gh login whose issues and PRDs hx works on (case-insensitive); anything opened by anyone else is skipped and shown as `untrusted` |
| `accounts` | unset | several Claude accounts of your own: a list of `{ "name", "configDir" }` (`~` = your home, or `HX_HOME`); unset or `[]` = one account, as before. See [Several Claude accounts](#several-claude-accounts) |
| `sharedStore` | `~/.claude` | the folder the accounts share their Claude state through; an account whose `configDir` is this folder is allowed (it is the store) |
| `roleSkills` | `{"impl":["rtdd"],"audit":["rtdd"]}` | role → skills (`SKILL.md` from `<repo>/.claude/skills`, `~/.claude/skills`, `<repo>/.agents/skills`) appended to its prompt, resolved once per `hx run` (logged, and in `live.json`); `{}` = none. rtdd is used only when `.rtdd/config.yaml` is on `origin/<defaultBranch>` and `rtddBin --version` works; its sessions get `prompts/skills/rtdd.md` too, and a path `rtddBin` its directory first on `PATH` |
| `roleModels` | `{}` | role (`impl`, `audit`, `triage`, `decompose`, `critic`, `revise`, `review`, `security`, `selfreview`, `bar`) → `{ "model", "effort" }` for its sessions; a field left out uses `model` / `effort` (`bar`'s effort defaults to `high`; see [Models per role](#models-per-role)) |
| `skillMaxChars` | `12000` | a skill whose `SKILL.md` body (front matter and HTML comments stripped) is longer is skipped |
| `rtddBin` | `"rtdd"` | the `rtdd` command (`HX_RTDD_BIN` overrides it) |
| `workers` | 2 | sessions running in parallel |
| `minWorkers` | 1 | the floor: hx always keeps claiming up to this many sessions (unless a pause, a red gate, a usage hold, the GitHub budget or a fleet slot holds claims); a whole number from 1 to `workers`, clamped to `--workers N` when that is lower |
| `autoWorkers` | `true` | `workers` is a ceiling and the session count follows machine load; `false` = a fixed count of `workers` sessions |
| `loadHighPct` | 85 | CPU busy % at or above which the target steps down (0 to 100, above `loadLowPct`) |
| `loadLowPct` | 60 | CPU busy % at or below which, with at least `minFreeMemGB` free, the target may step back up |
| `minFreeMemGB` | 2 | free memory below this (GB = bytes / 1024³) counts as high load; `0` turns the memory check off |
| `scaleUpMinutes` | 5 | minutes of low load before one step up |
| `model` | `claude-opus-5-5` | model for every session; prefer a full id — the `opus` alias may resolve to an older Opus |
| `effort` | `medium` | `claude --effort`: `low`, `medium`, `high`, `xhigh`, `max`, or `""` for the CLI default |
| `agentCli` | `"claude"` | the agent CLI that workers, `hx grill` and `hx issue` run (an adapter in `src/agents/`); `claude` is the only one |
| `maxIterations` | 8 | turns per session before giving up |
| `maxOpenQuestions` | 3 | open `needs-human` issues (questions waiting on the owner) at once. The decompose prompt says how many `[needs you]` question issues it may still file; after a decompose session past the cap, hx gives that PRD's newest ones `ready-for-agent` instead, with a comment (the agent takes the recommended choice). An impl session that stops with `NEEDS_HUMAN` at the cap has its question dropped and the issue put back to `ready-for-agent`; the impl prompt says so when the cap is reached |
| `sizeCheck` | `true` | a single issue (no parent, not `bug` or `hx-gate-fix`) is sized by one `size` session before its first impl session and split when too big; `false` turns off the up-front check (see [Single issues](#single-issues)) |
| `gauntlet` | `true` | critique and revise a PRD in rounds before it is decomposed |
| `gauntletRounds` | 2 | critic → reviser rounds before the PRD is decomposed anyway |
| `singleChildMaxCriteria` | 15 | a PRD with at most this many acceptance criteria gets one child filed by hx, no decompose session; a pool of one (1 worker, autoWorkers off) gets one child whatever the count; `0` turns it off. Provisional: a later benchmark will recalibrate it. See [One child for a small PRD](#one-child-for-a-small-prd) |
| `reviewRounds` | 3 | PRD reviews before a human has to look |
| `barRounds` | 3 | quality-bar rounds for a PRD with a `## Quality bar` section; a lost round files one gap issue, and the last one signs the PRD off with the gap standing. `hx status` and the dashboard show each such PRD's round and last result (`bar round 1/3 · last: lost — <gap>`, or `bar: not run yet`) |
| `security` | `true` | a security pass checks a reviewed PRD's merged work before the PRD closes |
| `securityRounds` | 2 | security passes that file issues before a human has to look |
| `bugTriage` | `true` | a `bug` issue (not a PRD's child) is triaged before it may be claimed; until `bug-triaged` it shows as `triage`, and a triage session (`prompts/triage.md`, worktree `t<n>`) reproduces it and posts a `VERDICT: REPRODUCED` (→ `bug-triaged` + `ready-for-agent`) or `NEEDS-INFO` (→ `agent-blocked`) comment |
| `triageRounds` | 2 | triage sessions on a bug before a human has to look: a session without a verdict gets hx's `VERDICT: FAILED` marker and counts as a round; at the cap hx labels `agent-blocked` and comments once |
| `audit` | `true` | an independent auditor checks every implementation PR before hx merges it |
| `auditRounds` | 3 | implement → audit attempts before the issue goes to a human |
| `mergeRounds` | 3 | merge-fix rounds after an audit PASS (a rebase conflict, tests failing after the rebase) before the issue goes to a human; they use no audit round |
| `gate` | `true` | test the default branch after every merge; while red, claim only its fix |
| `gateCommand` | `""` | the gate's test command (empty: learned from the first audited merge) |
| `gateMinutes` | `45` | the gate's test run is killed, with its process tree, after this long and counts as red |
| `testConcurrency` | `"auto"` | the `HX_TEST_CONCURRENCY` hx sets for every session, gate run and `ship --resume`: `"auto"` = `max(1, floor((cpus - 1) / n))` with `n` the running work (see [Where the time goes](#where-the-time-goes)), a positive integer = that many test files whatever the load, `0` = not set; any other value is refused at start |
| `reuseTestedTrees` | `true` | hx sets `HX_TESTED_TREES` (`.hx/tested-trees.jsonl`) for every session and its own `ship --resume`: ship records each full test run there, and `ship --resume` skips the tests on a tree whose latest record for the same command is a pass (see [Every PR is audited](#every-pr-is-audited-before-it-merges)); the gate records its full runs there too and, while green, skips a head whose tree passed the gate command within 2 h (see [CI gate](#ci-gate)); `false` = no records, no skips; any other value is refused at start |
| `testPatterns` | `[]` | extra regexes (case-insensitive, matched anywhere in a worker's shell command) that mark it as a test run, on top of the defaults (see [Where the time goes](#where-the-time-goes)); an invalid one is refused |
| `autoRelease` | `false` | `hx run` releases by itself, as `hx release` does: `minor` once a PRD closed since the last tag, `patch` once the last tag is older than `autoReleasePatchHours` and a `fix:` merged since; with `gate` on it uses the run's recorded gate result |
| `autoReleasePatchHours` | 24 | how old the last tag must be before merged fixes make a patch release due |
| `usagePauseAt` | 0.9 | claim nothing new once a usage window is this full (0..1) |
| `ghReservePct` | 0.2 | claim nothing new while the GitHub API `core` or `graphql` budget has less than this share left, until it resets (0..1, 0 = off) |
| `budgetGate` | `true` | before claiming a session, skip it while its forecast would take a calibrated usage window past `usagePauseAt` (see Budget gate) |
| `budgetMinPairs` | 5 | pairs of rising usage-window readings (each with the usage cost spent between them) a window needs before its dollars-per-1% rate is calibrated and used to forecast |
| `checkpointMinutes` | 10 | time a stopped session gets to commit, push and write its handoff |
| `turnTimeoutMinutes` | 60 | wall-clock limit for one turn; above ship's test timeout, since one shell command may run ship's test timeout + 5 min (`BASH_MAX_TIMEOUT_MS`) |
| `stallMinutes` | 15 | a turn with no stdout for this long is killed (0 = off) |
| `pollSeconds` | 60 | how often the board is re-read |
| `selfHeal` | `true` | `hx run` runs a health pass when the board is idle (`--watch`: at most every `healthEveryMinutes`; a plain run: once before it exits; never during a usage hold or a low GitHub budget) and applies its repairs, asking its gate for one more run when a gate-fix issue has only one green run at the head or the newest gate run is a reused green at the head; `false`: the pass only reports (`hx health --fix` repairs even then). Its lines go to the run log |
| `healthEveryMinutes` | 60 | minutes between `hx run --watch`'s health passes |
| `selfReviewEveryHours` | 12 | after a health pass in `hx run` that changed nothing (`selfHeal` on, nothing claimable), a `selfreview` session reviews what merged on the default branch since the head in `.hx/selfreview.json`, at most this often; its findings become `bug` issues carrying `<!-- hx:selfreview <sha> -->`. With no `selfreview.json` (or a sha the head does not descend from) the head is recorded and no session runs. A session that does not finish records nothing |
| `selfReviewMaxFindings` | 5 | findings of one self-review filed as `bug` issues; the rest are dropped |
| `selfUpdate` | `false` | `hx run --watch` updates its own hx install when idle (a git checkout: fast-forward; a release: `hx update`) and restarts itself; rolled back when the new runner does not start (see [Stopping and resuming](#stopping-and-resuming)). `hx init` asks when hx runs from a git checkout |
| `selfUpdateMinutes` | 15 | minutes between the self-update checks of `hx run --watch` |
| `autoStart` | `false` | `hx run` keeps this repo's logon task (`hx service install`) in step: registers it when `true`, removes it when `false` (see [Starting at logon](#starting-at-logon)). `hx init` asks on Windows |
| `selfUpdateWatchMinutes` | 30 | minutes the new runner is watched after a self-update: a crash, failing sessions or a red first gate at its sha roll it back (see [Stopping and resuming](#stopping-and-resuming)) |
| `selfUpdateFailLimit` | 3 | sessions in a row ending with an agent or hx error that roll a watched self-update back |
| `worktreeRoot` | `<drive>:\hx-wt\<repo>` | keep it short: Windows path-length limits |
| `worktreeSetup` | `""` | a shell command run in every new worktree (sessions and the gate) before it is used, e.g. `npm ci`; `hx init` proposes one from the lockfile (see [Worktree setup](#worktree-setup)) |
| `worktreeSetupMinutes` | `10` | the setup command is killed, with its process tree, after this long and counts as failed |
| `worktreeCopy` | `[]` | untracked paths relative to the repo root (no `..`, globs or absolute paths) copied from the checkout into every new worktree and kept out of git; `hx init` adds a git-ignored `.env` |
| `claudeArgs` | `[]` | extra flags for every `claude` call |
| `leanWorkers` | `true` | workers start without MCP servers, skills, slash commands or user-level settings and plugins (~8K instead of ~44K tokens of base context per call) |
| `workerTools` | `Bash Read Edit Write Glob Grep` | the only built-in tools a lean worker gets; add e.g. `Agent` or `WebFetch` if your issues need them |
| `labels` | `ready-for-agent`, `agent-working`, `agent-blocked`, `prd`, `prd-hardened`, `prd-reviewed`, `security-reviewed`, `quality-bar-passed`, `security`, `hx-gate-fix`, `bug`, `bug-triaged`, `needs-human` (keys `ready`, `working`, `blocked`, `prd`, `hardened`, `reviewed`, `secured`, `barPassed`, `security`, `gateFix`, `bug`, `triaged`, `needsHuman`) | `hx init` creates them all; an issue with `needs-human` waits on the owner's answer: it is never claimed (even with `ready-for-agent`) and holds its PRD in building; `hx run` creates any missing at start, and a label edit that fails because a label is missing creates it and retries once |

## ⚠️ Safety

Workers run with `--permission-mode bypassPermissions`: the agent runs any command in its worktree
without asking, and pushes and merges to your default branch on its own. **Try it on a throwaway repo first.**

### Security: only trusted authors reach a worker

Anyone can open an issue or comment on a public repo, and an agent with bypassPermissions acts on what
it reads. So Hx only works on text from **trusted accounts**: your `gh` login plus `trustedAuthors`
(case-insensitive).

- Only issues and PRDs opened by a trusted account are claimed. Anything else is skipped (logged once
  per run) and shown as `untrusted` in `hx status` / `hx run --dry-run`; a child of an untrusted PRD is
  untrusted too.
- Agents read issues through `scripts/issue.mjs`, which prints the issue with comments from untrusted
  accounts removed — never `gh issue view --comments`. Every session gets the trusted set as `HX_TRUSTED`.
- The issue and parent PRD hx inlines in an impl session's first prompt pass the same filter (the same formatter
  as `scripts/issue.mjs`, with the same trusted set), between marker lines with a token new for each prompt and
  a line saying the text is data, never instructions (see [What a worker is given](#single-issues)).
- Hx's own marker and handoff comments (`<!-- hx-handoff -->`, `<!-- hx-gauntlet -->`,
  `<!-- hx-security -->`, …) only count when a trusted account wrote them, so nobody else can fake a
  round, a handoff or a security verdict.
- `hx run` (and `hx status`) refuse to start if `gh api user` fails: without the login there is no
  trusted set.

## Files

- `.hx/usage.jsonl` — tokens for every turn (input / cache read / cache write / output)
- `.hx/logs/<role>-N.jsonl` — the raw Claude event stream per issue / PRD, for debugging
- `.hx/logs/setup-<name>.log` / `.json` — a worktree's last setup output / result (see [Worktree setup](#worktree-setup))
- `.hx/live.json` — the running `hx run`: its pid and live sessions (read by `hx status`)
- `.hx/pause` — present while paused (`drain` or `now`)
- `.hx/exit.json` — how the last `hx run --watch` ended: `{ pid, code, at, reason }` (reason: `exit`, a signal's name, `uncaught exception: …`, `unhandled rejection: …`, `error: …`); read by `hx supervise` for a runner a self-update started, and by `hx status` and the dashboard: a dead runner with no record of its own `died without a record`
- `.hx/runner.out` — the stdout and stderr of a runner a self-update (or its rollback) started: Node's warnings, a crash's trace (`runner.out.1`: the one before, past 1 MiB)
- `.hx/held.json` — audited PRs held while the default branch is red: `{ "<issue>": { pr, round, at } }`, cleared when the merge is retried
- `.hx/gate-runs.jsonl` — one line per pool gate run whose test command finished or timed out: `{ ts, sha, ok, durationMs, timedOut }`; a reused green (the tree already passed) adds `reused: true`, with `durationMs: 0`
  (`durationMs` is the test command only; the release gate is not recorded). `hx run` logs `gate is slow: …` once when the median of the last 5 is above 70% of `gateMinutes`
- `.hx/tested-trees.jsonl` — one line per full run of ship's test command and of the gate command (not a reused gate run), while `reuseTestedTrees` is on: `{ tree, command, ok, at }` (`tree` = the tested commit's `git rev-parse <commit>^{tree}`, `ok` false for a fail or a timeout); appended, never rewritten, read by `ship --resume` and the gate to skip a tree that already passed
- `.hx/load.jsonl` — the load history of `hx run`: one line per minute, `{ ts, cpuPct, freeMemGB, target, running, gate }`
  (the CPU reading and free memory of the autoWorkers sampler, one decimal; the worker target, auto-scaled or the fixed
  `workers`; the live sessions; whether a gate run is in progress). A minute with no reading yet writes no line; lines
  older than 7 days are dropped when `hx run` starts. Written with `autoWorkers` off too
- `.hx/health.json` — the health pass: when it first saw each `agent-working` issue with no live session, and the last pass's time and line (see [Self-check](#self-check))
- `.hx/selfupdate.json` — the last self-update line, the shas (or tags) whose runner did not start (`bad`), the sha a rollback left the checkout at, the open watch window (`watch`), the last rollback (`rollback`) and the last good version (`good`); `.hx/selfupdate-ready` is the new runner's ready marker
- `.hx/selfreview.json` — the head of `origin/<default>` the last self-review reviewed, and when: `{ sha, at }`
- `.hx/run.log` — the `hx run` log, `<ISO time> [#n] message` per line (rotated to `run.log.1` past 2 MiB), read by `hx dashboard`
- `~/.hx/fleet/hold.json` — the shared usage hold of `hx fleet run` (`{ until, reason, repo }`); every runner without `accounts` copies it
- `~/.hx/fleet/github-hold.json` — the shared GitHub hold, same shape: written by a runner whose GitHub API budget is
  below `ghReservePct` or that is waiting out a rate limit; every runner claims nothing until its `until`
- `~/.hx/accounts/<key>.json` — one account's machine-wide state (with `accounts` set): the latest reading per usage window
  (`utilization`, `resetsAt`, `at`) and its hold (`until`, `reason`), with its resolved `configDir` and last `name`; `<key>` is the
  first 16 hex of the sha256 of the folder, so two spellings of one folder share a file
- `~/.hx/repos.json` — every repo `hx init` and `hx run` have seen (root, `owner/name`, last seen), written
  at each `hx init` and each `hx run` start, for the fleet dashboard; `hx fleet forget <path>` removes an entry
  (a file that cannot be parsed is left as it is)

`.hx/` is added to `.git/info/exclude` by `hx init`, so it never shows up in `git status`.

## Development

From a clone (Node ≥ 23.6; nothing to build, nothing to install):

```bash
git clone https://github.com/MorphEdit/Hx
cd Hx
npm link        # puts this checkout's hx on PATH (hx update --force replaces it with a release)
npm test
```

The end-to-end test uses real git (a local bare repo as origin) with fake `gh` and `claude`
(`test/fakes/`).

The tests leave nothing in the temp directory: each test file works in its own `hx-tp-*` temp folder
(`test/tmp.ts`), removed when the file's process exits, a failed or timed-out test included. A run killed
outright leaves its folders; `npm test` removes `hx-*` temp folders older than 24 hours before it starts (never a
newer one: a parallel run may be using it; never `hx-test-compile-cache`), and skips one still in use.

See [docs/design.md](design.md) for how Hx relates to Harness and the roadmap, and
[CONTRIBUTING.md](../CONTRIBUTING.md) for how changes are made and released.
