export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const decimal = (value: number, digits: number) => String(Number(value.toFixed(digits)));

export const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

/** A rate as a percentage. A rate that is small but real is said to be small
 *  rather than rounded away: "0.00%" beside a red health badge reads as a
 *  contradiction, and the reader cannot tell it from a service with no errors
 *  at all. */
export function percent(value: number) {
  if (!Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.0001) return "<0.01%";
  return `${(value * 100).toFixed(value >= 0.1 ? 1 : 2)}%`;
}

/** A duration in the largest unit that still says something precise.
 *
 *  Ten minutes was printed as "600.00s": two decimals of false precision on a
 *  number nobody reads in seconds, and it sat in the same column as "25.0ms",
 *  so a glance could not compare them. Above a minute the value reads in
 *  minutes and hours, and the decimals shrink as the magnitude grows. */
export function duration(value: number): string {
  if (!Number.isFinite(value)) return "—";
  // A negative duration is bad data, not missing data, and saying so is more
  // use than an em dash that reads as "nothing recorded".
  if (value < 0) return `-${duration(-value)}`;
  if (value === 0) return "0 ms";
  // Small but real, for the same reason percent says "<0.01%": a four-microsecond
  // span is not a zero-length one, and the waterfall is full of them.
  if (value < 0.01) return "<0.01 ms";
  if (value < 1) return `${decimal(value, 2)} ms`;
  // Each unit decides its precision on the value it will actually print, so a
  // number never rounds up into the next unit's territory — 999.5ms was
  // rendered "1000ms", four digits of milliseconds in a column of seconds.
  if (Math.round(value * 10) / 10 < 100) return `${decimal(value, 1)} ms`;
  if (Math.round(value) < 1000) return `${Math.round(value)} ms`;

  const totalSeconds = Math.round(value / 100) / 10;
  if (totalSeconds < 10) return `${decimal(value / 1000, 2)} s`;
  if (totalSeconds < 60) return `${decimal(totalSeconds, 1)} s`;

  const whole = Math.round(value / 1000);
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes} m` : `${minutes} m ${seconds} s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} h` : `${hours} h ${restMinutes} m`;
}

export type DateValue = string | number | Date;
type TimestampPrecision = "minute" | "second";

const day: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const clock: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
const dayFormat = new Intl.DateTimeFormat(undefined, day);
const dayWithYear = new Intl.DateTimeFormat(undefined, { ...day, year: "numeric" });
const clockFormat = new Intl.DateTimeFormat(undefined, clock);
const clockWithSeconds = new Intl.DateTimeFormat(undefined, { ...clock, second: "2-digit" });
const chartClock: Intl.DateTimeFormatOptions = { ...clock, second: "2-digit", timeZoneName: "shortOffset" };
const chartClockWithSeconds = new Intl.DateTimeFormat(undefined, chartClock);
const chartClockWithMilliseconds = new Intl.DateTimeFormat(undefined, { ...chartClock, fractionalSecondDigits: 3 });
const utcDateTime = new Intl.DateTimeFormat(undefined, {
  ...day, ...clock, year: "numeric", second: "2-digit", fractionalSecondDigits: 3,
  timeZone: "UTC", timeZoneName: "short",
});
export const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function localDate(date: Date): string {
  return (date.getFullYear() === new Date().getFullYear() ? dayFormat : dayWithYear).format(date);
}

/** Compact timestamps in the viewer's locale and local time zone. */
export function formatTimestamp(value: DateValue, precision: TimestampPrecision = "second"): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const time = precision === "second" ? clockWithSeconds : clockFormat;
  return `${localDate(date)} ${time.format(date)}`;
}

export function formatTimestampRange(from: DateValue, to: DateValue, precision: TimestampPrecision = "minute"): string {
  const start = new Date(from), end = new Date(to);
  if (Number.isFinite(start.getTime()) && Number.isFinite(end.getTime()) && start.toDateString() === end.toDateString()) {
    const showSeconds = precision === "second" || clockFormat.format(start) === clockFormat.format(end);
    const formatter = showSeconds ? clockWithSeconds : clockFormat;
    const today = new Date();
    const time = `${formatter.format(start)}–${formatter.format(end)}`;
    if (start.toDateString() === today.toDateString()) return time;
    return `${localDate(start)} ${time}`;
  }
  return `${formatTimestamp(start)} – ${formatTimestamp(end)}`;
}

/** Chart announcements name the local offset to distinguish repeated clock times. */
export function formatChartTimestamp(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const time = date.getMilliseconds() ? chartClockWithMilliseconds : chartClockWithSeconds;
  return `${localDate(date)} ${time.format(date)}`;
}

export function exactTimestamp(value: DateValue): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  // Keep the sub-millisecond precision supplied by the API.
  const fraction = typeof value === "string" ? /:\d{2}\.\d{3}(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value)?.[1] : undefined;
  if (!fraction) return utcDateTime.format(date);
  return utcDateTime.formatToParts(date).map(part =>
    part.type === "fractionalSecond" ? part.value + fraction : part.value,
  ).join("");
}

/** ECharts otherwise abbreviates midnight to a bare day number. */
export function formatTimeAxis(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0
    ? dayFormat.format(date) : clockFormat.format(date);
}
