import { CREATOR_PREFIX_BY_TOOL } from "../js/creator_id.js";
import { beginDrawingPerformance } from "../js/drawing_performance.js";
import { logFrontendEvent } from "../js/frontend_logging.js";
import { clampCoord, LIMITS } from "../js/message_common.js";
import { MutationType } from "../js/mutation_type.js";
import { TOOL_BY_ID, TOOL_CODE_BY_ID } from "./manifest.js";

/** @import { ToolBootContext } from "../../types/app-runtime" */
/** @typedef {"rectangle" | "ellipse" | "straight-line"} ShapeToolId */
/** @typedef {(typeof TOOL_CODE_BY_ID)[ShapeToolId]} ShapeToolCode */
/** @typedef {MouseEvent | TouchEvent | undefined} ShapePointerEvent */
/** @typedef {{x: number, y: number}} Point */
/** @typedef {{id: string, x2: number, y2: number}} ShapeEnd */
/** @typedef {ShapeEnd & Point & {tool: ShapeToolCode, type: typeof MutationType.CREATE, color: string, size: number, opacity?: number}} ShapeCreateMessage */
/** @typedef {ShapeEnd & {type: typeof MutationType.UPDATE} & ({tool: typeof TOOL_CODE_BY_ID["straight-line"]} | (Point & {tool: Exclude<ShapeToolCode, typeof TOOL_CODE_BY_ID["straight-line"]>}))} ShapeUpdateMessage */
/** @typedef {ShapeCreateMessage | ShapeUpdateMessage} ShapeToolMessage */
/** @typedef {ShapeEnd & Partial<Point> & {color?: string, size?: number, opacity?: number}} ShapeRuntimeMessage */
/** @typedef {ReturnType<ReturnType<typeof createShapeToolBoot>>} ShapeToolState */

/**
 * @typedef {{
 *   toolId: ShapeToolId,
 *   secondary: {
 *     name: string,
 *     icon: string,
 *     constrain: (state: ShapeToolState, start: Point, x: number, y: number) => void,
 *     duringDrag?: boolean,
 *   },
 *   applyShapeGeometry: (shape: SVGElement, data: ShapeRuntimeMessage) => void,
 * }} ShapeToolConfig
 */

/** @param {ShapeToolConfig} config */
export function createShapeToolBoot(config) {
  const { toolId, secondary } = config;
  const tagName = TOOL_BY_ID[toolId].storedTagName;
  if (!tagName) throw new Error(`Missing SVG tag for ${toolId}`);
  return (/** @type {ToolBootContext} */ ctx) => {
    const { board, coordinates, preferences, writes, ids, interaction } =
      ctx.runtime;
    const maxBoardSize = Number(ctx.runtime.config.serverConfig.MAX_BOARD_SIZE);
    const state = {
      config,
      tagName,
      tool: TOOL_CODE_BY_ID[toolId],
      board,
      coordinates,
      preferences,
      writes,
      ids,
      interaction,
      maxBoardSize: Number.isFinite(maxBoardSize)
        ? maxBoardSize
        : LIMITS.DEFAULT_MAX_BOARD_SIZE,
      measurement: /** @type {ReturnType<typeof beginDrawingPerformance>} */ (
        null
      ),
      renderedX: 0,
      renderedY: 0,
      endX: 0,
      endY: 0,
      currentShape: /** @type {ShapeCreateMessage | null} */ (null),
      lastTime: performance.now(),
      secondary: {
        name: secondary.name,
        icon: `tools/${toolId}/${secondary.icon}`,
        active: false,
        switch: /** @type {(() => void) | undefined} */ (undefined),
      },
      lastPos: { x: 0, y: 0 },
    };
    if (secondary.duringDrag) {
      state.secondary.switch = () => {
        if (state.currentShape)
          moveShapeTool(state, state.lastPos.x, state.lastPos.y, undefined);
      };
    }
    return state;
  };
}

/**
 * @param {ShapeToolState} state
 * @param {{x: number, y: number}} start
 * @param {number} x
 * @param {number} y
 */
