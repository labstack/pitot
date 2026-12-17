import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(path) && !/\.(test|stories|gen)\./.test(path) ? [path] : [];
  });
}

it("keeps shared panel type rules and bold glyph sizes", () => {
  const failures: string[] = [];
  const files = [...sourceFiles("src"), ...sourceFiles("../panels"), "../theme.ts"];
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    const report = (index: number, message: string) => {
      failures.push(`${path}:${source.slice(0, index).split("\n").length} ${message}`);
    };

    // Host styles are checked by ESLint. Shared chart modules still use
    // this check so their scope stays independent of the host lint roots.
    if (!path.startsWith("src/")) {
      const monoAllowed = path === "../panels/compile.ts" || path === "../theme.ts";
      for (const match of source.matchAll(/\bfonts\.(?:mono|display)\b|\bff\s*=\s*(?:["']monospace["']|\{[^\n]*?["']monospace["'])/g)) {
        if (match[0] === "fonts.display" || !monoAllowed) report(match.index, "Monospace is reserved for data");
      }
      for (const match of source.matchAll(/\btt\s*=\s*(?:\{\s*)?["']uppercase["']/g)) {
        report(match.index, "Use sentence case for labels");
      }
    }
    for (const match of source.matchAll(/<[A-Z]\w*\b[^<>]*?\bweight\s*=\s*(?:\{\s*)?["']bold["'][^<>]*?>/gs)) {
      const size = match[0].match(/\bsize\s*=\s*(?:\{\s*|["'])(\d+(?:\.\d+)?)/)?.[1];
      const largeRole = /\bsize\s*=\s*\{\s*iconSize\.(navigation|action)\s*\}/.test(match[0]);
      if (largeRole || (size && Number(size) > 16)) report(match.index, "Use regular weight for icons above 16px");
    }
  }
  expect(failures).toEqual([]);
});
