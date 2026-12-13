import { Box, Group } from "@mantine/core";
import { CopyIconButton } from "./copy-icon-button";
import type { ReactNode } from "react";

/** A shortened identifier always copies its complete machine value. */
export const shortTraceId = (id: string) => id.slice(0, 8);

export function TraceIdCopy({ value, children }: { value: string; children: ReactNode }) {
  return <Group className="trace-id-copy" gap={4} wrap="nowrap"><Box miw={0} flex={1}>{children}</Box>
    <CopyIconButton value={value} label="Copy trace ID" title={value} className="dashboard-table-row-action" size="xs" />
  </Group>;
}
