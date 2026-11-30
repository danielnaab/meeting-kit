import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, parseConfig } from "./config.ts";

const example = join(import.meta.dir, "../../examples");

describe("meeting-kit.yaml", () => {
  test("the shipped example is valid", () => {
    const c = loadConfig(example);
    expect(c.owner.short).toBe("Alex");
    expect(c.agents).toEqual(["meeting-synthesis", "meeting-triage", "meeting-briefing"]);
    expect(c.windmill.webhook).toEqual({ route: "example-vault/meeting-push", signatureHeader: "X-Forgejo-Signature" });
    expect(c.mcp.servers.calendar).toEqual({ url: "https://mcp.example.com/calendar/mcp", tools: "all" });
    expect(c.mcp.servers.contacts!.tools).toEqual(["Contacts__search_contacts", "Contacts__get_contact"]);
    expect(c.calendar).toEqual({ id: "work/alex@example.com", tool: "Calendar__events" });
  });

  test("tool access is required per server, and the calendar tool is named", () => {
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    delete raw.mcp.servers.calendar.tools;
    raw.mcp.servers.contacts.tools = [];
    raw.mcp.servers.records = { url: "https://mcp.example.com/records/mcp", tools: "everything" };
    delete raw.calendar.tool;
    expect(() => parseConfig(raw)).toThrow(
      /servers\.calendar\.tools: must be "all"[\s\S]*servers\.contacts\.tools: must be "all"[\s\S]*servers\.records\.tools: must be "all"[\s\S]*calendar\.tool: must be a non-empty string/,
    );
  });

  test("fields with one value in use have defaults: the MCP key's header, variable and env, and claude's config dir", () => {
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    delete raw.mcp.apiKey;
    delete raw.windmill.claudeConfigDir;
    const c = parseConfig(raw);
    expect(c.mcp.apiKey).toEqual({ header: "X-API-Key", variable: "mcp_api_key", env: "MCP_API_KEY" });
    expect(c.windmill.claudeConfigDir).toBe(".claude-example-vault");
  });

  test("a version 1 file says how to move to version 2", () => {
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    raw.version = 1;
    expect(() => parseConfig(raw)).toThrow(/version: 1 is the format before meeting-kit v0\.7\.0.*CHANGELOG \(v0\.7\.0, Upgrading\)/);
  });

  test("a missing file says what it is for", () => {
    expect(() => loadConfig(mkdtempSync(join(tmpdir(), "mk-")))).toThrow(/meeting-kit.yaml is missing/);
  });

  test("every problem is listed, unknown keys included", () => {
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    raw.version = 3;
    raw.owner.nickname = "x";
    raw.timezone = "not a zone";
    raw.windmill.schedules.synthesis = "*/15 * * * *";
    raw.instructions["meeting-synthesis"] = "../outside.md";
    let message = "";
    try {
      parseConfig(raw);
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    expect(message).toContain("version: must be 2");
    expect(message).toContain("owner.nickname: unknown key");
    expect(message).toContain("timezone: must be an IANA zone");
    expect(message).toContain("schedules.synthesis: must be a six-field cron");
    expect(message).toContain("instructions.meeting-synthesis: must be a path inside the repository");
  });

  test("the model fallback: read, optional, and checked", () => {
    expect(loadConfig(example).windmill.modelFallback).toEqual({ baseUrl: "https://llm.example.com/anthropic", variable: "gateway_key", header: "x-api-key" });
    const text = require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8");
    const without = mkdtempSync(join(tmpdir(), "mk-config-"));
    writeFileSync(join(without, "meeting-kit.yaml"), text.replace(/  modelFallback:[\s\S]*$/, ""));
    expect(loadConfig(without).windmill.modelFallback).toBeUndefined();
    const bad = mkdtempSync(join(tmpdir(), "mk-config-"));
    require("node:fs").writeFileSync(
      join(bad, "meeting-kit.yaml"),
      text.replace("https://llm.example.com/anthropic", "http://llm.example.com").replace("variable: gateway_key", "variable: Gateway-Key").replace("header: x-api-key", "header: \"x api\"\n    extra: 1"),
    );
    expect(() => loadConfig(bad)).toThrow(/baseUrl: must be an https URL[\s\S]*variable: must be a variable name[\s\S]*header: must be an HTTP header name|modelFallback\.extra: unknown key/);
  });

  test("the webhook is optional", () => {
    const dir = mkdtempSync(join(tmpdir(), "mk-"));
    const text = require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8").replace(/  webhook:[\s\S]*$/, "");
    writeFileSync(join(dir, "meeting-kit.yaml"), text);
    expect(loadConfig(dir).windmill.webhook).toBeUndefined();
  });

  test("forgejo: optional, with defaults for the one-value fields", () => {
    expect(loadConfig(example).forgejo).toEqual({
      workflow: "meeting-agents",
      runner: "pot-run",
      toolsFlake: "nix/agent-tools",
      push: { remote: "ssh://git@git.example.com:2222/alex/example-vault.git", keySecret: "MEETING_DEPLOY_KEY", knownHostsSecret: "KNOWN_HOSTS" },
      schedules: { synthesis: "0 7/15 * * * *", workdayStart: "0 0 6 * * 1-5" },
      alertCommand: "send-alert",
      scheduled: true,
    });
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    raw.forgejo = { runner: "r1", push: { remote: "git@git.example.com:a/b.git" }, schedules: { synthesis: "0 */10 * * * *" } };
    const c = parseConfig(raw);
    expect(c.forgejo!.alertCommand).toBeUndefined();
    expect(c.forgejo!.schedules).toEqual({ synthesis: "0 */10 * * * *", workdayStart: "0 0 6 * * 1-5" });
    delete raw.forgejo;
    expect(parseConfig(raw).forgejo).toBeUndefined();
  });

  test("forgejo: every problem is listed", () => {
    const raw = Bun.YAML.parse(require("node:fs").readFileSync(join(example, "meeting-kit.yaml"), "utf8")) as any;
    raw.forgejo = {
      workflow: "Meeting Agents",
      runner: "pot run",
      toolsFlake: "/abs/flake",
      push: { keySecret: "deploy-key" },
      alertCommand: "alert --now",
      schedules: { synthesis: "*/15 * * * *" },
      scheduled: "no",
      extra: true,
    };
    let message = "";
    try {
      parseConfig(raw);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const want of [
      "forgejo.extra: unknown key",
      "forgejo.workflow: must be a file name",
      "forgejo.runner: must be a runner label",
      "forgejo.toolsFlake: must be a directory inside the repository",
      "forgejo.push.remote: must be a non-empty string",
      "forgejo.push.keySecret: must be a secret name",
      "forgejo.alertCommand: must be a command name",
      "forgejo.schedules.synthesis: must be a six-field cron",
      "forgejo.scheduled: must be true or false",
    ]) expect(message).toContain(want);
  });
});
