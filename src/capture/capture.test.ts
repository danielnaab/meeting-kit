import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitNote } from "../vault/frontmatter.ts";
import { captureTranscript, main } from "./capture.ts";
import { main as cli } from "../cli.ts";

// Synthetic fixture in the shape finalize.py renders.
const RENDERED = [
  "---",
  "date: 2026-11-05",
  "time: 10:03",
  "duration: 41m",
  "participants: 2",
  "source: /audio/2026-11-05-1003-recording.wav",
  'title: "Weekly: Sync"',
  "attendees:",
  "  - Pat Lee <pat@example.org>",
  "calendar_candidates:",
  '  - "Busy (score -1)"',
  "processing:",
  "  model: remote",
  "  elapsed: 3m",
  "---",
  "",
  "# Meeting Transcript",
  "",
  "",
  "[00:00] **SPEAKER_00**: hello",
  "there",
  "",
].join("\n");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "capture-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("writes the transcript into raw/meetings with type and title first", () => {
  const path = captureTranscript(root, RENDERED);
  expect(path).toBe("raw/meetings/2026-11/2026-11-05-weekly-sync.md");
  const text = readFileSync(join(root, "notebook", path), "utf8");
  const { frontmatter, body } = splitNote(text);
  expect(Object.keys(frontmatter!).slice(0, 3)).toEqual(["type", "title", "date"]);
  expect(frontmatter).toMatchObject({
    type: "Transcript",
    title: "Weekly: Sync",
    date: "2026-11-05",
    time: "10:03",
    attendees: ["Pat Lee <pat@example.org>"],
    calendar_candidates: ["Busy (score -1)"],
    processing: { model: "remote", elapsed: "3m" },
    source: "/audio/2026-11-05-1003-recording.wav",
  });
  expect(body).toBe("\n# Meeting Transcript\n\n\n[00:00] **SPEAKER_00**: hello\nthere\n");
});

test("a second meeting with the same date and title gets a numbered name", () => {
  captureTranscript(root, RENDERED);
  expect(captureTranscript(root, RENDERED)).toBe("raw/meetings/2026-11/2026-11-05-weekly-sync-2.md");
  expect(captureTranscript(root, RENDERED)).toBe("raw/meetings/2026-11/2026-11-05-weekly-sync-3.md");
});

test("refuses a transcript without a date or title, writing nothing", () => {
  expect(() => captureTranscript(root, "---\ntitle: X\n---\nbody\n")).toThrow(/date/);
  expect(() => captureTranscript(root, "---\ndate: 2026-11-05\n---\nbody\n")).toThrow(/title/);
  expect(existsSync(join(root, "notebook"))).toBe(false);
});

test("says so when the frontmatter is not valid YAML", () => {
  expect(() => captureTranscript(root, "---\ndate: 2026-11-05\ntitle: Weekly: Sync\n---\nbody\n")).toThrow(/not valid YAML/);
});

function io(stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), stdin: async () => stdin } };
}

test("meeting-kit capture FILE prints the note's path inside notebook/", async () => {
  const file = join(root, "in.md");
  writeFileSync(file, RENDERED);
  const { out, err, deps } = io();
  expect(await main(["--root", root, file], deps)).toBe(0);
  expect(err).toEqual([]);
  expect(out).toEqual(["raw/meetings/2026-11/2026-11-05-weekly-sync.md"]);
  expect(existsSync(join(root, "notebook", out[0]!))).toBe(true);
});

test("meeting-kit capture reads stdin without FILE", async () => {
  const { out, deps } = io(RENDERED);
  expect(await main(["--root", root], deps)).toBe(0);
  expect(out).toEqual(["raw/meetings/2026-11/2026-11-05-weekly-sync.md"]);
});

test("meeting-kit capture: a transcript it can't take is exit 1, a bad argument exit 2", async () => {
  const bad = io("---\ntitle: X\n---\nbody\n");
  expect(await main(["--root", root], bad.deps)).toBe(1);
  expect(bad.err.join("\n")).toMatch(/date/);
  expect(existsSync(join(root, "notebook"))).toBe(false);

  const usage = io();
  expect(await main(["--nope"], usage.deps)).toBe(2);
  expect(usage.err.join("\n")).toMatch(/usage: meeting-kit capture/);
  expect(await main(["a.md", "b.md"], usage.deps)).toBe(2);
});

test("the meeting-kit command lists capture", async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (l: string) => lines.push(l);
  try {
    expect(await cli(["help"])).toBe(0);
  } finally {
    console.log = log;
  }
  expect(lines.join("\n")).toMatch(/^  capture /m);
  expect(lines.join("\n")).not.toMatch(/check-config/);
  const errors: string[] = [];
  const error = console.error;
  console.error = (l: string) => errors.push(l);
  try {
    expect(await cli(["check-config"])).toBe(2);
  } finally {
    console.error = error;
  }
  expect(errors.join("\n")).toMatch(/unknown command check-config/);
});
