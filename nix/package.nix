# The `meeting-kit` command, built from the kit's own source: in a consuming repository, tuteur's store copy of the
# submodule, never the repository itself, so the repository's content (meeting transcripts) never enters the Nix store.
#
# pattern.nix calls it with the kit's pinned bun; a repository that pins the kit (tuteur v0.2.1 or later) gets it in
# its tools with no wiring of its own. The pattern (.patterns/meeting-kit/) and this package are the same commit, so
# what people read and what runs agree.
{ pkgs, bun ? pkgs.bun }:
let
  kit = ../.;
  # Bun.YAML and the node:util parseArgs behaviour the CLI relies on: assert the floor, don't lock a version.
  minBun = "1.2.21";
in
assert pkgs.lib.assertMsg (pkgs.lib.versionAtLeast bun.version minBun)
  "meeting-kit needs bun ${minBun} or later; this build was given bun ${bun.version}";
pkgs.writeShellApplication {
  name = "meeting-kit";
  # git: the runner clones, commits and pushes. claude is found on PATH at run time (the worker installs it).
  runtimeInputs = [ bun pkgs.git ];
  text = ''
    exec bun ${kit}/src/cli.ts "$@"
  '';
  meta.description = "meeting-kit: run the meeting agents, render the Windmill tree, check the config";
}
