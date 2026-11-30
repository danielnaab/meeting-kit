/** pattern.nix's kit for pot: one fixed-word recipe per agent (config.ts AGENTS, the one list). */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS } from "./config/config.ts";

const PATTERN = readFileSync(join(import.meta.dir, "..", "pattern.nix"), "utf8");

test("pattern.nix's recipes are the runner's agents, each run --here", () => {
  const listed = PATTERN.match(/agents = \[([^\]]*)\];/)?.[1]?.match(/"[^"]+"/g)?.map((s) => s.slice(1, -1));
  expect(listed?.sort()).toEqual([...AGENTS].sort());
  expect(PATTERN).toContain('run = "meeting-kit run ${agent} --here";');
});

test("pattern.nix's calendar gate recipe lists the day as JSON, and the command takes every input the workflow sets", () => {
  expect(PATTERN).toContain('run = "meeting-kit meetings --json";');
  for (const name of ["MEETING_KIT_MEETING", "MEETING_KIT_WHY", "MEETING_KIT_INPUT", "MEETING_KIT_DRY_RUN", "MEETING_KIT_MCP_CONFIG"]) {
    expect(PATTERN).toContain(`"${name}"`);
  }
});