export function constrainEqualSpanToBoard(state, start, x, y) {
  const maxBoardSize = state.maxBoardSize;
  const startX = clampCoord(start.x, maxBoardSize);
  const startY = clampCoord(start.y, maxBoardSize);
  const dx = x - startX;
  const dy = y - startY;
  const xDirection = dx > 0 ? 1 : -1;
  const yDirection = dy > 0 ? 1 : -1;
  const maxXSpan = xDirection > 0 ? maxBoardSize - startX : startX;
  const maxYSpan = yDirection > 0 ? maxBoardSize - startY : startY;
  const span = Math.max(
    0,
    Math.min(Math.max(Math.abs(dx), Math.abs(dy)), maxXSpan, maxYSpan),
  );
  state.endX = startX + xDirection * span;
  state.endY = startY + yDirection * span;
}

/**
 * @param {ShapeToolState} state
 * @param {ShapeRuntimeMessage} data
 * @returns {SVGElement}
 */
function createShape(state, data) {
  const { board, config } = state;
  const existingShape = board.svg.getElementById(data.id);
  const shape =
    existingShape?.tagName.toLowerCase() === state.tagName
      ? /** @type {SVGElement} */ (existingShape)
      : board.createSVGElement(state.tagName);
  shape.id = data.id;
  config.applyShapeGeometry(shape, data);
  shape.setAttribute("stroke", data.color || "black");
  shape.setAttribute("stroke-width", String(data.size || 10));
  shape.setAttribute(
    "opacity",
    String(Math.max(0.1, Math.min(1, data.opacity || 1))),
  );
  if (shape.parentNode !== board.drawingArea) {
    board.drawingArea.appendChild(shape);
  }
  return shape;
}

/**
 * @param {ShapeToolState} state
 * @param {ShapeToolMessage} data
 * @param {boolean} [isLocal]
 */
export function drawShapeTool(state, data, isLocal = false) {
  const { board, config } = state;
  state.interaction.drawingEvent = true;
  if (data.type === MutationType.CREATE) {
    createShape(state, data);
    return;
  }
  if (data.type === MutationType.UPDATE) {
    const existingShape = board.svg.getElementById(data.id);
    const shape =
      existingShape?.tagName.toLowerCase() === state.tagName
        ? /** @type {SVGElement} */ (existingShape)
        : createShape(state, {
            id: data.id,
            x: data.x2,
            y: data.y2,
            x2: data.x2,
            y2: data.y2,
          });
    config.applyShapeGeometry(shape, data);
    if (
      isLocal &&
      state.measurement &&
      data.id === state.currentShape?.id &&
      (data.x2 !== state.renderedX || data.y2 !== state.renderedY)
    ) {
      state.renderedX = data.x2;
      state.renderedY = data.y2;
      state.measurement?.accept();
      state.measurement?.geometry();
    }
    return;
  }
  logFrontendEvent("error", "tool.shape.draw_invalid_type", {
    toolId: config.toolId,
    message: data,
  });
}

/**
 * @param {ShapeToolState} state
 * @param {number} x
 * @param {number} y
 * @param {MouseEvent | TouchEvent} evt
 */
export function pressShapeTool(state, x, y, evt) {
  evt.preventDefault();
  state.measurement?.finish("replaced", true);
  state.renderedX = state.endX = x;
  state.renderedY = state.endY = y;
  state.measurement = beginDrawingPerformance(
    state.config.toolId,
    evt,
    x,
    y,
    (pageX, pageY, time, received) => {
      observeShapeInput(
        state,
        state.coordinates.pageCoordinateToBoard(pageX),
        state.coordinates.pageCoordinateToBoard(pageY),
        undefined,
        time,
        received,
      );
    },
  );
  state.lastPos.x = x;
  state.lastPos.y = y;
  state.currentShape = {
    tool: state.tool,
    type: MutationType.CREATE,
    id: state.ids.generateCreatorID(
      CREATOR_PREFIX_BY_TOOL[state.config.toolId],
    ),
    color: state.preferences.getColor(),
    size: state.preferences.getSize(),
    opacity: state.preferences.getOpacity(),
    x,
    y,
    x2: x,
    y2: y,
  };
  state.writes.drawAndSend(state.currentShape);
}

/**
 * @param {ShapeToolState} state
 * @param {number} x
 * @param {number} y
 * @param {MouseEvent | TouchEvent | undefined} evt
 * @param {boolean} [force]
 */
