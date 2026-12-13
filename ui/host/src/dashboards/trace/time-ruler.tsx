import { Box, Text } from "@mantine/core";
import { useLayoutEffect, useRef, useState } from "react";
import { duration } from "../../../../format";

/** Five ticks where their labels fit, fewer on a narrow axis. Centred labels
 *  reach half a label past their tick and the end labels a whole one inward,
 *  so neighbouring ticks need a label and a half plus a gap between them. */
function tickPositions(width: number, total: number): number[] {
  if (!width) return [0, 25, 50, 75, 100];
  const label = Math.max(...[25, 50, 75, 100].map(position => Array.from(duration(total * position / 100)).length)) * 7.2;
  return [4, 2].map(parts => Array.from({ length: parts + 1 }, (_, i) => i * 100 / parts)).find(ticks => width / (ticks.length - 1) >= label * 1.5 + 12) ?? [0, 100];
}

export function TimeRuler({ total, grid }: { total: number; grid?: string }) {
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!axis.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setWidth(Math.round(entry.contentRect.width)); });
    observer.observe(axis.current);
    return () => observer.disconnect();
  }, []);
  const ticks = tickPositions(width, total);
  return grid ? <Box ref={axis} pos="absolute" inset={0} aria-hidden="true">
    {ticks.map(position => <Box key={position} pos="absolute" left={`${position}%`} top={0} bottom={0} style={{ borderLeft: `1px solid ${grid}` }} />)}
  </Box> : <Box ref={axis} pos="relative" h={22}>{ticks.map((position) => <Text key={position} pos="absolute" left={`${position}%`} c="dimmed" size="xs" ff="monospace" style={{ whiteSpace: "nowrap", transform: position === 100 ? "translateX(-100%)" : position ? "translateX(-50%)" : undefined }}>{duration(total * position / 100)}</Text>)}</Box>;
}
