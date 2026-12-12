/** Rollup variables a rule can read, as internal/alert/types.go Env names them. */
const names = /\b(call_error_rate|(?:error_rate|p50|p95|throughput|log_count|z_score|health_score)(?:_delta)?)\b/g;

/** The variables an expression reads, in order, outside string literals. */
export function variables(expression: string): string[] {
  const code = expression.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "\"\"");
  return [...new Set(Array.from(code.matchAll(names), m => m[0]))];
}

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const count = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** A variable's value in its unit: error rate as a percent, latency in ms, deltas as signed percent changes. */
export function formatValue(variable: string | undefined, value: number): string {
  if (variable === "error_rate" || variable === "call_error_rate") return percent.format(value);
  if (variable === "p50" || variable === "p95") return `${decimal.format(value)} ms`;
  if (variable === "throughput" || variable === "log_count") return count.format(value);
  if (variable?.endsWith("_delta")) return `${value > 0 ? "+" : ""}${decimal.format(value)}%`;
  return decimal.format(value);
}

const rate = /\b(call_error_rate|error_rate)\b/.source;
const operator = /(?:[<>]=?|[!=]=)/.source;
const number = /(?<![\w.])-?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[uU]?(?![\w.])/.source;
const comparisons = new RegExp(`${rate}\\s*${operator}\\s*(${number})|(${number})\\s*${operator}\\s*${rate}`, "g");

/** Warns when any error-rate threshold is above 1. */
export function percentMistake(expression: string): string | undefined {
  const code = expression.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "\"\"");
  for (const [, leftRate, rightNumber, leftNumber, rightRate] of code.matchAll(comparisons)) {
    const variable = leftRate ?? rightRate;
    const threshold = rightNumber ?? leftNumber;
    const value = Number(threshold.replace(/[uU]$/, ""));
    if (value > 1) return `${variable} runs from 0 to 1, so ${value} can never be reached. For ${value}%, write ${decimal.format(value / 100)}.`;
  }
  return undefined;
}
