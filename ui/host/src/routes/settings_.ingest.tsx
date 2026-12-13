import { createFileRoute, useLocation } from "@tanstack/react-router";
import { IngestSettings } from "../settings";

declare module "@tanstack/history" {
  interface HistoryState {
    ingestEndpointOverride?: string;
  }
}

export const Route = createFileRoute("/settings_/ingest")({
  component: IngestRoute,
});

function IngestRoute() {
  const endpointOverride = useLocation({ select: location => location.state.ingestEndpointOverride });
  return <IngestSettings endpointOverride={endpointOverride} />;
}
