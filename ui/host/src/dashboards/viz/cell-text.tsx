import type { ReactNode } from "react";

export function RowText({ text, template = false, highlight = "" }: { text: string; template?: boolean; highlight?: string }) {
  const matches: number[] = [];
  if (highlight) {
    const lower = text.toLowerCase(), needle = highlight.toLowerCase();
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle,at+needle.length)) matches.push(at);
  }
  const decorate = (start: number, end: number): ReactNode[] => {
    const parts: ReactNode[] = [];
    let cursor = start;
    for (const at of matches) {
      const lo = Math.max(start,at), hi = Math.min(end,at+highlight.length);
      if (lo >= hi) continue;
      parts.push(text.slice(cursor,lo), <mark key={lo} data-highlight-match>{text.slice(lo,hi)}</mark>);
      cursor = hi;
    }
    parts.push(text.slice(cursor,end)); return parts;
  };
  const parts: ReactNode[] = [];
  let cursor = 0;
  if (template) for (const match of text.matchAll(/<\*>|<str>|<num>|<ip>|<time>/g)) {
    parts.push(...decorate(cursor,match.index));
    parts.push(<span key={`chip-${match.index}`} data-template-chip>{decorate(match.index,match.index+match[0].length)}</span>);
    cursor = match.index+match[0].length;
  }
  parts.push(...decorate(cursor,text.length));
  return <span title={text} className="dashboard-row-text">{parts}</span>;
}
