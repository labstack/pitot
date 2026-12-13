import { Box, Stack } from "@mantine/core";
import { AnalysisChart, type AnalysisProps } from "./analysis-chart";
import { StatusLegend } from "./health-pieces";

export function StateTimelineViz(props: AnalysisProps) {
  return <Stack gap={4} h={props.height} style={{ flex: "1 1 auto", minHeight: 0 }}>
    <Box style={{ flex: "1 1 0", minHeight: 0 }}><AnalysisChart {...props} fill /></Box>
    <StatusLegend label="State legend" dark={props.dark} />
  </Stack>;
}
