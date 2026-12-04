import { expect, test } from "vitest";

/* Text sizes come from the theme's named scale and icon sizes from the role
 * sizes, so a screen cannot drift to its own values. The brand mark scales
 * with its `size` prop and is the one exemption. */
const sources = import.meta.glob<string>(["./**/*.tsx", "!./**/*.test.tsx", "!./brand.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const iconSizes = new Set([10, 12, 16, 18, 20]);

test("screens use the named type scale and role icon sizes", () => {
  const problems: string[] = [];
  for (const [file, source] of Object.entries(sources)) {
    const icons = [...source.matchAll(/import \{([^}]+)\} from "@phosphor-icons\/react"/g)]
      .flatMap((match) => match[1].split(","))
      .map((name) => name.trim().split(/\s+as\s+/).pop())
      .filter(Boolean);
    source.split("\n").forEach((line, index) => {
      const at = `${file}:${index + 1}`;
      if (/\bfz=\{\d|\bfontSize: ?"?\d/.test(line)) problems.push(`${at} sets a pixel font size; use a named size such as fz="xs"`);
      for (const match of line.matchAll(/<([A-Z][A-Za-z]*)\b[^<>]*?\bsize=\{(\d+)\}/g))
        if (icons.includes(match[1]) && !iconSizes.has(Number(match[2])))
          problems.push(`${at} sizes ${match[1]} at ${match[2]}px; use 16 inline, 18 navigation, or 20 standalone`);
    });
  }
  expect(problems).toEqual([]);
});
