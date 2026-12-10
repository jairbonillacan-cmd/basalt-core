import { type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";

export interface DetailsProps {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  /** Optional exclusive accordion group name (native HTML details[name]) */
  groupName?: string;
  meta?: ReactNode;
  className?: string;
}

export function Details({
  summary,
  children,
  defaultOpen = false,
  groupName,
  meta,
  className,
}: DetailsProps) {
  return (
    <details
      open={defaultOpen}
      name={groupName}
      className={cn("ev-details", className)}
    >
      <summary>
        <ChevronRight className="ev-details-chevron size-4" aria-hidden="true" />
        <span className="flex-1 text-left">{summary}</span>
        {meta ? (
          <span className="shrink-0 text-[0.8125rem] text-[var(--ev-muted)]">{meta}</span>
        ) : null}
      </summary>
      <div className="px-5 pt-0.5 pb-4 text-sm leading-relaxed text-[var(--ev-secondary)]">
        {children}
      </div>
    </details>
  );
}
