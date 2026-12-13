import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

import { rawColor, rawFontLength } from "./eslint.config.mjs";

export function checkCss(source, file) {
  const problems = [];
  postcss.parse(source, { from: file }).walkDecls(declaration => {
    const property = declaration.prop.toLowerCase();
    const value = declaration.value;
    const report = message => problems.push(`${file}:${declaration.source.start.line} ${message}`);
    if (rawColor.test(value)) report("Use a theme or chart colour token.");
    const statUnit = declaration.parent.selector === ".stat-unit" && value === "0.6em";
    if ((property === "font-size" || property === "font") && rawFontLength.test(value) && !statUnit) {
      report("Use a theme role for font size.");
    }
    if (property === "text-transform" && /\buppercase\b/i.test(value)) report("Keep UI text in sentence case.");
    if (/^font(?:-family)?$/.test(property) && /monospace|Geist Mono/i.test(value)) {
      const dataSelectors = new Set(["code", ".code-entry-input", ".chat-code pre", ".panel-markdown td[data-numeric]", ".chat-table td[data-numeric]", "[data-mono]"]);
      if (!declaration.parent.selectors?.every(selector => dataSelectors.has(selector))) {
        report("Use mono only for data via the shared code, timestamp and data-value styles.");
      }
    }
  });
  return problems;
}

if (import.meta.main) {
  const { ESLint } = await import("eslint");
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const roots = ["host/src", "apps"].filter(root => existsSync(resolve(cwd, root)));
  const eslint = new ESLint({ cwd, overrideConfigFile: resolve(cwd, "host/eslint.config.mjs") });
  const results = await eslint.lintFiles(roots.map(root => `${root}/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}`));
  const formatter = await eslint.loadFormatter("stylish");
  const jsOutput = formatter.format(results);
  if (jsOutput) console.error(jsOutput.trim());
  const css = new Bun.Glob("**/*.css");
  const cssProblems = roots.flatMap(root => [...css.scanSync({ cwd: resolve(cwd, root), absolute: true })]
    .flatMap(file => checkCss(readFileSync(file, "utf8"), relative(cwd, file))));
  if (cssProblems.length) console.error(cssProblems.join("\n"));
  if (cssProblems.length || results.some(result => result.errorCount)) process.exitCode = 1;
}
