---
status: working
sources:
  - src/config/config.ts (the schema and its validation)
  - src/runner/instructions.ts (PLACEHOLDERS)
  - src/windmill/render.ts (what render reads)
  - src/forgejo/render.ts (what render reads for the Forgejo workflow)
---

# meeting-kit.yaml

A repository that uses meeting-kit describes itself in `meeting-kit.yaml` at its top. The kit holds nothing about
any repository: no names, calendars, servers, or schedules. [examples/meeting-kit.yaml](../examples/meeting-kit.yaml)
is a complete example. `meeting-kit render --check` (`just meeting-check`) validates the file and lists every
problem. Unknown keys are errors.

A field is added only once a second value is in use; until then the kit has the one value as a default. `version`
changes only with a breaking kit release.

Three parts of the kit read the file:

- **The runner, at run time,** reads it from its fresh clone of the vault: `owner`, `organization`, `timezone`
  (its "today"), `calendar`, `agents`, `identity`, `instructions`, and `mcp` (the servers' config it gives claude,
  the key header as a reference to `mcp.apiKey.env`, and each server's `tools`). A change merged to the vault
  reaches the next run.
- **`meeting-kit meetings`** (also workday_start's calendar gate), **and the runner for `--meeting`,** read
  `calendar`, `timezone`, and `mcp.servers.calendar` with `mcp.apiKey` to read the day's meetings
  ([cli.md](cli.md)). The key comes from the environment variable `mcp.apiKey.env`. Under pot, the run
  holds that variable through the command's requests (`perSystem.kitArgs.meeting-kit.requests`).
- **`meeting-kit render`** reads only what Windmill and Forgejo must have fixed: `windmill` (folder, mount, claude
  config dir, schedules, webhook, model fallback), `forgejo` ([forgejo.md](forgejo.md)), `timezone` for the
  schedules, and `mcp.apiKey`'s variable and environment name for the runner script. A change to those needs
  `just meeting-render` and a commit, then the host's Windmill sync (the Forgejo workflow takes effect on merge).

## Fields

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | The config format, `2` (from meeting-kit v0.7.0). It changes only with a breaking kit release, whose CHANGELOG says how to migrate. |
| `owner.name`, `owner.short` | yes | The person whose work the vault holds: the full name, and how the instructions address them. |
| `organization` | yes | The organization the vault covers. Synthesis stubs recordings outside it; triage and briefing read only its calendar. |
| `timezone` | yes | An IANA zone. It sets the agents' "today" and the schedules' zone. |
| `agents` | no | The agents this repository runs. Default: `meeting-synthesis`, `meeting-triage`, `meeting-briefing`. A run of any other agent fails. |
| `identity.name`, `identity.email` | yes | The author of the agents' commits. |
| `instructions.<agent>` | no | A Markdown file in the repository, appended to that agent's instructions under "Local rules". Use it for rules and facts specific to this vault: people's aliases, which sources to trust, boundaries. |
| `calendar.id` | yes | The calendar the triage and briefings read, as the calendar MCP server names it. |
| `calendar.tool` | yes | The calendar server's tool that lists one day, as the server names it (for example `Calendar__events`). The workday_start calendar gate, `meeting-kit meetings` and `run --meeting` call it; its input and answer are below. |
| `mcp.servers.<key>.url` | yes | The MCP servers agents may be given, by the key an agent asks for (`calendar`, `contacts`, `records`). An agent is given only the servers it lists that are configured here. |
| `mcp.servers.<key>.tools` | yes | The tools an agent given this server may call: `all` (every tool the server offers; only for an endpoint that exposes read-only tools), or a list of tool names as the server names them. The runner grants them with `--allowedTools` (`mcp__<key>` for `all`, else `mcp__<key>__<tool>`). The kit names no tools. |
| `mcp.apiKey.header`, `.env`, `.variable` | no | Every server gets the header `<header>: ${<env>}`. The agent runner sets `<env>` from the Windmill variable `f/<folder>/<variable>`. The MCP config holds only the reference, never the key. Defaults: `X-API-Key`, `MCP_API_KEY`, `mcp_api_key`. |
| `windmill.folder` | yes | The Windmill folder: `render` writes `windmill/f/<folder>/`, and the variables live under `f/<folder>/`. The rendered README's first line names it; `render` refuses an existing folder that line doesn't name, and on a rename removes the folder it rendered before. `wmill.yaml`'s `includes`, if they name the folder, are yours to change with it. |
| `windmill.mount` | yes | Where the agent worker mounts the repository's checkout, read-only. |
| `windmill.claudeConfigDir` | no | claude's config directory under the worker's persistent home. Default: `.claude-<folder>`, underscores as hyphens. |
| `windmill.schedules.synthesis`, `.workdayStart` | yes | Six-field Windmill cron expressions in `timezone`: the synthesis tick and the weekday briefings. |
| `windmill.webhook.route` | no | Turns on push-triggered synthesis: a Windmill HTTP route (`/api/r/<route>`) for the Git host's push webhook. |
| `windmill.webhook.signatureHeader` | no | The header that carries the webhook's HMAC-SHA256 (hex). Default: `X-Forgejo-Signature`. |
| `windmill.modelFallback.baseUrl` | no | Turns on the model fallback: when the Claude account hits its usage limit (a subscription's session, weekly or monthly limit, or a rate limit), the runner resets its clone and reruns the model once, through this Anthropic-compatible gateway (`ANTHROPIC_BASE_URL`, https). The job's result then has `fallback: "usage-limit"` and the label `model:fallback`. |
| `windmill.modelFallback.variable` | with `baseUrl` | The Windmill variable under the folder that holds the gateway's key, sent as the bearer token. A missing variable warns and runs without the fallback. |
| `windmill.modelFallback.header` | no | A header that also carries the key (`ANTHROPIC_CUSTOM_HEADERS`), for a gateway that reads it there. |
| `forgejo` | no | Turns on the Forgejo Actions workflow ([forgejo.md](forgejo.md)): `render` writes `.forgejo/workflows/<workflow>.yaml` and `.forgejo/meeting-kit/`. |
| `forgejo.runner` | with `forgejo` | The `runs-on` label of the host runner that has pot and nix. |
| `forgejo.push.remote` | with `forgejo` | The git remote a landed run is pushed to, over SSH (`ssh://git@host:port/owner/repo.git`). |
| `forgejo.push.keySecret`, `.knownHostsSecret` | no | The Actions secrets holding the deploy key and its host's known_hosts line. Defaults: `MEETING_DEPLOY_KEY`, `KNOWN_HOSTS`. |
| `forgejo.alertCommand` | no | A command on the runner's `PATH` that sends an alert: `<command> -s warning -l KEY=VALUE... -- NAME SUMMARY DESCRIPTION`, non-zero on failure ([forgejo.md](forgejo.md)). Absent: notices and failures go to the job log. |
| `forgejo.scheduled` | no | `false`: manual runs only, no schedule and no push trigger, for a cutover while another side runs the schedules. Default: `true`. |
| `forgejo.workflow` | no | The workflow's name and file name, and its concurrency group. Default: `meeting-agents`. |
| `forgejo.toolsFlake` | no | The repository's tools flake, a directory inside it, built as `path:` for `meeting-kit` and `meeting-write-scope`. Default: `nix/agent-tools`. |
| `forgejo.schedules.synthesis`, `.workdayStart` | no | As `windmill.schedules` (six fields, in `timezone`), which they default to. The synthesis tick is the workflow's one schedule, converted to UTC; the workday start is one time a day, which each tick checks ([forgejo.md](forgejo.md#schedules)). |

## The calendar tool

`calendar.tool` is called with:

```json
{ "start": "2026-11-09", "end": "2026-11-09", "calendars": ["<calendar.id>"] }
```

It answers with one text content holding a JSON object:

| Field | Required | Meaning |
|---|---|---|
| `events[]` | yes | The day's events |
| `events[].calendar`, `uid`, `start`, `end`, `summary` | yes | Strings. `start` and `end` are ISO 8601 with offset (a date for an all-day event). |
| `events[].all_day` | yes | Boolean |
| `events[].status`, `busy`, `organizer`, `attendee_count`, `location`, `recurring` | no | Used by the gate's rule when present: `status: "cancelled"` and `busy: false` drop an event, and fewer than two attendees does too |
| `stale_calendars` | no | Calendars not synced lately, passed on as given |
| `omitted` | no | Events past the server's per-call cap |
| `error` | no | A message: the call failed |

An answer without `events`, or an event missing a required field, fails the run (or the gate) with an error naming
the tool, rather than running on a day it misread.

## Instruction templates

Each agent's `instructions.md` in the kit is a template. These placeholders are filled from the config:

- `{{owner.name}}`, `{{owner.short}}`
- `{{organization}}`
- `{{timezone}}`
- `{{calendar.id}}`

An unknown placeholder fails the run, so a template and its config can't silently disagree. The repository's
appendix is appended after the template. Its YAML frontmatter, `#` title, and trailing `## Sources` section
are left out, so the appendix can be a regular document with status and provenance.
