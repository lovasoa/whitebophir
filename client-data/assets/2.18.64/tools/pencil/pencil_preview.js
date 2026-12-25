import { writePencilPath } from "./pencil_geometry.js";
/** @import { ToolRuntimeModules } from "../../../types/app-runtime" */
/** @typedef {{type: number, id: string, color?: string, size?: number, opacity?: number}} PencilLineData */
const LIVE_OVERLAY_CLASS = "wbo-pencil-live-overlay";
const LIVE_OVERLAY_ACTIVE_CLASS = "wbo-pencil-live-overlay-active";
const LIVE_PATH_CLASS = "wbo-pencil-live-path";
/** @typedef {import("./pencil_geometry.js").PencilPathSegment} PencilPathSegment */
/** @typedef {PencilPathSegment[]} PencilPathData */
/**
 * Renders the in-progress local pencil stroke outside `#drawingArea`.
 *
 * The dense board SVG is expensive to restyle, paint, and commit while a user
 * is drawing. This overlay is the only DOM that should receive per-point
 * updates for active local strokes; the canonical board path is written once
 * when pending strokes are flushed.
 */
export class PencilPreview {
  /**
   * @param {ToolRuntimeModules} runtime
   */
  constructor(runtime) {
    this.board = runtime.board;
    this.viewport = runtime.viewport;
    this.drawing = runtime.drawing;
    this.overlay = /** @type {SVGSVGElement | null} */ (null);
    this.path = /** @type {SVGPathElement | null} */ (null);
    this.pathData = /** @type {PencilPathData | null} */ (null);
    this.lineData = /** @type {PencilLineData | null} */ (null);
    this.frame = runtime.createPreview({ paint: () => this.paint() });
    this.dirty = /** @type {Map<SVGPathElement, PencilPathData>} */ (new Map());
    this.localDirty = false;
    this.active = false;
    this.measurement =
      /** @type {ReturnType<typeof import("../../js/drawing_performance.js").beginDrawingPerformance>} */ (
        null
      );
    this.refreshGeometry = () => this.syncGeometry();
  }

  /** Lazily creates the overlay SVG used for active local stroke feedback. */
  ensureOverlay() {
    if (this.overlay && this.path) return;
    const namespace = this.board.svg.namespaceURI;
    const overlay = /** @type {SVGSVGElement} */ (
      document.createElementNS(namespace, "svg")
    );
    overlay.setAttribute("class", LIVE_OVERLAY_CLASS);
    overlay.setAttribute("aria-hidden", "true");
    const path = /** @type {SVGPathElement} */ (
      document.createElementNS(namespace, "path")
    );
    path.setAttribute("class", LIVE_PATH_CLASS);
    overlay.appendChild(path);
    this.board.board.appendChild(overlay);
    this.overlay = overlay;
    this.path = path;
  }

  /**
   * Enables the overlay as Pencil's input surface while the tool is selected.
   *
   * The SVG uses `pointer-events: bounding-box` in CSS so empty board space
   * targets this small overlay instead of forcing hit-testing through the dense
   * persisted SVG. Events still bubble to `#board`, where tools already listen.
   */
  activate() {
    this.ensureOverlay();
    const wasActive = this.active;
    this.active = true;
    this.overlay?.classList.add(LIVE_OVERLAY_ACTIVE_CLASS);
    this.syncGeometry();
    if (!wasActive) {
      window.addEventListener("resize", this.refreshGeometry, {
        passive: true,
      });
    }
  }

  /** Disables Pencil's input surface when another tool owns the board. */
  deactivate() {
    this.clear();
    this.active = false;
    this.overlay?.classList.remove(LIVE_OVERLAY_ACTIVE_CLASS);
    window.removeEventListener("resize", this.refreshGeometry);
  }

  /**
   * Keeps the overlay sized like the board without doing that work on the first
   * stroke point. Width/height writes can trigger style work, so they belong to
   * tool activation and resize, not pointer-down.
   */
  syncGeometry() {
    if (!this.overlay) return;
    syncOverlayGeometry(this.overlay, this.board.svg, this.viewport);
  }

  /**
   * Queues one visual overlay update. Multiple local points can arrive before
   * RAF; only the latest path data needs to be painted.
   * @param {PencilLineData} lineData
   * @param {PencilPathData | null} pathData
   */
  draw(lineData, pathData = null) {
    if (!this.active) this.activate();
    // Style belongs to the stroke, not each point. Rewriting identical SVG
    // attributes also wakes any deployment's DOM observers on every flush.
    if (this.lineData !== lineData && this.path) {
      if (this.path.nextSibling) this.overlay?.appendChild(this.path);
      this.drawing.setDrawing(true);
      copyOverlayStrokeAttributes(this.path, lineData);
    }
    this.lineData = lineData;
    this.pathData = pathData;
    this.localDirty = true;
    this.frame.invalidate();
  }

