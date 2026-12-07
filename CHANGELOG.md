# Changelog

## v0.16.0 - 2026-12-07

The rendered Forgejo helper (`.forgejo/meeting-kit/agents.sh`) changes; `meeting-kit.yaml` stays `version: 2`.

### Changed

- **The Forgejo helper reads pot's runs/2 as well as runs/1.** The pot release after 0.9 renames a record's
  `clone.scionCommits` to `submoduleCommits`. The old helper would count a run with only submodule commits as empty,
  and discard it.

### Upgrading

Upgrade and render before the runner's pot prints runs/2.

## v0.15.1 - 2026-12-01

A finding already on the branch no longer alerts the owner on every run. `meeting-kit.yaml` stays `version: 2`; the
rendered Forgejo helper (`.forgejo/meeting-kit/agents.sh`) changes, the `windmill/` tree doesn't.

### Changed

- **The runner counts pre-existing findings; it no longer makes them a notice.** v0.15.0 added "2 pre-existing
  findings from check-kb don't block this run" to every run's notices, and the agents run every few minutes, so one
  lingering finding alerted each time. The summary now carries `preexisting`, each check's count by its program's
  name, 0 included (`{"check-kb": 2, "check-tasks": 0}`). The job log still lists the findings every run.
- **The Forgejo workflow alerts when a check's count rises.** `meeting-kit report --preexisting-state FILE` keeps
  the counts it last saw in FILE and adds a notice to the run's `MeetingAgentNotice` only for a check first seen or
  risen: "2 pre-existing findings from check-kb don't block the runs (check-kb lists them)", or "3 ... from check-kb
  (2 before) ...". A fall, or a clear, updates FILE without an alert. FILE is written after the alert is sent or
  tried, whole (temp file, then rename). The helper passes
  `${XDG_STATE_HOME:-$HOME/.local/state}/meeting-kit/<owner>/<repo>/<workflow>/preexisting-findings`, beside the
  workday date file, in a real run only: a dry run neither reads nor writes it. Without the flag, the report logs
  the counts and alerts none of them.
- **Windmill alerts none of them**: its flows keep no state across runs, and read only `notices`. The job log lists
  the findings.

### Upgrading

1. `just upgrade meeting-kit@v0.15.1` (0.y: tuteur takes it only by name), then `just meeting-render`: it rewrites
   `.forgejo/meeting-kit/agents.sh` (and the workflow's version marker); `windmill/` doesn't change. Until it is
   re-rendered, `just meeting-check` reports the helper as drift, and the old helper's report alerts no
   pre-existing findings at all (it passes no state file).
2. Nothing to do on the runner: the state file is created by the first real run, which alerts each check that has
   pre-existing findings once.
3. Done when `just meeting-check` and `just check` pass.

## v0.15.0 - 2026-12-01

A finding already on the branch no longer fails every agent run. The checks contract with notebook-kit changes:
the runner calls `check-kb --findings` and `check-tasks --findings`, from notebook-kit v3.2.0 or later (the release
that adds `--findings`; adjust this line if it ships under another version). `meeting-kit.yaml` stays `version: 2`;
the rendered `windmill/` tree and Forgejo workflow are unchanged.

### Changed

- **A baseline before the model.** After the clone (with `--here`, on the clean checkout), the runner runs the index
  (`nb-index`) and the checks and records each check's findings, then resets the clone (`git reset --hard`,
  `git clean -fdx`), so the model starts from it untouched and a `--here` checkout ends as it started. After finish,
  a check that exits 1 fails the run only on a finding that wasn't there at the baseline, and the error lists only
  those. When all its findings were already there, the run goes on, logs them, and adds a notice with the check and
  the count, not the findings (notices reach `MeetingAgentNotice`, which may go to a phone): "2 pre-existing
  findings from check-kb don't block this run (check-kb lists them)". A broken link committed from an editor used to
  fail every run until it was fixed.
- **A check that can't run fails before the model**, at the baseline: any exit but 0 or 1, or exit 1 with no
  finding on stdout. A notebook-kit without `--findings` exits 2 there ("unrecognized arguments"), with the
  version it needs in the error. An index that fails at the baseline does the same.
- **A replay takes its baseline again** on its fresh clone, before the model's files are written: the comparison is
  made on the base the commit is made on, so a finding another writer pushed meanwhile doesn't block the replay.
- The default checks are `check-kb --findings` and `check-tasks --findings`, after `nb-index`, from PATH or from
  `MEETING_KIT_TOOLS`. A dry run still runs none.

### Upgrading

1. Take notebook-kit v3.2.0 or later in the same change (`just upgrade`), with its own Upgrading steps: the runner
   calls `check-kb --findings` and `check-tasks --findings`, which an older notebook-kit refuses (every run would
   fail before the model, naming the flag).
2. `just upgrade meeting-kit@v0.15.0` (0.y: tuteur takes it only by name), then `just meeting-render`: nothing
   changes in `windmill/` or `.forgejo/`.
