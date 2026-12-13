import { Badge, Group } from "@mantine/core";

export function DashboardChangeChips({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  return <Group gap="xs" data-edit-chips>
    {labels.map((label, index) => <Badge key={index} variant="light" color="gray" fw={400} tt="none" title={label}>{label}</Badge>)}
  </Group>;
}
