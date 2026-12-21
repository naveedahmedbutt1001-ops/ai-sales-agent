import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap", {
  variants: {
    variant: {
      default: "border-transparent bg-primary/10 text-primary",
      secondary: "border-transparent bg-secondary text-secondary-foreground",
      success: "border-transparent bg-success/12 text-success",
      warning: "border-transparent bg-warning/18 text-[oklch(0.5_0.12_70)]",
      destructive: "border-transparent bg-destructive/10 text-destructive",
      outline: "text-foreground",
    },
  },
  defaultVariants: { variant: "default" },
});

export function Badge({ className, variant, ...p }: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...p} />;
}

const STATUS: Record<string, VariantProps<typeof badgeVariants>["variant"]> = {
  active: "success", completed: "success", approved: "success", sent: "success", booked: "success", valid: "success", qualified: "success",
  pending: "secondary", draft: "secondary", new: "secondary", suggested: "secondary", unverified: "secondary", proposed: "secondary",
  processing: "default", running: "default", researching: "default", sending: "default", mx_found: "default", ready: "default",
  awaiting_approval: "warning", pending_approval: "warning", paused: "warning", risky: "warning", catch_all: "warning", requires_configuration: "warning", awaiting: "warning",
  failed: "destructive", invalid: "destructive", stopped: "destructive", rejected: "destructive", cancelled: "destructive", error: "destructive", no_mx: "destructive", syntax_invalid: "destructive", disabled: "secondary",
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = status ?? "unknown";
  return <Badge variant={STATUS[s] ?? "outline"}>{s.replace(/_/g, " ")}</Badge>;
}
