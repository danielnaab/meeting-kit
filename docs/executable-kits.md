---
status: working
sources:
  - https://github.com/danielnaab/tuteur/blob/main/docs/guides/ship-code.md
---

# Executable kits

meeting-kit ships code that runs, not only text that agents read. The general rules for such a kit (the parts,
one pin for reading and running, a versioned config, a kit-owned rendered tree, no mode bits, asserted runtime
requirements) are tuteur's: [Ship code in a kit](https://github.com/danielnaab/tuteur/blob/main/docs/guides/ship-code.md).
This page says only how meeting-kit applies them.

| Part | In meeting-kit |
|---|---|
| The consumer's config | `meeting-kit.yaml`, validated by `src/config/config.ts` ([config](config.md)); `version` changes only with a breaking release |
| Local prose | The Markdown files `instructions.<agent>` names, appended to the agent's instructions under "Local rules" |
| The command | `meeting-kit`, built by `nix/package.nix` and returned by `pattern.nix` as `tools.meeting-kit`, with the kit's pinned bun ([the command](cli.md)) |
| Deployed content | Windmill flows and scripts, and the Forgejo Actions workflow with its helper, rendered by `meeting-kit render` into the consumer's `windmill/` and `.forgejo/` and committed; `render --check` fails when they lag |
| Operations | `meeting-kit.just`: `meeting-check`, `meeting-render`, `meeting-run` |
| Neutrality | `src/neutrality.test.ts` fails on anything specific to one consumer |
