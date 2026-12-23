import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/supabase/admin";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { PageHeader, Notice } from "@/components/ui/misc";
import { Card, CardContent } from "@/components/ui/card";
import { ActionForm } from "@/components/app/action-form";
import { SubmitButton } from "@/components/app/submit-button";
import { BusinessPicker } from "@/components/app/business-picker";
import { CampaignFields } from "../campaign-fields";
import { createCampaignAction } from "../actions";
import { SENDER_PROVIDERS } from "@/lib/senders";

export default async function NewCampaignPage() {
  await requireOwner();
  const [businesses, selected] = await Promise.all([listBusinesses(), selectedBusinessId()]);
  let segQ = db().from("icp_segments").select("id, name").eq("status", "approved");
  if (selected) segQ = segQ.eq("business_id", selected);
  let sQ = db().from("integrations").select("id, account_email, status, daily_send_cap").in("provider", [...SENDER_PROVIDERS]).neq("status", "disabled");
  if (selected) sQ = sQ.or(`business_id.is.null,business_id.eq.${selected}`);
  const [segments, senders] = await Promise.all([segQ, sQ]);
  return (
    <>
      <PageHeader title="New campaign" description="Nothing is sent until you review the drafted emails, approve the campaign and launch it." />
      {!selected ? <Notice tone="info">Tip: pick a business in the top selector first so the ICP segment and sender lists only show that business.</Notice> : null}
      <Card className="mt-4">
        <CardContent className="pt-6">
          <ActionForm action={createCampaignAction} className="grid gap-4">
            <div className="max-w-sm"><BusinessPicker businesses={businesses} selected={selected} /></div>
            <CampaignFields segments={segments.data ?? []} senders={senders.data ?? []} isNew />
            <SubmitButton className="w-fit">Create draft campaign</SubmitButton>
          </ActionForm>
        </CardContent>
      </Card>
    </>
  );
}
