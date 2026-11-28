/** pattern.nix's kit for pot: one fixed-word recipe per agent the runner knows (registry.ts AGENT_NAMES). */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES } from "./runner/registry.ts";

const PATTERN = readFileSync(join(import.meta.dir, "..", "pattern.nix"), "utf8");

test("pattern.nix's recipes are the runner's agents, each run --here", () => {
  const listed = PATTERN.match(/agents = \[([^\]]*)\];/)?.[1]?.match(/"[^"]+"/g)?.map((s) => s.slice(1, -1));
  expect(listed?.sort()).toEqual([...AGENT_NAMES].sort());
  expect(PATTERN).toContain('run = "meeting-kit run ${agent} --here";');
});
