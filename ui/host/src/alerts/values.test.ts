import { describe, expect, it } from "vitest";
import { formatValue, percentMistake, variables } from "./values";

describe("alert values", () => {
  it("reads variables in order, outside string literals", () => {
    expect(variables("service == \"p95\" && log_count > 1000 && throughput_delta < -50")).toEqual(["log_count", "throughput_delta"]);
    expect(variables("error_rate > 0.1 && error_rate < 0.5")).toEqual(["error_rate"]);
    expect(variables("call_error_rate > 0.1")).toEqual(["call_error_rate"]);
  });

  it("formats by variable, keeping zero", () => {
    expect(formatValue("error_rate", 0.0925)).toBe("9.25%");
    expect(formatValue("call_error_rate", 0.4)).toBe("40%");
    expect(formatValue("p95", 412.345)).toBe("412.35 ms");
    expect(formatValue("log_count", 35712)).toBe("35,712");
    expect(formatValue("throughput_delta", -60)).toBe("-60%");
    expect(formatValue("p95_delta", 12.5)).toBe("+12.5%");
    expect(formatValue("throughput", 0)).toBe("0");
  });

  it("warns when error_rate is compared with a percent", () => {
    expect(percentMistake("error_rate > 5")).toEqual({ variable: "error_rate", threshold: 5, fraction: "0.05" });
    expect(percentMistake("5 < error_rate")).toEqual({ variable: "error_rate", threshold: 5, fraction: "0.05" });
    expect(percentMistake("10 < call_error_rate")).toEqual({ variable: "call_error_rate", threshold: 10, fraction: "0.1" });
    expect(percentMistake("error_rate > 0.05 && throughput > 10")).toBeUndefined();
    expect(percentMistake("error_rate_delta > 50")).toBeUndefined();
  });

  it("finds an invalid threshold after valid comparisons in either operand order", () => {
    const mistake = { variable: "error_rate", threshold: 5, fraction: "0.05" };
    expect(percentMistake("call_error_rate > 0.1 && error_rate > 5")).toEqual(mistake);
    expect(percentMistake("0.1 < call_error_rate && 5 < error_rate")).toEqual(mistake);
    expect(percentMistake("call_error_rate > 0.1 && 5 < error_rate")).toEqual(mistake);
    expect(percentMistake("call_error_rate > 0.1 && 0.5 < error_rate")).toBeUndefined();
    expect(percentMistake("call_error_rate > 2e-2 && .5 < error_rate")).toBeUndefined();
    expect(percentMistake("call_error_rate > 2e-2 && 5e1 < error_rate")).toEqual({ variable: "error_rate", threshold: 50, fraction: "0.5" });
  });
});
