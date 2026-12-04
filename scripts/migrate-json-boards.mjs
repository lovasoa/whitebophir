#!/usr/bin/env node
// Standalone offline converter. Requires only Node.js; do not run alongside WBO.
import {
  link,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

/** @param {string} text */
function xml(text) {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code < 32 && !"\t\n\r".includes(char)) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      throw new Error("text contains a character that XML cannot represent");
    }
  }
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** @param {unknown} value */
function number(value) {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !value.trim())
  ) {
    throw new Error("expected a drawing coordinate or style number");
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed))
    throw new Error("invalid drawing coordinate or style");
  return parsed;
}

/** @param {unknown} value */
function units(value) {
  const scaled = Math.round(number(value) * 10);
  if (!Number.isSafeInteger(scaled))
    throw new Error("drawing coordinate or style is too large");
  return scaled;
}

/** @param {any} item */
function itemTransform(item) {
  if (item.transform != null) {
    const { a, b, c, d, e, f } = item.transform;
    return [number(a), number(b), number(c), number(d), units(e), units(f)];
  }
  return [1, 0, 0, 1, units(item.deltax ?? 0), units(item.deltay ?? 0)];
}

/** @param {any} board */
function convert(board) {
  if (!board || typeof board !== "object" || Array.isArray(board)) {
    throw new Error("expected a JSON object keyed by item ID");
  }
  const { __wbo_meta__: metadata, ...items } = board;
  const ids = new Set();
  const tags = [];
  let width = 5000;
  let height = 5000;
  for (const [key, item] of Object.entries(items)) {
    try {
      if (!item || typeof item !== "object" || typeof item.tool !== "string") {
        throw new Error("missing drawing tool");
      }
      const tool = item.tool.toLowerCase().replace(/ /g, "-");
      if (
        tool === "pencil" &&
        (item._children == null || item._children?.length === 0)
      )
        continue;
      const id = typeof item.id === "string" && item.id ? item.id : key;
      if (!id || ids.has(id))
        throw new Error(`empty or duplicate SVG ID: ${id}`);
      ids.add(id);
      const matrix = itemTransform(item);
      const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix;
      /** @param {number} x @param {number} y */
      const extend = (x, y) => {
        width = Math.max(width, Math.ceil(number(a * x + c * y + e + 4000)));
        height = Math.max(height, Math.ceil(number(b * x + d * y + f + 4000)));
      };
      /** @param {number} x @param {number} y @param {number} x2 @param {number} y2 */
      const extendBox = (x, y, x2, y2) => {
        extend(x, y);
        extend(x, y2);
        extend(x2, y);
        extend(x2, y2);
      };
      const color = xml(String(item.color || "#000000"));
      const size = units(item.size ?? 0);
      const opacity =
        typeof item.opacity === "number"
          ? ` opacity="${number(item.opacity)}"`
          : "";
      const transform =
        a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0
          ? ""
          : ` transform="matrix(${matrix.join(" ")})"`;
      const base = `id="${xml(id)}"${opacity}${transform}`;
      const stroke = `stroke="${color}" stroke-width="${size}" fill="none"`;
      if (tool === "pencil") {
        if (!Array.isArray(item._children))
          throw new Error("expected pencil points");
        let lastX = 0;
        let lastY = 0;
        let path = "";
        for (const point of item._children) {
          const x = units(point.x);
          const y = units(point.y);
          extend(x, y);
          path += path ? ` l ${x - lastX} ${y - lastY}` : `M ${x} ${y}`;
          lastX = x;
          lastY = y;
        }
        if (item._children.length === 1) path += " l 0 0";
        tags.push(
          `<path ${base} d="${path}" ${stroke} stroke-linecap="round" stroke-linejoin="round"></path>`,
        );
        continue;
      }
      const x = units(item.x);
      const y = units(item.y);
      if (tool === "text") {
        const text = String(item.txt || "");
        extendBox(x, y, x + size * text.length, y - size);
        tags.push(
          `<text ${base} x="${x}" y="${y}" font-size="${size}" fill="${color}">${xml(text)}</text>`,
        );
        continue;
      }
      const x2 = units(item.x2);
      const y2 = units(item.y2);
      if (tool === "rectangle") {
        extendBox(x, y, x2, y2);
        tags.push(
          `<rect ${base} x="${Math.min(x, x2)}" y="${Math.min(y, y2)}" width="${Math.abs(x2 - x)}" height="${Math.abs(y2 - y)}" ${stroke}></rect>`,
        );
      } else if (tool === "ellipse") {
        const cx = Math.round((x + x2) / 2);
        const cy = Math.round((y + y2) / 2);
        const rx = Math.abs(x2 - x) / 2;
        const ry = Math.abs(y2 - y) / 2;
        extendBox(cx - rx, cy - ry, cx + rx, cy + ry);
        tags.push(
          `<ellipse ${base} cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" ${stroke}></ellipse>`,
        );
      } else if (tool === "straight-line") {
        extend(x, y);
        extend(x2, y2);
        tags.push(
          `<line ${base} x1="${x}" y1="${y}" x2="${x2}" y2="${y2}" ${stroke}></line>`,
        );
      } else {
        throw new Error(`unsupported drawing tool: ${item.tool}`);
      }
    } catch (error) {
      throw new Error(`item ${JSON.stringify(key)}: ${String(error)}`);
    }
  }
  return (
    `<svg id="canvas" xmlns="http://www.w3.org/2000/svg" version="1.1" width="${width}" height="${height}" ` +
    `data-wbo-format="whitebophir-svg-v2" data-wbo-seq="0" data-wbo-readonly="${metadata?.readonly === true}">` +
    `<defs id="defs"></defs><g id="drawingArea">${tags.join("")}</g><g id="cursors"></g></svg>`
  );
}

/** @param {string} directory */
async function migrate(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = new Set(entries.map(({ name }) => name));
  for (const entry of entries) {
    if (!entry.isFile() || !/^board-.+\.json$/s.test(entry.name)) continue;
    const target = `${entry.name.slice(0, -5)}.svg`;
    if (names.has(target) || names.has(`${target}.bak`)) {
      console.log(`Skipped ${entry.name}: SVG or recovery file already exists`);
      continue;
    }
    try {
      const svg = convert(
        JSON.parse(await readFile(join(directory, entry.name), "utf8")),
      );
      const staging = await mkdtemp(join(directory, ".wbo-migrate-"));
      try {
        const file = join(staging, "board.svg");
        await writeFile(file, svg, { flag: "wx" });
        // Publish the complete file without replacing a board if one appears.
        await link(file, join(directory, target));
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      console.log(`Migrated ${entry.name} to ${target}`);
    } catch (error) {
      console.error(`Could not migrate ${entry.name}: ${String(error)}`);
      process.exitCode = 1;
    }
  }
}

const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length || directory === "--help") {
  console.log("Usage: node migrate-json-boards.mjs HISTORY_DIRECTORY");
  process.exitCode = directory === "--help" && extra.length === 0 ? 0 : 1;
} else {
  try {
    await migrate(directory);
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
