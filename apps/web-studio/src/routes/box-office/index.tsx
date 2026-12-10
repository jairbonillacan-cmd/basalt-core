import { createFileRoute } from "@tanstack/react-router";
import { Breadcrumb } from "@eventos/ui";
import { BoxOfficeWorkspace } from "../../features/box-office/BoxOfficeWorkspace";

export const Route = createFileRoute("/box-office/")({
  head: () => ({
    meta: [
      { title: "Taquilla Presencial (Box Office) | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioBoxOfficePage,
});

function StudioBoxOfficePage() {
  return (
    <div className="min-w-0 space-y-6">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Taquilla Presencial" },
        ]}
      />
      <BoxOfficeWorkspace />
    </div>
  );
}
