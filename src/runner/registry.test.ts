import { expect, test } from "bun:test";
import type { AgentDefinition } from "../agents/types.ts";
import { AGENTS } from "../config/config.ts";
import { AGENT_DEFINITIONS, agentNamed } from "./registry.ts";

const fake = (name: string): AgentDefinition => ({
  name,
  instructions: "src/agents/fake/instructions.md",
  tools: ["Read"],
  mcpServers: [],
  writes: { create: [], modify: [] },
  prepare: () => null,
});

test("every agent the config knows has a definition, under its own name", () => {
  expect(Object.keys(AGENT_DEFINITIONS).sort()).toEqual([...AGENTS].sort());
  for (const [name, agent] of Object.entries(AGENT_DEFINITIONS)) expect(agent.name).toBe(name);
});

test("an unknown name fails and lists the known agents", () => {
  expect(agentNamed({ alpha: fake("alpha") }, "alpha").name).toBe("alpha");
  expect(() => agentNamed({ alpha: fake("alpha"), beta: fake("beta") }, "gamma")).toThrow(/unknown agent "gamma".*alpha, beta/);
});
