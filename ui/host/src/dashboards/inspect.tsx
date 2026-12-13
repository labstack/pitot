import { CopyCode, DataState, Notice } from "@labstack/ui";
import { Box, Code, Text } from "@mantine/core";
import type { Panel, PanelResult } from "../../../panels/types";
import { duration, plural } from "../../../format";
import { TableViz } from "./viz/table";

export function PanelData({ panel, result }: { panel: Panel; result?: PanelResult }) {
  const frame = result?.frame;
  return <div data-panel-data>
    {result?.error && <Notice tone="danger"><Text data-panel-error-detail size="sm" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",userSelect:"text"}}>{result.error}</Text></Notice>}
    {result?.problems?.map((problem,i) => <Text key={i} size="sm"><code>{problem.path}</code>{problem.message !== result?.error && `: ${problem.message}`}{problem.hint && ` — ${problem.hint}`}</Text>)}
    {frame && result ? <TableViz panel={panel} result={result} inspect controls={{ page: 500 }} />
      : !result?.error && <DataState bare state="empty" empty={{title: "No data"}} />}
    {result && result.status !== "invalid" && result.elapsed_ms !== undefined && <Text c="dimmed" fz="xs" mt={8}>Ran in {duration(result.elapsed_ms)}{result?.interval ? `, one point per ${result.interval}` : ""}{frame ? `, ${plural(frame.rows, "row")}${frame.truncated ? " (truncated)" : ""}` : ""}.</Text>}
    {(result?.sql ?? panel.sql) && <Code block tabIndex={0} mt={8}>{result?.sql ?? panel.sql}</Code>}
  </div>;
}

export function PanelSpec({ panel }: { panel: Panel }) {
  const { grid, width, height, ...spec } = panel;
  return <Box data-panel-spec><CopyCode value={JSON.stringify(spec, null, 2)} label="Copy spec" codeLabel="Panel spec" /></Box>;
}
