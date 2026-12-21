"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Building2 } from "lucide-react";
import { selectBusinessAction } from "@/app/(app)/actions";

export function BusinessSelector({ businesses, selected }: { businesses: { id: string; name: string }[]; selected: string | null }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <label className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-2 py-1.5 text-sm">
      <Building2 className="size-4 shrink-0 opacity-70" />
      <span className="sr-only">Business</span>
      <select
        className="w-full cursor-pointer bg-transparent text-sm text-white outline-none [&>option]:text-black"
        value={selected ?? "all"}
        disabled={pending}
        onChange={(e) =>
          start(async () => {
            await selectBusinessAction(e.target.value);
            router.refresh();
          })
        }
      >
        <option value="all">All businesses</option>
        {businesses.map((b) => (
          <option key={b.id} value={b.id}>{b.name}</option>
        ))}
      </select>
    </label>
  );
}
