import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId, selectedBusiness } from "@/lib/business-context";
import { PageHeader, EmptyState, Notice } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { BusinessPicker } from "@/components/app/business-picker";
import { JobStatus } from "@/components/app/job-status";
import { freeBusy, suggestSlots } from "@/lib/calendar";
import { fmtDate, relName } from "@/lib/utils";
import { proposeMeetingAction } from "../inbox/actions";
import { approveMeetingAction, cancelMeetingAction, markMeetingCancelledAction } from "./actions";

export default async function MeetingsPage() {
  await requireOwner();
  const [businesses, selected, biz] = await Promise.all([listBusinesses(), selectedBusinessId(), selectedBusiness()]);
  let q = db().from("meetings").select("*, businesses(name, meeting_invitees)").order("start_at", { ascending: false }).limit(100);
  if (selected) q = q.eq("business_id", selected);
  const { data } = await q;

  // Live free slots for the selected business's calendar (read-only free/busy query).
  let slots: { start: Date; end: Date }[] = [];
  let slotNote: string | null = null;
  let tz = "Europe/London";
  if (biz) {
    const b = (await db().from("businesses").select("calendar_integration_id, timezone").eq("id", biz.id).single()).data;
    tz = b?.timezone ?? tz;
    if (!b?.calendar_integration_id) slotNote = "No calendar connected for this business. Connect Google or Outlook Calendar on the Integrations page to see free slots and book meetings.";
    else {
      try {
        const now = new Date();
        const busy = await freeBusy(b.calendar_integration_id, now, new Date(now.getTime() + 7 * 86400_000), tz);
        slots = suggestSlots({ busy, from: now, days: 7, timeZone: tz, durationMinutes: 30, max: 8 });
      } catch (e) {
        slotNote = `Could not read the calendar: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }
  const upcoming = (data ?? []).filter((m) => new Date(m.end_at) >= new Date() && m.status !== "cancelled");
  const past = (data ?? []).filter((m) => !upcoming.includes(m));

  return (
    <>
      <PageHeader title="Meetings" description="Meetings are proposed from replies or by you, and only booked in your calendar (Google or Outlook) after you approve them. Booking sends the invitation to the attendee." />
      <div className="mb-4"><JobStatus businessId={selected} types={["meeting.book"]} limit={3} /></div>
      <div className="mb-4 grid gap-4 lg:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader><CardTitle>Upcoming & proposed</CardTitle></CardHeader>
          <CardContent>
            {!upcoming.length ? <EmptyState title="No upcoming meetings" /> : <MeetingTable rows={upcoming} showBiz={!selected} />}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Propose a meeting</CardTitle><CardDescription>{biz ? `Free 30-minute slots in ${biz.name}'s calendar (${tz}):` : "Select a business at the top to see free calendar slots."}</CardDescription></CardHeader>
          <CardContent className="grid gap-3">
            {slotNote ? <Notice tone="warning">{slotNote}</Notice> : null}
            {slots.length ? <ul className="grid gap-1 text-sm">{slots.map((s) => <li key={s.start.toISOString()} className="tabular-nums">{fmtDate(s.start, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }, tz)}</li>)}</ul> : null}
            <ActionForm action={proposeMeetingAction} resetOnSuccess className="grid gap-3">
              <BusinessPicker businesses={businesses} selected={selected} />
              <Field label="Attendee email"><Input name="attendee_email" type="email" required /></Field>
              <Field label="Start (business time zone)"><Input name="start" type="datetime-local" required /></Field>
              <Field label="Minutes"><Input name="duration" type="number" defaultValue={30} min={10} max={240} /></Field>
              <Field label="Title"><Input name="title" placeholder="Intro call" /></Field>
              <SubmitButton className="w-fit">Propose</SubmitButton>
            </ActionForm>
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader><CardTitle>Past & cancelled</CardTitle></CardHeader>
        <CardContent>{!past.length ? <p className="text-sm text-muted-foreground">None.</p> : <MeetingTable rows={past} showBiz={!selected} />}</CardContent>
      </Card>
    </>
  );
}

const invitees = (m: Record<string, unknown>) => {
  const b = (Array.isArray(m.businesses) ? m.businesses[0] : m.businesses) as { meeting_invitees?: string[] } | null;
  return b?.meeting_invitees ?? [];
};

function MeetingTable({ rows, showBiz }: { rows: Record<string, unknown>[]; showBiz: boolean }) {
  return (
    <Table>
      <THead><TR><TH>When</TH><TH>Title</TH><TH>Attendee</TH>{showBiz ? <TH>Business</TH> : null}<TH>Status</TH><TH /></TR></THead>
      <TBody>{rows.map((m) => {
        const id = String(m.id);
        const status = String(m.status);
        return (
          <TR key={id}>
            <TD className="text-xs tabular-nums">{fmtDate(String(m.start_at), { dateStyle: "medium", timeStyle: "short" }, String(m.timezone))}<span className="block text-muted-foreground">{String(m.timezone)}</span></TD>
            <TD>{String(m.title)}{m.meet_link ? <a className="block text-xs text-primary hover:underline" href={String(m.meet_link)} target="_blank" rel="noreferrer">Meet link</a> : null}{m.html_link ? <a className="block text-xs text-primary hover:underline" href={String(m.html_link)} target="_blank" rel="noreferrer">Calendar event</a> : null}</TD>
            <TD className="text-xs">{String(m.attendee_email)}{invitees(m).length ? <span className="block text-muted-foreground">+ {invitees(m).join(", ")}</span> : null}</TD>
            {showBiz ? <TD>{relName(m.businesses)}</TD> : null}
            <TD><StatusBadge status={status} />{m.error ? <span className="block text-xs text-destructive">{String(m.error)}</span> : null}</TD>
            <TD className="text-right">
              {status === "proposed" && !m.approved_at ? <ActionButton size="sm" action={approveMeetingAction.bind(null, id)} confirm={`Create this calendar event and send an invitation to ${[String(m.attendee_email), ...invitees(m)].join(", ")}?`}>Approve & book</ActionButton> : null}
              {status === "proposed" ? <ActionButton size="sm" variant="ghost" action={cancelMeetingAction.bind(null, id)}>Cancel</ActionButton> : null}
              {status === "booked" ? <ActionButton size="sm" variant="ghost" action={markMeetingCancelledAction.bind(null, id)} confirm="Mark as cancelled here? (Cancel the event in Google Calendar too.)">Mark cancelled</ActionButton> : null}
            </TD>
          </TR>
        );
      })}</TBody>
    </Table>
  );
}
