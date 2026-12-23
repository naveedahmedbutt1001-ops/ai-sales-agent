/**
 * Free meeting slots from a business's own available days and hours (no calendar lookup).
 * Pure functions: unit-tested.
 */
export type Availability = { days: number[]; start: string; end: string; duration: number; min_notice_hours: number; horizon_days: number };

export const DEFAULT_AVAILABILITY: Availability = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", duration: 30, min_notice_hours: 4, horizon_days: 14 };

const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); };

export function normalizeAvailability(v: unknown): Availability {
  const a = { ...DEFAULT_AVAILABILITY, ...((v ?? {}) as Partial<Availability>) };
  const days = [...new Set((a.days ?? []).map(Number).filter((d) => d >= 1 && d <= 7))].sort();
  return {
    days: days.length ? days : DEFAULT_AVAILABILITY.days,
    start: /^\d{2}:\d{2}$/.test(a.start) ? a.start : DEFAULT_AVAILABILITY.start,
    end: /^\d{2}:\d{2}$/.test(a.end) && toMin(a.end) > toMin(a.start) ? a.end : DEFAULT_AVAILABILITY.end,
    duration: Math.max(10, Math.min(240, Math.round(Number(a.duration) || 30))),
    min_notice_hours: Math.max(0, Math.min(168, Number(a.min_notice_hours) || 0)),
    horizon_days: Math.max(1, Math.min(60, Math.round(Number(a.horizon_days) || 14))),
  };
}

function local(d: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** Slots inside the business's hours, in its time zone, that don't overlap a meeting already taken. */
export function availableSlots(opts: { availability: Availability; timeZone: string; from: Date; taken: { start: string; end: string }[]; max?: number }) {
  const a = opts.availability;
  const step = 15 * 60_000;
  const dur = a.duration * 60_000;
  const taken = opts.taken.map((t) => ({ s: new Date(t.start).getTime(), e: new Date(t.end).getTime() }));
  const start = Math.ceil((opts.from.getTime() + a.min_notice_hours * 3600_000) / step) * step;
  const end = opts.from.getTime() + a.horizon_days * 86400_000;
  const out: { start: Date; end: Date }[] = [];
  for (let t = start; t + dur <= end && out.length < (opts.max ?? 8); t += step) {
    const l = local(new Date(t), opts.timeZone);
    if (!a.days.includes(l.weekday)) continue;
    // Starts on a round half hour, ends within the day's hours.
    if (l.minutes % 30 !== 0 || l.minutes < toMin(a.start) || l.minutes + a.duration > toMin(a.end)) continue;
    if (taken.some((b) => t < b.e && t + dur > b.s)) continue;
    out.push({ start: new Date(t), end: new Date(t + dur) });
    t += dur - step;
  }
  return out;
}