  paint() {
    if (!this.overlay) return;
    syncOverlayTransform(this.overlay, this.viewport);
    if (this.localDirty && this.path && this.pathData) {
      writePencilPath(this.path, this.pathData);
      this.measurement?.geometry(true);
    }
    this.localDirty = false;
    for (const [overlay, points] of this.dirty)
      writePencilPath(overlay, points);
    this.dirty.clear();
  }

  /** Keep completed local and in-progress remote paths visible until
   * the document takes them back. A forced commit may precede paint.
   * @param {SVGPathElement} line
   */
  stage(line) {
    const overlay = /** @type {SVGPathElement} */ (line.cloneNode(false));
    overlay.removeAttribute("id");
    overlay.setAttribute("class", LIVE_PATH_CLASS);
    this.overlay?.appendChild(overlay);
    const area = this.board.drawingArea;
    const detached = line.parentNode !== area;
    const visibility = line.style.visibility;
    if (!detached) line.style.visibility = "hidden";
    const discard = () => {
      this.dirty.delete(overlay);
      line.style.visibility = visibility;
      overlay.remove();
    };
    this.drawing.stagePath({
      line,
      overlay,
      discard,
      commit: () => {
        const points = this.dirty.get(overlay);
        if (points) writePencilPath(line, points);
        else line.setAttribute("d", overlay.getAttribute("d") || "");
        if (detached) area.appendChild(line);
        discard();
      },
    });
    return overlay;
  }

  /** @param {SVGPathElement} line @param {PencilPathData} points */
  updateRemote(line, points) {
    const overlay = this.drawing.path(line.id)?.overlay ?? this.stage(line);
    this.dirty.set(overlay, points);
    this.drawing.pathChanged();
    this.frame.invalidate();
  }

  reset() {
    this.frame.cancel();
  }

  /** Clears the active stroke while keeping Pencil's input surface installed. */
  clear() {
    this.pathData = null;
    this.lineData = null;
    this.localDirty = false;
    this.drawing.setDrawing(false);
    if (!this.dirty.size) this.frame.cancel();
    if (this.path) writePencilPath(this.path, []);
  }
}

/**
 * Copies pencil stroke style into the overlay path without reading from a board
 * SVG element. Active local strokes may not have one yet.
 * @param {SVGPathElement} target
 * @param {PencilLineData} source
 */
function copyOverlayStrokeAttributes(target, source) {
  target.setAttribute("fill", "none");
  target.setAttribute("stroke-linecap", "round");
  target.setAttribute("stroke-linejoin", "round");
  target.setAttribute("stroke", source.color || "black");
  target.setAttribute("stroke-width", String(source.size || 10));
  if (typeof source.opacity === "number") {
    target.setAttribute("opacity", String(source.opacity));
  } else {
    target.removeAttribute("opacity");
  }
}

/**
 * Mirrors the board SVG scale without reading scroll/layout state. Stroke
 * flushes call this because zoom can change while Pencil remains selected.
 * @param {SVGSVGElement} overlay
 * @param {ToolRuntimeModules["viewport"]} viewport
 */
function syncOverlayTransform(overlay, viewport) {
  const transform = `scale(${viewport.getScale()})`;
  if (overlay.style.transform !== transform)
    overlay.style.transform = transform;
}

/**
 * Keeps the overlay in board coordinates and lets normal document scrolling
 * move it with the board. Do not read `scrollLeft`/`scrollTop` here; that was
 * the trace-visible forced layout trigger.
 * @param {SVGSVGElement} overlay
 * @param {SVGSVGElement} boardSvg
 * @param {ToolRuntimeModules["viewport"]} viewport
 */
function syncOverlayGeometry(overlay, boardSvg, viewport) {
  const width =
    Number(boardSvg.width?.baseVal?.value) ||
    Number(boardSvg.getAttribute("width"));
  const height =
    Number(boardSvg.height?.baseVal?.value) ||
    Number(boardSvg.getAttribute("height"));
  if (Number.isFinite(width) && width > 0) {
    const textWidth = String(width);
    if (overlay.getAttribute("width") !== textWidth) {
      overlay.setAttribute("width", textWidth);
    }
    const cssWidth = `${width}px`;
    if (overlay.style.width !== cssWidth) overlay.style.width = cssWidth;
  }
  if (Number.isFinite(height) && height > 0) {
    const textHeight = String(height);
    if (overlay.getAttribute("height") !== textHeight) {
      overlay.setAttribute("height", textHeight);
    }
    const cssHeight = `${height}px`;
    if (overlay.style.height !== cssHeight) overlay.style.height = cssHeight;
  }
  syncOverlayTransform(overlay, viewport);
}
