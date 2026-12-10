import { ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";

export interface BreadcrumbItem {
  label: string;
  href?: string | undefined;
  onClick?: (() => void) | undefined;
}

export interface BreadcrumbProps {
  items: readonly BreadcrumbItem[];
  className?: string;
}

/**
 * Ruta de navegación SEO (<nav aria-label="Breadcrumb"><ol>) sincronizable con BreadcrumbList JSON-LD.
 */
export function Breadcrumb({ items, className }: BreadcrumbProps) {
  return (
    <nav aria-label="Breadcrumb" className={cn("min-w-0", className)}>
      <ol className="m-0 flex list-none flex-wrap items-center gap-1 p-0 text-[0.8125rem]">
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          return (
            <li key={`${item.label}-${idx}`} className="inline-flex min-w-0 items-center gap-1">
              {idx > 0 ? (
                <ChevronRight className="size-3.5 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
              ) : null}

              {isLast ? (
                <span
                  aria-current="page"
                  className="truncate font-semibold text-[var(--ev-on-bg)]"
                >
                  {item.label}
                </span>
              ) : item.href ? (
                <a
                  href={item.href}
                  onClick={item.onClick}
                  className="truncate rounded-sm text-[var(--ev-muted)] no-underline transition-colors hover:text-[var(--ev-on-bg)]"
                >
                  {item.label}
                </a>
              ) : (
                <button
                  type="button"
                  onClick={item.onClick}
                  className="cursor-pointer truncate border-0 bg-transparent p-0 text-[var(--ev-muted)] transition-colors hover:text-[var(--ev-on-bg)]"
                >
                  {item.label}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
