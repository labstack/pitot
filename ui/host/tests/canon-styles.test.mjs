// @vitest-environment node
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { expect, it } from "vitest";
import { checkCss } from "../check-canon-styles.mjs";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const eslint = new ESLint({ cwd, overrideConfigFile: fileURLToPath(new URL("../eslint.config.mjs", import.meta.url)) });

it.each([
  ['<Text style={{ color: "var(--mantine-color-text)" }}>Status</Text>', "theme style prop"],
  ['<Text style={{ padding: 8, fontWeight: 600, borderRadius: 4 }} />', "theme style prop"],
  ['<Text styles={{ root: { color: "red" } }} />', "theme style prop"],
  ['const style = { fontSize: 14 }', "theme role for font size"],
  ["<Text fz={14}>Status</Text>", "theme role for font size"],
  ['<Text fz="14px">Status</Text>', "theme role for font size"],
  ['<Text tt="uppercase">Status</Text>', "sentence case"],
  ['<Text style={{ textTransform: "uppercase" }}>Status</Text>', "sentence case"],
  ['<Button ff="monospace">Save</Button>', "mono only for data"],
  ['<Text ff="var(--mantine-font-family-monospace)">Alex</Text>', "mono only for data"],
  ['<Box c="#ab129a" />', "colour token"],
  ['<svg fill="rgb(10 20 30)" />', "colour token"],
  ['<Box bg={`rgba(${values}, 0.5)`} />', "colour token"],
])("rejects %s", async (source, message) => {
  const [result] = await eslint.lintText(source, { filePath: "host/src/planted.stories.tsx" });
  expect(result.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: 2, message: expect.stringContaining(message) }),
  ]));
});

it("accepts theme roles, data styles and computed layout geometry", async () => {
  const [result] = await eslint.lintText(
    '<Text fz="sm" c="dimmed" data-mono style={{ top: index * height }}>{id}</Text>',
    { filePath: "apps/example/src/planted.tsx" },
  );
  expect(result.messages).toEqual([]);
});

it.each([
  ["label { font-size: 14px }", "theme role for font size"],
  ["label { font-size: 0.875rem }", "theme role for font size"],
  ["label { text-transform: uppercase }", "sentence case"],
  ["label { font-family: var(--mantine-font-family-monospace) }", "mono only for data"],
  ["label { color: #fff }", "colour token"],
])("rejects CSS declaration %s", (source, message) => {
  expect(checkCss(source, "planted.css")).toEqual([expect.stringContaining(message)]);
});
