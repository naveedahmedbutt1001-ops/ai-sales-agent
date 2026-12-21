"use client";
import { useRef, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/lib/action";
import type { ComponentProps } from "react";

type Action = (fd: FormData) => Promise<ActionResult | void>;

/** Form that calls a server action, shows a toast with the result and refreshes. */
export function ActionForm({
  action, children, success, className, resetOnSuccess, confirm,
}: { action: Action; children: ReactNode; success?: string; className?: string; resetOnSuccess?: boolean; confirm?: string }) {
  const [pending, start] = useTransition();
  const ref = useRef<HTMLFormElement>(null);
  const router = useRouter();
  return (
    <form
      ref={ref}
      className={className}
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        if (confirm && !window.confirm(confirm)) return;
        const fd = new FormData(e.currentTarget);
        start(async () => {
          const r = await action(fd);
          if (r && !r.ok) toast.error(r.error);
          else {
            toast.success((r && r.ok && r.message) || success || "Saved");
            if (resetOnSuccess) ref.current?.reset();
            router.refresh();
          }
        });
      }}
    >
      <fieldset disabled={pending} className="contents">{children}</fieldset>
    </form>
  );
}

/** One-click button bound to a server action (no form fields). */
export function ActionButton({
  action, children, success, confirm, ...props
}: Omit<ComponentProps<typeof Button>, "action"> & { action: () => Promise<ActionResult | void>; success?: string; confirm?: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <Button
      {...props}
      disabled={pending || props.disabled}
      onClick={() => {
        if (confirm && !window.confirm(confirm)) return;
        start(async () => {
          const r = await action();
          if (r && !r.ok) toast.error(r.error);
          else {
            toast.success((r && r.ok && r.message) || success || "Done");
            router.refresh();
          }
        });
      }}
    >
      {pending ? <Loader2 className="animate-spin" /> : null}
      {children}
    </Button>
  );
}
