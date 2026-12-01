---
status: draft
sources:
  - forgejo/ (the templates: the workflow and its helper, agents.sh)
  - src/forgejo/ (render, schedules, report)
  - windmill/f/meeting_kit/shared/review.ts (the review rule, shared with the Windmill flows)
---

# The Forgejo workflow

What the rendered `.forgejo/workflows/<workflow>.yaml` does on a Forgejo Actions runner, and how to change it. It
runs the same agents as [the Windmill flows](windmill.md), each under pot, and replaces them: render both during a
cutover, and keep only one side's schedules on. `<workflow>` is `meeting-kit.yaml` `forgejo.workflow` (default
`meeting-agents`); with no `forgejo` section, nothing is rendered.

## What a run does

One job, on the runner labelled `forgejo.runner`, one at a time (concurrency group `<workflow>`, nothing cancelled
in progress). It checks out main as it is when the job starts (for a manual run, the commit it was dispatched at:
a queued schedule or push run's own commit may be behind main) with its submodules, then runs
`.forgejo/meeting-kit/agents.sh` (rendered beside it), which:

1. **Picks the run** from the event (below), and refuses a real run from any ref but `refs/heads/main`: a run lands
   on main, and from a branch main would fast-forward to that branch.
2. **Builds the host's tools**, `nix build "path:$PWD/<forgejo.toolsFlake>#tools"` (default `nix/agent-tools`):
   `meeting-kit` and `meeting-write-scope`, from the repository's tools package.
3. **Runs each agent under pot**: `pot dispatch --recipe <agent>` with the kit's recipes (`pattern.nix`), its inputs
   as variables (`MEETING_KIT_MEETING`, `_WHY`, `_INPUT`, `_DRY_RUN`, and `MEETING_KIT_MCP_CONFIG=/run/pot/mcp.json`,
   claude's MCP config).
   The agent commits in pot's clone of main and never pushes; pot names the run on stderr (`pot: run <id> · …`), and
   the runner's summary is the last line of its stdout.
4. **Lands each run before the next starts**, since every dispatch clones main as it is then. No commits (the
   calendar gate, or a failed run that made none): `pot review ID --discard`. Commits: `pot review ID --fetch`, then `meeting-write-scope --agent <agent>
   main..pot-ID/main`, then (not in a dry run) `git merge --ff-only pot-ID/main` and a push of main to
   `forgejo.push.remote` with the deploy key, then `pot review ID --discard`. A push that fails puts main back, so
   the next run doesn't clone commits that never landed. A dry run, or commits outside the write scope, keep the
   pot run for review (`pot review ID`).
5. **Reports**: `meeting-kit report` reviews what the runs returned (the rule is
   `windmill/f/meeting_kit/shared/review.ts`, as on Windmill), tells the owner (below), and fails the job once,
   naming every failure.

| Trigger | Runs |
|---|---|
| Schedule `forgejo.schedules.synthesis` (the only one) | workday-start when it is due (below); otherwise meeting-synthesis |
| Push to `main` that adds or changes a dated transcript (`notebook/raw/meetings/YYYY-MM/YYYY-MM-DD-*.md`) | meeting-synthesis |
| Manual (`workflow_dispatch`) | the `agent` chosen: one agent, or workday-start; with `meeting` for meeting-briefing; `dry_run` on by default |

**workday-start** is Windmill's workday_start flow: the calendar gate (`pot dispatch --recipe meetings`, which runs
`meeting-kit meetings --json` with `mcp.servers.calendar` and the key the run holds in `mcp.apiKey.env`, as the
agents' `--meeting` does), then meeting-triage with the gate's
`meetings/1` day as `MEETING_KIT_INPUT` (skipped when the day has no meetings), then one meeting-briefing per meeting
triage chose (`output.meetings[]`: `<date>/<uid>` and its `why`), in its order, each landed before the next. Every
step carries on after a failure; the report names them all. A dry workday reads the calendar for real and
dispatches triage dry, which chooses nothing. A day too large to pass as a variable (over 100 KiB) fails triage with
that message instead of failing the dispatch.

There is no synthesis gate, as on Windmill: the runner finds the pending transcripts itself and ends
`nothing-to-do` before any model call. The agents' own pushes never touch the transcript paths, so they never trigger
the workflow. A push that only deletes a transcript does trigger it (a path filter can't tell a deletion apart); that
run finds nothing to do.

### Schedules

Forgejo cron is five fields, in UTC, with no time zone, and a scheduled run's event doesn't say which cron fired it
(its payload is only `{"action": "schedule"}`). So the workflow has one schedule, the synthesis tick, and each tick
decides whether to start the workday:

- **The tick.** `render` converts `forgejo.schedules.synthesis` (six fields, in `timezone`, default
  `windmill.schedules.synthesis`) to UTC, minutes listed: `0 7/15 * * * *` becomes `7,22,37,52 * * * *`. It must have
  one UTC form: every hour (or a zone without daylight saving time), seconds 0, day of month and month `*`, numbers
  only, a zone whose offsets are whole hours. The workday starts on a tick, so it starts within one tick interval of
  its time.
- **The workday.** From `forgejo.schedules.workdayStart` (default `windmill.schedules.workdayStart`), one time a day
  on its weekdays: `0 0 6 * * 1-5` is 06:00, Monday to Friday, in `timezone`, whatever the DST state. A tick starts
  it when the local date is one of those weekdays, the local time is at or after the start and before six hours
  later (`MK_WORKDAY_UNTIL`; at most the end of the day), and it hasn't started on that local date. The six-hour
  bound keeps a runner that was down from starting briefings in the afternoon, when the meetings they prepare for
  may be over.
- **Once a day.** The runner keeps the local date of the last start in
  `${XDG_STATE_HOME:-$HOME/.local/state}/meeting-kit/<owner>/<repo>/<workflow>/workday-started`, written before the
  calendar gate is dispatched: a workday that fails is not retried that day, as on Windmill. A manual real
  workday-start writes it too (the schedule then leaves the day alone); a dry run neither reads nor writes it. To
  run the workday again the same day, dispatch it by hand, or delete that file on the runner. Each job logs the
  file's path (`workday date file: …`), which shows the runner's home.
- **Pre-existing findings.** Beside the date file, `preexisting-findings` keeps the counts of findings already on
  the branch, by check, as the last report saw them (below). A dry run neither reads nor writes it. Deleting it
  makes the next real run alert each check that still has some.
- **The job's time.** A tick that starts the workday (or tries to) does no synthesis; the next tick does. The gate
  (5 minutes at most), triage (15) and the briefings (25 each) then share the job's 240 minutes. Briefings start
  only while the job has used less than 200 minutes; each one left after that is not started, and the report names
  it as a failure, so a day with many meetings still ends inside the job's limit and says what it skipped.

## How the owner hears about it

Through `forgejo.alertCommand`, a command on the runner's `PATH`, called as

```text
<command> -s warning -l workflow=<workflow> -l run=<run number> -- <AlertName> <summary> <description>
```

that ends its options at `--` (a description may start with `-`, a list) and exits non-zero when it can't send. The kit names no alerting system: the command is the host's.

- **Notices** from runs that succeeded (a recording judged not a work meeting) become one `MeetingAgentNotice` per
  workflow run, every notice in its description.
- **Findings already on the branch** (a broken link committed from an editor) don't fail a run, and each run logs
  them. They are alerted only when a check's count rises above the one kept in `preexisting-findings` (first seen
  included), in the same `MeetingAgentNotice`: "2 pre-existing findings from check-kb don't block the runs
  (check-kb lists them)". A fall, or a clear, only updates the kept count, so the agents' runs, every few minutes,
  don't alert about the same finding each time. Runs of the workflow never overlap (its concurrency group), and the
  report replaces the file whole.
- **Failures** become one `MeetingAgentFailed` per workflow run, naming each failed step or run, with the run's URL
  (`<server>/<repository>/actions/runs/<run number>`), and the job fails. Forgejo itself alerts no one about a
  failed job. A job that fails or is cancelled before the report (the checkout, the tools build, a manual run
  refused, the job's time limit) is caught by the workflow's last step, which sends a `MeetingAgentFailed` saying so.
- The command gets 60 seconds, in the report and in the workflow's last step; one that takes longer is stopped and
  counts as not sent.
- A notice the command can't send fails the job, with the notice in the log.

The labels make each workflow run its own alert, so two runs' notices never merge. Without `alertCommand`, notices
are `::warning::` lines in the job log, and a failure only fails the job.

## Prerequisites

- **A host runner** labelled `forgejo.runner`, running jobs on the host (not in a container), with `pot`, `nix`,
  `git`, `jq`, `bash`, GNU coreutils with zone data for `timezone`, and `forgejo.alertCommand` on its `PATH`, and a
  persistent `$HOME` (or `XDG_STATE_HOME`) for the workday's date.
- **pot grants** for the recipes `meeting-synthesis`, `meeting-triage`, `meeting-briefing` and `meetings` (the
  calendar gate), in this repository, with the MCP servers the agents use (at least `calendar`) and the hosts and
  credentials the repository requests (`perSystem.kitArgs.meeting-kit.requests`). The gate, like a briefing's
  meeting lookup, reads the calendar with the key in `mcp.apiKey.env`, so the requests must set that variable in the
  run (as they already do for the agents). A kit/1.2 recipe can't narrow its command's requests: the gate runs with
  the `meeting-kit` command's reach (write access to its clone, every server and credential the agents have) and
  uses only the calendar.
- **Actions secrets** `forgejo.push.keySecret` (default `MEETING_DEPLOY_KEY`), a deploy key with write access to
  `forgejo.push.remote`, and `forgejo.push.knownHostsSecret` (default `KNOWN_HOSTS`), the known_hosts line for its
  host. Only the helper's step sees them, and it moves them into files before any dispatch.
- **Branch protection** on main that lets the deploy key push.

## Changing it

- **What `render` reads** (`forgejo` and `timezone`): edit `meeting-kit.yaml`, run `just meeting-render`, commit,
  merge. `just meeting-check` fails while `.forgejo/` lags. A renamed `forgejo.workflow` removes the old file; a
  workflow file of that name that the kit didn't render (no marker on its first line) is never written over.
- **The workflow or the helper:** change the kit's templates (`forgejo/`), release, then upgrade the kit in the
  repository and render.
- **Try a run:** dispatch the workflow by hand; `dry_run` is on by default. It prints the prompts and the claude
  arguments, calls no model and pushes nothing. A dry run may come from any branch; a real one only from main.
- **Pause the schedules:** `forgejo.scheduled: false` and a render drops the schedules and the push trigger, and
  keeps manual runs. Disabling the workflow in the repository's Actions settings stops manual runs too.

## Open edges

- With `cancel-in-progress: false`, Forgejo runs a group's pending runs in sequence, so a backlog of ticks (behind a
  long workday, or after the runner was down) drains one tick at a time. That is harmless: the date file keeps the
  workday to once a day, and a tick with nothing to synthesize ends quickly.
- The push is a fast-forward of main: a push to main by anyone else during a run makes that run's push fail (named
  in the report). The next synthesis tick redoes synthesis; a briefing is not retried.
