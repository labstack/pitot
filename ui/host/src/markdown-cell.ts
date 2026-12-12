const numericCell = /^[-+−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?(?:\s?(?:%|ms|s|K|M))?$/;

type MarkdownNode = {
  type: string;
  value?: string;
  align?: ("left" | "right" | "center" | null)[];
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
};

function text(node?: MarkdownNode): string {
  return node?.value ?? node?.children?.map(text).join("") ?? "";
}

/** Classify whole Markdown columns, treating blanks and em dashes as missing. */
export function numericMarkdownColumns() {
  const visit = (node: MarkdownNode) => {
    if (node.type === "table" && node.children) {
      const [header, ...rows] = node.children;
      const columns = header?.children ?? [];
      const align = node.align ??= columns.map(() => null);
      for (const index of columns.keys()) {
        const values = rows.map(row => text(row.children?.[index]).trim()).filter(value => value && value !== "—");
        if (!values.length || !values.every(value => numericCell.test(value))) continue;
        align[index] = "right";
        for (const row of rows) {
          const cell = row.children?.[index];
          if (cell) {
            const data = cell.data ??= {};
            data.hProperties = { ...data.hProperties, dataNumeric: true };
          }
        }
      }
    }
    node.children?.forEach(visit);
  };
  return visit;
}
