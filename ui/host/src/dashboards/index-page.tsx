import { DataState, PageHeader } from "@labstack/ui";
import { Anchor, Box, Button, Group, Paper, Stack, Table } from "@mantine/core";
import { Plus, Star } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { followLink } from "../navigation";
import { Timestamp } from "../timestamp";
import { dashboardsKey, dashboardsStaleTime, listDashboards } from "./api";

const NewDashboard = lazy(() => import("./new-dashboard").then(module => ({ default: module.NewDashboard })));

export function DashboardsIndexPage({ onOpen }: { onOpen(id: string): void }) {
  const list = useQuery({ queryKey: dashboardsKey, queryFn: listDashboards, staleTime: dashboardsStaleTime });
  const [creating, setCreating] = useState(false);
  const newDashboard = <Button leftSection={<Plus />} onClick={() => setCreating(true)}>New dashboard</Button>;
  const empty = list.data?.length === 0;
  const dashboards = [...(list.data ?? [])].sort((a, b) =>
    Number(Boolean(b.is_default)) - Number(Boolean(a.is_default)) ||
    (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0),
  );

  return <Stack px={{ base: "md", sm: "xl" }} py="lg" maw={1600} mx="auto">
    <PageHeader title="Dashboards" actions={!empty && newDashboard} />
    {list.isPending ? <DataState state="loading" loadingLabel="Loading dashboards" rows={5} />
      : list.isError ? <DataState state="error" bare error={{ message: "Dashboards could not be loaded.", onRetry: () => void list.refetch() }} />
      : empty ? <Box className="dashboard-index-empty"><DataState state="empty" variant="page" bare titleOrder={2} empty={{
        title: "No dashboards yet", description: "Create a dashboard to see your telemetry.", action: newDashboard,
      }} /></Box>
      : <Paper withBorder>
          <Table stickyHeader stickyHeaderOffset={56} highlightOnHover verticalSpacing="sm" horizontalSpacing="md" borderColor="var(--labstack-border-soft)" aria-label="Dashboards" className="dashboards-index-table">
            <Table.Thead bg="var(--labstack-inset)">
              <Table.Tr>
                <Table.Th scope="col">Name</Table.Th>
                <Table.Th scope="col" visibleFrom="sm">Description</Table.Th>
                <Table.Th scope="col" className="dashboard-updated-column">Last updated</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {dashboards.map(board => <Table.Tr key={board.id}>
                <Table.Td><Group gap={6} wrap="nowrap">
                  <Anchor underline="never" c="inherit" fw={500} className="dashboard-name-link" title={board.name}
                    href={`/dashboards/${encodeURIComponent(board.id)}`} onClick={followLink(() => onOpen(board.id))}>{board.name}</Anchor>
                  {board.is_default && <Star weight="fill" className="default-dashboard-star" role="img" aria-label="Default dashboard" />}
                </Group></Table.Td>
                <Table.Td c="dimmed" visibleFrom="sm">{board.description || "—"}</Table.Td>
                <Table.Td><Timestamp precision="minute" value={board.updated_at} /></Table.Td>
              </Table.Tr>)}
            </Table.Tbody>
          </Table>
      </Paper>}
    {creating && <Suspense fallback={null}><NewDashboard onClose={() => setCreating(false)} onCreated={id => { setCreating(false); onOpen(id); }} /></Suspense>}
  </Stack>;
}
