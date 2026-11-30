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
in progress). It checks out the event's commit as `main` with its submodules, then runs
`.forgejo/meeting-kit/agents.sh` (rendered beside it), which:

1. **Picks the run** from the event (below), and refuses a real run from any ref but `refs/heads/main`: a run lands
   on main, and from a branch main would fast-forward to that branch.
2. **Builds the host's tools**, `nix build "path:$PWD/<forgejo.toolsFlake>#tools"` (default `nix/agent-tools`):
   `meeting-kit` and `meeting-write-scope`, from the repository's tools package.
3. **Runs each agent under pot**: `pot dispatch --recipe <agent>` with the kit's recipes (`pattern.nix`), its inputs
   as variables (`MEETING_KIT_MEETING`, `_WHY`, `_INPUT`, `_DRY_RUN`, and `MEETING_KIT_MCP_CONFIG=/run/pot/mcp.json`).
   The agent commits in pot's clone of main and never pushes; pot names the run on stderr (`pot: run <id> · …`), and
   the runner's summary is the last line of its stdout.
4. **Lands each run before the next starts**, since every dispatch clones main as it is then. No commits:
   `pot review ID --discard`. Commits: `pot review ID --fetch`, then `meeting-write-scope --agent <agent>
   main..pot-ID/main`, then (not in a dry run) `git merge --ff-only pot-ID/main` and a push of main to
   `forgejo.push.remote` with the deploy key, then `pot review ID --discard`. A push that fails puts main back, so
   the next run doesn't clone commits that never landed. A dry run, or commits outside the write scope, keep the
   pot run for review (`pot review ID`).
5. **Reports**: `meeting-kit report` reviews what the runs returned (the rule is
   `windmill/f/meeting_kit/shared/review.ts`, as on Windmill), tells the owner (below), and fails the job once,
   naming every failure.

| Trigger | Runs |
|---|---|
| Schedule `forgejo.schedules.synthesis` | meeting-synthesis |
| Push to `main` that adds or changes a dated transcript (`notebook/raw/meetings/YYYY-MM/YYYY-MM-DD-*.md`) | meeting-synthesis |
| Schedule `forgejo.schedules.workdayStart` | workday-start |
| Manual (`workflow_dispatch`) | the `agent` chosen: one agent, or workday-start; with `meeting` for meeting-briefing; `dry_run` on by default |

**workday-start** is Windmill's workday_start flow: the calendar gate (`pot dispatch --recipe meetings`, which runs
`meeting-kit meetings --json` through the calendar server in pot's MCP config), then meeting-triage with the gate's
`meetings/1` day as `MEETING_KIT_INPUT` (skipped when the day has no meetings), then one meeting-briefing per meeting
triage chose (`output.meetings[]`: `<date>/<uid>` and its `why`), in its order, each landed before the next. Every
step carries on after a failure; the report names them all. A dry workday reads the calendar for real and
dispatches triage dry, which chooses nothing.

There is no synthesis gate, as on Windmill: the runner finds the pending transcripts itself and ends
`nothing-to-do` before any model call. The agents' own pushes never touch the transcript paths, so they never trigger
the workflow. A push that only deletes a transcript does trigger it (a path filter can't tell a deletion apart); that
run finds nothing to do.

### Schedules

Forgejo cron is five fields, in UTC, with no time zone. `render` converts each schedule (six-field, in
`timezone`, as `windmill.schedules`, which `forgejo.schedules` defaults to): minutes are listed, and where the local
hour moves with daylight saving time, the workflow fires at every UTC hour it can be, and the job checks the local
hour and weekday of the slot that fired (`MK_*_LOCAL` in the workflow: "HOURS DAYS"). The slot is the schedule's
latest UTC time at or before the job's start, so a job that waited in the queue still checks the time it was meant
for. `0 0 6 * * 1-5` in `America/New_York` becomes `0 10,11 * * *`, checked for 06:00 Monday to Friday; `0 7/15 * *
* *` becomes `7,22,37,52 * * * *`, unchecked. `render` refuses a schedule with seconds other than 0, a day of
month or month other than `*`, names instead of numbers, a zone whose offsets are not whole hours, or two schedules
that come out the same in UTC (the job tells them apart by the cron that fired).

## How the owner hears about it

Through `forgejo.alertCommand`, a command on the runner's `PATH`, called as

```text
<command> -s warning -l workflow=<workflow> -l run=<run number> <AlertName> <summary> <description>
```

that exits non-zero when it can't send. The kit names no alerting system: the command is the host's.

- **Notices** from runs that succeeded (a recording judged not a work meeting) become one `MeetingAgentNotice` per
  workflow run, every notice in its description.
- **Failures** become one `MeetingAgentFailed` per workflow run, naming each failed step or run, with the run's URL
  (`<server>/<repository>/actions/runs/<run number>`), and the job fails. Forgejo itself alerts no one about a
  failed job. A job that fails before the report (the checkout, the tools build, a manual run refused) is caught by
  the workflow's last step, which sends a `MeetingAgentFailed` saying so.
- A notice the command can't send fails the job, with the notice in the log.

The labels make each workflow run its own alert, so two runs' notices never merge. Without `alertCommand`, notices
are `::warning::` lines in the job log, and a failure only fails the job.

## Prerequisites

- **A host runner** labelled `forgejo.runner`, running jobs on the host (not in a container), with `pot`, `nix`,
  `git`, `jq`, `bash`, GNU coreutils with zone data for `timezone`, and `forgejo.alertCommand` on its `PATH`.
- **pot grants** for the recipes `meeting-synthesis`, `meeting-triage`, `meeting-briefing` and `meetings` (the
  calendar gate), in this repository, with the MCP servers the agents use (at least `calendar`) and the hosts and
  credentials the repository requests (`perSystem.kitArgs.meeting-kit.requests`). The gate's server must give its
  key by environment (`via = "env"`): meeting-kit reads `${VAR}` headers, and runs no header helper.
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

- If Forgejo's concurrency groups follow GitHub's rule (at most one pending run per group; a newer one replaces it),
  a workday-start queued behind a long synthesis run can be replaced by the next synthesis tick, and then waits for
  the next day. Not yet seen on the host; watch for a missing morning.
- The push is a fast-forward of main: a push to main by anyone else during a run makes that run's push fail (named
  in the report). The next synthesis tick redoes synthesis; a briefing is not retried.
