#!/usr/bin/env node
// Offline converter. Requires only Node.js; do not run alongside WBO.
import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import {
  BOARD_SVG_BACKUP_SUFFIX,
  canonicalizeBoardName,
  decodeBoardName,
  isValidBoardName,
} from "../client-data/js/board_name.js";
import { boardSvgPath } from "../server/persistence/svg_board_paths.mjs";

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

/** @param {any} board @param {string} sourceAttribute */
function convert(board, sourceAttribute) {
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
    `data-wbo-format="whitebophir-svg-v2" data-wbo-seq="0" data-wbo-readonly="${metadata?.readonly === true}"${sourceAttribute}>` +
    `<defs id="defs"></defs><g id="drawingArea">${tags.join("")}</g><g id="cursors"></g></svg>`
  );
}

/** @param {string} name @param {number} suffix */
function suffixedName(name, suffix) {
  const chars = Array.from(name);
  while (chars.length > 0) {
    const candidate = `${chars.join("").replace(/-+$/, "")}-${suffix}`;
    if (isValidBoardName(candidate)) return candidate;
    chars.pop();
  }
  return `legacy-board-${suffix}`;
}

/** @param {string} target */
async function findExistingSvg(target) {
  for (const path of [target, target + BOARD_SVG_BACKUP_SUFFIX]) {
    try {
      return { path, isFile: (await lstat(path)).isFile() };
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
        throw error;
    }
  }
  return null;
}

/** @param {string} path @param {string} sourceAttribute */
async function wasPublished(path, sourceAttribute) {
  // Recognize an interrupted run that published the SVG before archiving JSON.
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await file.read(buffer);
    const start = buffer.toString("utf8", 0, bytesRead);
    const tagEnd = start.indexOf(">");
    return tagEnd > 0 && start.slice(0, tagEnd).includes(sourceAttribute);
  } finally {
    await file.close();
  }
}

/** @param {string} directory @param {string} filename */
async function archiveSource(directory, filename) {
  const archive = join(directory, "wbo-backup-legacy-json");
  const source = join(directory, filename);
  const backup = join(archive, filename);
  await mkdir(archive, { recursive: true });
  try {
    await link(source, backup);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST")
      throw error;
    const [original, archived] = await Promise.all([
      stat(source),
      stat(backup),
    ]);
    if (original.dev !== archived.dev || original.ino !== archived.ino)
      throw new Error(`archive already contains another ${filename}`);
  }
  await unlink(source);
}

/** @param {string} directory @param {string} target @param {string} svg */
async function publishSvg(directory, target, svg) {
  const staging = await mkdtemp(join(directory, ".wbo-migrate-"));
  try {
    const file = join(staging, "board.svg");
    await writeFile(file, svg, { flag: "wx" });
    // Publish the complete file without replacing a board if one appears.
    await link(file, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** @param {string} directory */
async function migrate(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const sources = entries
    .filter((entry) => entry.isFile())
    .map(({ name }) => name)
    .sort()
    .flatMap((filename) => {
      const stem = /^board-(.+)\.json$/s.exec(filename)?.[1];
      if (!stem) return [];
      const name = canonicalizeBoardName(decodeBoardName(stem) ?? stem);
      return [{ filename, stem, name }];
    });
  // Give a board already named canonically first claim to its existing URL.
  sources.sort((a, b) => Number(b.stem === b.name) - Number(a.stem === a.name));
  const reserved = new Set(sources.map(({ name }) => name));
  reserved.add("anonymous");

  for (const { filename, stem, name } of sources) {
    try {
      const hash = createHash("sha256").update(filename).digest("hex");
      const sourceAttribute = ` data-wbo-migrated-from="${hash}"`;
      const canUseName =
        isValidBoardName(name) && (name !== "anonymous" || stem === name);
      let suffix = 2;
      const nextName = () => {
        let candidate;
        do {
          candidate = suffixedName(name, suffix++);
        } while (reserved.has(candidate));
        return candidate;
      };
      let destination = canUseName ? name : nextName();
      while (true) {
        const target = boardSvgPath(destination, directory);
        const file = basename(target);
        const existing = await findExistingSvg(target);
        if (existing && stem === destination) {
          console.log(
            `Skipped ${filename}: ${basename(existing.path)} already exists`,
          );
          break;
        }
        if (
          !existing ||
          (existing.isFile &&
            (await wasPublished(existing.path, sourceAttribute)))
        ) {
          const renamed = stem !== destination;
          if (!existing) {
            const json = await readFile(join(directory, filename), "utf8");
            await publishSvg(
              directory,
              target,
              convert(JSON.parse(json), renamed ? sourceAttribute : ""),
            );
          }
          // Startup expects JSON in the history root to have a same-name SVG.
          if (renamed) await archiveSource(directory, filename);
          if (destination !== name || !canUseName) {
            const reason = canUseName
              ? "Board name collision"
              : "Unusable board name";
            console.error(
              `${reason} for ${JSON.stringify(filename)}. Migrated to ${file}. Use /boards/${encodeURIComponent(destination)}`,
            );
          } else {
            console.log(`Migrated ${filename} to ${file}`);
          }
          break;
        }
        destination = nextName();
      }
    } catch (error) {
      console.error(
        `Could not migrate ${JSON.stringify(filename)}: ${String(error)}`,
      );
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
