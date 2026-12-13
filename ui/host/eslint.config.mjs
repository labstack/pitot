import { fileURLToPath } from "node:url";
import { defineConfig } from "eslint/config";
import parser from "@typescript-eslint/parser";

export const rawColor = /(?:^|[\s,(])#(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{4}|[a-f\d]{3})(?![\w-])|\brgba?\(/i;
export const rawFontLength = /(?:^|[^\w])(?:\d+\.?\d*|\.\d+)(?:px|r?em|ex|ch|lh|vw|vh|vmin|vmax|pt|pc|cm|mm|in|q)\b|\d+%/i;

const styleFields = /^(?:color|fill|stroke|background[\w-]*|font[\w-]*|line-?height|letter-?spacing|padding[\w-]*|margin[\w-]*|gap|row-?gap|column-?gap|border[\w-]*|outline[\w-]*)$/i;
const inlineStyle = "JSXAttribute[name.name=/^(style|styles)$/] Property";
const uppercase = "/^uppercase$/i";
const mono = "/(?:monospace|Geist Mono)/i";
const rawFontSize = `:matches(Literal[value=${rawFontLength}], Literal[raw=/^[0-9]/])`;
const fontSize = ":matches(Property[key.name='fontSize'], Property[key.value='fontSize'], Property[key.value='font-size'])";
const fontFamily = ":matches(Property[key.name='fontFamily'], Property[key.value='font-family'], Property[key.value='fontFamily'])";
const monoReference = ":matches(MemberExpression[property.name='mono'], MemberExpression[property.value='mono'])";
const textTransform = ":matches(Property[key.name='textTransform'], Property[key.value='text-transform'], Property[key.value='textTransform'])";

const rawColorRule = {
  selector: `Literal[value=${rawColor}], TemplateElement[value.raw=${rawColor}]`,
  message: "Use a theme or chart colour token.",
};

const styleRules = [
  {
    selector: `${inlineStyle}[key.name=${styleFields}], ${inlineStyle}[key.value=${styleFields}]`,
    message: "Use a theme style prop or a token-backed CSS rule for colour, type, spacing and borders.",
  },
  {
    selector: String.raw`JSXAttribute[name.name='fz'] Literal:not([value=/^(?:(?:xs|sm|md|lg|xl|inherit)$|var\()/]), JSXAttribute[name.name='fontSize'] ${rawFontSize}`,
    message: "Use a theme role for font size.",
  },
  {
    selector: `:matches(JSXAttribute[name.name='tt'], ${textTransform}) :matches(Literal[value=${uppercase}], TemplateElement[value.cooked=${uppercase}])`,
    message: "Keep UI text in sentence case.",
  },
  {
    selector: `:matches(JSXAttribute[name.name=/^(ff|fontFamily)$/], ${fontFamily}) :matches(Literal[value=${mono}], TemplateElement[value.cooked=${mono}], ${monoReference})`,
    message: "Use mono only for data via the shared code, timestamp and data-value styles.",
  },
];

const uiRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceFiles = ["host/src/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}", "apps/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}"];

export default defineConfig({
  // The owner's local theme study and the generated route graph.
  ignores: ["{host/,}src/{theme-preview.stories.tsx,routeTree.gen.ts}"],
}, {
  basePath: uiRoot,
  files: sourceFiles,
  languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  linterOptions: { reportUnusedDisableDirectives: "error" },
  rules: { "no-restricted-syntax": ["error", ...styleRules] },
}, {
  basePath: uiRoot,
  files: sourceFiles,
  ignores: ["**/*.test.*"], // Unit tests use independent inputs and expected values for colour math.
  rules: { "no-restricted-syntax": ["error", ...styleRules, rawColorRule, {
    selector: `${fontSize} > ${rawFontSize}`,
    message: "Use a theme role for font size.",
  }] },
});
