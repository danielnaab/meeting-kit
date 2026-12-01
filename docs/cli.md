---
status: working
sources:
  - src/cli.ts
  - src/runner/cli.ts
  - src/meetings/command.ts
  - src/capture/capture.ts
---

# The `meeting-kit` command

A repository that pins the kit has `meeting-kit` in its tools (`pattern.nix`). Output is for people by default. `--json`,
where a command has it, prints one JSON object whose `schema` field names its shape and version. Errors go to
stderr, say what failed, and give the command that fixes it or tries again.

| Command | What it does |
|---|---|
| `meeting-kit run <agent> [options]` | Run one meeting agent on a fresh clone of the repository, or in this checkout with `--here` (below) |
| `meeting-kit write-scope --agent NAME BASE..TIP` | Check an agent's commits against its write scope, on the host, before a push (below) |
| `meeting-kit meetings [--json] [--date YYYY-MM-DD] [--root DIR]` | List the day's meetings, by the ID `run meeting-briefing --meeting` takes |
| `meeting-kit capture [--root DIR] [FILE]` | File a transcript (FILE, or stdin) in the vault and print its path |
| `meeting-kit render [--root DIR] [--check]` | Write (or check) the repository's `windmill/` tree and Forgejo workflow from `meeting-kit.yaml` |
| `meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] [--preexisting-state FILE] RESULTS` | The Forgejo workflow's end: review its runs, alert the owner, fail on a failure (below) |
| `meeting-kit version` | The kit's version |

## `meeting-kit meetings`

Reads one day (`--date`, default today in `meeting-kit.yaml` `timezone`) of the calendar `calendar.id` through
the calendar MCP server `mcp.servers.calendar`, with the key from the environment variable `mcp.apiKey.env`. It
applies the rule the workday_start flow's calendar gate applies. Under pot (the kit's `meetings` recipe, the
Forgejo workflow's calendar gate), the run holds that key as the agents' runs do, through the command's requests.
`MEETING_KIT_MCP_CONFIG` is claude's MCP config only; `meetings` does not read it. All-day, cancelled, declined or free events, and
events with no other attendees, are not meetings to prepare for: they are listed under `dropped`, with the reason,
and `--meeting` does not accept them. `--root` is the repository whose `meeting-kit.yaml` is read (default `.`).

A meeting's ID is `<date>/<uid>`: the day it was listed for, and its calendar uid. A recurring series shares one
uid, so the date picks the occurrence. The ID stays the same for that day when the title or time changes.

```sh
$ meeting-kit meetings --date 2026-11-09
2026-11-09/7kq2@example.org  10:00-10:30  Sprint review
not listed: Focus time (13:00): no other attendees
```

### `--json`: `meetings/1`

```json
{
  "schema": "meetings/1",
  "date": "2026-11-09",
  "calendar": "work/alex@example.com",
  "meetings": [
    {
      "id": "2026-11-09/7kq2@example.org",
      "title": "Sprint review",
      "start": "2026-11-09T10:00:00-05:00",
      "end": "2026-11-09T10:30:00-05:00",
      "calendar": "work/alex@example.com",
      "uid": "7kq2@example.org",
      "location": "Room 4",
      "organizer": "lead@example.com",
      "attendee_count": 5,
      "recurring": true,
      "status": "confirmed"
    }
  ],
  "dropped": [{ "title": "Focus time", "start": "2026-11-09T13:00:00-05:00", "reason": "no other attendees" }],
  "stale_calendars": [],
  "omitted": 0
}
```

