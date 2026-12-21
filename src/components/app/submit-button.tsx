"use client";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ComponentProps } from "react";

/** Submit button that reflects the pending state of the surrounding ActionForm fieldset. */
export function SubmitButton({ children, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button type="submit" {...props} className={`group ${props.className ?? ""}`}>
      <Loader2 className="hidden animate-spin group-disabled:inline" />
      {children}
    </Button>
  );
}
