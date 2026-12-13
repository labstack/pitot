import { ActionIcon, Tooltip, VisuallyHidden } from "@mantine/core";
import { Check, Copy, WarningCircle } from "@phosphor-icons/react";
import { iconSize } from "./icons";
import { useCopy } from "./copy";

export function CopyIconButton({ value, label, title, className, size = "sm" }: {
  value: string; label: string; title?: string; className?: string; size?: "xs" | "sm";
}) {
  const { state, copy } = useCopy();
  const feedback = state === "failed" ? "Could not copy" : state === "copied" ? "Copied" : "";
  const Icon = state === "copied" ? Check : state === "failed" ? WarningCircle : Copy;
  return <>
    <Tooltip label={feedback || label}>
      <ActionIcon className={className} type="button" variant="subtle" color="gray" size={size} aria-label={label} title={title}
        data-state={state === "idle" ? undefined : state}
        onClick={event => { event.stopPropagation(); void copy(value); }}>
        <Icon size={size === "xs" ? iconSize.inline : iconSize.action} aria-hidden="true" />
      </ActionIcon>
    </Tooltip>
    <VisuallyHidden aria-live="polite">{feedback}</VisuallyHidden>
  </>;
}
