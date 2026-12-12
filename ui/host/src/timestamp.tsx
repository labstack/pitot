import { Text, Tooltip, type TextProps } from "@mantine/core";
import type { ReactElement } from "react";
import { exactTimestamp, formatTimestamp, formatTimestampRange, type DateValue } from "../../format";

const focusEvents = { hover: false, focus: true, touch: false };
export type TimestampDescription = { title: string; "aria-description": string };
type TimestampProps = Pick<TextProps, "c" | "fz" | "inherit" | "size" | "style" | "truncate"> & {
  value?: DateValue | null;
  end?: DateValue;
  cell?: boolean;
  empty?: string;
  label?: string;
  precision?: "minute" | "second";
  renderTarget?: (text: string, description?: TimestampDescription) => ReactElement;
};

export function Timestamp({ value, end, cell, empty = "—", label, precision, renderTarget, ...textProps }: TimestampProps) {
  const at = value == null ? undefined : new Date(value);
  const until = end === undefined ? undefined : new Date(end);
  if (value == null || !at || !Number.isFinite(at.getTime()) || (until && !Number.isFinite(until.getTime()))) {
    return renderTarget ? renderTarget(empty) : <Text component="span" {...textProps}>{empty}</Text>;
  }

  const text = label ?? (until ? formatTimestampRange(at, until, precision) : formatTimestamp(at, precision));
  const exact = end === undefined ? exactTimestamp(value) : `${exactTimestamp(value)} – ${exactTimestamp(end)}`;
  const description = { title: exact, "aria-description": exact };
  return <Tooltip label={exact} events={focusEvents}>
    {renderTarget ? renderTarget(text, description) : until
      ? <Text component="span" {...textProps} {...description} tabIndex={0}>{text}</Text>
      : <Text component="time" {...textProps} {...description} dateTime={at.toISOString()} tabIndex={0} ff={cell ? "monospace" : undefined}>{text}</Text>}
  </Tooltip>;
}
