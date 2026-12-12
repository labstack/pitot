const numericCell = /^[-+−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?(?:\s?(?:%|ms|s|K|M))?$/;

export function isNumericMarkdownCell(value: unknown): boolean {
  return typeof value === "string" && numericCell.test(value.trim());
}
