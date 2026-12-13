import { DataState, Notice } from "@labstack/ui";
import { Box,
  Button,
  Drawer,
  Stack,
  Text,
  useComputedColorScheme,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { TraceDetailView } from "./trace/detail";
import type {
  DashboardSpec,
  DashboardTime,
  VarValue,
} from "../../../panels/types";
import type { DrillClient } from "./drill-client";
import type { DrillTarget } from "./drill-state";
import { LogsViz } from "./viz/logs";
import { ArrowLeft } from "@phosphor-icons/react";
import { useMemo } from "react";
import type { Column, PanelResult } from "../../../panels/types";
import type { Exemplar } from "./api";
import { TracesViz } from "./viz/traces";

const exemplarColumns: Column[] = [
  { name: "start", type: "time", role: "time" },
  { name: "service", type: "string", role: "dimension" },
  { name: "operation", type: "string", role: "dimension" },
  { name: "duration_ms", type: "number", role: "measure", unit: "ms" },
  { name: "status", type: "string", role: "dimension" },
  { name: "trace_id", type: "string", role: "dimension" },
  { name: "namespace", type: "string", role: "dimension" },
];
const exemplarControls = { hiddenColumns: ["trace_id", "namespace"], openTraceInOperation: true };

function exemplarResult(traces: Exemplar[]): PanelResult {
  return { id: "examples", status: "ok", elapsed_ms: 0, frame: {
    columns: exemplarColumns, rows: traces.length,
    values: exemplarColumns.map(({ name }) => traces.map(trace => name === "start" ? Date.parse(trace.start) : trace[name as keyof Exemplar])),
  } };
}
export type DrillProps = {
  client: DrillClient;
  spec: DashboardSpec;
  time: DashboardTime;
  vars: Record<string, VarValue>;
  target?: DrillTarget;
  directTrace?: boolean;
  onChange(target?: DrillTarget): void;
};
export function DrillDrawer({
  client,
  spec,
  time,
  vars,
  target,
  directTrace,
  onChange,
}: DrillProps) {
  const dark = useComputedColorScheme("light") === "dark";
  const panel = spec.panels.find((p) => p.id === target?.panel_id);
  const directLogs = target?.kind === "logs" && panel?.query?.from === "logs";
  const exemplars = useQuery({
    queryKey: ["exemplars", spec, target, vars],
    queryFn: ({ signal }) =>
      client.exemplars(
        {
          dashboard: spec,
          panel_id: target!.panel_id,
          kind: directLogs ? "logs" : "traces",
          time: {
            from: target!.window_from,
            to: target!.window_to,
            refresh: "off",
          },
          from: target!.from,
          to: target!.to,
          dimensions: target!.dimensions,
          bucket: target!.bucket,
          vars,
        },
        signal,
      ),
    enabled: Boolean(target && panel && !target.trace_id),
    retry: false,
  });
  const trace = useQuery({
    queryKey: ["drill-trace", target],
    queryFn: ({ signal }) => client.trace(target!, signal),
    enabled: Boolean(target?.trace_id),
    retry: false,
  });
  const examples = useMemo(() => exemplars.data?.traces.length ? exemplarResult(exemplars.data.traces) : undefined, [exemplars.data]);
  const traceList = target?.kind === "traces" && !directTrace;
  return (
    <Drawer
      opened={Boolean(target)}
      onClose={() => onChange(undefined)}
      closeButtonProps={{ "aria-label": target?.trace_id ? "Close trace" : "Close selection" }}
      title={
        !panel ? "Panel selection unavailable"
          : target?.trace_id ? <Text size="sm" c="dimmed">Trace</Text>
          : traceList ? "Example traces"
          : `Logs in ${panel.title}`
      }
      position="right"
      size={target?.trace_id ? "100%" : "xl"}
    >
      {traceList && !target?.trace_id && panel && <Text c="dimmed" size="sm" mb="sm">{panel.title}</Text>}
      {target?.trace_id && !directTrace && <Button variant="subtle" leftSection={<ArrowLeft />} px={0} mb="sm" onClick={() => {
        const { trace_id: _traceId, namespace: _namespace, ...next } = target;
        onChange(next);
      }}>Back to traces</Button>}
      {!panel && (
        <Box><Notice tone="danger">This panel is no longer in the dashboard.</Notice></Box>
      )}
      {(exemplars.isFetching || trace.isFetching) && (
        <DataState state="loading" loadingLabel="Loading drill data" rows={3} />
      )}
      {(exemplars.error || trace.error) && (
        <Box><Notice tone="danger" retryLabel="Retry" onRetry={() => {void (target?.trace_id ? trace.refetch() : exemplars.refetch());}}>{(exemplars.error ?? trace.error)?.message}</Notice></Box>
      )}
      {directLogs && exemplars.data?.logs && panel && (
        <LogsViz
          panel={{ ...panel, viz: "logs" }}
          result={{
            id: panel.id,
            status: exemplars.data.logs.rows ? "ok" : "empty",
            frame: exemplars.data.logs,
            elapsed_ms: 0,
            from_ms: Date.parse(target!.from),
            to_ms: Date.parse(target!.to),
          }}
          dark={dark}
          height={500}
        />
      )}
      {directLogs && exemplars.data?.logs?.rows === 0 && (
        <DataState state="empty" empty={{title: "No logs match this selection.", description: "Widen the time range to find matching logs.", action: <Button onClick={() => onChange(undefined)}>Change selection</Button>}} />
      )}
      {!directLogs && !target?.trace_id && exemplars.data && panel && (
        <Stack gap="xs">
          {exemplars.data.traces.length === 0 && (
            <DataState state="empty" empty={{title: "No exemplar traces match this selection.", description: "Widen the time range to find matching requests.", action: <Button onClick={() => onChange(undefined)}>Change selection</Button>}} />
          )}
          {examples && <TracesViz panel={{ id: panel.id, title: "Example traces", viz: "traces" }}
            result={examples} dark={dark} height={500} controls={exemplarControls}
            onPoint={selection => onChange({ ...target!, trace_id: selection.trace_id, namespace: selection.namespace })} />}
          {exemplars.data.truncated && (
            <Text size="xs" c="dimmed">
              Showing at most 20 exemplar traces.
            </Text>
          )}
        </Stack>
      )}
      {trace.data && <TraceDetailView result={trace.data} dark={dark} loadSpan={client.span} />}
    </Drawer>
  );
}
