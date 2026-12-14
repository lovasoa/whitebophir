import { getLocalGeometryBounds } from "../js/message_common.js";
import { TOOL_BY_ID } from "./manifest.js";
import {
  renderPencilPath,
  scanPathSummary,
  serializeStoredPencilPath,
} from "./pencil/pencil_path.js";
import { serializeStoredShapeTag } from "./shape_contract.js";
import { ellipseCenter, ellipseRadius } from "./shape_geometry.js";

/** @import { StoredToolCodec } from "./shape_contract.js" */

/** @param {string} tool */
function storedTagForTool(tool) {
  const tagName = TOOL_BY_ID[tool]?.storedTagName;
  if (!tagName) throw new Error(`Missing SVG tag for ${tool}`);
  return tagName;
}

/** @type {StoredToolCodec} */
const pencilCodec = {
  summarizeStoredSvgItem(entry, paintOrder, helpers) {
    const size = helpers.parseNumber(
      helpers.readStoredSvgAttribute(entry, "stroke-width"),
    );
    const scanned = scanPathSummary(helpers.readStoredSvgAttribute(entry, "d"));
    if (size === undefined || scanned.childCount === 0) return null;
    return {
      id: helpers.id,
      tool: "pencil",
      data: helpers.decorateStoredItemData(
        {
          color: helpers.readStoredSvgAttribute(entry, "stroke") || "#000000",
          size,
        },
        helpers.opacity,
        helpers.transform,
      ),
      childCount: scanned.childCount,
      paintOrder,
      localBounds: scanned.localBounds,
    };
  },
  serializeStoredSvgItem(item, helpers) {
    const points = Array.isArray(item._children) ? item._children : [];
    const pathData = renderPencilPath(points);
    return serializeStoredPencilPath(item, pathData, helpers);
  },
};

/** @typedef {(x: number, y: number, x2: number, y2: number) => string} ShapeAttributes */
/** @typedef {(a: number, b: number, c: number, d: number) => {x: number, y: number, x2: number, y2: number}} ShapeEndpoints */

/**
 * Shapes differ in SVG coordinates, but share styling and the stored summary format.
 * @param {"rectangle" | "ellipse" | "straight-line"} tool
 * @param {[string, string, string, string]} names
 * @param {ShapeEndpoints} decodeEndpoints
 * @param {ShapeAttributes} renderAttributes
 * @returns {[string, StoredToolCodec]}
 */
function shapeCodecEntry(
  tool,
  [first, second, third, fourth],
  decodeEndpoints,
  renderAttributes,
) {
  const tagName = storedTagForTool(tool);
  /** @type {StoredToolCodec} */
  const codec = {
    summarizeStoredSvgItem(entry, paintOrder, helpers) {
      const { parseNumber, readStoredSvgAttribute: read } = helpers;
      const a = parseNumber(read(entry, first));
      const b = parseNumber(read(entry, second));
      const c = parseNumber(read(entry, third));
      const d = parseNumber(read(entry, fourth));
      const size = parseNumber(read(entry, "stroke-width"));
      if (
        a === undefined ||
        b === undefined ||
        c === undefined ||
        d === undefined ||
        size === undefined
      )
        return null;

      const data = decodeEndpoints(a, b, c, d);
      const { x, y, x2, y2 } = data;
      return {
        id: helpers.id,
        tool,
        paintOrder,
        data: helpers.decorateStoredItemData(
          { ...data, color: read(entry, "stroke") || "#000000", size },
          helpers.opacity,
          helpers.transform,
        ),
        // Box coordinates already name the two corners. Line endpoints retain direction.
        localBounds:
          tool === "straight-line"
            ? {
                minX: Math.min(x, x2),
                minY: Math.min(y, y2),
                maxX: Math.max(x, x2),
                maxY: Math.max(y, y2),
              }
            : { minX: x, minY: y, maxX: x2, maxY: y2 },
      };
    },
    serializeStoredSvgItem(item, helpers) {
      const { numberOrZero: n } = helpers;
      return serializeStoredShapeTag(
        tagName,
        renderAttributes(n(item.x), n(item.y), n(item.x2), n(item.y2)),
        item,
        helpers,
      );
    },
  };
  return [tool, codec];
}

