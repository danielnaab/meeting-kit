---
status: working
sources:
  - AGENTS.md (neutrality, tests, templates, releases)
  - package.json, flake.nix
---

# Developing meeting-kit

For the kit's maintainers. The rules (neutrality, test first, templates, releases) are in
[AGENTS.md](../AGENTS.md); this page is the layout and the commands.

## Layout

| Path | What it is |
|---|---|
| `src/cli.ts` | The `meeting-kit` command: `run`, `meetings`, `capture`, `render`, `report`, `version` ([docs/cli.md](cli.md)) |
| `src/meetings/` | The meetings a caller can name: one day of the calendar, by ID (`meetings`, `run --meeting`) |
| `src/config/` | `meeting-kit.yaml`: the contract between the kit and a repository |
| `src/runner/` | One agent run (`runner.ts`, whose doc comment is the pipeline; `RunSummary` is the summary's keys), and its settings from `meeting-kit.yaml` (`settings.ts`) |
| `src/agents/<name>/` | Each agent: its code (`agent.ts`) and instruction template (`instructions.md`) |
| `src/vault/`, `src/people/`, `src/capture/` | The vault's meeting layout, people notes, and capture |
| `src/windmill/render.ts` | Renders `windmill/f/meeting_kit/` (templates) into a repository's `windmill/f/<folder>/` |
| `windmill/f/meeting_kit/` | Windmill templates: the agent runner script, the synthesis tick, the push-triggered synthesis, and the workday briefings |
| `src/forgejo/` | The Forgejo workflow: its render (`render.ts`, run by `meeting-kit render`), the schedules in UTC (`schedule.ts`), `meeting-kit report` (`report.ts`), and the tests of the rendered workflow and helper |
| `forgejo/` | Forgejo templates: the workflow (`meeting-agents.yaml`) and its helper (`agents.sh`). Every file here is rendered, so tests live in `src/forgejo/`. |
| `pattern.nix` | What a repository that pins the kit gets: the `meeting-kit` tool, with the kit's pinned bun |
| `nix/package.nix` | The command, built from the kit's own commit |
| `meeting-kit.just` | Recipes a repository imports |
| `docs/` | [the command](cli.md), [config](config.md), [the Windmill flows](windmill.md), [the Forgejo workflow](forgejo.md), [executable kits](executable-kits.md), this page |

## Develop

`nix develop` (or any bun 1.2.21 or later), `bun install`, then `bun test` and `bun run typecheck`.
`nix flake check` runs the tests. To try an unreleased change in a repository that pins the kit, see tuteur's
[Fix a provider](https://github.com/danielnaab/tuteur/blob/main/docs/guides/fix-a-provider.md) guide.