export function moveShapeTool(state, x, y, evt, force = false) {
  const start = state.currentShape;
  if (!start) {
    evt?.preventDefault();
    return;
  }
  const now = performance.now();
  constrainEndPosition(state, x, y, evt);
  const { tool, endX: x2, endY: y2 } = state;
  const update =
    tool === TOOL_CODE_BY_ID["straight-line"]
      ? { type: MutationType.UPDATE, id: start.id, tool, x2, y2 }
      : {
          type: MutationType.UPDATE,
          id: start.id,
          tool,
          x: start.x,
          y: start.y,
          x2,
          y2,
        };
  state.measurement?.input(state.endX, state.endY, evt?.timeStamp ?? now, now);
  if (now - state.lastTime > 70 || force) {
    state.writes.drawAndSend(update);
    state.lastTime = now;
  } else {
    drawShapeTool(state, update, true);
  }
  evt?.preventDefault();
}

/**
 * @param {ShapeToolState} state
 * @param {number} x
 * @param {number} y
 */
export function releaseShapeTool(state, x, y) {
  moveShapeTool(state, x, y, undefined, true);
  state.measurement?.finish("release");
  state.measurement = null;
  state.currentShape = null;
}

/** @param {string} shapeId */
function createDeleteShapeMessage(shapeId) {
  return {
    tool: TOOL_CODE_BY_ID.eraser,
    type: MutationType.DELETE,
    id: shapeId,
  };
}

/** @param {ShapeToolState} state */
export function cancelShapeToolTouchGesture(state) {
  finishShapePerformance(state, "cancel");
  const shapeId = state.currentShape?.id;
  state.currentShape = null;
  if (!shapeId) return;
  const shape = state.board.svg.getElementById(shapeId);
  if (shape?.parentNode === state.board.drawingArea) {
    state.board.drawingArea.removeChild(shape);
  }
  state.writes.send(createDeleteShapeMessage(shapeId));
}

/** @param {ShapeToolState} state @param {number} x @param {number} y @param {ShapePointerEvent} evt */
function constrainEndPosition(state, x, y, evt) {
  state.endX = x;
  state.endY = y;
  const start = state.currentShape;
  if (!start) return;
  const mode = state.config.secondary;
  // A mode that can switch mid-drag needs the unsnapped pointer location.
  if (mode.duringDrag && evt) {
    state.secondary.active ||= evt.shiftKey;
    state.lastPos.x = x;
    state.lastPos.y = y;
  }
  if (state.secondary.active) mode.constrain(state, start, x, y);
}

/** @param {ShapeToolState} state @param {number} x @param {number} y @param {ShapePointerEvent} evt @param {number} time @param {number} received */
function observeShapeInput(state, x, y, evt, time, received) {
  constrainEndPosition(state, x, y, evt);
  state.measurement?.input(state.endX, state.endY, time, received);
}

/** @param {ShapeToolState} state @param {string} reason */
function finishShapePerformance(state, reason) {
  state.measurement?.finish(reason, true);
  state.measurement = null;
}
/** @param {ShapeToolState} state */
export function quitShapeTool(state) {
  finishShapePerformance(state, "tool-change");
}
/** @param {ShapeToolState} state */
export function disconnectShapeTool(state) {
  finishShapePerformance(state, "disconnect");
}
/** @param {ShapeToolState} state @param {{id?: string, parent?: string}} message */
export function rejectShapeMutation(state, message) {
  if (message.id === state.currentShape?.id)
    finishShapePerformance(state, "rejected");
}
/** @param {ShapeToolState} state @param {{type?: number, id?: string, _children?: {type?: number, id?: string}[]}} message */
export function shapeToolMessage(state, message) {
  if (message.type === MutationType.CLEAR)
    finishShapePerformance(state, "clear");
  if (
    message.type === MutationType.DELETE &&
    message.id === state.currentShape?.id
  )
    finishShapePerformance(state, "delete");
  for (const child of message._children ?? []) {
    if (
      child.type === MutationType.DELETE &&
      child.id === state.currentShape?.id
    )
      finishShapePerformance(state, "delete");
  }
}
