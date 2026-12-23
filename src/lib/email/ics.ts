/** iCalendar (RFC 5545) invite / cancellation for one meeting. Pure function: unit-tested. */
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** Lines longer than 75 octets are folded (RFC 5545 3.1). */
function fold(line: string) {
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch, "utf8") > 74) { out.push(cur); cur = " "; }
    cur += ch;
  }
  out.push(cur);
  return out.join("\r\n");
}

export function buildIcs(m: {
  method: "REQUEST" | "CANCEL"; uid: string; sequence: number; start: Date; end: Date; summary: string; description?: string | null;
  location?: string | null; organizer: { email: string; name?: string | null }; attendees: string[];
}) {
  const lines = [
    "BEGIN:VCALENDAR", "PRODID:-//AI Sales Agent//Meetings//EN", "VERSION:2.0", "CALSCALE:GREGORIAN", `METHOD:${m.method}`,
    "BEGIN:VEVENT", `UID:${m.uid}`, `SEQUENCE:${m.sequence}`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(m.start)}`, `DTEND:${stamp(m.end)}`, `SUMMARY:${esc(m.summary)}`,
    ...(m.description ? [`DESCRIPTION:${esc(m.description)}`] : []),
    ...(m.location ? [`LOCATION:${esc(m.location)}`] : []),
    `ORGANIZER${m.organizer.name ? `;CN=${esc(m.organizer.name)}` : ""}:mailto:${m.organizer.email}`,
    ...[...new Set(m.attendees.map((a) => a.toLowerCase()))].map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    `STATUS:${m.method === "CANCEL" ? "CANCELLED" : "CONFIRMED"}`, "TRANSP:OPAQUE",
    "END:VEVENT", "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}
