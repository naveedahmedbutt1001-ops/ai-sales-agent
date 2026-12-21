import { unstable_rethrow } from "next/navigation";

export type ActionResult = { ok: true; message?: string; data?: Record<string, unknown> } | { ok: false; error: string };

/** Run a server action body and turn thrown errors into a result the UI can show. */
export async function act(fn: () => Promise<void | string | Record<string, unknown>>): Promise<ActionResult> {
  try {
    const r = await fn();
    if (typeof r === "string") return { ok: true, message: r };
    return { ok: true, data: r ?? undefined };
  } catch (e) {
    unstable_rethrow(e); // let redirect()/notFound() through
    console.error(e);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
