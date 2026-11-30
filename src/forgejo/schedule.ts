/**
 * A Windmill schedule (six cron fields with seconds, in meeting-kit.yaml `timezone`) as a Forgejo Actions one (five
 * fields, always UTC). A zone with daylight saving time has no single UTC hour for a local one, so the workflow fires
 * at every UTC hour the local hour can be (`cron`), and the job checks the local hour and weekday of the slot that
 * fired (`local`, "HOURS DAYS", empty when the cron is exact). docs/forgejo.md, "Schedules".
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
