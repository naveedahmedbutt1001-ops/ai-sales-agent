import Link from "next/link";
import { Plus } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { db, must } from "@/lib/supabase/admin";
import { Button } from "@/components/ui/button";
import { PageHeader, EmptyState } from "@/components/ui/misc";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { ActionButton } from "@/components/app/action-form";
import { createExampleBusinessesAction, setBusinessStatusAction } from "./actions";

export default async function BusinessesPage() {
  await requireOwner();
  const businesses = must(await db().from("businesses").select("id, name, website, description, status, updated_at").order("status").order("name"), "businesses");
  const countList = await Promise.all(
    businesses.map(async (b) => [b.id, (await db().from("companies").select("id", { count: "exact", head: true }).eq("business_id", b.id)).count ?? 0] as const),
  );
  const counts = new Map(countList);
  const leadCount = (id: string) => counts.get(id) ?? 0;
  return (
    <>
      <PageHeader
        title="Businesses"
        description="Each business has its own knowledge, ICPs, leads, campaigns and sending identity. Data never crosses between them."
        actions={<Button asChild><Link href="/businesses/new"><Plus />New business</Link></Button>}
      />
      {businesses.length === 0 ? (
        <EmptyState title="No businesses yet" description="Create a profile for each business you sell for, or start from the three examples in your brief (names and descriptions only).">
          <Button asChild><Link href="/businesses/new">Create business</Link></Button>
          <ActionButton variant="outline" action={createExampleBusinessesAction}>Add Tfix, Countify and Floofy Paws</ActionButton>
        </EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {businesses.map((b) => (
            <Card key={b.id} className={b.status === "archived" ? "opacity-60" : ""}>
              <CardHeader>
                <div className="flex items-start justify-between gap-2">
                  <CardTitle><Link className="hover:underline" href={`/businesses/${b.id}`}>{b.name}</Link></CardTitle>
                  <StatusBadge status={b.status} />
                </div>
                <CardDescription className="line-clamp-2">{b.description ?? "No description"}</CardDescription>
              </CardHeader>
              <CardContent className="flex items-center justify-between text-sm text-muted-foreground">
                <span>{b.website ? new URL(b.website).hostname : "No website"} · {leadCount(b.id)} companies</span>
                <ActionButton size="sm" variant="ghost" action={setBusinessStatusAction.bind(null, b.id, b.status === "active" ? "archived" : "active")}>
                  {b.status === "active" ? "Archive" : "Restore"}
                </ActionButton>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