| Field | Type | Meaning |
|---|---|---|
| `schema` | `"meetings/1"` | This shape. A change that would break a reader is `meetings/2`; a new optional field is not. |
| `date` | `YYYY-MM-DD` | The day listed |
| `calendar` | string | `meeting-kit.yaml` `calendar.id` |
| `meetings[]` | object | The meetings `--meeting` accepts, in the calendar server's order |
| `meetings[].id` | string | `<date>/<uid>`: pass it to `run meeting-briefing --meeting` |
| `meetings[].title`, `start`, `end`, `calendar`, `uid` | string | Always present. `start` and `end` are ISO 8601 with offset. |
| `meetings[].location`, `organizer`, `status` | string | Present when the calendar has them |
| `meetings[].attendee_count` | number | Present when the calendar has it |
| `meetings[].recurring` | boolean | Present when the calendar has it |
| `dropped[]` | `{title, start, reason}` | Events that are not meetings to prepare for, and why |
| `stale_calendars` | array | As the calendar server reports them: calendars not synced lately, whose events may be missing |
| `omitted` | number | Events past the calendar server's per-call cap, which nobody saw |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Listed (an empty day too) |
| 1 | The calendar could not be read. stderr has the server's answer and the command to try again. |
| 2 | The command can't start as given: an argument, `meeting-kit.yaml`, or the key's environment variable |

## `meeting-kit capture`

```text
meeting-kit capture [--root DIR] [FILE]
```

Files one freshly transcribed meeting in the vault at `--root` (default `.`), where meeting-synthesis finds it, and
prints the note's path inside `notebook/`. It reads stdin without FILE.

The input is Markdown with YAML frontmatter, then the transcript:

| Key | Required | Meaning |
|---|---|---|
| `date` | yes | The meeting's day, `YYYY-MM-DD`. It picks the month folder and the file name. |
| `title` | yes | The meeting's title. It names the file (`<date>-<slug>.md`). Quote it when it holds a colon. |
| anything else | no | Kept as given (for example `time`, `duration`, `attendees`, `source`). `type` is replaced. |

The note is `notebook/raw/meetings/YYYY-MM/<date>-<slug>.md`, with `type: Transcript` and `title` first. An existing
note is never overwritten: a second meeting with the same day and title gets `-2`, `-3`, and so on.

```sh
$ meeting-kit capture --root ~/vault recording.md
raw/meetings/2026-11/2026-11-05-weekly-sync.md
```

| Code | Meaning |
|---|---|
| 0 | Filed; stdout is the note's path inside `notebook/` |
| 1 | The input can't be filed: no `date` or `title`, frontmatter that is not valid YAML, or an unreadable FILE |
| 2 | Usage: an unknown option, or more than one FILE |

## `meeting-kit run`

```text
meeting-kit run <agent> [--meeting ID [--why TEXT] | --input JSON] [--dry-run] [--keep] [--remote URL | --here]
                        [--mcp-config PATH] [--today YYYY-MM-DD]
```

The repository is `--remote`, or `MEETING_KIT_REMOTE`. With `--here`, the run works in the checkout it starts in
instead: no clone and no push. The checkout must be clean, ignored files included (`git status --ignored`), or the
run fails before the model runs. A run that commits ends `committed`; the commit stays for a host step to check
(`write-scope`, below) and push. This is the kit's recipe for pot (`pot dispatch --recipe meeting-synthesis` runs
`meeting-kit run meeting-synthesis --here` in pot's clone). `--keep` goes with a clone only.

A recipe's words are fixed, so its inputs come from the environment when the flag is not given (an empty value is
unset): `MEETING_KIT_MEETING` for `--meeting`, `MEETING_KIT_WHY` for `--why`, `MEETING_KIT_INPUT` for `--input`,
`MEETING_KIT_DRY_RUN` (`true` or `1`; `false` or `0`) for `--dry-run`, and `MEETING_KIT_MCP_CONFIG` for
`--mcp-config` (under pot, `/run/pot/mcp.json`). Without either, the
runner writes claude's MCP config from `meeting-kit.yaml` `mcp`, the key header as a reference to `mcp.apiKey.env`.
Without `--today`, today is the date in `meeting-kit.yaml` `timezone`. Logs go to stderr. The last stdout line is a JSON
summary, `{agent, status, created, cost, output}`, plus `notices`, `preexisting` (each check that ran after
finish, by its program's name: how many of its findings were already on the branch, 0 included, as
`{"check-kb": 2, "check-tasks": 0}`; the findings themselves are in the log) and, for a failed run, `error`. `--dry-run`
prints the prompt and the claude arguments, and calls no model.

Each agent takes only its own arguments:

