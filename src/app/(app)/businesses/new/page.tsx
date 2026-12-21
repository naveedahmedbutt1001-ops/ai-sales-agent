import { requireOwner } from "@/lib/auth";
import { PageHeader } from "@/components/ui/misc";
import { Card, CardContent } from "@/components/ui/card";
import { ActionForm } from "@/components/app/action-form";
import { BusinessFormFields } from "../business-form";
import { createBusinessAction } from "../actions";

export default async function NewBusinessPage() {
  await requireOwner();
  return (
    <>
      <PageHeader title="New business" description="Fill in what you know. The business intelligence agent can analyse the website afterwards." />
      <Card><CardContent className="pt-5">
        <ActionForm action={createBusinessAction}><BusinessFormFields /></ActionForm>
      </CardContent></Card>
    </>
  );
}
