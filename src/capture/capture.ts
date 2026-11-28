/**
 * `meeting-kit capture [--root DIR] [FILE]`: land a freshly transcribed meeting in the vault at DIR (default `.`),
 * at the layout in ../vault/meetings.ts, and print the note's path inside notebook/. Reads stdin without FILE.
 *
 * Input (docs/cli.md, "meeting-kit capture"): Markdown with YAML frontmatter holding at least `date` (YYYY-MM-DD)
 * and `title`, then the transcript. Every other frontmatter key is kept as given. The note gets `type: Transcript`
 * and `title` first and is never overwritten: a second meeting with the same date and title gets a numbered name.
 * Synthesis picks it up from there (pendingTranscripts).
 *
 * Exit codes: 0 written; 1 the input can't be taken (no date or title, invalid frontmatter, unreadable FILE);
 * 2 usage.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderFrontmatter, splitNote } from "../vault/frontmatter.ts";
import { spaceHeadings } from "../vault/markdown.ts";
import { meetingFile } from "../vault/meetings.ts";

/** Write the rendered transcript under root/notebook and return its path inside notebook/. */
export function captureTranscript(root: string, rendered: string): string {
  const { frontmatter, body, invalid } = splitNote(rendered);
  if (invalid) throw new Error("capture: the transcript's frontmatter is not valid YAML");
  const { type: _type, title, date, ...rest } = frontmatter ?? {};
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("capture: no YYYY-MM-DD date in frontmatter");
  if (typeof title !== "string" || !title.trim()) throw new Error("capture: no title in frontmatter");

  const base = meetingFile("transcript", date, title).target.replace(/\.md$/, "");
  let path = `${base}.md`;
  for (let n = 2; existsSync(join(root, "notebook", path)); n++) path = `${base}-${n}.md`;

  const text = `${renderFrontmatter({ type: "Transcript", title, date, ...rest })}\n${spaceHeadings(body.replace(/^\n+/, "")).replace(/\n*$/, "\n")}`;
  mkdirSync(dirname(join(root, "notebook", path)), { recursive: true });
  writeFileSync(join(root, "notebook", path), text, { flag: "wx" });
  return path;
}

export const USAGE = "usage: meeting-kit capture [--root DIR] [FILE]   (stdin without FILE)";

export interface CaptureDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** The transcript when no FILE is given. */
  stdin: () => Promise<string>;
}

export async function main(argv: string[], deps: CaptureDeps): Promise<number> {
  let values: { root?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { root: { type: "string" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    const option = /'(--?[^']+)'/.exec((err as Error).message)?.[1];
    deps.stderr(`${option ? `unknown option ${option}` : (err as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    deps.stdout(USAGE);
    return 0;
  }
  if (positionals.length > 1) {
    deps.stderr(`one transcript at a time, not ${positionals.length}\n${USAGE}`);
    return 2;
  }
  try {
    const rendered = positionals[0] !== undefined ? readFileSync(positionals[0], "utf8") : await deps.stdin();
    deps.stdout(captureTranscript(resolve(values.root ?? "."), rendered));
    return 0;
  } catch (err) {
    deps.stderr((err as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(
    await main(Bun.argv.slice(2), {
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
      stdin: () => Bun.stdin.text(),
    }),
  );
}
