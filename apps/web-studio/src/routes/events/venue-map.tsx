import { createFileRoute } from "@tanstack/react-router";
import { Breadcrumb } from "@eventos/ui";
import { VenueMapEditor } from "../../features/seat-map-editor/VenueMapEditor";

export const Route = createFileRoute("/events/venue-map")({
  head: () => ({
    meta: [
      { title: "Editor de Venue y Mapa de Asientos | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioVenueMapPage,
});

function StudioVenueMapPage() {
  return (
    <div className="space-y-6">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos", href: "/events" },
          { label: "Mapa de Venue" },
        ]}
      />
      <VenueMapEditor />
    </div>
  );
}
