# meeting-kit as a tuteur pattern (provider/3; tuteur v0.2.1 or later reads pattern.nix): tuteur's mkFlake
# calls this once per system in a repository that pins the kit as a git submodule, and adds its tools to the
# repository's tools (packages.<system>.tools, on PATH in the dev shell). The repository's flake names nothing of the kit.
#
# The command runs the kit from tuteur's store copy of this submodule alone, so the
# repository's own content (meeting transcripts) never enters the Nix store. Its bun is pinned here,
# not taken from the repository's nixpkgs, so the kit runs on the bun it is tested with.
#
# The kit, for pot (kit/1.2; a consumer whose flake takes pot gets it in its pot-kits bundle):
#   commands.meeting-kit   the command, with write access to the checkout it runs in
#   recipes.<agent>        one fixed-word recipe per agent, `meeting-kit run <agent> --here`, which a schedule runs
#                          as `pot dispatch --recipe <agent>`: the agent commits in pot's clone and never pushes.
#                          Its inputs are variables, never words: MEETING_KIT_MEETING (meeting-briefing's
#                          <date>/<uid>) and MEETING_KIT_WHY (its one line), MEETING_KIT_INPUT (meeting-triage's
#                          day, the calendar gate's JSON), MEETING_KIT_DRY_RUN (true or 1), MEETING_KIT_MCP_CONFIG
#                          (the MCP config's path, such as pot's /run/pot/mcp.json).
#   recipes.meetings       the calendar gate, `meeting-kit meetings --json`, which the Forgejo workflow runs as
#                          `pot dispatch --recipe meetings`: the day's meetings/1 listing on stdout, from
#                          meeting-kit.yaml's calendar server, with the key the run holds in mcp.apiKey.env, as
#                          `run --meeting` reads it. A kit/1.2 recipe can't narrow its command's requests, so the
#                          gate runs with the command's (the agents') reach, and uses only the calendar.
# The command's reach beyond those variables (the model's and the MCP servers' hosts, credentials) is the
# consumer's: `perSystem.kitArgs.meeting-kit.requests`, in kit/1's requests shape, merged into the command's.
#
# tools.meeting-write-scope is the host's check of an agent's commits before the push (`meeting-kit write-scope`,
# docs/cli.md). It is no kit command, so pot never wraps it and no run starts it: the workflow's host step runs it.
{ pkgs, lib, system, kitArgs ? { }, ... }:
let
  # nixos-25.11 at the revision this repository's flake.lock pins (bun 1.3.3); a fixed-output fetch,
  # allowed in pure evaluation. Move it with flake.lock, in a release.
  nixpkgs-bun = import (builtins.fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/b6018f87da91d19d0ab4cf979885689b469cdd41.tar.gz";
    sha256 = "sha256-twXPFqFsrrY5r28Zh7Homgcp2gUMBgQ6WDS98Q/3xFI=";
  }) { inherit system; };
  meeting-kit = import ./nix/package.nix { inherit pkgs; inherit (nixpkgs-bun) bun; };
  write-scope = pkgs.writeShellApplication {
    name = "meeting-write-scope";
    text = ''exec ${lib.getExe meeting-kit} write-scope "$@"'';
    meta.description = "Check an agent's commits against its write scope, on the host, before a push";
  };
  # src/config/config.ts AGENTS, the one list (src/kit.test.ts compares them)
  agents = [ "meeting-synthesis" "meeting-triage" "meeting-briefing" ];
  extra = kitArgs.requests or { };
in
{
  tools = { inherit meeting-kit; meeting-write-scope = write-scope; };
  kit = {
    version = "1.2";
    commands.meeting-kit = {
      program = lib.getExe meeting-kit;
      access = "write";
      description = "Run a meeting agent in this checkout: it commits, and never pushes";
      requests = extra // {
        env = [
          "MEETING_KIT_MEETING" "MEETING_KIT_WHY" "MEETING_KIT_INPUT" "MEETING_KIT_DRY_RUN" "MEETING_KIT_MCP_CONFIG"
        ] ++ (extra.env or [ ]);
      };
    };
    recipes = lib.genAttrs agents (agent: {
      run = "meeting-kit run ${agent} --here";
      description = "Run ${agent} here (a pot dispatch clone): commit, never push";
    }) // {
      meetings = {
        run = "meeting-kit meetings --json";
        description = "The calendar gate: list the day's meetings (meetings/1 JSON); no model, no commit";
      };
    };
  };
}
