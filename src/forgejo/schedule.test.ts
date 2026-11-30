import { describe, expect, test } from "bun:test";
import { expandField, forgejoSchedule, offsets, ScheduleError, workdayWindow } from "./schedule.ts";

describe("cron fields", () => {
  test("expand lists, ranges and steps", () => {
    expect(expandField("7/15", 0, 59)).toEqual([7, 22, 37, 52]);
    expect(expandField("*/20", 0, 59)).toEqual([0, 20, 40]);
    expect(expandField("1-5", 0, 6)).toEqual([1, 2, 3, 4, 5]);
    expect(expandField("0,30,10-12/2", 0, 59)).toEqual([0, 10, 12, 30]);
    expect(expandField("5,7", 0, 7, true)).toEqual([0, 5]);
    for (const bad of ["MON", "61", "5-1", "*/0", ""]) expect(() => expandField(bad, 0, 59)).toThrow(ScheduleError);
  });
});

describe("a Windmill schedule (six fields, local time) as a Forgejo one (five fields, UTC)", () => {
  test("an every-hour schedule is the same in UTC, with minutes listed", () => {
    expect(forgejoSchedule("0 7/15 * * * *", "America/New_York", 2026)).toEqual({ cron: "7,22,37,52 * * * *", local: "" });
  });

  test("a local hour across DST: both UTC hours, and the job checks the local hour and weekday", () => {
    expect(offsets("America/New_York", 2026)).toEqual([-300, -240]);
    expect(forgejoSchedule("0 0 6 * * 1-5", "America/New_York", 2026)).toEqual({ cron: "0 10,11 * * *", local: "6 1,2,3,4,5" });
    expect(forgejoSchedule("0 30 6,18 * * *", "Europe/Berlin", 2026)).toEqual({ cron: "30 4,5,16,17 * * *", local: "6,18 *" });
  });

  test("a zone without DST shifts exactly, weekdays too when no hour crosses midnight", () => {
    expect(forgejoSchedule("0 0 6 * * 1-5", "UTC", 2026)).toEqual({ cron: "0 6 * * 1,2,3,4,5", local: "" });
    expect(forgejoSchedule("0 0 6 * * *", "Asia/Tokyo", 2026)).toEqual({ cron: "0 21 * * *", local: "" });
    // 06:00 in Tokyo is 21:00 UTC the day before: the weekday is checked in the job.
    expect(forgejoSchedule("0 0 6 * * 1-5", "Asia/Tokyo", 2026)).toEqual({ cron: "0 21 * * *", local: "6 1,2,3,4,5" });
  });

  test("what Forgejo can't express is refused, saying why", () => {
    expect(() => forgejoSchedule("30 0 6 * * *", "UTC", 2026)).toThrow(/seconds/);
    expect(() => forgejoSchedule("0 0 6 1 * *", "UTC", 2026)).toThrow(/day of month and month/);
    expect(() => forgejoSchedule("0 0 6 * * *", "Asia/Kolkata", 2026)).toThrow(/whole hours/);
    expect(() => forgejoSchedule("0 0 6 * *", "UTC", 2026)).toThrow(/six fields/);
  });
});

describe("the workday start: weekdays and a local time, which the synthesis tick checks", () => {
  test("weekdays, the start, and a six-hour window to start in (to the end of the day at most)", () => {
    expect(workdayWindow("0 0 6 * * 1-5")).toEqual({ days: "1,2,3,4,5", start: "0600", until: "1200" });
    expect(workdayWindow("0 30 7 * * *")).toEqual({ days: "0,1,2,3,4,5,6", start: "0730", until: "1330" });
    expect(workdayWindow("0 0 20 * * 0,7")).toEqual({ days: "0", start: "2000", until: "2400" });
  });
  test("one time a day only", () => {
    expect(() => workdayWindow("0 0 6,12 * * 1-5")).toThrow(/one hour and one minute/);
    expect(() => workdayWindow("0 */30 6 * * 1-5")).toThrow(/one hour and one minute/);
    expect(() => workdayWindow("5 0 6 * * 1-5")).toThrow(/seconds/);
    expect(() => workdayWindow("0 0 6 1 * *")).toThrow(/day of month and month/);
  });
});
