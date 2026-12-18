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
const operator = /([<>]=?|[!=]=)/.source;
const number = /(?<![\w.])-?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[uU]?(?![\w.])/.source;
const comparisons = new RegExp(`${rate}\\s*${operator}\\s*(${number})|(${number})\\s*${operator}\\s*${rate}`, "g");

/** A typing-time hint for simple error-rate comparisons, ignoring strings and // comments. */
export function percentMistake(expression: string) {
  const code = expression.replace(/\/\/[^\r\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, token => token.startsWith("//") ? " " : "\"\"");
  for (const [, leftRate, leftOp, rightNumber, leftNumber, rightOp, rightRate] of code.matchAll(comparisons)) {
    const variable = leftRate ?? rightRate;
    const threshold = rightNumber ?? leftNumber;
    const value = Number(threshold.replace(/[uU]$/, ""));
    if (value > 1) {
      const op = leftOp ?? rightOp;
      const alwaysTrue = op === "!=" || (leftRate ? op.startsWith("<") : op.startsWith(">"));
      return { variable, threshold: value, fraction: Number((value / 100).toPrecision(15)).toString(), alwaysTrue };
    }
  }
  return undefined;
}
