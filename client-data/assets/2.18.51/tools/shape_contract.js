/**
 * @typedef {{attributes?: {[name: string]: string}, rawAttributes?: string, id?: string, content?: string}} StoredSvgEntry
 * @typedef {{a: number, b: number, c: number, d: number, e: number, f: number}} SvgTransform
 * @typedef {{minX: number, minY: number, maxX: number, maxY: number}} LocalBounds
 * @typedef {{id: string, tool: string, paintOrder?: number, data: object, localBounds: LocalBounds | null}} StoredShapeSummary
 * @typedef {{x: number, y: number}} StoredPoint
 * @typedef {{[key: string]: unknown, id?: string, tool?: string, color?: string, size?: number, opacity?: number, transform?: SvgTransform, x?: number, y?: number, x2?: number, y2?: number, txt?: string, _children?: StoredPoint[], deltax?: number, deltay?: number}} StoredShapeItem
 * @typedef {{escapeHtml: (value: string) => string, numberOrZero: (value: unknown) => number, renderTransformAttribute: (transform: SvgTransform | undefined) => string}} StoredShapeSerializeHelpers
 * @typedef {{id: string, opacity?: number, transform?: SvgTransform, decorateStoredItemData: (data: object, opacity: number | undefined, transform: SvgTransform | undefined) => object, decodedTextLength: (value: string) => number, parseNumber: (value: unknown) => number | undefined, readStoredSvgAttribute: (entry: StoredSvgEntry, name: string) => string | undefined}} StoredShapeSummaryHelpers
 * @typedef {{readStoredSvgAttribute: (entry: StoredSvgEntry, name: string) => string | undefined, unescapeHtml: (value: string) => string}} StoredShapeParseHelpers
 * @typedef {{summarizeStoredSvgItem: (entry: StoredSvgEntry, paintOrder: number | undefined, helpers: StoredShapeSummaryHelpers) => StoredShapeSummary | null, serializeStoredSvgItem: (item: StoredShapeItem, helpers: StoredShapeSerializeHelpers) => string, parseStoredSvgItem?: (summary: StoredShapeSummary, entry: StoredSvgEntry, helpers: StoredShapeParseHelpers) => StoredShapeItem | null}} StoredToolCodec
 */

/**
 * @param {string} tagName
 * @param {string} attrs
 * @param {StoredShapeItem} item
 * @param {StoredShapeSerializeHelpers} helpers
 * @returns {string}
 */
export function serializeStoredShapeTag(tagName, attrs, item, helpers) {
  const transform = helpers.renderTransformAttribute(item.transform);
  const id = typeof item.id === "string" ? helpers.escapeHtml(item.id) : "";
  const color = helpers.escapeHtml(item.color || "#000000");
  const size = helpers.numberOrZero(item.size) | 0;
  const opacity =
    typeof item.opacity === "number" ? ` opacity="${item.opacity}"` : "";
  return (
    `<${tagName} id="${id}"${attrs}` +
    ` stroke="${color}" stroke-width="${size}" fill="none"` +
    `${opacity}${transform}></${tagName}>`
  );
}
