import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { DashboardsIndexPage } from "../dashboards/index-page";

export const Route = createFileRoute("/dashboards/")({ component: DashboardIndex });

function DashboardIndex() {
  const navigate = useNavigate();
  return <DashboardsIndexPage onOpen={dashboardId => void navigate({ to: "/dashboards/$dashboardId", params: { dashboardId }, search: {} })} />;
}
