import "server-only";
import { db, must } from "@/lib/supabase/admin";
import { createEvent as googleCreateEvent, freeBusy as googleFreeBusy } from "@/lib/google/calendar";
import { outlookBusy, outlookCreateEvent } from "@/lib/microsoft/graph";

export { suggestSlots } from "@/lib/google/calendar";
export const CALENDAR_PROVIDERS = ["google_calendar", "outlook_calendar"] as const;

async function providerOf(integrationId: string) {
  return must(await db().from("integrations").select("provider").eq("id", integrationId).single(), "calendar").provider as string;
}

/** Busy periods for the business's connected calendar (Google or Outlook). */
export async function freeBusy(integrationId: string, timeMin: Date, timeMax: Date, timeZone: string) {
  return (await providerOf(integrationId)) === "outlook_calendar" ? outlookBusy(integrationId, timeMin, timeMax) : googleFreeBusy(integrationId, timeMin, timeMax, timeZone);
}

export async function createEvent(integrationId: string, ev: { summary: string; description?: string; start: Date; end: Date; timeZone: string; attendeeEmail: string; extraAttendees?: string[]; requestId: string }) {
  if ((await providerOf(integrationId)) === "outlook_calendar") return outlookCreateEvent(integrationId, ev);
  const g = await googleCreateEvent(integrationId, ev);
  return { id: g.id, htmlLink: g.htmlLink, meetLink: g.hangoutLink ?? g.conferenceData?.entryPoints?.[0]?.uri ?? null };
}