3. Windmill: the host rebuilds `.local/tools` after the pull as before, now with notebook-kit's new tools.
4. Done when `just meeting-check` and `just check` pass.

## v0.14.2 - 2026-11-30

### Fixed

- **Alerts are sent.** `report` and the workflow's fallback step pass `--` before the alert's name: a description
  that is a list starts with `-`, which an option parser reads as an unknown option (the first failed run on a host
  runner: "unknown option -"), so no `MeetingAgentFailed` or `MeetingAgentNotice` from `report` reached the owner.
  `forgejo.alertCommand` must accept `--` (docs/forgejo.md). Consumers: upgrade and render.

## v0.14.1 - 2026-11-30

### Fixed

- **Scheduled runs pass the main-only guard.** Forgejo's schedule event sets `github.ref` to the bare branch name
  (`main`), not `refs/heads/main`, so v0.14.0's guard refused every scheduled tick ("a real run only from main (this
  is main)") and sent `MeetingAgentFailed`. The guard now accepts both forms. Consumers: upgrade and render.

## v0.14.0 - 2026-11-30

The Windmill flows' Forgejo Actions counterpart. `meeting-kit.yaml` stays `version: 2`: the new `forgejo` section
is optional, and a file without it renders as before. The rendered `windmill/` tree is unchanged.

### Added

- **The Forgejo workflow** ([docs/forgejo.md](docs/forgejo.md)). With `forgejo` in `meeting-kit.yaml`,
  `meeting-kit render` also writes `.forgejo/workflows/<forgejo.workflow>.yaml` (default `meeting-agents`) and its
  helper `.forgejo/meeting-kit/agents.sh`, and `render --check` (`just meeting-check`) checks them. One job on a host
  runner (`forgejo.runner`) runs each agent under pot (`pot dispatch --recipe`), lands each run before the next
  (fetch, `meeting-write-scope`, fast-forward main, push with the deploy key), and ends with `meeting-kit report`.
  It runs synthesis on its schedule and on a push that adds or changes a dated transcript (in place of the Windmill
  webhook), workday-start (calendar gate, triage, one briefing per chosen meeting, every step carrying on after a
  failure) from the same schedule, and any of them by hand (`dry_run` on by default; a real run only from main). A
  schedule or push run checks out main as it is when the job starts.
- **`forgejo.scheduled: false`** renders a manual-only workflow (no schedule, no push trigger), for the cutover
  while Windmill still runs the schedules.
- **One schedule.** Forgejo's schedule event doesn't say which cron fired, so the workflow has one: the synthesis
  tick (`forgejo.schedules.synthesis`, default `windmill.schedules.synthesis`), converted to five-field UTC cron.
  Each tick first starts the workday when it is due: a weekday `forgejo.schedules.workdayStart` names, at or after
  its time and within six hours of it, local time, once per local date (a date file on the runner, written before
  the calendar gate, so a failed workday is not retried that day). That tick does no synthesis; the next one does.
  Briefings start only in the job's first 200 of its 240 minutes; the ones left are named as failures.
