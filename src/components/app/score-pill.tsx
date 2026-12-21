export function ScorePill({ score }: { score: number | null }) {
  if (score == null) return <span className="text-xs text-muted-foreground">unscored</span>;
  const tone = score >= 70 ? "bg-success/15 text-success" : score >= 45 ? "bg-warning/20 text-[oklch(0.5_0.12_70)]" : "bg-muted text-muted-foreground";
  return <span className={`inline-flex h-8 w-10 items-center justify-center rounded-md text-sm font-semibold tabular-nums ${tone}`}>{score}</span>;
}
