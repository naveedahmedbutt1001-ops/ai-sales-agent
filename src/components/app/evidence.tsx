export function EvidenceLink({ url }: { url: string | null | undefined }) {
  if (!url) return <span className="text-xs text-muted-foreground">(no source)</span>;
  let host = url;
  try { host = new URL(url).hostname.replace(/^www\./, "") + new URL(url).pathname.replace(/\/$/, ""); } catch { /* keep raw */ }
  return <a href={url} target="_blank" rel="noreferrer noopener" className="text-xs text-primary hover:underline break-all">[{host.slice(0, 60)}]</a>;
}
