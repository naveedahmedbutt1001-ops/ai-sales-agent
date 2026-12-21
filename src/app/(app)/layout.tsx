import Link from "next/link";
import { LogOut, Sparkles } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { listBusinesses, selectedBusinessId } from "@/lib/business-context";
import { BusinessSelector } from "@/components/app/business-selector";
import { MobileNav, SidebarNav } from "@/components/app/sidebar-nav";
import { CommandBar } from "@/components/app/command-bar";
import { signOutAction } from "./actions";
import { db } from "@/lib/supabase/admin";
import { envStatus } from "@/lib/env";
import { Notice } from "@/components/ui/misc";

async function navBadges(): Promise<Record<string, number>> {
  const [replies, campaigns, running] = await Promise.all([
    db().from("inbox_replies").select("id", { count: "exact", head: true }).in("status", ["new", "classified", "awaiting_approval"]),
    db().from("campaigns").select("id", { count: "exact", head: true }).eq("status", "awaiting_approval"),
    db().from("background_jobs").select("id", { count: "exact", head: true }).in("status", ["pending", "processing"]),
  ]);
  return { "/inbox": replies.count ?? 0, "/campaigns": campaigns.count ?? 0, "/jobs": running.count ?? 0 };
}

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const owner = await requireOwner();
  const [businesses, selected, badges] = await Promise.all([listBusinesses(), selectedBusinessId(), navBadges()]);
  const envState = envStatus();
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col gap-4 overflow-y-auto bg-sidebar px-3 py-4 text-sidebar-foreground md:flex">
        <Link href="/dashboard" className="flex items-center gap-2 px-2 text-white">
          <span className="grid size-7 place-items-center rounded-md bg-primary"><Sparkles className="size-4" /></span>
          <span className="font-semibold tracking-tight">AI Sales Agent</span>
        </Link>
        <BusinessSelector businesses={businesses} selected={selected} />
        <SidebarNav badges={badges} />
        <div className="mt-auto border-t border-white/10 px-2 pt-3 text-xs">
          <p className="truncate opacity-70">{owner.email}</p>
          <form action={signOutAction}>
            <button className="mt-2 flex items-center gap-1.5 opacity-80 hover:opacity-100 cursor-pointer"><LogOut className="size-3.5" />Sign out</button>
          </form>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 border-b bg-background/85 px-6 py-3 backdrop-blur">
          <MobileNav badges={badges} />
          <CommandBar businessId={selected} />
        </header>
        <main className="flex-1 px-6 py-6">
          {!envState.ok ? (
            <div className="mb-4"><Notice tone="warning">Missing server configuration: {envState.missing.join(", ")}. See Integrations and the README.</Notice></div>
          ) : null}
          {children}
        </main>
      </div>
    </div>
  );
}
