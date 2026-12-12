import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Panel } from "../../../../panels/types";
import { isNumericMarkdownCell } from "../../markdown-cell";

export function TextViz({ panel }: { panel: Panel }) {
  return <div className="panel-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={["img"]} components={{
    a: ({ children, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer">{children}</a>,
    td: ({ node: _node, children, style, ...props }) => {
      const numeric = isNumericMarkdownCell(children);
      return <td {...props} data-numeric={numeric || undefined} style={numeric ? { ...style, textAlign: "right" } : style}>{children}</td>;
    },
  }}>{panel.content ?? ""}</ReactMarkdown></div>;
}
