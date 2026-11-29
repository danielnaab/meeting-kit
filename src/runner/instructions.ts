/**
 * An agent's system-prompt instructions: the kit's template, rendered with the consuming repository's
 * meeting-kit.yaml, plus that repository's own appendix for the agent, if it names one.
 *
 * The template language is the kit's one (src/render/tree.ts `fill`): `{{key}}` for the keys in PLACEHOLDERS, nothing
 * else. An unknown key or a stray `{{` is an error, so a typo in the kit never reaches a model as literal braces. The appendix is the
 * repository's own Markdown and is appended as written, unrendered.
 */
import type { MeetingKitConfig } from "../config/config.ts";
import { fill, TemplateError } from "../render/tree.ts";

export class InstructionsError extends Error {}

export const PLACEHOLDERS: Record<string, (c: MeetingKitConfig) => string> = {
  "owner.name": (c) => c.owner.name,
  "owner.short": (c) => c.owner.short,
  organization: (c) => c.organization,
  timezone: (c) => c.timezone,
  "calendar.id": (c) => c.calendar.id,
};

/** The template with every `{{key}}` filled (src/render/tree.ts `fill`). An unknown key or a stray `{{` throws. */
export function renderTemplate(template: string, config: MeetingKitConfig): string {
  const values = Object.fromEntries(Object.entries(PLACEHOLDERS).map(([key, value]) => [key, value(config)]));
  try {
    return fill(template, { values }, "instructions template");
  } catch (err) {
    if (err instanceof TemplateError) throw new InstructionsError(err.message);
    throw err;
  }
}

export interface Appendix {
  /** Relative to the repository root, as meeting-kit.yaml names it. */
  path: string;
  text: string;
}

/** The rendered template, then the repository's appendix under `## Local rules`. */
export function composeInstructions(template: string, config: MeetingKitConfig, appendix?: Appendix): string {
  const rendered = renderTemplate(template, config);
  if (!appendix) return rendered;
  return [
    rendered.trimEnd(),
    "",
    "## Local rules",
    "",
    `_From \`${appendix.path}\` in this repository. These add to the instructions above; where they are more specific, they win._`,
    "",
    appendixBody(appendix.text),
    "",
  ].join("\n");
}

/**
 * The part of an appendix that goes into the prompt. An appendix is also a document in its repository, so it may carry
 * YAML frontmatter, a title, and a trailing `## Sources` section (provenance, for its readers); those stay out.
 */
export function appendixBody(text: string): string {
  let body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  body = body.replace(/^\s*# [^\n]*\n/, "");
  body = body.replace(/\n## Sources\n[\s\S]*$/, "\n");
  return body.trim();
}
