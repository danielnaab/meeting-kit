---
status: working
sources:
  - windmill/f/meeting_kit/ (the templates)
  - src/runner/runner.ts (the run pipeline, RunSummary)
---

# The Windmill flows

What the rendered `windmill/f/<folder>/` tree does on the Windmill host. The tree's own README (rendered from
`windmill/README.template.md`) lists what the host must provide and the files; this page says how the flows behave
and how to change them. `<folder>` is `meeting-kit.yaml` `windmill.folder`. The Forgejo workflow
([forgejo.md](forgejo.md)) runs the same agents under pot and replaces these flows; during a cutover both render, and
only one side's schedules stay on.

## What a run does

`agent/run.sh` reads its `f/<folder>/` variables, drops every `WM_*` variable, keeps `claude` current on
`/agent-home`, and runs the checkout's `.local/tools/bin/meeting-kit run <agent>` with the MCP servers' key in the
environment variable `mcp.apiKey.env`, and `MEETING_KIT_REMOTE`, `MEETING_KIT_TOOLS`, `GIT_SSH_COMMAND` and
`CLAUDE_CONFIG_DIR` set. The run itself (clone, settings from `meeting-kit.yaml`, prepare, the baseline index and
checks, model, scope checks, finish, index and checks, commit, push) is described in the doc comment of
[`src/runner/runner.ts`](../src/runner/runner.ts). The runner's JSON summary (`RunSummary` there) becomes the job's
result, with `commit` (the checkout's), `claude` and `wm_labels` added.

With `meetings` in place of an agent, `agent/run.sh` is workday_start's calendar gate: it runs
`meeting-kit meetings --json` on the checkout's `meeting-kit.yaml`, with only the MCP servers' key, and the
`meetings/1` listing is the job's result ([cli.md](cli.md)).

There is no synthesis gate: the runner's `prepare` finds the pending transcripts (a transcript without a synthesis)
and returns "nothing to do" before any model call, and the flow then shows as skipped. Every tick is a full run, and
a missed tick is covered by the next one.

## Push-triggered synthesis

With `windmill.webhook` set, `on_push.http_trigger.yaml` serves `POST /api/r/<windmill.webhook.route>` (not
workspaced, asynchronous). Windmill checks the request's HMAC-SHA256 signature (hex, in the header
`windmill.webhook.signatureHeader`) against the variable `f/<folder>/webhook_secret`, through the `webhook_auth`
resource. Point the git server's push webhook at that URL, with the same secret and a JSON body. The `filter` step
runs the tick only for a push to the default branch that adds or modifies a dated transcript
(`notebook/raw/meetings/YYYY-MM/YYYY-MM-DD-<slug>.md`); a payload without commit file lists runs it anyway, and a
deletion never does. The schedule stays as the backstop.

The host's sync has to push the folder's triggers and resources (a sync that skips them leaves the webhook
unserved), and the `webhook_secret` variable has to exist before the resource that names it is used.

## How the owner hears about it

- **A failed run** exits non-zero, and the job log's last line says why. The flow fails, and the host's failed-job
  alerting picks it up. In `workday_start`, every step before `check` carries on after an error, so all briefings
  get their chance; `check` then fails the flow once and names each failure.
- **A notice** from a run that succeeded, such as a recording judged not a work meeting, becomes one
  `MeetingAgentNotice` per flow run through the host's `f/infra/alert`. The alert is labelled with the flow and the
  job, so two runs' notices never merge. If the alert can't be sent, the flow fails instead, with the notice in the
  error.
- **Findings already on the branch** don't fail a run; the job log lists them. The flows keep no state across runs,
  so they alert none of them (the Forgejo workflow alerts when a check's count rises).

## Changing it

- **The runner, the agents, their instructions, and what the runner reads from `meeting-kit.yaml`** (see
  [config.md](config.md)): merge to `main`. The next run after the host checkout's next pull uses them.
- **What `render` reads** (schedules and their time zone, folder, mount, claude config dir, MCP key variable,
  webhook, model fallback): edit `meeting-kit.yaml`, run `just meeting-render`, commit, merge. The host pushes the
  folder from its checkout; never `wmill sync push` by hand. A new `windmill.folder` moves the tree: `render`
  removes the folder it rendered before. `wmill.yaml` is not rendered: if its `includes` name the folder, change
  them in the same commit.
- **A schedule, flow or script itself:** change the kit's templates (`windmill/f/meeting_kit/`), release, then
  upgrade the kit in the repository and render.
- **Try a run:** run `f/<folder>/agent/run` from the Windmill UI with `dry_run: 'true'`. It prints the prompt and the
  claude arguments, calls no model and pushes nothing. Both scheduled flows also take `dry_run`. A briefing needs
  `meeting`, an ID that `meeting-kit meetings` lists (`<date>/<uid>`); `input` is meeting-triage's alone.
- Windmill applies no flow defaults to a scheduled run, so each schedule passes every flow argument; the kit's tests
  check this.
