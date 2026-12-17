import { fileURLToPath } from "node:url";
import { defineConfig } from "eslint/config";
import parser from "@typescript-eslint/parser";
import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";

const hexColor = /#(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{4}|[a-f\d]{3})/;
export const rawColor = new RegExp(String.raw`(?:^|[\s,(])${hexColor.source}(?![\w-])|\brgba?\(`, "i");
const completeColor = new RegExp(String.raw`^\s*(?:${hexColor.source}|rgba?\(.+\))\s*$`, "i");
export const rawFontLength = /(?:^|[^\w])(?:\d+\.?\d*|\.\d+)(?:px|r?em|ex|ch|lh|vw|vh|vmin|vmax|pt|pc|cm|mm|in|q)\b|\d+%/i;

const styleFields = /^(?:color|fill|stroke|background[\w-]*|font(?:-?(?:size|family|weight))?|line-?height|letter-?spacing|padding[\w-]*|margin[\w-]*|gap|row-?gap|column-?gap|border(?:-?(?:top|right|bottom|left|block|inline|start|end|width|style|color|radius))*)$/i;
const inlineStyle = "JSXAttribute[name.name=/^(style|styles)$/] Property";
const uppercase = "/^uppercase$/i";
const mono = "/(?:monospace|Geist Mono)/i";
const rawFontSize = `:matches(Literal[value=${rawFontLength}], Literal[raw=/^[0-9]/])`;
const fontSize = ":matches(Property[key.name='fontSize'], Property[key.value='fontSize'], Property[key.value='font-size'])";
const fontFamily = ":matches(Property[key.name='fontFamily'], Property[key.value='font-family'], Property[key.value='fontFamily'])";
const monoReference = ":matches(MemberExpression[property.name='mono'], MemberExpression[property.value='mono'])";
const monoToken = `${monoReference}[object.name='fonts']`;
const monoOverride = `:matches(JSXAttribute[name.name=/^(ff|fontFamily)$/], ${fontFamily}) :matches(Literal[value=${mono}], TemplateElement[value.cooked=${mono}], ${monoReference})`;
const monoRule = { selector: monoOverride, message: "Use mono only for data via the shared code, timestamp and data-value styles." };
const markedMono = "JSXAttribute[name.name='data-mono']";
const monoPlacement = {
  selector: `:matches(JSXOpeningElement:not([name.name=/^(Text|Anchor)$/]) > ${markedMono}, JSXOpeningElement:has(JSXAttribute[name.name='component'] Literal[value='label']) > ${markedMono})`,
  message: "Reserve the data-mono marker for data values in Text and Anchor.",
};
const dataValueFiles = [
  "alerts/page.tsx",
  "connect-telemetry.tsx",
  "dashboards/trace/detail.tsx",
  "dashboards/trace/span-details.tsx",
  "dashboards/trace/time-ruler.tsx",
  "dashboards/trace/waterfall.tsx",
  "dashboards/viz/row-panel.tsx",
  "dashboards/viz/table.tsx",
  "explore/log-details.tsx",
  "timestamp.tsx",
].map(file => `host/src/${file}`);
const textTransform = ":matches(Property[key.name='textTransform'], Property[key.value='text-transform'], Property[key.value='textTransform'])";

const colorFields = /^(?:c|bg|bd|color|fill|stroke|stop-?color|background[\w-]*|border[\w-]*|outline[\w-]*|box-?shadow|text-?shadow)$/i;
const colorContexts = [
  `JSXAttribute[name.name=${colorFields}]`,
  "JSXAttribute[name.name=/^(style|styles|sx)$/]",
  `Property[key.name=${colorFields}]`,
  `Property[key.value=${colorFields}]`,
];
const rawColorValues = [
  `Literal[value=${completeColor}]`,
  `TemplateLiteral[expressions.length=0] > TemplateElement[value.raw=${completeColor}]`,
  `:matches(${colorContexts.join(", ")}) :matches(Literal[value=${rawColor}], TemplateElement[value.raw=${rawColor}])`,
];
const rawColorRule = {
  selector: `:matches(${rawColorValues.join(", ")})`,
  message: "Use a theme or chart colour token.",
};

const styleRules = [
  {
    selector: `${inlineStyle}[key.name=${styleFields}], ${inlineStyle}[key.value=${styleFields}]`,
    message: "Use a theme style prop or a token-backed CSS rule for colour, type, spacing and borders.",
  },
  {
    selector: String.raw`JSXAttribute[name.name='fz'] Literal:not([value=/^(?:(?:xs|sm|md|lg|xl|h[1-6]|inherit)$|var\()/]), JSXAttribute[name.name='fontSize'] ${rawFontSize}, JSXOpeningElement[name.name=/^(Text|Anchor|Title|Highlight|Code)$/] > JSXAttribute[name.name='size'] Literal:not([value=/^(xs|sm|md|lg|xl|h[1-6])$/])`,
    message: "Use a theme role for font size.",
  },
  {
    selector: `:matches(JSXAttribute[name.name='tt'], ${textTransform}) :matches(Literal[value=${uppercase}], TemplateElement[value.cooked=${uppercase}])`,
    message: "Keep UI text in sentence case.",
  },
];

const uiRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceFiles = ["host/src/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}"];
const productionStyleRules = [
  ...styleRules,
  { ...monoRule, selector: `:matches(${monoOverride}, ${monoToken})` },
  monoPlacement,
  rawColorRule,
  { selector: `${fontSize} > ${rawFontSize}`, message: "Use a theme role for font size." },
];

export default defineConfig({
  // The owner's local theme study and the generated route graph.
  ignores: ["{host/,}src/{theme-preview.stories.tsx,routeTree.gen.ts}"],
}, {
  basePath: uiRoot,
  files: sourceFiles,
  languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  plugins: { "eslint-comments": eslintComments },
  linterOptions: { reportUnusedDisableDirectives: "error" },
  rules: {
    "no-restricted-syntax": ["error", ...styleRules, monoRule, monoPlacement],
    "eslint-comments/no-use": ["error", { allow: ["eslint-disable-line", "eslint-disable-next-line"] }],
    "eslint-comments/require-description": "error",
  },
}, {
  basePath: uiRoot,
  files: sourceFiles,
  ignores: ["**/*.test.*"], // Unit tests use token references and literals in chart and theme assertions.
  rules: { "no-restricted-syntax": ["error", ...productionStyleRules] },
}, {
  basePath: uiRoot,
  files: sourceFiles,
  ignores: [...dataValueFiles, "**/*.test.*"],
  rules: {
    "no-restricted-syntax": ["error", ...productionStyleRules, {
      selector: markedMono,
      message: "Use the data-mono marker only in approved data components.",
    }],
  },
});
