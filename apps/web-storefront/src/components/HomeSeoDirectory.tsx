import { Tabs } from "@eventos/ui";
import { useMemo, useState } from "react";
import { ACTIVE_STOREFRONT_EVENTS, buildSeoDirectoryTabs } from "../data/catalog";
import { buildHomeJsonLd } from "../routes/taxonomy/-jsonld";
import { serializeJsonLdSafe } from "../utils/jsonld-safe";

const SITE_ORIGIN = "https://eventos.now";

export default function HomeSeoDirectory() {
  const [directoryTab, setDirectoryTab] = useState("ciudades");
  const directoryTabs = useMemo(() => buildSeoDirectoryTabs(), []);
  const currentDirectory = directoryTabs.find((t) => t.id === directoryTab) ?? directoryTabs[0];
  const homeJsonLd = useMemo(
    () => buildHomeJsonLd(SITE_ORIGIN, ACTIVE_STOREFRONT_EVENTS),
    [],
  );

  if (!currentDirectory) return null;

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLdSafe(homeJsonLd) }}
      />
      <section
        aria-label="Directorio por ciudad, fecha, categoría y organizador"
        className="space-y-4 border-t border-[var(--ev-outline-variant)] pt-7"
      >
      <div className="overflow-x-auto pb-1">
        <Tabs
          label="Explorar directorio de cartelera"
          size="sm"
          value={currentDirectory.id}
          onChange={setDirectoryTab}
          items={directoryTabs.map((t) => ({ value: t.id, label: t.label }))}
        />
      </div>

      <ul className="m-0 grid list-none grid-cols-2 gap-x-4 gap-y-2.5 p-0 sm:grid-cols-3 lg:grid-cols-6">
        {currentDirectory.entries.map((entry) => (
          <li key={entry.id} className="min-w-0">
            <a
              href={entry.href ?? "/"}
              className="block w-full rounded-[var(--ev-radius-xs)] p-1.5 text-left no-underline transition-colors hover:bg-[var(--ev-subtle-bg)]"
            >
              <span className="block truncate text-sm font-medium text-[var(--ev-on-bg)]">
                {entry.label}
              </span>
              {entry.meta ? (
                <span className="ev-tabular block truncate text-xs text-[var(--ev-muted)]">
                  {entry.meta}
                </span>
              ) : null}
            </a>
          </li>
        ))}
      </ul>
    </section>
    </>
  );
}
