import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";
import { SubmitButton } from "@/components/app/submit-button";

type Biz = Record<string, unknown> & {
  services?: { name: string; description: string | null }[];
  company_info?: Record<string, string | null>;
  contact_details?: Record<string, string | null>;
};
type Identity = { id: string; account_email: string | null; status: string; provider: string };

const v = (x: unknown) => (x == null ? "" : String(x));

export function BusinessFormFields({ b, identities = [] }: { b?: Biz; identities?: Identity[] }) {
  const services = (b?.services ?? []).map((s) => (s.description ? `${s.name}: ${s.description}` : s.name)).join("\n");
  const gmail = identities.filter((i) => i.provider === "gmail" || i.provider === "mailbox");
  const cal = identities.filter((i) => i.provider === "google_calendar" || i.provider === "outlook_calendar");
  return (
    <div className="grid gap-6">
      <section className="grid gap-4 md:grid-cols-2">
        <Field label="Business name"><Input name="name" required defaultValue={v(b?.name)} /></Field>
        <Field label="Website" hint="Used by the business intelligence agent"><Input name="website" type="url" placeholder="https://" defaultValue={v(b?.website)} /></Field>
        <Field label="Description" className="md:col-span-2"><Textarea name="description" rows={3} defaultValue={v(b?.description)} /></Field>
        <Field label="Services and products" hint="One per line. Optional description after a colon." className="md:col-span-2">
          <Textarea name="services" rows={4} defaultValue={services} />
        </Field>
        <Field label="Pricing"><Textarea name="pricing" rows={3} defaultValue={v(b?.pricing)} /></Field>
        <Field label="Target market"><Textarea name="target_market" rows={3} defaultValue={v(b?.target_market)} /></Field>
        <Field label="Target countries" hint="Comma-separated ISO codes, e.g. GB, US"><Input name="target_countries" defaultValue={((b?.target_countries as string[]) ?? []).join(", ")} /></Field>
        <Field label="Brand voice"><Input name="brand_voice" placeholder="e.g. friendly, plain-spoken, no hype" defaultValue={v(b?.brand_voice)} /></Field>
        <Field label="Unique selling points" hint="One per line"><Textarea name="unique_selling_points" rows={4} defaultValue={((b?.unique_selling_points as string[]) ?? []).join("\n")} /></Field>
        <Field label="Competitive advantages" hint="One per line"><Textarea name="competitive_advantages" rows={4} defaultValue={((b?.competitive_advantages as string[]) ?? []).join("\n")} /></Field>
      </section>
      <section className="grid gap-4 md:grid-cols-3">
        <h3 className="text-sm font-semibold md:col-span-3">Company information</h3>
        <Field label="Legal name"><Input name="legal_name" defaultValue={v(b?.company_info?.legal_name)} /></Field>
        <Field label="Registration number"><Input name="registration_number" defaultValue={v(b?.company_info?.registration_number)} /></Field>
        <Field label="Founded"><Input name="founded" defaultValue={v(b?.company_info?.founded)} /></Field>
        <Field label="Contact email"><Input name="contact_email" type="email" defaultValue={v(b?.contact_details?.email)} /></Field>
        <Field label="Contact phone"><Input name="contact_phone" defaultValue={v(b?.contact_details?.phone)} /></Field>
        <Field label="Timezone"><Input name="timezone" defaultValue={v(b?.timezone ?? "Europe/London")} /></Field>
        <Field label="Postal address" hint="Shown in the email footer (required for UK/EU and US commercial email rules)" className="md:col-span-3">
          <Input name="postal_address" defaultValue={v(b?.postal_address)} />
        </Field>
      </section>
      <section className="grid gap-4 md:grid-cols-2">
        <h3 className="text-sm font-semibold md:col-span-2">Email sender and booking</h3>
        <Field label="Sender name"><Input name="sender_name" defaultValue={v(b?.sender_name)} /></Field>
        <Field label="Booking link"><Input name="booking_link" type="url" placeholder="https://" defaultValue={v(b?.booking_link)} /></Field>
        <Field label="Email signature" className="md:col-span-2"><Textarea name="sender_signature" rows={3} defaultValue={v(b?.sender_signature)} /></Field>
        <Field label="Default sending identity" hint="Only approved senders (mailbox or Gmail) can be selected. Connect them in Integrations.">
          <NativeSelect name="default_sender_integration_id" defaultValue={v(b?.default_sender_integration_id)}>
            <option value="">None</option>
            {gmail.map((g) => <option key={g.id} value={g.id} disabled={g.status !== "active"}>{g.account_email}{g.status !== "active" ? ` (${g.status.replace(/_/g, " ")})` : ""}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Calendar for meetings">
          <NativeSelect name="calendar_integration_id" defaultValue={v(b?.calendar_integration_id)}>
            <option value="">None</option>
            {cal.map((g) => <option key={g.id} value={g.id} disabled={g.status !== "active"}>{g.account_email}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Also invite to every meeting" hint="Emails of people at this business who should get each booked meeting (comma or line separated). The lead and the calendar owner are always included." className="md:col-span-2">
          <Textarea name="meeting_invitees" rows={2} placeholder="sales@countify.co.uk" defaultValue={((b?.meeting_invitees as string[]) ?? []).join(", ")} />
        </Field>
        <Field label="Monthly AI budget (USD)" hint="Blank = only the global budget applies"><Input name="monthly_ai_budget_usd" type="number" step="0.01" min="0" defaultValue={v(b?.monthly_ai_budget_usd)} /></Field>
      </section>
      <div><SubmitButton>Save business</SubmitButton></div>
    </div>
  );
}
