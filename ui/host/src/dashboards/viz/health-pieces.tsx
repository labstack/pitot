import { Stat } from "@labstack/ui";
import { Box, Group, Text } from "@mantine/core";
import { useMemo, type ReactNode } from "react";
import { healthMarkColor, healthSymbol } from "../../../../chart";
import { EChartCanvas } from "../echart-canvas";

export function Metric({ label, value, hint, children }: { label: string; value: ReactNode; hint?: string; children?: ReactNode }) {
  return <Box className="dashboard-health-metric" miw={0} style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
    <Stat surface="plain" label={label} value={value} comparison={hint} />
    {children && <Box mt={4} style={{ display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: 0 }}>{children}</Box>}
  </Box>;
}

export function HealthShape({ health, dark, size = 12 }: { health: string; dark: boolean; size?: number | string }) {
  const symbol = healthSymbol(health);
  const color = healthMarkColor(health, dark);
  return <svg aria-hidden width={size} height={size} viewBox="0 0 12 12" style={{flexShrink: 0}} fill={health === "unknown" ? "none" : color} stroke={color}>
    {symbol === "diamond" ? <polygon points="6,0 12,6 6,12 0,6" />
      : symbol === "roundRect" ? <rect x={1} y={1} width={10} height={10} rx={2} /> : <circle cx={6} cy={6} r={5} />}
  </svg>;
}

const healthStates = ["healthy", "degraded", "unhealthy", "unknown"] as const;

export function StatusLegend({ label, counts, dark }: { label: string; dark: boolean; counts?: Record<typeof healthStates[number], number> }) {
  return <Group gap="sm" role="list" aria-label={label} className="dashboard-health-legend" style={{ flexShrink: 0 }}>
    {healthStates.filter(health => health !== "unknown" || !counts || counts.unknown > 0).map(health =>
      <Group key={health} gap={6} wrap="nowrap" role="listitem">
        <HealthShape health={health} dark={dark} />
        <Text c="dimmed" size="xs">{counts ? `${counts[health]} ${health}` : health.charAt(0).toUpperCase() + health.slice(1)}</Text>
      </Group>)}
  </Group>;
}

export function HealthTrend({ values, color }: { values: number[]; color: string }) {
  const finite = useMemo(() => values.map(value => Number.isFinite(value) ? value : null), [values]);
  const peak = Math.max(0, ...finite.filter((value): value is number => value !== null));
  const option = useMemo(() => ({
    animation: false, grid: { left: 0, right: 0, top: 2, bottom: 2 },
    xAxis: { type: "category", show: false, data: finite.map((_, index) => index) }, yAxis: { type: "value", show: false, min: 0 },
    tooltip: { show: false },
    series: [{ type: "line", data: finite, showSymbol: false, smooth: false, lineStyle: { width: 1.5, color }, areaStyle: { opacity: .12, color } }],
  }), [finite, color]);
  return <Box data-health-trend style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
    <EChartCanvas option={option} height={96} label="Request errors trend" />
    {peak > 0 && <Text c="dimmed" size="xs" ta="right" mt={2} style={{ flexShrink: 0 }}>Peak interval {peak.toFixed(2)}%</Text>}
  </Box>;
}
