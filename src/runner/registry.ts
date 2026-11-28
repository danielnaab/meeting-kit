/**
 * The agents the runner can run, by name. config.ts `AGENTS` is the one list of names (meeting-kit.yaml `agents`
 * is checked against it, and the rendered runner script's dropdown is rendered from it); this map must cover it,
 * which the type checks.
 */
import briefing from "../agents/meeting-briefing/agent.ts";
import synthesis from "../agents/meeting-synthesis/agent.ts";
import triage from "../agents/meeting-triage/agent.ts";
import type { AgentDefinition } from "../agents/types.ts";
import type { AgentName } from "../config/config.ts";

export type Agents = Readonly<Record<string, AgentDefinition>>;

export const AGENT_DEFINITIONS: Readonly<Record<AgentName, AgentDefinition>> = {
  "meeting-synthesis": synthesis,
  "meeting-triage": triage,
  "meeting-briefing": briefing,
};

/** The agent named `name`; an unknown name throws, listing the known ones. */
export function agentNamed(agents: Agents, name: string): AgentDefinition {
  const agent = Object.hasOwn(agents, name) ? agents[name] : undefined;
  if (!agent) throw new Error(`unknown agent "${name}"; known agents: ${Object.keys(agents).sort().join(", ")}`);
  return agent;
}
