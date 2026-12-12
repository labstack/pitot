import { DataState } from "@labstack/ui";
import { Box } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "../dashboards/api";
import { parseSearch, toSearchParams } from "../dashboards/search";

export const Route = createFileRoute("/")({
  component: RootNavigation,
  validateSearch: (raw: Record<string, unknown>) => toSearchParams(parseSearch(raw)),
});

function RootNavigation() {
  const search = Route.useSearch();
  const list = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, staleTime: dashboardsStaleTime });
  if (list.isPending) return <Box p="lg"><DataState state="loading" loadingLabel="Loading dashboard" rows={4} /></Box>;
  const dashboard = list.data?.find(item => item.is_default) ?? list.data?.[0];
  if (!dashboard) return <Navigate to="/dashboards" replace />;
  return <Navigate to="/dashboards/$dashboardId" params={{ dashboardId: dashboard.id }} search={search} replace />;
}
