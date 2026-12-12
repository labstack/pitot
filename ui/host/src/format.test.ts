import { describe, expect, it, vi } from "vitest";
import { duration, exactTimestamp, formatChartTimestamp, formatTimestamp, formatTimestampRange, percent } from "../../format";

describe("duration", () => {
  it("keeps sub-millisecond values legible", () => {
    expect(duration(0)).toBe("0 ms");
    expect(duration(0.42)).toBe("0.42 ms");
  });

  it("drops decimals as the millisecond value grows", () => {
    expect(duration(48.16)).toBe("48.2 ms");
    expect(duration(240)).toBe("240 ms");
  });

  it("reads seconds without false precision", () => {
    expect(duration(7650)).toBe("7.65 s");
    expect(duration(13691)).toBe("13.7 s");
  });

  // "600.00s" was two decimals of false precision on ten minutes, sitting in
  // the same column as "25.0ms".
  it("reads minutes and hours above a minute", () => {
    expect(duration(600_000)).toBe("10 m");
    expect(duration(240_020)).toBe("4 m");
    expect(duration(263_000)).toBe("4 m 23 s");
    expect(duration(3_600_000)).toBe("1 h");
    expect(duration(5_400_000)).toBe("1 h 30 m");
  });

  it("never rounds seconds up into a full minute", () => {
    expect(duration(119_600)).toBe("2 m");
  });

  it("says nothing rather than something wrong", () => {
    expect(duration(Number.NaN)).toBe("—");
  });
});

describe("percent", () => {
  it("keeps two decimals for small rates and one for large", () => {
    expect(percent(0.0216)).toBe("2.16%");
    expect(percent(0.141)).toBe("14.1%");
  });

  // A rate that rounds to zero beside a red badge reads as a contradiction.
  it("says a small rate is small rather than zero", () => {
    expect(percent(0.00002)).toBe("<0.01%");
    expect(percent(0)).toBe("0.00%");
  });
});

describe("duration seams", () => {
  // 999.5ms used to print "1000ms": four digits of milliseconds sitting in a
  // column of seconds.
  it("never rounds up into the unit it just left", () => {
    expect(duration(999.5)).toBe("1 s");
    expect(duration(999.9)).toBe("1 s");
    expect(duration(99.96)).toBe("100 ms");
    expect(duration(59_950)).toBe("1 m");
    expect(duration(3_599_600)).toBe("1 h");
  });

  // A microsecond span is not a zero-length one, for the same reason a rate of
  // 0.002% is not no errors.
  it("says a tiny duration is tiny rather than zero", () => {
    expect(duration(0.004)).toBe("<0.01 ms");
    expect(duration(0)).toBe("0 ms");
  });

  it("shows a negative duration rather than hiding it as missing", () => {
    expect(duration(-5)).toBe("-5 ms");
  });
});

describe("time zone", () => {
  it("keeps the rail clock compact and gives chart announcements precise local times", () => {
    const stamp = new Date(2026, 2, 5, 12, 34, 5);
    const clock: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    const visible = new Intl.DateTimeFormat(undefined, clock).format(stamp);
    expect(formatTimestamp(stamp, "minute").endsWith(visible)).toBe(true);
    const spokenClock = new Intl.DateTimeFormat(undefined, { ...clock, second: "2-digit", timeZoneName: "shortOffset" });
    expect(formatChartTimestamp(stamp.getTime())).toContain(spokenClock.format(stamp));
    expect(formatChartTimestamp(stamp.getTime() + 200)).not.toBe(formatChartTimestamp(stamp.getTime() + 300));
  });

  it("applies a story's UTC override even after local formatters are used", () => {
    const stamp = new Date("2026-03-05T12:34:56Z");
    const DateTimeFormat = Intl.DateTimeFormat;
    const local = formatTimestamp(stamp);
    const withTimeZone = (timeZone: string) => new Proxy(DateTimeFormat, {
      construct: (target, [locales, options]) => new target(locales, { timeZone, ...options }),
    });
    const clock: Intl.DateTimeFormatOptions = {
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    };
    try {
      Intl.DateTimeFormat = withTimeZone("America/Los_Angeles");
      expect(formatTimestamp(stamp)).toContain(new Intl.DateTimeFormat(undefined, clock).format(stamp));
      Intl.DateTimeFormat = withTimeZone("UTC");
      expect(formatTimestamp(stamp)).toContain(new Intl.DateTimeFormat(undefined, clock).format(stamp));
    } finally {
      Intl.DateTimeFormat = DateTimeFormat;
    }
    expect(formatTimestamp(stamp)).toBe(local);
  });

  it.each([["en-US", "123006"], ["ar-EG", "١٢٣٠٠٦"]])("preserves all fractional digits in %s", (language, fraction) => {
    const DateTimeFormat = Intl.DateTimeFormat;
    const locale = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (_locales, options) {
      return new DateTimeFormat(language, options);
    });
    try {
      expect(exactTimestamp("2026-09-07T14:00:00.123006Z")).toContain(fraction);
    } finally {
      locale.mockRestore();
    }
  });

  it("describes the exact instant in UTC and preserves sub-millisecond precision", () => {
    const exact = exactTimestamp("2026-09-07T07:00:00.123456-07:00");
    const utcClock = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      timeZone: "UTC", fractionalSecondDigits: 3,
    });
    expect(exact).toContain("2026");
    expect(exact).toContain(utcClock.format(Date.UTC(2026, 8, 7, 14, 0, 0, 123)) + "456");
    expect(exact).toMatch(/(?:GMT|UTC)/);
    expect(exactTimestamp("2026-09-07T14:00:00.123456Z")).toBe(exact);
    expect(exactTimestamp("not a time")).toBe("—");
    expect(exactTimestamp(Date.parse("2026-09-07T14:00:00Z"))).toBe(exactTimestamp(new Date("2026-09-07T14:00:00Z")));
  });

  it("keeps Japanese month and day markers in local timestamps", () => {
    const DateTimeFormat = Intl.DateTimeFormat;
    const locale = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (_locales, options) {
      return new DateTimeFormat("ja-JP", options);
    });
    try {
      expect(formatTimestamp(new Date(new Date().getFullYear(), 2, 5, 12, 34, 56))).toBe("3月5日 12:34:56");
    } finally {
      locale.mockRestore();
    }
  });

  it("keeps seconds in a bucket crossing a minute boundary", () => {
    const from = new Date(2026, 2, 5, 12, 34, 50);
    const to = new Date(2026, 2, 5, 12, 35);
    const clock = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    expect(formatTimestampRange(from, to, "second")).toContain(`${clock.format(from)}–${clock.format(to)}`);
    expect(formatTimestampRange(from, to)).not.toContain(clock.format(from));
  });
});
