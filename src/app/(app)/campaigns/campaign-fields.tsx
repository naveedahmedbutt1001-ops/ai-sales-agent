import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";

type Opt = { id: string; name: string };
type Sender = { id: string; account_email: string | null; status: string; daily_send_cap: number | null };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Campaign fields shared by the create and edit forms (rendered inside an ActionForm). */
export function CampaignFields({ c, s, segments, senders, isNew }: {
  c?: Record<string, unknown> | null; s?: Record<string, unknown> | null; segments: Opt[]; senders: Sender[]; isNew?: boolean;
}) {
  const v = (k: string, d: string | number = "") => (c?.[k] ?? d) as string | number;
  const days = ((c?.send_days as number[] | undefined) ?? [1, 2, 3, 4, 5]);
  const b = (k: string, d: boolean) => (s?.[k] ?? d) as boolean;
  return (
    <div className="grid gap-4">
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Campaign name"><Input name="name" required defaultValue={v("name")} /></Field>
        <Field label="ICP segment">
          <NativeSelect name="icp_segment_id" defaultValue={String(v("icp_segment_id"))}>
            <option value="">Any lead in this business</option>
            {segments.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <Field label="Objective" hint="What a successful reply looks like, e.g. “Book a 20-minute call to discuss outsourced IT support”. Changing this after approval pauses the campaign until you approve again.">
        <Textarea name="objective" required defaultValue={v("objective")} />
      </Field>
      <div className="grid gap-3 md:grid-cols-4">
        <Field label="Geography"><Input name="target_geography" defaultValue={v("target_geography")} placeholder="London, UK" /></Field>
        <Field label="Industry"><Input name="industry" defaultValue={v("industry")} /></Field>
        <Field label="Company size"><Input name="company_size" defaultValue={v("company_size")} placeholder="10-50" /></Field>
        <Field label="Target prospects"><Input name="target_prospect_count" type="number" min={1} max={5000} defaultValue={v("target_prospect_count", 50)} /></Field>
      </div>
      <Field label="Decision-maker titles" hint="Comma or line separated"><Input name="decision_maker_titles" defaultValue={((c?.decision_maker_titles as string[]) ?? []).join(", ")} placeholder="Owner, Managing Director, Operations Manager" /></Field>
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Sender identity" hint={senders.length ? undefined : "Connect a mailbox or Gmail account on the Integrations page"}>
          <NativeSelect name="sender_integration_id" defaultValue={String(v("sender_integration_id"))}>
            <option value="">Choose later</option>
            {senders.map((x) => <option key={x.id} value={x.id}>{x.account_email} ({x.status.replace(/_/g, " ")}, cap {x.daily_send_cap ?? 30}/day)</option>)}
          </NativeSelect>
        </Field>
        {senders.length > 1 ? (
          <Field label="Extra mailboxes" hint="Sends are spread across these and the main sender. Each lead's follow-ups come from the mailbox that sent its first email." className="md:col-span-3">
            <div className="flex flex-wrap gap-3">
              {senders.map((x) => (
                <label key={x.id} className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" name="sender_pool" value={x.id} defaultChecked={((c?.sender_pool as string[]) ?? []).includes(x.id)} />
                  {x.account_email}
                </label>
              ))}
            </div>
          </Field>
        ) : null}
        <Field label="Daily send limit" hint="Raising it after approval needs a separate approval"><Input name="daily_send_limit" type="number" min={1} max={500} defaultValue={v("daily_send_limit", 20)} /></Field>
        <Field label="Tone">
          <NativeSelect name="tone" defaultValue={String(v("tone", "professional"))}>
            {["professional", "friendly", "direct", "consultative", "casual"].map((t) => <option key={t}>{t}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <div className="grid gap-3 md:grid-cols-5">
        <Field label="Time zone"><Input name="timezone" defaultValue={v("timezone", "Europe/London")} /></Field>
        <Field label="Window start"><Input name="send_window_start" type="time" defaultValue={String(v("send_window_start", "09:00")).slice(0, 5)} /></Field>
        <Field label="Window end"><Input name="send_window_end" type="time" defaultValue={String(v("send_window_end", "17:00")).slice(0, 5)} /></Field>
        <Field label="Start date"><Input name="start_date" type="date" defaultValue={v("start_date")} /></Field>
        <Field label="End date"><Input name="end_date" type="date" defaultValue={v("end_date")} /></Field>
      </div>
      <fieldset className="flex flex-wrap gap-3 text-sm">
        <legend className="mb-1 text-sm font-medium">Sending days</legend>
        {DAYS.map((d, i) => <label key={d} className="flex items-center gap-1"><input type="checkbox" name="send_days" value={i + 1} defaultChecked={days.includes(i + 1)} />{d}</label>)}
      </fieldset>
      {isNew ? (
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Follow-up delays (days)" hint="One number per follow-up, e.g. “3, 7” = two follow-ups 3 and 7 days after the previous email. Leave empty for a single email."><Input name="followup_delays" defaultValue="3, 7" /></Field>
          <Field label="First email instructions (optional)"><Input name="step1_instructions" placeholder="Lead with their recent expansion" /></Field>
        </div>
      ) : null}
      <fieldset className="grid gap-2 rounded-lg border p-3 text-sm md:grid-cols-2">
        <legend className="px-1 text-sm font-medium">Lead rules and automation</legend>
        <label className="flex items-center gap-2"><input type="checkbox" name="auto_send_followups" defaultChecked={b("auto_send_followups", true)} /> Send approved follow-ups automatically (stops on any genuine reply, unsubscribe or bounce)</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="require_verified_email" defaultChecked={b("require_verified_email", false)} /> Only emails verified as valid (needs a paid verifier)</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="allow_unverified_emails" defaultChecked={b("allow_unverified_emails", true)} /> Allow emails not yet verified</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="allow_generic_emails" defaultChecked={b("allow_generic_emails", true)} /> Allow generic inboxes (info@, hello@)</label>
        <Field label="Minimum lead score"><Input name="min_lead_score" type="number" min={0} max={100} defaultValue={Number(s?.min_lead_score ?? 0)} /></Field>
        <Field label="Max contacts per company"><Input name="max_contacts_per_company" type="number" min={1} max={5} defaultValue={Number(s?.max_contacts_per_company ?? 1)} /></Field>
      </fieldset>
    </div>
  );
}
