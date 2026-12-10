import { createFileRoute } from "@tanstack/react-router";
import { Breadcrumb } from "@eventos/ui";
import { CrmWorkspace } from "../../features/crm/CrmWorkspace";

export const Route = createFileRoute("/crm/")({
  head: () => ({
    meta: [
      { title: "CRM de Asistentes LFPDPPP | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioCrmPage,
});

function StudioCrmPage() {
  return (
    <div className="min-w-0 space-y-6">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "CRM de Asistentes" },
        ]}
      />
      <CrmWorkspace />
    </div>
  );
}
