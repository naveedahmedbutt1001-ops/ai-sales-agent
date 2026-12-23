/**
 * Daily cap actually in force for a sender. With warm-up on, the cap starts low and rises
 * each day since warm-up began until it reaches the approved daily cap. Pure function (tested).
 */
export type Warmup = { enabled?: boolean; start?: number; increment?: number; started_at?: string };

export function effectiveDailyCap(s: { daily_send_cap: number | null; config?: unknown }, now = new Date()): number {
  const cap = s.daily_send_cap ?? 30;
  const w = ((s.config ?? {}) as { warmup?: Warmup }).warmup;
  if (!w?.enabled || !w.started_at) return cap;
  const days = Math.max(0, Math.floor((now.getTime() - new Date(w.started_at).getTime()) / 86400_000));
  const start = Math.max(1, w.start ?? 5);
  const inc = Math.max(0, w.increment ?? 2);
  return Math.min(cap, start + inc * days);
}

/**
 * Picks the sender with the largest share of today's cap still unused (ties: most room),
 * so sends alternate across mailboxes instead of draining the biggest one first. Null when all are full.
 */
export function pickSender(room: Map<string, { left: number; cap: number }>): string | null {
  let best: string | null = null;
  let bestShare = 0;
  let bestLeft = 0;
  for (const [id, r] of room) {
    if (r.left <= 0) continue;
    const share = r.left / Math.max(1, r.cap);
    if (share > bestShare || (share === bestShare && r.left > bestLeft)) { best = id; bestShare = share; bestLeft = r.left; }
  }
  return best;
}
