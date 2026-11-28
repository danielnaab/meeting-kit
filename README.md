# meeting-kit

Meeting agents for a Markdown work-memory vault, and the Windmill flows that run them. A repository pins the kit
(a [tuteur](https://github.com/danielnaab/tuteur) pattern), describes itself in `meeting-kit.yaml`, and keeps only its content and configuration.

- **meeting-synthesis** turns a captured transcript into a synthesis note. It also updates the people notes it
  mentions and the day's daily note.
- **meeting-triage** reads the day's calendar and chooses the meetings worth a briefing.
- **meeting-briefing** writes a briefing for one meeting from the calendar, contacts, and the vault. `meeting-kit
  meetings` lists the day's meetings, by the ID `meeting-kit run meeting-briefing --meeting` takes
  ([docs/cli.md](docs/cli.md)).
- **`meeting-kit capture`** files a freshly transcribed meeting under `notebook/raw/meetings/`, where synthesis
  finds it ([docs/cli.md](docs/cli.md)).

Every agent runs headless (`claude -p --restricted`) in a fresh clone of the vault. The model may only create files
inside the agent's write scope. Everything deterministic is code: the daily-note lines, the indexes, the checks, the
commit, and the push. Nothing reaches the remote unless every change is in scope and every check passed.

The vault follows the [notebook-kit](https://github.com/danielnaab/notebook-kit) layout, and the
runner calls its `nb-index`, `check-kb`, and `check-tasks` tools (notebook-kit v2.0.0 or later). The flows expect a self-hosted
[Windmill](https://www.windmill.dev/) whose agent worker mounts a checkout of the vault, as described in the
rendered `windmill/README.md`.

## Use it

The kit is a [tuteur](https://github.com/danielnaab/tuteur) pattern. In the repository that uses it:

1. **Pin it** (tuteur v0.2.1 or later) at the newest release in [CHANGELOG.md](CHANGELOG.md). The kit's
   `pattern.nix` adds the `meeting-kit` command to the repository's tools (`packages.<system>.tools`), with the bun
   it is tested with; the repository's flake names nothing of the kit:

   ```sh
   tuteur add -C . https://github.com/danielnaab/meeting-kit@vX.Y.Z
   ```

   This adds the git submodule `.patterns/meeting-kit/`, beside the repository's flake (for a flake in a
   subdirectory, `--dir nix/agent-tools/.patterns`). Commit it. A vault holds transcripts, so keep its flake in a
   subdirectory and never evaluate the vault's top as a flake (`nix run .#…` there copies it into the Nix store).

2. **Describe the repository.** Copy [examples/meeting-kit.yaml](examples/meeting-kit.yaml) to the repository's
   top and fill it in. [docs/config.md](docs/config.md) explains each field. Local rules for an agent go in a
   Markdown file that the config names under `instructions`.

3. **Wire the recipes.** In the justfile:

   ```just
   set allow-duplicate-variables
   import? ".patterns/meeting-kit/meeting-kit.just"
   meeting_kit := tools + "/meeting-kit"
   # plus the workspace's own checks; meeting-check is called, not listed as a dependency (see below)
   check-local:
       @{{just_executable()}} --justfile {{quote(justfile())}} meeting-check
   ```

   `set allow-duplicate-variables` lets the justfile set `meeting_kit` after the import, which defaults it to
   `meeting-kit` on PATH. `import?` keeps `just` working in a clone whose patterns are not filled yet only while no recipe of the
   workspace *depends on* an imported one: `check-local: meeting-check` makes the whole justfile fail to parse
   there ("unknown dependency"). Call imported recipes from the recipe's body, as above.

4. **Render the Windmill tree** with `just meeting-render`, then commit `windmill/`. `just check` now fails if
   `windmill/` drifts from the config or from the pinned kit.

5. **Deploy.** The host's Windmill sync pushes `windmill/f/<folder>/`. It needs the variables listed in the
   rendered `windmill/README.md`, under `f/<folder>/`.

**Under pot** (the repository's flake takes pot, so tuteur hands the kit's `kit` to pot): the kit ships one
recipe per agent, `meeting-kit run <agent> --here`, for `pot dispatch --recipe <agent>`. The agent commits in pot's
clone and never pushes; the host then fetches the commits (`pot review ID --fetch`), checks them with
`meeting-write-scope --agent <agent> main..pot-ID/main`, and pushes. The model's and MCP servers' hosts and
credentials are the repository's to request, through `perSystem.kitArgs.meeting-kit.requests` (kit/1's requests
shape); see `pattern.nix` and [docs/cli.md](docs/cli.md).

To upgrade, run `just upgrade` (tuteur moves the submodule to the new tag), read `just changelog`, run
`just meeting-render`, and commit. The diff of `windmill/` is the deployment change you are taking.

## Layout

| Path | What it is |
|---|---|
| `src/cli.ts` | The `meeting-kit` command: `run`, `meetings`, `capture`, `render`, `version` ([docs/cli.md](docs/cli.md)) |
| `src/meetings/` | The meetings a caller can name: one day of the calendar, by ID (`meetings`, `run --meeting`) |
| `src/config/` | `meeting-kit.yaml`: the contract between the kit and a repository |
| `src/runner/` | One agent run: clone, prepare, model, scope checks, finish, index and checks, commit, push |
| `src/agents/<name>/` | Each agent: its code (`agent.ts`) and instruction template (`instructions.md`) |
| `src/vault/`, `src/people/`, `src/capture/` | The vault's meeting layout, people notes, and capture |
| `src/windmill/render.ts` | Renders `windmill/f/meeting_kit/` (templates) into a repository's `windmill/f/<folder>/` |
| `windmill/f/meeting_kit/` | Windmill templates: the agent runner script, the synthesis tick, the push-triggered synthesis, and the workday briefings |
| `pattern.nix` | What a repository that pins the kit gets: the `meeting-kit` tool, with the kit's pinned bun |
| `nix/package.nix` | The command, built from the kit's own commit |
| `meeting-kit.just` | Recipes a repository imports |
| `docs/` | [the command](docs/cli.md), [config](docs/config.md), [executable kits](docs/executable-kits.md) (how the kit applies tuteur's "Ship code in a kit") |

## Develop

`nix develop` (or any bun ≥ 1.2.21), `bun install`, then `bun test` and `bun run typecheck`. `nix flake check` runs
the tests. To try an unreleased change in a repository that pins the kit, see tuteur's
[Fix a provider](https://github.com/danielnaab/tuteur/blob/main/docs/guides/fix-a-provider.md) guide.
Release with a semver tag and a `CHANGELOG.md` section. A change that breaks consumers gets a new major version and an
**Upgrading** subsection.

## License

Copyright 2026 Daniel Naab. Licensed under [Apache-2.0](LICENSE).