/** @type {StoredToolCodec} */
const textCodec = {
  summarizeStoredSvgItem(entry, paintOrder, helpers) {
    const x = helpers.parseNumber(helpers.readStoredSvgAttribute(entry, "x"));
    const y = helpers.parseNumber(helpers.readStoredSvgAttribute(entry, "y"));
    const size = helpers.parseNumber(
      helpers.readStoredSvgAttribute(entry, "font-size"),
    );
    if (x === undefined || y === undefined || size === undefined) {
      return null;
    }
    const textLength = helpers.decodedTextLength(entry.content || "");
    return {
      id: helpers.id,
      tool: "text",
      paintOrder,
      data: helpers.decorateStoredItemData(
        {
          x,
          y,
          size,
          color: helpers.readStoredSvgAttribute(entry, "fill") || "#000000",
        },
        helpers.opacity,
        helpers.transform,
      ),
      textLength,
      localBounds: getLocalGeometryBounds({
        tool: "text",
        x,
        y,
        size,
        textLength,
      }),
    };
  },
  parseStoredSvgItem(summary, entry, helpers) {
    return {
      id: summary.id,
      tool: "text",
      ...summary.data,
      txt: helpers.unescapeHtml(entry.content || ""),
    };
  },
  serializeStoredSvgItem(item, helpers) {
    const transform = helpers.renderTransformAttribute(item.transform);
    const id = typeof item.id === "string" ? helpers.escapeHtml(item.id) : "";
    const color = helpers.escapeHtml(item.color || "#000000");
    const opacity =
      typeof item.opacity === "number" ? ` opacity="${item.opacity}"` : "";
    const textValue = String(item.txt || "");
    return (
      `<text id="${id}" x="${helpers.numberOrZero(item.x)}" y="${helpers.numberOrZero(item.y)}"` +
      ` font-size="${helpers.numberOrZero(item.size) | 0}" fill="${color}"${opacity}${transform}>` +
      `${helpers.escapeHtml(textValue)}</text>`
    );
  },
};

/**
 * DOM-free codecs for SVG persistence. Protocol metadata stays in the manifest.
 * @type {ReadonlyMap<string, StoredToolCodec>}
 */
export const STORAGE_CODEC_BY_ID = new Map([
  ["pencil", pencilCodec],
  shapeCodecEntry(
    "rectangle",
    ["x", "y", "width", "height"],
    (x, y, width, height) => ({ x, y, x2: x + width, y2: y + height }),
    (x, y, x2, y2) =>
      ` x="${Math.min(x, x2)}" y="${Math.min(y, y2)}" width="${Math.abs(x2 - x)}" height="${Math.abs(y2 - y)}"`,
  ),
  shapeCodecEntry(
    "ellipse",
    ["cx", "cy", "rx", "ry"],
    (cx, cy, rx, ry) => ({
      x: cx - rx,
      y: cy - ry,
      x2: cx + rx,
      y2: cy + ry,
    }),
    (x, y, x2, y2) =>
      ` cx="${ellipseCenter(x, x2)}" cy="${ellipseCenter(y, y2)}" rx="${ellipseRadius(x, x2)}" ry="${ellipseRadius(y, y2)}"`,
  ),
  shapeCodecEntry(
    "straight-line",
    ["x1", "y1", "x2", "y2"],
    (x, y, x2, y2) => ({ x, y, x2, y2 }),
    (x, y, x2, y2) => ` x1="${x}" y1="${y}" x2="${x2}" y2="${y2}"`,
  ),
  ["text", textCodec],
]);

/** @type {ReadonlyMap<string, StoredToolCodec>} */
export const STORAGE_CODEC_BY_TAG = new Map(
  Array.from(STORAGE_CODEC_BY_ID, ([id, codec]) => [
    storedTagForTool(id),
    codec,
  ]),
);
