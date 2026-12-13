import type { Column, Panel } from "./types";

const abbreviations = new Set(["id", "http", "https", "rpc", "grpc", "cpu", "sql", "url", "uri", "ip", "io", "db", "gc", "tls", "api", "sdk", "os", "dns", "tcp", "udp", "ram", "pid", "uuid", "gpu", "otlp"]);
const units: Record<string, string> = { ms: "ms", ns: "ns", s: "s", us: "µs", bytes: "bytes", percent: "%", ratio: "ratio", per_second: "/s", per_minute: "/min" };

const productNames: Record<string, string> = { body_template: "message template", calls: "requests", spans: "requests", parquet_index: "traces" };

/** Display only: frame column names, row keys and selections stay unchanged. */
/** Pass `withUnit: false` when the axis ticks already print the unit. */
function segments(name: string): string[] {
  const qualified = /^(attributes|resource)\[['"](.*?)['"]\]$/.exec(name);
  return qualified ? [qualified[1], ...qualified[2].split(".")] : name.split(".");
}

export function displayLabel(column: Column | string, panel?: Panel, { withUnit = true, peers = [] }: { withUnit?: boolean; peers?: readonly Column[] } = {}): string {
  const name = typeof column === "string" ? column : column.name;
  const explicitUnit = panel?.options?.columns?.find(c => c.field === name)?.unit
    ?? (typeof column === "string" ? undefined : column.unit)
    ?? (typeof column !== "string" && column.role === "measure" ? panel?.unit : undefined);
  let label = productNames[name] ?? name;
  if (/\b(?:duckdb|parquet|sqlite|variant|timestamptz_ns|timestamp_ns)\b|\btelemetry\./i.test(label)) label = "value";
  // Unaliased structured measures and common column suffixes share the same
  // wording; no SQL expressions are needed to understand a chart's labels.
  label = label.replace(/^(\w+)\(([^()]*)\)$/, (_match, fn: string, field: string) => [fn, field].filter(Boolean).join("_"));
  const parts = typeof column === "string" || column.role === "dimension" || /^(?:attributes|resource)\[/.test(label) ? segments(label) : [label];
  const others = peers.filter(peer => peer.name !== name).map(peer => segments(peer.name));
  let depth = 1;
  while (depth < parts.length && others.some(other => other.slice(-depth).join(".") === parts.slice(-depth).join("."))) depth++;
  label = parts.slice(-depth).join("_");
  const suffix = label.match(/_(ms|ns|us|s|bytes|percent)$/i);
  if (suffix) label = label.slice(0, -suffix[0].length);
  const unit = explicitUnit ?? suffix?.[1]?.toLowerCase();
  label = label.split("_").map((word, i) => (/^p\d+$/i.test(word) || abbreviations.has(word.toLowerCase()))
    ? (/^p\d+$/i.test(word) ? word.toLowerCase() : word.toUpperCase()) : i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word).join(" ");
  return label + (withUnit && unit && unit !== "none" && unit !== "count" ? ` (${units[unit] ?? unit})` : "");
}
