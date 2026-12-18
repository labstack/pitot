import { describe, expect, it } from "vitest";
import { formatValue, percentMistake } from "./values";

describe("alert values", () => {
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
    expect(percentMistake("error_rate > 5")).toEqual({ variable: "error_rate", threshold: 5, fraction: "0.05", alwaysTrue: false });
    expect(percentMistake("5 < error_rate")).toEqual({ variable: "error_rate", threshold: 5, fraction: "0.05", alwaysTrue: false });
    expect(percentMistake("10 < call_error_rate")).toEqual({ variable: "call_error_rate", threshold: 10, fraction: "0.1", alwaysTrue: false });
    expect(percentMistake("error_rate > 0.05 && throughput > 10")).toBeUndefined();
    expect(percentMistake("error_rate_delta > 50")).toBeUndefined();
    expect(percentMistake("// error_rate > 5\nerror_rate > 0.05")).toBeUndefined();
    expect(percentMistake("error_rate // threshold\n > 5")).toEqual({ variable: "error_rate", threshold: 5, fraction: "0.05", alwaysTrue: false });
    expect(percentMistake('service == "//" && error_rate < 5')?.alwaysTrue).toBe(true);
    expect(percentMistake("5 >= error_rate")?.alwaysTrue).toBe(true);
    expect(percentMistake("error_rate != 5")?.alwaysTrue).toBe(true);
    expect(percentMistake("error_rate > 1.5")?.fraction).toBe("0.015");
  });

  it("finds an invalid threshold after valid comparisons in either operand order", () => {
    const mistake = { variable: "error_rate", threshold: 5, fraction: "0.05", alwaysTrue: false };
    expect(percentMistake("call_error_rate > 0.1 && error_rate > 5")).toEqual(mistake);
    expect(percentMistake("0.1 < call_error_rate && 5 < error_rate")).toEqual(mistake);
    expect(percentMistake("call_error_rate > 0.1 && 5 < error_rate")).toEqual(mistake);
    expect(percentMistake("call_error_rate > 0.1 && 0.5 < error_rate")).toBeUndefined();
    expect(percentMistake("call_error_rate > 2e-2 && .5 < error_rate")).toBeUndefined();
    expect(percentMistake("call_error_rate > 2e-2 && 5e1 < error_rate")).toEqual({ variable: "error_rate", threshold: 50, fraction: "0.5", alwaysTrue: false });
  });
});
