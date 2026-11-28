import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentDefinition } from "../agents/types.ts";
import { AgentRegistry } from "./registry.ts";
import { sh, tempDir, writeFile } from "./testkit.ts";
import { checkRange, main } from "./writescope.ts";

const WRITES = { create: ["notebook/out/*.md"], modify: ["notebook/records/daily/*/*.md"] };
const DAILY = "notebook/records/daily/2026-11/2026-11-06.md";
const ID = ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];

/** A repository on main with a daily note and a README, and a branch `run` off it; returns its path. */
function repo(): string {
  const dir = join(tempDir("scope-"), "vault");
  sh(tempDir(), "git", "init", "--quiet", "--initial-branch=main", dir);
  writeFile(dir, DAILY, "# day\n");
  writeFile(dir, "README.md", "readme\n");
  writeFile(dir, "notebook/index.md", "index\n");
  sh(dir, "git", "add", "-A");
  sh(dir, "git", ...ID, "commit", "--quiet", "-m", "seed");
  sh(dir, "git", "checkout", "--quiet", "-b", "run");
  return dir;
}

function commit(dir: string, change: (dir: string) => void): void {
  change(dir);
  sh(dir, "git", "add", "-A");
  sh(dir, "git", ...ID, "commit", "--quiet", "-m", "agent");
}

describe("checkRange: every commit in the range, against the agent's writes", () => {
  test("creates in writes.create, a daily note line and a generated index pass", async () => {
    const dir = repo();
    commit(dir, (d) => {
      writeFile(d, "notebook/out/a.md", "a\n");
      writeFile(d, DAILY, "# day\n- a\n");
      writeFile(d, "notebook/index.md", "index\n- a\n");
    });
    commit(dir, (d) => writeFile(d, "notebook/out/b.md", "b\n"));
    expect(await checkRange(dir, WRITES, "main..run")).toEqual({ commits: 2, violations: [] });
  });

  test("each change outside the scope is named", async () => {
    const dir = repo();
    commit(dir, (d) => {
      writeFile(d, "README.md", "changed\n");
      writeFile(d, "elsewhere/new.md", "x\n");
      sh(d, "git", "rm", "--quiet", DAILY);
    });
    expect((await checkRange(dir, WRITES, "main..run")).violations).toEqual([
      "README.md (modified outside writes.modify)",
      "elsewhere/new.md (created outside writes.create and writes.modify)",
      `${DAILY} (deleted)`,
    ]);
  });

  test("a rename is a deletion and a creation", async () => {
    const dir = repo();
    commit(dir, (d) => {
      sh(d, "mkdir", "-p", "notebook/out");
      sh(d, "git", "mv", DAILY, "notebook/out/moved.md");
    });
    expect((await checkRange(dir, WRITES, "main..run")).violations).toEqual([`${DAILY} (deleted)`]);
  });

  test("a change undone by a later commit still counts", async () => {
    const dir = repo();
    commit(dir, (d) => writeFile(d, "README.md", "changed\n"));
    commit(dir, (d) => writeFile(d, "README.md", "readme\n"));
    expect((await checkRange(dir, WRITES, "main..run")).violations).toEqual(["README.md (modified outside writes.modify)"]);
  });

  test("an empty range has nothing to check", async () => {
    expect(await checkRange(repo(), WRITES, "main..run")).toEqual({ commits: 0, violations: [] });
  });
});

describe("meeting-kit write-scope", () => {
  const agent = { name: "meeting-synthesis", writes: WRITES } as AgentDefinition;
  async function cli(argv: string[], cwd: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      cwd,
      registry: new AgentRegistry({ "meeting-synthesis": async () => agent }),
      stdout: (l) => void out.push(l),
      stderr: (l) => void err.push(l),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  test("0 inside the scope, 1 outside it, naming each path", async () => {
    const dir = repo();
    commit(dir, (d) => writeFile(d, "notebook/out/a.md", "a\n"));
    const ok = await cli(["--agent", "meeting-synthesis", "main..run"], dir);
    expect([ok.code, ok.out]).toEqual([0, "write-scope: meeting-synthesis: 1 commit in main..run, inside its write scope"]);
    commit(dir, (d) => writeFile(d, "README.md", "x\n"));
    const bad = await cli(["--agent", "meeting-synthesis", "main..run"], dir);
    expect(bad.code).toBe(1);
    expect(bad.err).toBe("write-scope: meeting-synthesis: main..run changes paths outside its write scope:\nREADME.md (modified outside writes.modify)");
  });

  test("usage: 2", async () => {
    const dir = repo();
    for (const argv of [[], ["main..run"], ["--agent", "meeting-synthesis"], ["--agent", "meeting-synthesis", "main"], ["--agent", "nope", "main..run"]]) {
      const r = await cli(argv, dir);
      expect(r.code).toBe(2);
      expect(r.err).not.toBe("");
    }
    const unknown = await cli(["--agent", "nope", "main..run"], dir);
    expect(unknown.err).toMatch(/unknown agent "nope"/);
    const missing = await cli(["--agent", "meeting-synthesis", "main..nosuch"], dir);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/main\.\.nosuch/);
  });
});
