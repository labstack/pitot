import { DataState, PageHeader } from "@labstack/ui";
import { Anchor, Button, Paper, Stack, Table } from "@mantine/core";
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

  return <Stack px={{ base: "md", sm: "xl" }} py="lg" maw={1600} mx="auto">
    <PageHeader title="Dashboards" actions={!empty && newDashboard} />
    {list.isPending ? <DataState state="loading" loadingLabel="Loading dashboards" rows={5} />
      : list.isError ? <DataState state="error" bare error={{ message: "Dashboards could not be loaded.", onRetry: () => void list.refetch() }} />
      : empty ? <DataState state="empty" variant="page" bare titleOrder={2} empty={{
        title: "No dashboards yet", description: "Create a dashboard to see your telemetry.", action: newDashboard,
      }} />
      : <Paper withBorder>
        <Table.ScrollContainer minWidth={540} type="native" role="region" aria-label="Dashboard list" tabIndex={0}>
          <Table highlightOnHover verticalSpacing="sm" horizontalSpacing="md" borderColor="var(--labstack-border-soft)" aria-label="Dashboards">
            <Table.Thead bg="var(--labstack-inset)">
              <Table.Tr>
                <Table.Th scope="col" w={48} aria-label="Default dashboard" />
                <Table.Th scope="col">Name</Table.Th>
                <Table.Th scope="col">Description</Table.Th>
                <Table.Th scope="col" w={155}>Last updated</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {list.data.map(board => <Table.Tr key={board.id}>
                <Table.Td>{board.is_default && <Star weight="fill" role="img" aria-label="Default dashboard" />}</Table.Td>
                <Table.Td><Anchor href={`/dashboards/${encodeURIComponent(board.id)}`} onClick={followLink(() => onOpen(board.id))}>{board.name}</Anchor></Table.Td>
                <Table.Td c="dimmed">{board.description || "—"}</Table.Td>
                <Table.Td><Timestamp precision="minute" style={{ whiteSpace: "nowrap" }} value={board.updated_at.replace(/^(\d{4}-\d{2}-\d{2}) (.+)$/, "$1T$2Z")} cell /></Table.Td>
              </Table.Tr>)}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Paper>}
    {creating && <Suspense fallback={null}><NewDashboard onClose={() => setCreating(false)} onCreated={id => { setCreating(false); onOpen(id); }} /></Suspense>}
  </Stack>;
}
