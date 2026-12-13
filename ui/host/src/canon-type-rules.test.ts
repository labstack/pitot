import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const dataComponents = new Set([
  "src/alerts/page.tsx",
  "src/chat.tsx",
  "src/connect-telemetry.tsx",
  "src/dashboards/inspect.tsx",
  "src/dashboards/trace/detail.tsx",
  "src/dashboards/trace/span-details.tsx",
  "src/dashboards/trace/time-ruler.tsx",
  "src/dashboards/trace/waterfall.tsx",
  "src/dashboards/viz/cell-text.tsx",
  "src/dashboards/viz/row-panel.tsx",
  "src/dashboards/viz/table.tsx",
  "src/explore/log-details.tsx",
  "src/sql-editor/theme.ts",
  "src/timestamp.tsx",
  "../panels/compile.ts",
  "../theme.ts",
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(path) && !/\.(test|stories|gen)\./.test(path) ? [path] : [];
  });
}

it("reserves mono for data, uses sentence case labels, and keeps bold glyphs small", () => {
  const failures: string[] = [];
  const files = [...sourceFiles("src"), ...sourceFiles("../panels"), "../theme.ts"];
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    const report = (index: number, message: string) => {
      failures.push(`${path}:${source.slice(0, index).split("\n").length} ${message}`);
    };

    for (const match of source.matchAll(/\bfonts\.(?:mono|display)\b|\bff\s*=\s*(?:["']monospace["']|\{[^\n]*?["']monospace["'])/g)) {
      const tag = source.slice(source.lastIndexOf("<", match.index), match.index);
      if (match[0] === "fonts.display" || !dataComponents.has(path) || /^<(?:SortHeader|Table\.Th)\b/.test(tag)) {
        report(match.index, "Monospace is reserved for data");
      }
    }
    for (const match of source.matchAll(/\btt\s*=\s*(?:\{\s*)?["']uppercase["']/g)) {
      report(match.index, "Use sentence case for labels");
    }
    for (const match of source.matchAll(/<[A-Z]\w*\b[^<>]*?\bweight\s*=\s*(?:\{\s*)?["']bold["'][^<>]*?>/gs)) {
      const size = match[0].match(/\bsize\s*=\s*(?:\{\s*|["'])(\d+(?:\.\d+)?)/)?.[1];
      const largeRole = /\bsize\s*=\s*\{\s*iconSize\.(navigation|action)\s*\}/.test(match[0]);
      if (largeRole || (size && Number(size) > 16)) report(match.index, "Use regular weight for icons above 16px");
    }
  }
  expect(failures).toEqual([]);
});