| Agent | Takes |
|---|---|
| `meeting-synthesis` | Neither: it finds the pending transcripts itself |
| `meeting-triage` | `--input JSON`, optional: the calendar gate's day, a `meetings/1` listing (the workday_start flow passes it) |
| `meeting-briefing` | `--meeting ID`, required: an ID from `meeting-kit meetings`. `--why TEXT`, optional: one line on why it gets a briefing. |

For `--meeting` the runner reads the meeting from the calendar when the run starts, through the server and key
that `meetings` uses. An ID the calendar doesn't list for that day fails the run, and the error gives
`meeting-kit meetings --date <date>`.

| Code | Meaning |
|---|---|
| 0 | The run finished: `pushed`, `committed` (with `--here`), `no-changes`, `nothing-to-do` or `dry-run` |
| 1 | The run failed (`status: "failed"`); the summary's `error` says why |
| 2 | Usage: a bad argument, or one the agent does not take. Nothing is cloned and no summary is printed. |

## `meeting-kit write-scope`

```text
meeting-kit write-scope --agent NAME BASE..TIP
```

The host's check of an agent's commits before they are pushed, in the checkout it runs in: every commit in
`BASE..TIP`, each with its own changes, against the agent's write scope, as the runner checks a finished run. A
created file must be in the agent's `writes.create` or `writes.modify`, a changed one in `writes.modify` (generated
`notebook/**/index.md` files always pass), and nothing is deleted. A rename is a deletion and a creation. It reads
git alone: no config, no model, no network.

Under pot, the workflow's host steps run it between `pot review ID --fetch` and the push:
`meeting-write-scope --agent meeting-synthesis main..pot-ID/main`. The repository's tools have it as
`meeting-write-scope` too: a host command, not a kit command, so pot never wraps it and no run can start it.

| Code | Meaning |
|---|---|
| 0 | Every change is inside the scope: `write-scope: meeting-synthesis: 1 commit in main..pot-1ac1/main, inside its write scope` |
| 1 | A change is outside it: stderr names each path and why (`README.md (modified outside writes.modify)`) |
| 2 | Usage, an unknown agent, or a range git can't read |

## `meeting-kit report`

```text
meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] [--preexisting-state FILE] RESULTS
```

The Forgejo workflow's last step ([forgejo.md](forgejo.md)): its helper collects what the runs returned into
RESULTS, `{"kind": "run", "agent": NAME, "run": R}` or `{"kind": "workday", "gate": G, "triage": T, "briefings":
[R, ...]}`, or a list of those (a scheduled tick: the workday, then synthesis), where each R is a runner summary, the gate's `meetings/1` listing, `null` for a step that didn't run, or
`{"error": {"message", "step_id"}}` for one that failed. The review is the Windmill flows' (failures, and notices
from runs that succeeded). With `--alert-command`, notices go out as one `MeetingAgentNotice` and failures as one
`MeetingAgentFailed` (with URL), each as `CMD -s warning -l workflow=NAME -l run=ID ALERTNAME SUMMARY DESCRIPTION`;
without it, as `::warning::` and `::error::` lines. The command gets 60 seconds; one that takes longer is stopped
and counts as not sent.

Findings already on the branch (the summaries' `preexisting`) don't fail a run, and a lingering one would alert
every run, so they are alerted only against the counts kept in `--preexisting-state FILE` (JSON, `{"check-kb":
2}`): a check whose count is higher than the kept one (first seen, or risen) adds a notice to the
`MeetingAgentNotice`, "2 pre-existing findings from check-kb don't block the runs (check-kb lists them)", with
"(2 before)" after the check's name when it rose. A lower count, 0 included, only updates FILE. A check's count is
that of the last run that reported it; a check no run reported keeps its kept count. FILE is written after the
alert is sent or tried, whole (a temporary file renamed over it); one that can't be read counts as none, with a
warning. Without `--preexisting-state` the counts are logged, never alerted.

| Code | Meaning |
|---|---|
| 0 | Nothing failed, and any notice was sent |
| 1 | A run failed, or an alert could not be sent (the notice is in the log) |
| 2 | Usage, or RESULTS can't be read |
