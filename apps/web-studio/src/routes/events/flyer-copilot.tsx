import { createFileRoute, useNavigate } from "@tanstack/react-router";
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
  const navigate = useNavigate();

  return (
    <div className="min-w-0 space-y-6">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos", href: "/events" },
          { label: "Copiloto IA (Flyer-to-Event)" },
        ]}
      />
      <FlyerToEventPanel
        onDraftCreated={(eventId) => {
          void navigate({ to: "/events/$eventId", params: { eventId } });
        }}
      />
    </div>
  );
}
