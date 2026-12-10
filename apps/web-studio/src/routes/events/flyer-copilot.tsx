import { createFileRoute } from "@tanstack/react-router";
import { Breadcrumb } from "@eventos/ui";
import { FlyerToEventPanel } from "../../features/flyer-to-event/FlyerToEventPanel";

export const Route = createFileRoute("/events/flyer-copilot")({
  head: () => ({
    meta: [
      { title: "Copiloto IA Operativo (Flyer-to-Event) | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioFlyerCopilotPage,
});

function StudioFlyerCopilotPage() {
  return (
    <div className="min-w-0 space-y-6">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos", href: "/events" },
          { label: "Copiloto IA (Flyer-to-Event)" },
        ]}
      />
      <FlyerToEventPanel />
    </div>
  );
}
