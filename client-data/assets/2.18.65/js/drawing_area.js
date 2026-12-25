import { TOOL_CODE_BY_ID } from "../tools/tool-order.js";
import { getMutationType, MutationType } from "./message_tool_metadata.js";
import { collectOptimisticDependencyIds } from "./optimistic_mutation.js";
import {
  measurePerformance,
  performanceMetricsEnabled,
} from "./performance_metrics.js";

/** @import { BoardMessage } from "../../types/app-runtime" */
/** @typedef {{line: SVGPathElement, overlay: SVGPathElement, commit: () => void, discard: () => void}} StagedPath */

const IDLE_MS = 350;
const MAX_PATHS = 64;
const MAX_EXPIRED = 256;
const EXPIRY_MS = 5000;

// Detached paths and obsolete nodes share a single expensive SVG update.
// Only Pencil can defer removals: its overlay shields the document from
// hit testing until the tool changes.
export class DrawingArea {
  #paths = /** @type {Map<string, StagedPath>} */ (new Map());
  #expired = /** @type {Map<string, Element>} */ (new Map());
  #idleTimer = 0;
  #expiryTimer = 0;
  #lastUpdate = 0;
  #drawing = false;

  /** @param {string} id */
  path(id) {
    return this.#paths.get(id);
  }

  /** @param {StagedPath} path */
  stagePath(path) {
    if (this.#paths.size >= MAX_PATHS) this.flush();
    this.#paths.set(path.line.id, path);
    this.pathChanged();
  }

  pathChanged() {
    this.#lastUpdate = performance.now();
    this.#scheduleIdle();
  }

  /** @param {boolean} active */
  setDrawing(active) {
    this.#drawing = active;
    if (!active) this.#scheduleIdle();
  }

  #scheduleIdle() {
    if (this.#drawing || this.#idleTimer || !this.#paths.size) return;
    const remaining = IDLE_MS - (performance.now() - this.#lastUpdate);
    if (remaining <= 0) return this.flush();
    this.#idleTimer = window.setTimeout(() => {
      this.#idleTimer = 0;
      this.#scheduleIdle();
    }, remaining);
  }

  /** @param {import("../../types/app-runtime").AttachedBoardDomModule} dom
   * @param {string} id @param {boolean} coveredByPreview */
  expire(dom, id, coveredByPreview) {
    const path = this.#paths.get(id);
    if (path) {
      this.#paths.delete(id);
      path.discard();
    }
    const node = dom.svg.getElementById(id);
    if (!node || node.parentNode !== dom.drawingArea) return;
    if (!coveredByPreview) {
      node.remove();
      return;
    }
    this.#expired.set(node.id, node);
    if (this.#expired.size >= MAX_EXPIRED) return this.flush();
    if (!this.#expiryTimer)
      this.#expiryTimer = window.setTimeout(() => this.flush(), EXPIRY_MS);
  }

  /** @param {BoardMessage} message */
  beforeMutation(message) {
    if (
      (!this.#paths.size && !this.#expired.size) ||
      message.tool === TOOL_CODE_BY_ID.cursor
    )
      return;
    const type = getMutationType(message);
    if (message.tool === TOOL_CODE_BY_ID.pencil) {
      if (type === MutationType.APPEND) return;
      if (type === MutationType.CREATE && "id" in message) {
        if (this.#paths.has(message.id) || this.#expired.has(message.id))
          this.flush();
        return;
      }
    }
    // A copy inserts above pending paths even when its source is unrelated.
    if (
      type === MutationType.CREATE ||
      type === MutationType.CLEAR ||
      type === MutationType.COPY ||
      ("_children" in message &&
        message._children.some((child) => child.type === MutationType.COPY))
    )
      return this.flush();
    for (const id of collectOptimisticDependencyIds(message))
      if (this.#paths.has(id) || this.#expired.has(id)) return this.flush();
  }

  flush() {
    const size = this.#paths.size;
    const expired = this.#expired.size;
    if (!size && !expired) return;
    const start = performanceMetricsEnabled() ? performance.now() : undefined;
    for (const node of this.#expired.values()) node.remove();
    for (const path of this.#paths.values()) path.commit();
    this.#reset();
    if (start !== undefined) {
      const end = performance.now();
      measurePerformance("wbo.ink_batch", {
        start,
        end,
        detail: { inkBatch: { size, expired, commitMs: end - start } },
      });
    }
  }

  discard() {
    for (const path of this.#paths.values()) path.discard();
    this.#reset();
    this.#drawing = false;
  }

  #reset() {
    this.#paths.clear();
    this.#expired.clear();
    window.clearTimeout(this.#idleTimer);
    window.clearTimeout(this.#expiryTimer);
    this.#idleTimer = this.#expiryTimer = 0;
  }
}
