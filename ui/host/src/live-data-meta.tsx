import { Text } from "@mantine/core";
import { useEffect, useState } from "react";
import type { DashboardTime } from "../../panels/types";
import { Timestamp } from "./timestamp";

export function LiveDataMeta({ time, updatedAt, freshnessOnly = false }: { time?: DashboardTime; updatedAt?: number | null; freshnessOnly?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const window = time?.from && time.to ? <Timestamp inherit value={time.from} end={time.to} /> : time ? `Last ${time.range ?? "1h"}` : "Refresh every 30s";
  return <Text size="xs" c="dimmed">{!freshnessOnly && <>{window} · </>}{updatedAt ? `Updated ${Math.max(0, Math.floor((now - updatedAt) / 1000))}s ago` : "Waiting for data"}</Text>;
}
