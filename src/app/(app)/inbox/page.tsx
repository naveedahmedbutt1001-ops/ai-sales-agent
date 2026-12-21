import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { selectedBusinessId } from "@/lib/business-context";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { ActionButton, ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { JobStatus } from "@/components/app/job-status";
import { REPLY_CATEGORIES } from "@/lib/ai/schemas";
import { cn, fmtDate, relName } from "@/lib/utils";
import { approveAndSendReplyAction, archiveReplyAction, discardReplyDraftAction, proposeMeetingAction, reclassifyAction, redraftAction, saveReplyDraftAction, syncInboxNowAction } from "./actions";

const POSITIVE = ["interested", "pricing_request", "more_information", "meeting_requested", "referral"];

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ view?: string; category?: string }> }) {
  await requireOwner();
  const sp = await searchParams;
  const selected = await selectedBusinessId();
  const view = sp.view ?? "action";
  let q = db().from("inbox_replies")
    .select("id, business_id, from_email, subject, snippet, received_at, status, message_id, thread_id, campaign_lead_id, businesses(name), email_messages!inbox_replies_business_id_message_id_fkey(body_text), reply_classifications(id, category, confidence, explanation, method, recommended_action, draft_message_id, created_at), campaign_leads(lead_id, campaign_id, campaigns(name))")
    .order("received_at", { ascending: false }).limit(50);
  if (selected) q = q.eq("business_id", selected);
  if (view === "action") q = q.in("status", ["new", "awaiting_approval"]);
  else if (view === "archived") q = q.eq("status", "archived");
  else q = q.neq("status", "archived");
  const { data, error } = await q;
  type Cls = { id: string; category: string; confidence: number; explanation: string | null; method: string; recommended_action: string | null; draft_message_id: string | null; created_at: string };
  const rows = (data ?? []).map((r) => {
    const cls = ((r.reply_classifications ?? []) as Cls[]).sort((a, b) => b.created_at.localeCompare(a.created_at));
    return { ...r, latest: cls[0] ?? null };
  }).filter((r) => !sp.category || r.latest?.category === sp.category);
  const draftIds = rows.map((r) => r.latest?.draft_message_id).filter(Boolean) as string[];
  const drafts = draftIds.length ? (await db().from("email_messages").select("id, subject, body_text, status, error").in("id", draftIds)).data ?? [] : [];
  const draftById = new Map(drafts.map((d) => [d.id, d]));

  return (
    <>
      <PageHeader title="AI Inbox" description="Replies to your campaigns, classified into 12 categories. Suggested responses are drafts: nothing is sent until you approve it." actions={<ActionButton variant="outline" action={syncInboxNowAction}>Check mail now</ActionButton>} />
      <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        {[["action", "Needs attention"], ["all", "All"], ["archived", "Archived"]].map(([k, l]) => <Link key={k} href={`/inbox?view=${k}`} className={cn("rounded-md px-2 py-1", view === k ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>{l}</Link>)}
        <form action="/inbox" className="ml-auto flex items-center gap-2">
          <input type="hidden" name="view" value={view} />
          <NativeSelect name="category" defaultValue={sp.category ?? ""} className="h-8 w-48"><option value="">Any category</option>{REPLY_CATEGORIES.map((c) => <option key={c} value={c}>{c.replace(/_/g, " ")}</option>)}</NativeSelect>
          <button className="text-sm text-primary hover:underline" type="submit">Filter</button>
        </form>
      </div>
      <div className="mb-4"><JobStatus businessId={selected} types={["inbox.sync", "reply.classify"]} limit={3} /></div>
      {error ? <p className="text-sm text-destructive">{error.message}</p> : null}
      {!rows.length ? <EmptyState title="Nothing here" description="Replies appear after campaigns send and the inbox sync (every 5 minutes) picks them up. Only replies in threads the agent started are imported; your other mail is never read into the app." /> : (
        <div className="grid gap-4">
          {rows.map((r) => {
            const d = r.latest?.draft_message_id ? draftById.get(r.latest.draft_message_id) : null;
            const body = (r.email_messages as unknown as { body_text: string | null } | null)?.body_text ?? r.snippet;
            const cl = r.campaign_leads as unknown as { lead_id: string; campaign_id: string; campaigns: { name: string } } | null;
            return (
              <Card key={r.id}>
                <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
                  <div>
                    <CardTitle className="text-base">{r.from_email}</CardTitle>
                    <CardDescription>{r.subject} · {fmtDate(r.received_at)} · {relName(r.businesses)}{cl ? <> · <Link className="hover:underline" href={`/campaigns/${cl.campaign_id}`}>{cl.campaigns?.name}</Link> · <Link className="hover:underline" href={`/leads/${cl.lead_id}`}>lead</Link></> : null}</CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {r.latest ? <Badge variant={POSITIVE.includes(r.latest.category) ? "success" : ["unsubscribe", "bounce", "not_interested"].includes(r.latest.category) ? "destructive" : "secondary"}>{r.latest.category.replace(/_/g, " ")} · {Math.round(Number(r.latest.confidence) * 100)}% · {r.latest.method}</Badge> : <Badge variant="secondary">classifying…</Badge>}
                    <StatusBadge status={r.status} />
                  </div>
                </CardHeader>
                <CardContent className="grid gap-3 lg:grid-cols-2">
                  <div className="grid content-start gap-2">
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-3 font-sans text-sm">{body}</pre>
                    {r.latest?.explanation ? <p className="text-xs text-muted-foreground"><span className="font-medium">Why:</span> {r.latest.explanation}</p> : null}
                    {r.latest?.recommended_action ? <p className="text-xs text-muted-foreground"><span className="font-medium">Recommended:</span> {r.latest.recommended_action}</p> : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <ActionForm action={reclassifyAction.bind(null, r.id)} className="flex items-center gap-2">
                        <NativeSelect name="category" defaultValue={r.latest?.category ?? ""} className="h-8 w-44">{REPLY_CATEGORIES.map((c) => <option key={c} value={c}>{c.replace(/_/g, " ")}</option>)}</NativeSelect>
                        <SubmitButton size="sm" variant="ghost">Reclassify</SubmitButton>
                      </ActionForm>
                      <ActionButton size="sm" variant="ghost" action={redraftAction.bind(null, r.id)}>Re-draft</ActionButton>
                      {r.status !== "archived" ? <ActionButton size="sm" variant="ghost" action={archiveReplyAction.bind(null, r.id)}>Archive</ActionButton> : null}
                    </div>
                  </div>
                  <div className="grid content-start gap-3">
                    {d && d.status === "draft" ? (
                      <ActionForm action={approveAndSendReplyAction.bind(null, d.id)} confirm={`Send this reply to ${r.from_email}?`} className="grid gap-2 rounded-lg border p-3">
                        <p className="text-sm font-medium">Suggested reply</p>
                        <Input name="subject" defaultValue={d.subject ?? ""} aria-label="Subject" />
                        <Textarea name="body" defaultValue={d.body_text ?? ""} rows={10} aria-label="Body" />
                        <div className="flex flex-wrap gap-2">
                          <SubmitButton size="sm">Approve & send</SubmitButton>
                          <ActionButton type="button" size="sm" variant="ghost" action={discardReplyDraftAction.bind(null, d.id)}>Discard</ActionButton>
                        </div>
                      </ActionForm>
                    ) : d ? <p className="text-sm text-muted-foreground">Reply {d.status}{d.error ? `: ${d.error}` : ""}</p> : null}
                    {d && d.status === "draft" ? <SaveDraftNote id={d.id} subject={d.subject} body={d.body_text} /> : null}
                    {r.latest && ["meeting_requested", "interested"].includes(r.latest.category) ? (
                      <details className="rounded-lg border p-3 text-sm">
                        <summary className="cursor-pointer font-medium">Propose a meeting</summary>
                        <ActionForm action={proposeMeetingAction} className="mt-3 grid gap-2 md:grid-cols-2">
                          <input type="hidden" name="business_id" value={r.business_id} />
                          <input type="hidden" name="reply_id" value={r.id} />
                          {cl ? <><input type="hidden" name="lead_id" value={cl.lead_id} /><input type="hidden" name="campaign_id" value={cl.campaign_id} /></> : null}
                          <Field label="Attendee"><Input name="attendee_email" defaultValue={r.from_email ?? ""} /></Field>
                          <Field label="Start (business time zone)"><Input name="start" type="datetime-local" required /></Field>
                          <Field label="Minutes"><Input name="duration" type="number" defaultValue={30} /></Field>
                          <Field label="Title"><Input name="title" placeholder="Intro call" /></Field>
                          <SubmitButton size="sm" className="w-fit">Propose</SubmitButton>
                        </ActionForm>
                      </details>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}

function SaveDraftNote({ id, subject, body }: { id: string; subject: string | null; body: string | null }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">Save edits without sending</summary>
      <ActionForm action={saveReplyDraftAction.bind(null, id)} className="mt-2 grid gap-2">
        <Input name="subject" defaultValue={subject ?? ""} />
        <Textarea name="body" defaultValue={body ?? ""} rows={6} />
        <SubmitButton size="sm" variant="outline" className="w-fit">Save draft</SubmitButton>
      </ActionForm>
    </details>
  );
}
