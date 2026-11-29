// The calendar rule and one day's read through the calendar tool (./calendar.ts), against a stand-in MCP server.
// Synthetic events only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { day, dropReason, todayIn, triageable, type CalendarEvent } from "./calendar.ts";
import { mcpClient } from "./mcp.ts";

const CAL = "work/someone@example.org";

const event = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  calendar: CAL, uid: "u1", start: "2026-11-09T10:00-06:00", end: "2026-11-09T10:30-06:00",
  all_day: false, summary: "Sprint review", attendee_count: 5, ...over,
});

describe("the calendar rule", () => {
  test("a meeting with other people goes to the triage", () => {
    expect(dropReason(event())).toBeNull();
  });
  test("an unanswered or tentative invite still goes", () => {
    expect(dropReason(event({ status: "tentative" }))).toBeNull();
  });
  test("all-day, cancelled, declined or free, and solo events are dropped, each with its reason", () => {
    expect(dropReason(event({ all_day: true, start: "2026-11-09", end: "2026-11-09" }))).toBe("all day");
    expect(dropReason(event({ status: "cancelled" }))).toBe("cancelled");
    expect(dropReason(event({ busy: false }))).toBe("declined or marked free");
    expect(dropReason(event({ attendee_count: 1 }))).toBe("no other attendees");
    expect(dropReason(event({ attendee_count: undefined }))).toBe("no other attendees");
  });
  test("the triage gets the event without its description, and is told what was dropped", () => {
    const { meetings, dropped } = triageable([
      event({ description: "agenda" }),
      event({ uid: "u2", summary: "Focus time", attendee_count: 0 }),
    ]);
    expect(meetings).toEqual([{ calendar: CAL, uid: "u1", start: "2026-11-09T10:00-06:00",
      end: "2026-11-09T10:30-06:00", summary: "Sprint review", attendee_count: 5 }]);
    expect(dropped).toEqual([{ summary: "Focus time", start: "2026-11-09T10:00-06:00", reason: "no other attendees" }]);
  });
  test("today is the owner's date, not UTC's", () => {
    // 2026-11-10 03:00 UTC is still the evening of 2026-11-09 in Chicago.
    expect(todayIn("America/Chicago", new Date("2026-11-10T03:00:00Z"))).toBe("2026-11-09");
  });
});

describe("one day through the calendar tool", () => {
  let answer: (args: any) => unknown = () => ({ events: [] });
  const calls: { name: string; args: unknown }[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let url = "";
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const msg = await req.json();
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: {} });
        const { name, arguments: args } = msg.params;
        calls.push({ name, args });
        if (name !== "cal_list_day") return reply({ isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] });
        return reply({ content: [{ type: "text", text: JSON.stringify(answer(args)) }] });
      },
    });
    url = `http://127.0.0.1:${server.port}/mcp`;
  });
  afterAll(() => server.stop(true));
  const client = () => mcpClient(url, { "x-api-key": "test-key" }, "test");

  test("asks the named tool for the one day on the one calendar", async () => {
    answer = () => ({ events: [event(), event({ uid: "u2", all_day: true })], stale_calendars: [{ calendar: CAL }], omitted: 3 });
    calls.length = 0;
    const d = await day(client(), "2026-11-09", CAL, "cal_list_day");
    expect(calls).toEqual([{ name: "cal_list_day", args: { start: "2026-11-09", end: "2026-11-09", calendars: [CAL] } }]);
    expect(d.meetings.map((m) => m.uid)).toEqual(["u1"]);
    expect(d.dropped).toEqual([{ summary: "Sprint review", start: "2026-11-09T10:00-06:00", reason: "all day" }]);
    expect(d.stale_calendars).toEqual([{ calendar: CAL }]);
    expect(d.omitted).toBe(3);
  });

  test("another tool name, the server's error, and an answer in another shape all throw, naming the tool", async () => {
    await expect(day(client(), "2026-11-09", CAL, "Other__events")).rejects.toThrow(/Other__events: unknown tool/);
    answer = () => ({ error: "unknown calendar" });
    await expect(day(client(), "2026-11-09", CAL, "cal_list_day")).rejects.toThrow(/cal_list_day: unknown calendar/);
    answer = () => ({ events: [{ uid: "u1", summary: "Sprint review" }] });
    await expect(day(client(), "2026-11-09", CAL, "cal_list_day")).rejects.toThrow(
      /cal_list_day: the answer is not the calendar tool's format \(meeting-kit docs\/config\.md, "The calendar tool"\): events\[0\]\.calendar/,
    );
  });

  test("an unreachable server throws", async () => {
    const down = Bun.serve({ port: 0, fetch: () => new Response("bad gateway", { status: 502 }) });
    try {
      await expect(day(mcpClient(`http://127.0.0.1:${down.port}/mcp`, {}, "t"), "2026-11-09", CAL, "cal_list_day")).rejects.toThrow("HTTP 502");
    } finally {
      down.stop(true);
    }
  });
});
