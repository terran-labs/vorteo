import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useInsideWorkspaceHoverCard } from "@/components/workspace-hover-card-scope";

export interface MarkExplanation {
  label: string;
  description?: string;
}

/** Borrow the existing view so a mark inside a button adds no press target or tab stop. */
export function MarkHint({
  label,
  description,
  children,
}: MarkExplanation & { children: ReactElement }) {
  if (useInsideWorkspaceHoverCard()) return children;
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild passive>
        {children}
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} description={description} />
      </TooltipContent>
    </Tooltip>
  );
}
