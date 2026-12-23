import "server-only";
import { googleFetch } from "@/lib/google/oauth";

const API = "https://www.googleapis.com/calendar/v3";

export async function freeBusy(integrationId: string, timeMin: Date, timeMax: Date, timeZone: string) {
  const r = await googleFetch<{ calendars: Record<string, { busy: { start: string; end: string }[] }> }>(integrationId, `${API}/freeBusy`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString(), timeZone, items: [{ id: "primary" }] }),
  });
  return r.calendars.primary?.busy ?? [];
}

/** Working-hours slots (in the given time zone) that do not overlap busy periods. */
export function suggestSlots(opts: {
  busy: { start: string; end: string }[];
  from: Date;
  days: number;
  timeZone: string;
  durationMinutes: number;
  workStartHour?: number;
  workEndHour?: number;
  max?: number;
}): { start: Date; end: Date }[] {
  const out: { start: Date; end: Date }[] = [];
  const busy = opts.busy.map((b) => ({ s: new Date(b.start).getTime(), e: new Date(b.end).getTime() }));
  const ws = opts.workStartHour ?? 9;
  const we = opts.workEndHour ?? 17;
  const stepMs = 30 * 60_000;
  const dur = opts.durationMinutes * 60_000;
  const start = Math.ceil((opts.from.getTime() + 2 * 3600_000) / stepMs) * stepMs; // at least 2h notice
  const end = opts.from.getTime() + opts.days * 86400_000;
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: opts.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  for (let t = start; t + dur <= end && out.length < (opts.max ?? 8); t += stepMs) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    const hour = Number(parts.hour) + Number(parts.minute) / 60;
    const endHour = hour + opts.durationMinutes / 60;
    if (["Sat", "Sun"].includes(parts.weekday)) continue;
    if (hour < ws || endHour > we) continue;
    if (busy.some((b) => t < b.e && t + dur > b.s)) continue;
    out.push({ start: new Date(t), end: new Date(t + dur) });
    t += dur - stepMs; // no back-to-back duplicates
  }
  return out;
}

export async function createEvent(integrationId: string, ev: {
  summary: string; description?: string; start: Date; end: Date; timeZone: string; attendeeEmail: string; extraAttendees?: string[]; requestId: string;
}) {
  return googleFetch<{ id: string; htmlLink: string; hangoutLink?: string; conferenceData?: { entryPoints?: { uri: string }[] } }>(
    integrationId,
    `${API}/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        summary: ev.summary,
        description: ev.description,
        start: { dateTime: ev.start.toISOString(), timeZone: ev.timeZone },
        end: { dateTime: ev.end.toISOString(), timeZone: ev.timeZone },
        attendees: [...new Set([ev.attendeeEmail, ...(ev.extraAttendees ?? [])])].map((email) => ({ email })),
        conferenceData: { createRequest: { requestId: ev.requestId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
      }),
    },
  );
}
