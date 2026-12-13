import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { fonts } from "../../../tokens";

export const sqlTheme = EditorView.theme({
  "&": { color: "var(--mantine-color-text)", backgroundColor: "var(--mantine-color-default)", border: "1px solid var(--mantine-color-default-border)", borderRadius: "var(--mantine-radius-sm)" },
  "&.cm-focused": { borderColor: "var(--labstack-text)", boxShadow: "inset 0 0 0 1px var(--labstack-text)", outline: "none" },
  "&:has(.cm-content[aria-invalid=true])": { borderColor: "var(--mantine-color-error)" },
  "&.cm-focused:has(.cm-content[aria-invalid=true])": { boxShadow: "inset 0 0 0 1px var(--mantine-color-error)" },
  "@media (forced-colors: active)": { "&.cm-focused": { outline: "2px solid CanvasText", outlineOffset: "1px" } },
  // eslint-disable-next-line no-restricted-syntax -- The CodeMirror scroller renders SQL input, not form labels.
  ".cm-scroller": { fontFamily: fonts.mono, fontSize: "var(--mantine-font-size-sm)", lineHeight: "1.6", minHeight: "160px", maxHeight: "40vh", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--labstack-focus)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--labstack-focus)" },
  ".cm-gutters": { backgroundColor: "var(--mantine-color-default)", color: "var(--mantine-color-dimmed)", borderColor: "var(--labstack-border-soft)", borderRadius: "var(--mantine-radius-sm) 0 0 var(--mantine-radius-sm)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--mantine-color-accent-light-hover)" },
  "&.cm-focused .cm-activeLine": { backgroundColor: "var(--mantine-color-accent-light)" },
  "&:not(.cm-focused) .cm-activeLine": { backgroundColor: "transparent" },
  // CodeMirror's own placeholder grey is 3.5:1 on white; comments' grey clears AA on both lines.
  ".cm-placeholder": { color: "var(--mantine-color-dimmed)", fontStyle: "italic" },
  ".cm-tooltip": { color: "var(--mantine-color-text)", backgroundColor: "var(--mantine-color-body)", border: "1px solid var(--labstack-border)", borderRadius: "var(--mantine-radius-sm)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { color: "var(--mantine-color-accent-light-color)", backgroundColor: "var(--mantine-color-accent-light-hover)" },
  ".cm-diagnostic-error": { borderLeftColor: "var(--mantine-color-bad-text)" },
  ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--mantine-color-bad-text)", textUnderlineOffset: "3px" },
});

export const sqlHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--mantine-color-text)", fontWeight: "600" },
  // These foregrounds also clear AA on the tinted active-line background.
  { tag: [tags.string, tags.number, tags.bool], color: "var(--mantine-color-info-light-color)" },
  { tag: tags.comment, color: "var(--mantine-color-gray-text)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.standard(tags.name)], color: "var(--mantine-color-text)" },
]);