- **`meeting-kit report`**: the workflow's end. It reviews the runs with the Windmill flows' rule
  (`shared/review.ts`), sends one `MeetingAgentNotice` (notices) and one `MeetingAgentFailed` (failures, with the
  run's URL) through `forgejo.alertCommand`, called as `CMD -s warning -l workflow=… -l run=… NAME SUMMARY
  DESCRIPTION` (60 seconds at most), and exits 1 on a failure. Without the command, both go to the job log. The
  workflow's last step alerts when the job fails or is cancelled before the report.
- **The `meetings` recipe** (`pattern.nix`): `meeting-kit meetings --json` under pot, the workflow's calendar gate.
- **`MEETING_KIT_INPUT` and `MEETING_KIT_WHY`**: `meeting-kit run` reads `--input` and `--why` from them when the
  flag is not given, as it reads `MEETING_KIT_MEETING`, so a recipe's caller can pass triage its day and a briefing
  its reason. The command requests both from pot.

### Changed

- `render --check` names the rendered paths from the repository's top (`changed: windmill/f/<folder>/…`), since it
  now checks `.forgejo/` too.

### Upgrading

1. `just upgrade meeting-kit@<this release>` (0.y: tuteur takes it only by name), then `just meeting-render`. Without
   `forgejo` in `meeting-kit.yaml`, nothing else changes; `just meeting-check` and `just check` pass.
2. To move to Forgejo: add `forgejo` to `meeting-kit.yaml` (`runner`, `push.remote`, and `alertCommand` if the
   runner has one; [docs/config.md](docs/config.md)). A hand-kept workflow of the same name must go first
   (`git rm .forgejo/workflows/meeting-agents.yaml`): render never writes over a workflow it didn't render. Then
   `just meeting-render` and commit `.forgejo/`.
3. pot: the command now requests `MEETING_KIT_WHY` and `MEETING_KIT_INPUT`, and there is a new recipe, `meetings`.
   Grant the changed command and the `meetings` recipe in the repository. The gate reads the calendar with the key
   in `mcp.apiKey.env`, which the repository's requests already set for the agents.
4. The runner keeps the workday's date under `${XDG_STATE_HOME:-$HOME/.local/state}/meeting-kit/`: its home must
   persist between jobs.
5. Secrets: the deploy key and known_hosts as Actions secrets (`MEETING_DEPLOY_KEY`, `KNOWN_HOSTS` by default).
6. Merging the workflow to main turns its schedules on. During the cutover set `forgejo.scheduled: false` (manual
   runs only) and try it by hand, with `dry_run` on, then a real run from main. Pause the Windmill schedules, then
   drop `scheduled: false`, render, and merge: never both sides scheduled at once, or each agent runs twice.
7. Done when `just meeting-check` and `just check` pass.

## v0.13.1 - 2026-11-29

### Changed

- **claude makes no nonessential calls.** Every claude a run starts gets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
  (no telemetry, error reports or update checks). Under pot, a run reached for a telemetry host its policy blocks;
  a run needs only the model and its MCP servers.

## v0.13.0 - 2026-11-28

The review's prose and structure items (F1 to F4). `meeting-kit.yaml` is unchanged (`version: 2`); the rendered
`windmill/README.md` changes.

### Changed

- **Prompts (F1, F2).** Synthesis's Role is one plain instruction; "the queue" is defined (transcripts without a
  synthesis note at the matching path); several conversations in one recording are kept apart by conversation, not
  by "half". Briefing: the interactive "On demand" mode is gone (a headless run can't ask, and on-demand prep is a
  skill's job); "a question is a hedge" and "a clean exit" read as plain rules. Triage loses two lines that repeated
  others.
- **The rendered README (F1, F3)** shrinks to the marker, a three-sentence header, **Host requirements**,
  **Variables** and **Files**. What a run does, the push trigger, alerting and "Changing it" move to the kit's new
  [docs/windmill.md](docs/windmill.md), which the README names.
- **Structure (F3, F4).** A `knowledge-base.yaml` (entrypoints, canonical and interpretation sources, check scopes
  for docs, ask-first paths); `docs/*.md` carry lifecycle status and sources. The README is the adopter's; the
  layout and development commands move to [docs/development.md](docs/development.md). Each fact has one home:
  field meanings in docs/config.md (the example `meeting-kit.yaml` marks only required and optional), the run
  pipeline in `src/runner/runner.ts`'s doc comment, the summary's keys in its `RunSummary`.
- docs/config.md: `organization` says what reads it.

### Upgrading

1. `just upgrade meeting-kit@v0.13.0` (0.y: tuteur takes it only by name), then `just meeting-render` and commit
   `windmill/` (the README changes).
2. A repository's `instructions.meeting-briefing` appendix that relied on the "On demand" section: move that use to
   a skill.
3. Done when `just meeting-check` and `just check` pass.

## v0.12.0 - 2026-11-28

The rest of the review's code and config items (C2, C4, C5, C6). `meeting-kit.yaml` stays `version: 2`, and every
existing file stays valid. The rendered `agent/run.sh` changes.

### Changed

- **Defaults for one-value fields (C2).** `mcp.apiKey.header`, `.env` and `.variable` default to `X-API-Key`,
  `MCP_API_KEY` and `mcp_api_key`, and `windmill.claudeConfigDir` to `.claude-<folder>` (underscores as hyphens).
  docs/config.md states the rule: a field is added once a second value is in use, and `version` changes only with a
  breaking release.
- **The runner reads no config itself (C4).** What a run takes from the repository (whether the agent is enabled,
  identity, today, instructions and appendix, MCP config and tools, the meeting) comes through its `settings`
  dependency, `src/runner/settings.ts` `meetingKitSettings`, read from the run's clone. `runner.ts` is the generic
  scoped run: clone, model, scope, finish, checks, commit, push with replay.
- **The runner owns the checks list (C5).** It reports missing check programs (`nb-index`, `check-kb`,
  `check-tasks`, from notebook-kit v2.0.0 or later) before the model runs (a dry run needs none), instead of failing
  after it. The rendered `agent/run.sh` checks only for the runner.
- **Smaller items (C6).** A daily note's missing section goes after the kit's sections (`Meeting Summaries`, `Work`)
  in the order of the vault's `templates/daily.md`, instead of a fixed list. `agent/run.sh` has one backstop time
  limit (95 minutes) instead of one per agent name. `nix/package.nix` asserts bun 1.2.21 or later with a clear
  message.

### Upgrading

1. `just upgrade meeting-kit@v0.12.0` (0.y: tuteur takes it only by name), then `just meeting-render` and commit
   `windmill/`.
2. Optional: drop `mcp.apiKey` and `windmill.claudeConfigDir` from `meeting-kit.yaml` where they equal the defaults.
3. A daily template without `## Lookups` or `## Agent sessions` no longer orders those sections: a section the
   template lacks goes at the end of the note.
4. Done when `just meeting-check` and `just check` pass.

## v0.11.0 - 2026-11-28

The rendered tree is marker-owned (review item B3). `meeting-kit.yaml` is unchanged (`version: 2`).

### Changed

- **The rendered `windmill/README.md` starts with a marker**: `<!-- meeting-kit render: f/<folder>/ (meeting-kit
  vX.Y.Z). Generated; do not edit. -->`. `render --check` ignores the version in it, so an upgrade that changes no
  template needs no render.
- **`render` refuses an existing `f/<folder>/` the marker doesn't name** (exit 2), instead of rewriting any
  configured folder and removing its other files. `--check` reports it as `unmarked`. A README rendered before the
  marker counts as one, so an upgrade renders over its own folder.
- **A renamed `windmill.folder`**: `--check` reports the folder the marker names as `renamed`, and `render` removes
  it, so the old folder is never orphaned silently.
- `wmill.yaml` stays the repository's: the README and docs/config.md say to change its `includes` with the folder.
- `kitVersion` moves to `src/version.ts`.

### Upgrading

1. `just upgrade meeting-kit@v0.11.0` (0.y: tuteur takes it only by name), then `just meeting-render` and commit
   `windmill/` (the README gains the marker line).
2. Done when `just meeting-check` and `just check` pass.

## v0.10.1 - 2026-11-28

Internal (review item B2). Nothing to do on upgrade beyond `just upgrade`.

- **One template filler.** The runner fills the agents' instruction templates with `meeting-kit render`'s `fill`
  (`src/render/tree.ts`) instead of a second implementation. An unknown placeholder's error now reads
  `unknown placeholder(s) {{name}}; known: ...` in both.

## v0.10.0 - 2026-11-28

A breaking version for the rendered `windmill/` tree (review item B1): render only what Windmill must have fixed,
and read the rest from `meeting-kit.yaml` at run time. `meeting-kit.yaml` is unchanged (`version: 2`).

### Changed

- **The runner writes claude's MCP config** from `meeting-kit.yaml` `mcp` in its clone (every server, the key
  header as a reference to `mcp.apiKey.env`) when it is given no `--mcp-config` or `MEETING_KIT_MCP_CONFIG`. The
  rendered `agent/run.sh` no longer writes one, so a change to `mcp.servers` needs no render.
- **"Today" is the date in `meeting-kit.yaml` `timezone`**, read by the runner, when `--today` is not given (it was
  the process's local date). The rendered `agent/run.sh` no longer sets `TZ`.
- **The calendar gate runs `meeting-kit meetings --json`** on the agent worker, through `agent/run.sh` with
  `agent: meetings` (it reads the MCP servers' key, and no deploy key or Claude token). It reads `calendar` and
  `mcp.servers.calendar` from the mounted checkout's `meeting-kit.yaml`, so a calendar change needs no render, and
  the flow and its schedule take only `dry_run`. Its result, meeting-triage's `--input`, is the `meetings/1`
  listing (meetings carry `id` and `title`; before, the gate's own shape with `summary`).
- The calendar rule and the MCP client move from the Windmill templates into `src/meetings/` (`calendar.ts`,
  `mcp.ts`). The rendered tree loses `meeting_briefing/calendar.ts`, `shared/mcp.ts`, `shared/windmill.ts` and the
  gate's inline script.
- `meeting-kit render` reads only `windmill`, `timezone` (for the schedules) and `mcp.apiKey`; it no longer needs a
  calendar server to render.

### Upgrading

1. `just upgrade meeting-kit@v0.10.0` (0.y: tuteur takes it only by name), then `just meeting-render` and commit
   `windmill/`. The diff removes the files above and the calendar arguments from `workday_start`.
2. The host's sync must delete the removed Windmill scripts (a sync that only adds leaves
   `f/<folder>/meeting_briefing/calendar` and `f/<folder>/shared/{mcp,windmill}` behind; they are harmless but
   stale).
3. The calendar gate now runs on the `agent` worker (one job at a time) instead of the default workers.
4. A caller of `meeting-kit run meeting-triage --input` of its own passes a `meetings/1` listing
   (`meeting-kit meetings --json`).
5. Done when `just meeting-check` and `just check` pass.

## v0.9.0 - 2026-11-28

### Added

- **A kit for pot (kit/1.2), with one fixed-word recipe per agent** (`pattern.nix`): `meeting-synthesis`,
  `meeting-triage` and `meeting-briefing`, each `meeting-kit run <agent> --here`, for `pot dispatch --recipe <agent>`
  (pot v0.7.0). The command `meeting-kit` has write access to the checkout; its reach beyond its own variables is
  the consumer's, through `perSystem.kitArgs.meeting-kit.requests`. A repository whose flake takes pot gets it in its
  `pot-kits`; one without, nothing changes.
- **`meeting-kit run --here`** ([docs/cli.md](docs/cli.md#meeting-kit-run)): the run works in the checkout it starts
  in (pot's clone), which must be clean, and commits without pushing (status `committed`).
- **A recipe's inputs from the environment** when the flag is not given: `MEETING_KIT_MEETING`,
  `MEETING_KIT_DRY_RUN`, `MEETING_KIT_MCP_CONFIG`.
- **`meeting-kit write-scope --agent NAME BASE..TIP`**, also `meeting-write-scope` in the repository's tools
  ([docs/cli.md](docs/cli.md#meeting-kit-write-scope)): the host's check of an agent's commits against its write
  scope before a push. It is no kit command, so pot never wraps it.

## v0.8.1 - 2026-11-28

Docs only.

- **`docs/executable-kits.md`** now says only how meeting-kit applies the rules for kits that ship code, which
  moved to tuteur's guide [Ship code in a kit](https://github.com/danielnaab/tuteur/blob/main/docs/guides/ship-code.md)
  (review item D3). Its "Evolving" section is gone.

### Upgrading

`just upgrade` (a patch). Nothing else changes.

## v0.8.0 - 2026-11-28

A breaking version for callers of `meeting-kit check-config`, which is gone (review items C1 and C3).
`meeting-kit.yaml` is unchanged (`version: 2`).

### Removed

- **`meeting-kit check-config`.** `meeting-kit render --check` and every command that reads the config validate
  it the same way and list every problem. `just meeting-check` now runs `render --check` alone.

### Changed

- **One agent list.** `src/config/config.ts` `AGENTS` names the agents; the runner's `src/runner/registry.ts` is a
  static map from those names to their definitions (`AGENT_DEFINITIONS`), checked by the type checker, in place of
  the `AgentRegistry` class and its lazy module loaders. The rendered runner script's agent dropdown is rendered
  from `AGENTS`. The rendered `agent/run.script.yaml` changes only in a comment.

### Upgrading

1. `just upgrade meeting-kit@v0.8.0` (0.y: tuteur takes it only by name), then `just meeting-render` and commit
   `windmill/`.
2. A script or recipe of the repository's own that calls `meeting-kit check-config --root DIR`: call
   `meeting-kit render --check --root DIR` instead.
3. Done when `just meeting-check` and `just check` pass.

## v0.7.0 - 2026-11-28

A breaking version: `meeting-kit.yaml` moves to `version: 2`. The kit names no MCP tools any more: the repository
grants tool access per server, and names the calendar tool the calendar gate calls (review item A3).

### Changed

- **`mcp.servers.<key>.tools` (required)** grants an agent given that server either every tool (`all`, only for an
  endpoint that exposes read-only tools) or the tools listed, as the server names them. The runner turns it into
  `--allowedTools` (`mcp__<key>`, or `mcp__<key>__<tool>`). Before, the kit hard-coded a gateway's tool names
  (`src/agents/mcp-tools.ts`, removed), and an agent pointed at a server with other names ran without its tools and
  no error.
- **`calendar.tool` (required)** names the calendar server's tool that lists one day. The workday_start calendar
  gate, `meeting-kit meetings` and `run --meeting` call it. Its input and answer are documented in
  [docs/config.md](docs/config.md#the-calendar-tool), and an answer in another shape fails with an error naming the
  tool.
- **Prompts** (meeting-triage, meeting-briefing) describe lookups in plain language and name no tools.
- `AgentDefinition.tools` holds only Claude Code's own tools; `mcpServers` still names the server keys.

### Upgrading

1. `just upgrade meeting-kit@v0.7.0` (0.y: tuteur takes it only by name).
2. In `meeting-kit.yaml`: set `version: 2`; add `calendar.tool` (the tool the kit called before was
   `Calendar__events`); give each `mcp.servers.<key>` a `tools`. For the servers and names v0.6 assumed:

   ```yaml
   calendar:
     id: ...
     tool: Calendar__events
   mcp:
     servers:
       calendar:
         url: ...
         tools: [Calendar__list_calendars, Calendar__events, Calendar__search, Calendar__get_event, Calendar__free_busy]
       contacts:
         url: ...
         tools: [Contacts__search_contacts, Contacts__get_contact]
       records:
         url: ...
         tools: [Records__search_records, Records__read_record, Records__related_records]
   ```

   Use `tools: all` for a server only when its endpoint exposes read-only tools alone.
3. `just meeting-render` and commit `windmill/` (the calendar gate now names the tool).
4. Done when `just meeting-check` and `just check` pass. A version 1 file fails with a message that points here.

## v0.6.1 - 2026-11-28

The first of the 2026-11-09 review's changes (group A): a `capture` command, two prompt fixes and a docs pass.
Compatible: `meeting-kit.yaml` and the rendered `windmill/` tree are unchanged.

### Added

- **`meeting-kit capture [--root DIR] [FILE]`** files a transcript (FILE, or stdin) in the vault and prints its
  path inside `notebook/`, as `bun src/capture/capture.ts` did. A caller runs the command from the repository's
  tools instead of the pattern's source. [docs/cli.md](docs/cli.md) documents the input's frontmatter (`date` and
  `title` required, the rest kept) and the exit codes: 0 filed, 1 input it can't file, 2 usage.

### Changed

- **meeting-briefing: no em-dash rule.** The kit's instructions no longer ban em dashes (the synthesis template
  uses them). A repository that wants a house style says so in its `instructions` appendix.
- **meeting-briefing: `title` is double-quoted** in the briefing's frontmatter, so a title with a colon no longer
  breaks it.
- **Docs:** the README pins through tuteur (`.patterns/`, `tuteur add -C .`, no `nix run .#` at a vault's top),
  sets `allow-duplicate-variables` beside the import, and points at CHANGELOG.md's newest release instead of a
  fixed tag; graft's names are gone from the comments; `config.ts` says the runner also reads `timezone` and
  `calendar`; `AgentDefinition.instructions` and `schema` are relative to the kit, not the vault.

### Upgrading

1. `just upgrade` (a patch: tuteur takes it unnamed). No render: `windmill/` is unchanged.
2. A caller of `bun <pattern>/src/capture/capture.ts --root DIR` can move to `meeting-kit capture --root DIR` from
   the repository's tools. The script still runs, with the same output.
3. Done when `just meeting-check` and `just check` pass.

## v0.6.0 - 2026-11-27

A breaking version: the provider file is `pattern.nix`, tuteur's name for it from v0.2.1, in place of graft's
`graft.nix`. What the kit gives a repository is unchanged.

### Changed

- **`graft.nix` is now `pattern.nix`** ([provider/3](https://github.com/danielnaab/tuteur/blob/v0.2.1/docs/reference/provider.md)):
  the same `meeting-kit` tool, with the kit's pinned bun. The kit's own flake and the README name it.

### Upgrading

1. Take tuteur v0.2.1 or later first (a patch: `nix run .#tuteur upgrade`, or the weekly job): tuteur v0.2.0 and
   graft read only `tuteur.nix` or `graft.nix`, so with this version their repository's tools lose `meeting-kit`.
2. Take this version by name: `nix run .#tuteur upgrade meeting-kit@v0.6.0`.
3. Done when `nix run .#tuteur check` passes and `meeting-kit --help` runs from the repository's tools.

## v0.5.0 - 2026-11-24

People notes are named by the person's name, as notebook-kit v2.3.0 names wiki pages: `wiki/people/Ada Lovelace.md`,
with no `title` or heading repeating it, so Obsidian's `[[` autocomplete and link text show the name. Vaults whose
people notes are still slug-named with a `title` keep working.

### Changed

- **People resolve by filename too.** A person note's name is its `title` when it has one, else its filename, so a
  note without `title` is found (before, it was skipped).
- **New people notes are named by the name** (`createPerson`, `people.ts create`): `wiki/people/Robin Hart.md`
  with `aliases: ["@Robin Hart"]` and no `title` or `# heading`. A name a filename can't hold
  (`: / \ ? * " < > | # ^ [ ]`) gets the nearest filename, `Jo / Joanne Park` -> `Jo - Joanne Park.md`, and keeps
  `title`.
- **Links to people are percent-encoded** (`../../../wiki/people/Ada%20Lovelace.md`): the resolutions
  meeting-briefing and meeting-synthesis put in their prompts. Before, a space was written as is, which breaks a
  Markdown link.
- **Agent instructions** (meeting-synthesis, meeting-briefing, meeting-triage): person notes are named by the
  person's name; link to the file name found, spaces as `%20`, never a slug guessed from the name; new person
  notes (synthesis) have no `title` or heading.
- `src/vault/names.ts`: `fileName` (mirrors notebook-kit's `names.py`) and `linkPath`.

### Upgrading

1. `just upgrade meeting-kit@v0.5.0`, then `just meeting-render` and commit the rendered `windmill/` with it.
   `meeting-kit.yaml` is unchanged (`version: 1`).
2. Optional: rename existing people notes with notebook-kit v2.3.0's `just names --fix notebook/wiki/people`
   (or the whole `wiki/`). Before that, the agents keep resolving the slug-named notes by `title`.
3. Local instructions (`instructions.<agent>`) that give people's paths as slugs: give the file names instead.
4. Done when `just meeting-check` and `just check` pass.

## v0.4.0 - 2026-11-21

The command gains typed arguments a caller can validate: `meeting-briefing` takes a meeting by ID instead of free
JSON, and `meeting-kit meetings` lists the IDs. It breaks callers of `run meeting-briefing --input` and changes the
rendered `windmill/` tree. `meeting-kit.yaml` is unchanged (still `version: 1`).

### Added

- **`meeting-kit meetings [--json] [--date YYYY-MM-DD] [--root DIR]`** lists one day of the configured calendar
  (default today, in `timezone`): the meetings `run meeting-briefing --meeting` accepts, each with its ID
  `<date>/<uid>`, and the events left out, with the reason. It reads the calendar through
  `mcp.servers.calendar` with the key in the environment variable `mcp.apiKey.env`, applying the workday_start
  calendar gate's rule (the same file). Human lines by default; `--json` prints the versioned `meetings/1` shape.
  Exit codes: 0 listed, 1 calendar unreadable, 2 bad arguments, config or environment.
  [docs/cli.md](docs/cli.md) documents the command, the shape and the exit codes.
- **`meeting-kit run meeting-briefing --meeting ID [--why TEXT]`**. The runner reads the meeting from the
  calendar when the run starts. An ID that the calendar doesn't list fails the run, and the error gives the
  command that lists the IDs. `--why` carries the triage's one line, as the flow's `why` did.
- **`AgentDefinition.takes`** (`"meeting"`, `"input"`, or absent) says which arguments an agent accepts. An
  argument the agent does not take, or a missing `--meeting`, is a usage error (exit 2) before anything is
  cloned.

### Changed

- **`--input` is meeting-triage's alone.** Its caller is the workday_start flow, which passes the calendar gate's
  day. meeting-briefing rejects `--input`, and meeting-synthesis takes neither argument.
- **meeting-briefing resolves only the organizer.** Before, it also resolved the `attendees` an `--input` could
  carry. The calendar listing has the organizer and an attendee count, and the model still reads the attendees
  from `get_event`.
- **The runner script's agent dropdown is rendered from the runner's registry** (`src/runner/registry.ts`
  `AGENT_NAMES`), not written out in `agent/run.script.yaml`.
- **`agent/run.sh` takes five arguments: `agent`, `meeting`, `why`, `input`, `dry_run`.** Before, it took
  `agent`, `input` and `dry_run`. The workday_start briefing loop passes `meeting` (the gate's date and the
  triage's uid) and `why` instead of `input`. The flow, the script's schema, `run.sh` and the rendered `README.md`
  change. `dry_run` is still a string.

### Upgrading

1. Upgrade the kit, `just meeting-render`, and commit `windmill/`. Deploy it and the checkout's tools together:
   the new flow passes `--meeting`, which an older runner rejects, and an older flow passes `--input` to the
   briefing, which this runner rejects.
2. Change anything outside the flows that ran `meeting-kit run meeting-briefing --input '{…}'` (scripts, notes,
   a manual Windmill run of `agent/run` with `input`):
   - find the meeting's ID with `meeting-kit meetings --date YYYY-MM-DD` (from the repository's checkout, with
     the `mcp.apiKey.env` variable set);
   - run `meeting-kit run meeting-briefing --meeting <date>/<uid>`, adding `--why "…"` if you had a `why`.
   A meeting the calendar does not list (all-day, cancelled, declined, solo) can no longer be briefed by passing
   its JSON.
3. Nothing changes for `meeting-kit run meeting-triage --input` or for meeting-synthesis.
4. A positional call of `f/<folder>/agent/run` (rather than by name, as the flows call it) must use the new
   order: `agent, meeting, why, input, dry_run`.

## v0.3.1 - 2026-11-16

### Fixed

- **The model fallback missed the org spend limit.** A Team or Enterprise account stops with "You've hit your org's
  monthly spend limit · ask your admin to raise it", which the usage-limit check (one word between "hit your" and
  "limit") did not match, so the run failed instead of moving to the fallback. Up to 40 characters of words,
  apostrophes (straight or curly) and hyphens may now come between them. No config or rendered-tree change.

## v0.3.0 - 2026-11-16

### Added

- **Model fallback** (`windmill.modelFallback` in `meeting-kit.yaml`, optional). When `claude` stops on the account's
  usage limit (a subscription's session, weekly or monthly limit, or a rate limit), the runner resets its clone and
  reruns the model once through an Anthropic-compatible gateway: `baseUrl` (`ANTHROPIC_BASE_URL`), the key from the
  Windmill variable `variable` as the bearer token, and optionally also in `header`. The subscription's token is
  removed from that run. The job's result gains `fallback: "usage-limit"` and the label `model:fallback`. Without
  the config, or with the variable missing (a warning), a usage limit fails the run as before.
- The runner reads the fallback from `MEETING_KIT_FALLBACK_BASE_URL`, `MEETING_KIT_FALLBACK_TOKEN` and
  `MEETING_KIT_FALLBACK_HEADER`, so `meeting-kit run` outside Windmill can use it too. The model's own `claude`
  never sees them.

### Changed

- `run.sh` also unsets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_CUSTOM_HEADERS` before the run,
  so a stray one can't redirect the subscription's run. The rendered `windmill/` tree changes (`run.sh`,
  `README.md`) whether or not the fallback is configured.
- claude's stderr is read (and still passed through to the job log), to recognize a usage limit reported there.

### Upgrading

No config change is needed. `graft upgrade meeting-kit@v0.3.0`, then `meeting-kit render` and commit `windmill/`.
To turn the fallback on, add `windmill.modelFallback`, render, and create its Windmill variable.

## v0.2.0 - 2026-11-13

The kit wires itself into a repository that grafts it with graft v2.13.0 or later, where providers are git
submodules. 0.y counts as a major for graft, so `graft upgrade` takes it only when named
(`meeting-kit@v0.2.0`). It needs notebook-kit v2.0.0 or later in the same repository (the index tool's new name).

### Added

- **`graft.nix`:** graft's mkFlake adds the `meeting-kit` command to the repository's graft tools
  (`packages.<system>.tools`). It runs from graft's store copy of the kit alone, as before, on bun 1.3.3 that the
  kit pins itself (nixos-25.11 at the revision of its own `flake.lock`, a fixed-output fetch). The kit's own
  flake builds its package from `graft.nix`, so the command is defined once.

### Changed

- **The runner fills the repository's scions.** After its shallow clone it runs
  `git submodule update --init --recursive` (at depth 1 where the server allows it), so an agent reads the kits
  in the clone (`bun <scions>/meeting-kit/…`) and `check-kb` resolves links into them. The host's git needs read
  access to every scion's URL.
- **The runner and `run.sh` call `nb-index`** (was `index`), notebook-kit v2.0.0's name. The rendered
  `windmill/` tree changes (`run.sh`, `README.md`).
- **Docs:** call `meeting-check` from `check-local`'s body, never as its dependency: with the scion empty,
  `import?` skips the kit's recipes and `just` then rejects the whole justfile.
- README, `docs/executable-kits.md` and `meeting-kit.just` describe the submodule shape:
  `import? "scions/meeting-kit/meeting-kit.just"`, the whole repository grafted, `.gitattributes` read only by
  `git archive`. `nix/package.nix` is unchanged and still takes `{ pkgs, bun ? pkgs.bun }`.

### Upgrading

In a repository on graft v2.13.0 or later that grafted meeting-kit v0.1.x in copy mode (follow graft's own
v2.13.0 Upgrading steps first; they remove the `meeting-kit` flake input):

1. Graft the kit: `nix run .#graft add https://github.com/danielnaab/meeting-kit@v0.2.0` (for a flake in a
   subdirectory, add `--scions` with its scions directory, e.g. `--scions nix/agent-tools/.scions`). Commit.
2. In `flake.nix`, delete the `import "${inputs.meeting-kit}/nix/package.nix" { … }` wiring (for example in
   notebook-kit's `extraPackages`). `meeting-kit` is now in `packages.<system>.tools` from graft.
3. Delete the repository's own bun input (such as `nixpkgs-bun`) if it was there only for meeting-kit; keep it if
   the repository uses bun itself (graft's `perSystem` can add it to the tools).
4. In the justfile, change `import ".scions/meeting-kit/meeting-kit.just"` to
   `import? "<scions directory>/meeting-kit/meeting-kit.just"`. Other paths that named the old scion
   (`bun .scions/meeting-kit/…` in docs or instruction appendices) move the same way. If `check-local` lists
   `meeting-check` as a dependency (`check-local: meeting-check`), call it from the body instead:
   `check-local:` then, indented, `@{{just_executable()}} --justfile {{quote(justfile())}} meeting-check`.
5. Take notebook-kit v2.0.0 in the same change (its own Upgrading steps); drop any `index` → `nb-index` shim.
6. `just meeting-render`, then commit `windmill/` (`run.sh` now checks for `nb-index`).
7. Check: `nix build .#tools && ./result/bin/meeting-kit version` prints `v0.2.0`; `just meeting-check` passes.

## v0.1.3 - 2026-11-11

### Changed

- notebook-conventions is now notebook-kit: README, and the usage comments in `flake.nix` and `nix/package.nix`,
  use the new name (`${inputs.notebook-kit}/nix/workspace.nix`). Nothing else changes; a workspace takes this
  release with notebook-kit v1.0.0.

## v0.1.2 - 2026-11-08

### Changed

- Copyright notice: Copyright 2026 Daniel Naab (`LICENSE`, `NOTICE`, README).

## v0.1.1 - 2026-11-08

### Changed

- An instruction appendix may be a regular document in its repository. Its YAML frontmatter, its `#` title, and a
  trailing `## Sources` section stay out of the prompt, so the appendix can carry lifecycle status and provenance.

## v0.1.0 - 2026-11-08

The first release. It extracts the content-neutral meeting tooling from a private work-memory vault, where it ran
in production, and makes everything specific to that vault configurable.

### Added

- `meeting-kit` command (`nix/package.nix`): `run <agent>`, `render [--check]`, `check-config`, `version`.
- `meeting-kit.yaml` v1 ([docs/config.md](docs/config.md)): owner, organization, time zone, agents, commit identity,
  per-agent instruction appendices, calendar, MCP servers, and Windmill folder, mount, schedules, and webhook.
- Agents: `meeting-synthesis`, `meeting-triage`, `meeting-briefing`, with neutral instruction templates.
  Capture: `src/capture/capture.ts`.
- Windmill templates, rendered into the repository's `windmill/f/<folder>/`:
  - the agent runner script;
  - the synthesis tick;
  - push-triggered synthesis: an HTTP route with HMAC signature auth, a path filter, and the tick as a subflow;
  - the weekday briefings.
- `meeting-kit.just`: `meeting-check`, `meeting-render`, `meeting-run`.
- [Executable kits](docs/executable-kits.md): the pattern, for other kits that ship code.
