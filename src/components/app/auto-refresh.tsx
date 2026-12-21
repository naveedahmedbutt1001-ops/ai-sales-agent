"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Refreshes server data periodically while background work is visible. Purely a view refresh: jobs do not depend on it. */
export function AutoRefresh({ seconds = 5 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}
