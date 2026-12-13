import { StatusBadge } from "@labstack/ui";
import { Group } from "@mantine/core";

export function DashboardChangeChips({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  return <Group gap="xs" data-edit-chips>
    {labels.map((label, index) => <span key={index} title={label}><StatusBadge tone="neutral">{label}</StatusBadge></span>)}
  </Group>;
}
