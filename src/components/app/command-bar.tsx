"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Sparkles, CornerDownLeft } from "lucide-react";
import { toast } from "sonner";

type CommandReply = { reply: string; actions?: { label: string; href?: string; detail?: string }[]; error?: string };

/** Natural-language command centre. Every command maps to real application functions on the server. */
export function CommandBar({ businessId }: { businessId: string | null }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<CommandReply | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  function run(e: React.FormEvent) {
    e.preventDefault();
    const command = text.trim();
    if (!command) return;
    start(async () => {
      const res = await fetch("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command, businessId }),
      });
      const data = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as CommandReply;
      if (!res.ok || data.error) {
        toast.error(data.error ?? `Command failed (${res.status})`);
        return;
      }
      setResult(data);
      setText("");
      router.refresh();
    });
  }

  return (
    <div className="relative">
      <form onSubmit={run} className="flex items-center gap-2 rounded-lg border bg-card px-3 py-1.5 shadow-sm focus-within:ring-2 focus-within:ring-ring">
        <Sparkles className="size-4 text-primary" />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder='Ask or command, e.g. "Find 50 restaurants in London for Tfix" or "Pause the Countify campaign"'
          className="h-7 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          disabled={pending}
        />
        {pending ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : <CornerDownLeft className="size-4 text-muted-foreground" />}
      </form>
      {result ? (
        <div className="absolute left-0 right-0 top-full z-40 mt-2 rounded-lg border bg-card p-4 text-sm shadow-lg">
          <div className="flex items-start justify-between gap-4">
            <p className="whitespace-pre-wrap">{result.reply}</p>
            <button className="text-xs text-muted-foreground hover:text-foreground cursor-pointer" onClick={() => setResult(null)}>Close</button>
          </div>
          {result.actions?.length ? (
            <ul className="mt-3 grid gap-1 border-t pt-3">
              {result.actions.map((a, i) => (
                <li key={i} className="flex gap-2">
                  <span>•</span>
                  {a.href ? <a className="text-primary hover:underline" href={a.href}>{a.label}</a> : <span>{a.label}</span>}
                  {a.detail ? <span className="text-muted-foreground">{a.detail}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
