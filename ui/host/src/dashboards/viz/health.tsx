import { Anchor, Box, Group, Progress, SimpleGrid, Stack, Text } from "@mantine/core";
import { healthColor, statusHex } from "../../../../chart";
import { integer } from "../../../../format";
import type { AnalysisProps } from "./analysis-chart";
import { frameRows } from "../../../../panels/rows";
import { worstHealthServices } from "../../../../panels/rollups";
import { formatValue } from "../../../../panels/units";
import { Metric, HealthShape, HealthTrend } from "./health-pieces";

/** Task 6's overview tiles, with accessible shapes and sanitized frame metadata. */
export function HealthViz({ panel, result, dark, onSelect, onPoint, onVariable, vars }: AnalysisProps) {
  const source = result.frame?.health;
  const finite = (value: number) => Number.isFinite(value) ? value : 0;
  const data = source ? {
    ...source, requests: finite(source.requests), request_errors: finite(source.request_errors), service_count: finite(source.service_count),
    counts: { healthy: finite(source.counts.healthy), degraded: finite(source.counts.degraded), unhealthy: finite(source.counts.unhealthy), unknown: finite(source.counts.unknown) },
  } : undefined;
  const empty = !data || data.service_count === 0;
  const rate = data && data.requests > 0 && Number.isFinite(data.error_rate) ? data.error_rate : null;
  const health = empty ? "unknown" : data.health;
  const total = Math.max(data?.service_count ?? 0, 1);
  const status = statusHex(dark);
  const worst = empty ? [] : worstHealthServices(frameRows(result.frame!));
  const selectVariable = onSelect ?? (onVariable && vars && Object.hasOwn(vars, "service") ? (value: string) => onVariable("service", value) : undefined);
  const select = panel.drill && onPoint ? (row: typeof worst[number]) => {
    const { namespace, service } = row;
    onPoint({ namespace, dimensions: { service, namespace } });
  } : selectVariable && ((row: typeof worst[number]) => selectVariable(panel.click?.set_variable === "namespace" ? row.namespace : row.service));
  return <Stack gap="sm" style={{ flex: "1 1 auto", minHeight: 0 }} role="region" aria-label={`Service health: ${empty ? "No data" : health}; ${data?.service_count ?? 0} services`}>
    <SimpleGrid cols={2} spacing="sm" data-health-tiles style={{ flex: "1 1 auto", minHeight: 0 }}>
      <Metric label="Health" value={<Group component="span" gap={6} title="Degraded at 1% request errors or 750 ms p95. Unhealthy at 5% or 2,000 ms p95."><HealthShape health={health} />{empty ? "No data" : health.charAt(0).toUpperCase() + health.slice(1)}</Group>}
        color={healthColor(health)} hint={empty ? "No telemetry in this window" : `${integer.format(data.service_count)} services${health === "unhealthy" ? " · Unhealthy at 5% request errors or 2 s p95" : ""}`}>
        {worst.length > 0 && <Box style={{ overflowY: "auto", minHeight: 0 }}>
          {worst.map(service => {
            const errorTone = service.errorRate === null ? undefined : service.errorRate >= 5 ? "bad" : service.errorRate >= 1 ? "warn" : undefined;
            const counts = service.requests !== null && service.requestErrors !== null
              ? ` · ${integer.format(service.requestErrors)}/${integer.format(service.requests)}`
              : "";
            const content = <>
              <HealthShape health={service.health} />
              <Text span fz="xs" truncate td={select ? "underline" : undefined} style={{textAlign:"left"}} title={service.name}>{service.name}</Text>
              <Text span fz="xs" c={errorTone} style={{textAlign:"right",fontVariantNumeric:"tabular-nums"}} title="Request errors and error count over requests">{service.metric}{counts}</Text>
              <Text span fz="xs" style={{textAlign:"right",fontVariantNumeric:"tabular-nums"}} title="p95 latency">{formatValue("ms", service.p95)} p95</Text>
            </>;
            const style={display:"grid",gridTemplateColumns:"12px minmax(0, 1fr) auto 80px",alignItems:"center",textAlign:"left" as const,gap:8,minHeight:17,minWidth:0,width:"100%"};
            return select ? <Anchor key={service.id} component="button" type="button" c="var(--mantine-color-text)" underline="never" data-health-service={service.id} style={style} onClick={()=>select(service)}>{content}</Anchor> : <Box key={service.id} data-health-service={service.id} style={style}>{content}</Box>;
          })}
        </Box>}
      </Metric>
      <Metric label="Request errors" value={rate === null ? "—" : <>{rate.toFixed(2)}<span className="stat-unit">%</span></>} color={rate !== null && rate >= 1 ? "bad" : undefined}
        hint={empty ? undefined : `${integer.format(data.request_errors)} errors in ${integer.format(data.requests)} requests across ${integer.format(data.service_count)} ${data.service_count === 1 ? "service" : "services"}`}>
        {!empty && data.error_trend.length > 1 && <HealthTrend values={data.error_trend} color={status.bad} />}
      </Metric>
    </SimpleGrid>
    {!empty && <Box style={{ flexShrink: 0 }}>
      <Progress.Root size="md" role="group" aria-label="Service health distribution">
        <Progress.Section value={data.counts.healthy / total * 100} color="ok" aria-label="Healthy" />
        <Progress.Section value={data.counts.degraded / total * 100} color="warn" aria-label="Degraded" />
        <Progress.Section value={data.counts.unhealthy / total * 100} color="bad" aria-label="Unhealthy" />
        {data.counts.unknown > 0 && <Progress.Section value={data.counts.unknown / total * 100} color="gray" aria-label="Unknown" />}
      </Progress.Root>
      <Group mt={2} gap="md">
        {(["healthy", "degraded", "unhealthy", "unknown"] as const).filter(health => health !== "unknown" || data.counts.unknown > 0).map(health => <Group key={health} gap={6}>
          <HealthShape health={health} /><Text c="dimmed" size="xs">{`${data.counts[health]} ${health}`}</Text>
        </Group>)}
      </Group>
    </Box>}
  </Stack>;
}
