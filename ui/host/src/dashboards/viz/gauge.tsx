import { Box, Group, Stack, Text } from "@mantine/core";
import { Stat, StatusBadge } from "@labstack/ui";
import { formatGaugeScale, formatHeadlineParts } from "../../../../panels/units";
import { useMemo } from "react";
import { chartThemeFor, gaugeOption, type ChartSize } from "../../../../panels/compile";
import { statValue } from "../../../../panels/frame";
import { statusFor, thresholdDirection } from "../../../../panels/thresholds";
import type { Panel, PanelResult } from "../../../../panels/types";
import { EChartCanvas } from "../echart-canvas";

const meterHeight = 48;

export function GaugeViz({ panel, title = panel.title, result, dark }: { panel: Panel; title?: string; result: PanelResult; dark: boolean }) {
  const value = statValue(panel, result.frame!);
  const unit = result.frame!.columns.find((c) => c.role === "measure")?.unit ?? panel.unit;
  const better = panel.better ?? result.better ?? thresholdDirection(panel.thresholds);
  const status = statusFor(value, panel.thresholds, better);
  const formatScale = formatGaugeScale(panel, unit);
  const optionForSize = useMemo(() => (size: ChartSize) => gaugeOption({ ...panel, better }, value, chartThemeFor(dark), unit, size), [panel, better, value, dark, unit]);
  const option = useMemo(() => optionForSize({ width: 270, height: meterHeight }), [optionForSize]);
  return <Stack gap={4} justify="flex-start" style={{minHeight:0, flex:1, overflow:"auto"}}>
    <Group justify="space-between" align="flex-start">
      <Stat surface="plain" label={null} value={<Text span inherit data-gauge-value>
        {formatHeadlineParts(unit, value).map((part, i) => i % 2 ? <span key={i} className="stat-unit">{part}</span> : part)}
      </Text>} />
      {status && <StatusBadge tone={status === "bad" ? "danger" : status === "warn" ? "warning" : "success"}>{status === "bad" ? "Unhealthy" : status === "warn" ? "Degraded" : "Healthy"}</StatusBadge>}
    </Group>
    <Box style={{ flexShrink: 0 }}><EChartCanvas option={option} optionForSize={optionForSize} height={meterHeight} label={`${title}: gauge`} /></Box>
    {!!panel.thresholds?.length && <Group gap="xs" aria-label="Gauge thresholds">{panel.thresholds.map((t,i) => <StatusBadge key={i} tone={t.status === "bad" ? "danger" : t.status === "warn" ? "warning" : "success"}>{t.label ?? (t.status === "bad" ? "Unhealthy" : t.status === "warn" ? "Degraded" : "Healthy")} {better === "higher" ? "≤" : "≥"} {formatScale(t.value)}</StatusBadge>)}</Group>}
  </Stack>;
}
