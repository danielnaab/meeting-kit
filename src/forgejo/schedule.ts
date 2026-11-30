/**
 * Windmill schedules (six cron fields with seconds, in meeting-kit.yaml `timezone`) for the Forgejo workflow
 * (docs/forgejo.md, "Schedules"). `forgejoSchedule` is a schedule as Forgejo's five fields, always UTC; a zone with
 * daylight saving time has no single UTC hour for a local one, so it then fires at every UTC hour the local hour can
 * be (`cron`) and says what a job would have to check (`local`). The workflow's one schedule, the synthesis tick, must
 * be exact (`local` empty). `workdayWindow` is the workday schedule as the window each tick checks.
 *
 * Kept to what the kit's schedules use: seconds 0, any minute, hour and weekday fields, day of month and month `*`,
 * numbers only, and zones whose offsets are whole hours.
 */

export class ScheduleError extends Error {}

export interface ForgejoSchedule {
  /** Five fields, UTC. */
  cron: string;
  /** "HOURS DAYS" (comma lists, or `*`) in the zone, for the job's check; "" when `cron` fires only at the right time. */
  local: string;
}

/** A cron field's values: `*`, `n`, `a-b`, with `/step`, comma lists. `weekday` folds 7 into 0. */
export function expandField(field: string, min: number, max: number, weekday = false): number[] {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new ScheduleError(`${field}: only numbers, ranges, steps and lists`);
    const from = m[1] === "*" ? min : Number(m[2]);
    const to = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : from;
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (from < min || to > max || from > to || step < 1) throw new ScheduleError(`${field}: out of range ${min}-${max}`);
    for (let v = from; v <= to; v += step) out.add(weekday && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

/** The zone's UTC offsets in minutes (local = UTC + offset) over `year`, sorted. */
export function offsets(timeZone: string, year: number): number[] {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
  const seen = new Set<number>();
  for (let t = Date.UTC(year, 0, 1, 12); t < Date.UTC(year + 1, 0, 1); t += 86_400_000) {
    const name = format.formatToParts(new Date(t)).find((p) => p.type === "timeZoneName")!.value;
    const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name)!;
    seen.add(m[1] ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0);
  }
  return [...seen].sort((a, b) => a - b);
}

export function forgejoSchedule(cron6: string, timeZone: string, year = new Date().getUTCFullYear()): ForgejoSchedule {
  const fields = cron6.trim().split(/\s+/);
  if (fields.length !== 6) throw new ScheduleError(`${cron6}: a Windmill schedule has six fields`);
  const [seconds, minute, hour, dom, month, dow] = fields as [string, string, string, string, string, string];
  if (seconds !== "0") throw new ScheduleError(`${cron6}: Forgejo schedules have no seconds; use 0`);
  if (dom !== "*" || month !== "*") throw new ScheduleError(`${cron6}: day of month and month must be *`);
  const minutes = expandField(minute, 0, 59);
  const hours = expandField(hour, 0, 23);
  const days = expandField(dow, 0, 7, true);
  const allHours = hours.length === 24;
  const allDays = days.length === 7;
  const zone = offsets(timeZone, year);
  if (zone.some((o) => o % 60 !== 0)) throw new ScheduleError(`${cron6}: ${timeZone}'s UTC offsets are not whole hours`);

  const list = (values: number[]) => values.join(",");
  const mins = list(minutes);
  if (allHours && (allDays || (zone.length === 1 && zone[0] === 0))) {
    return { cron: `${mins} * * * ${allDays ? "*" : list(days)}`, local: "" };
  }
  const shifted = hours.flatMap((h) => zone.map((o) => h - o / 60));
  const utcHours = allHours ? "*" : list([...new Set(shifted.map((h) => ((h % 24) + 24) % 24))].sort((a, b) => a - b));
  const exact = zone.length === 1 && !allHours && (allDays || shifted.every((h) => h >= 0 && h < 24));
  if (exact) return { cron: `${mins} ${utcHours} * * ${allDays ? "*" : list(days)}`, local: "" };
  return { cron: `${mins} ${utcHours} * * *`, local: `${allHours ? "*" : list(hours)} ${allDays ? "*" : list(days)}` };
}

/** How long after its start time a missed workday may still start (a runner that was down; a queue). */
export const WORKDAY_WINDOW_HOURS = 6;

export interface WorkdayWindow {
  /** Cron weekdays (0 = Sunday), comma-separated. */
  days: string;
  /** HHMM, local: the earliest a tick starts the workday. */
  start: string;
  /** HHMM, local, exclusive (2400 at most): the latest. */
  until: string;
}

/**
 * The workday schedule (six fields, local time, one time a day) as the window the synthesis tick checks: Forgejo's
 * schedule payload doesn't say which cron fired, so the workflow has one schedule, and each tick starts the workday
 * once a day on these weekdays, from the start time until WORKDAY_WINDOW_HOURS later.
 */
export function workdayWindow(cron6: string): WorkdayWindow {
  const fields = cron6.trim().split(/\s+/);
  if (fields.length !== 6) throw new ScheduleError(`${cron6}: a Windmill schedule has six fields`);
  const [seconds, minute, hour, dom, month, dow] = fields as [string, string, string, string, string, string];
  if (seconds !== "0") throw new ScheduleError(`${cron6}: Forgejo schedules have no seconds; use 0`);
  if (dom !== "*" || month !== "*") throw new ScheduleError(`${cron6}: day of month and month must be *`);
  const minutes = expandField(minute, 0, 59);
  const hours = expandField(hour, 0, 23);
  if (minutes.length !== 1 || hours.length !== 1) throw new ScheduleError(`${cron6}: the workday starts once a day: one hour and one minute`);
  const hhmm = (n: number) => String(n).padStart(4, "0");
  const start = hours[0]! * 100 + minutes[0]!;
  return {
    days: expandField(dow, 0, 7, true).join(","),
    start: hhmm(start),
    until: hhmm(Math.min(start + WORKDAY_WINDOW_HOURS * 100, 2400)),
  };
}
