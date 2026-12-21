"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard, Building2, Telescope, Target, Search, Users, Database, Send, Inbox, CalendarDays,
  BarChart3, Plug, Settings, Activity,
} from "lucide-react";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/businesses", label: "Businesses", icon: Building2 },
  { href: "/research", label: "Market Research", icon: Telescope },
  { href: "/icp", label: "ICP Builder", icon: Target },
  { href: "/discovery", label: "Company Discovery", icon: Search },
  { href: "/contacts", label: "People & Contacts", icon: Users },
  { href: "/leads", label: "Lead Database", icon: Database },
  { href: "/campaigns", label: "Campaigns", icon: Send },
  { href: "/inbox", label: "AI Inbox", icon: Inbox },
  { href: "/meetings", label: "Meetings", icon: CalendarDays },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
  { href: "/integrations", label: "Integrations", icon: Plug },
  { href: "/settings", label: "Settings", icon: Settings },
  { href: "/jobs", label: "Background Jobs", icon: Activity },
];

export function SidebarNav({ badges }: { badges?: Record<string, number> }) {
  const path = usePathname();
  return (
    <nav className="flex flex-col gap-0.5">
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = path === href || path.startsWith(`${href}/`);
        const count = badges?.[href];
        return (
          <Link
            key={href}
            href={href}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors",
              active ? "bg-sidebar-active text-white" : "text-sidebar-foreground hover:bg-white/5 hover:text-white",
            )}
          >
            <Icon className="size-4 shrink-0" />
            <span className="flex-1">{label}</span>
            {count ? <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-white">{count}</span> : null}
          </Link>
        );
      })}
    </nav>
  );
}

/** Compact scrollable navigation for phones (the sidebar is hidden below the md breakpoint). */
export function MobileNav({ badges }: { badges?: Record<string, number> }) {
  const path = usePathname();
  return (
    <nav className="-mx-1 mb-2 flex gap-1 overflow-x-auto pb-1 md:hidden" aria-label="Sections">
      {NAV.map(({ href, label }) => {
        const active = path === href || path.startsWith(`${href}/`);
        return (
          <Link key={href} href={href} className={cn("shrink-0 rounded-md px-2.5 py-1 text-xs", active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>
            {label}{badges?.[href] ? ` (${badges[href]})` : ""}
          </Link>
        );
      })}
    </nav>
  );
}
