/**
 *                        WHITEBOPHIR
 *********************************************************
 * @licstart  The following is the entire license notice for the
 *  JavaScript code in this page.
 *
 * Copyright (C) 2013  Ophir LOJKINE
 *
 *
 * The JavaScript code in this page is free software: you can
 * redistribute it and/or modify it under the terms of the GNU
 * General Public License (GNU GPL) as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option)
 * any later version.  The code is distributed WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE.  See the GNU GPL for more details.
 *
 * As additional permission under GNU GPL version 3 section 7, you
 * may distribute non-source (e.g., minimized or compacted) forms of
 * that code without the copy of the GNU GPL normally required by
 * section 4, provided you include this license notice and a URL
 * through which recipients can access the Corresponding Source.
 *
 * @licend
 */

import { CREATOR_PREFIX_BY_TOOL } from "../../js/creator_id.js";
import { VIEWPORT_LAYOUT_EVENT } from "../../js/board_viewport.js";
import { createBoardHtmlOverlay } from "../../js/board_html_overlay.js";
import { logFrontendEvent } from "../../js/frontend_logging.js";
import {
  clampSize,
  resolveMaxBoardSize,
  truncateText,
} from "../../js/message_common.js";
import { MutationType } from "../../js/mutation_type.js";
import { TOOL_CODE_BY_ID } from "../tool-order.js";
import { createPrivacyWarning } from "./privacy_warning.js";

/** @import { ToolBootContext, ToolRuntimeModules } from "../../../types/app-runtime" */
/** @typedef {(evt: Event | KeyboardEvent | FocusEvent) => void} TextChangeHandler */
/** @typedef {Omit<ReturnType<typeof createTextMessage>, "opacity"> & {opacity?: number}} TextCreateMessage */
/** @typedef {ReturnType<typeof updateTextMessage>} TextUpdateMessage */
/** @typedef {TextCreateMessage | TextUpdateMessage} TextMessage */
/** @typedef {{fontSize: number, caretColor: string, fontFamily?: string, fontStyle?: string, fontWeight?: string, letterSpacing?: string}} EditorMetrics */
/** @typedef {ReturnType<typeof createInitialState>} TextState */

function createInitialText() {
  return {
    x: 0,
    y: 0,
    size: 360,
    rawSize: 160,
    oldSize: 0,
    opacity: 1,
    color: "#000",
    id: "",
    sentText: "",
    lastSending: 0,
    timeout: /** @type {number | null} */ (null),
  };
}

/**
 * @param {ToolBootContext} ctx
 * @param {HTMLInputElement} input
 */
function createInitialState(ctx, input) {
  const state = {
    board: ctx.runtime.board,
    coordinates: ctx.runtime.coordinates,
    viewport: ctx.runtime.viewport,
    preferences: ctx.runtime.preferences,
    writes: ctx.runtime.writes,
    runtimeConfig: ctx.runtime.config,
    ids: ctx.runtime.ids,
    interaction: ctx.runtime.interaction,
    input,
    privacyWarning: createPrivacyWarning(ctx.runtime.i18n, input),
    editorOverlay: createBoardHtmlOverlay({
      board: ctx.runtime.board,
      viewport: ctx.runtime.viewport,
      element: input,
    }),
    curText: createInitialText(),
    active: false,
    layout: /** @type {EditorLayout | null} */ (null),
    editorPreview: ctx.runtime.createPreview({
      measure() {
        state.layout = measureEditor(state);
      },
      paint() {
        if (state.layout) paintEditor(state, state.layout);
      },
    }),
    boundTextChangeHandler: /** @type {TextChangeHandler} */ (() => {}),
    boundBlur: () => {},
  };
  return state;
}

const TEXT_INPUT_BORDER_PX = 1;
const TEXT_INPUT_CARET_ROOM_PX = 3;
const TEXT_INPUT_HORIZONTAL_PADDING_PX = 2;
const TEXT_INPUT_EXTRA_WIDTH_PX =
  TEXT_INPUT_HORIZONTAL_PADDING_PX * 2 +
  TEXT_INPUT_BORDER_PX * 2 +
  TEXT_INPUT_CARET_ROOM_PX;
const TEXT_INPUT_MIN_WIDTH_PX = 12;

/**
 * @param {TextState} state
 * @returns {void}
 */
function normalizeCurrentTextPosition(state) {
  const maxBoardSize = resolveMaxBoardSize(
    state.runtimeConfig.serverConfig.MAX_BOARD_SIZE,
  );
  state.curText.x = state.coordinates.toBoardCoordinate(state.curText.x);
  const normalizedY = state.coordinates.toBoardCoordinate(state.curText.y);
  state.curText.y = Math.min(
    Math.max(normalizedY, state.curText.size),
    maxBoardSize,
  );
}

const toolCode = TOOL_CODE_BY_ID["text"];

/**
 * @param {unknown} data
 * @returns {data is TextMessage}
 */
function isTextMessage(data) {
  if (!data || typeof data !== "object") return false;
  const message = /** @type {Partial<TextMessage>} */ (data);
  if (message.tool !== toolCode) return false;
  if (message.type === MutationType.CREATE) {
    return (
      typeof message.id === "string" &&
      typeof message.color === "string" &&
      typeof message.size === "number" &&
      typeof message.x === "number" &&
      typeof message.y === "number"
    );
  }
  return (
    message.type === MutationType.UPDATE &&
    typeof message.id === "string" &&
    typeof message.txt === "string"
  );
}

/**
 * @param {EventTarget | null} target
 * @returns {target is SVGTextElement & {id: string}}
 */
function isExistingTextElement(target) {
  return target instanceof SVGTextElement;
}

/**
 * @param {TextState} state
 * @returns {(SVGTextElement & {id: string}) | null}
 */
function getActiveTextElement(state) {
  if (!state.curText.id) return null;
  const elem = state.board.svg.getElementById(state.curText.id);
  return elem instanceof SVGTextElement
    ? /** @type {SVGTextElement & {id: string}} */ (elem)
    : null;
}

/**
 * @param {HTMLInputElement} input
 * @param {EditorMetrics} metrics
 */
function applyEditorMetrics(input, metrics) {
  input.size = 1;
  input.style.fontSize = `${metrics.fontSize}px`;
  input.style.lineHeight = `${metrics.fontSize}px`;
  input.style.caretColor = metrics.caretColor;
  input.style.fontFamily = metrics.fontFamily || "";
  input.style.fontStyle = metrics.fontStyle || "";
  input.style.fontWeight = metrics.fontWeight || "";
  input.style.letterSpacing = metrics.letterSpacing || "";
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function finiteNumber(value, fallback) {
  if (value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * @param {CSSStyleDeclaration} style
 * @returns {Pick<EditorMetrics, "fontFamily" | "fontStyle" | "fontWeight" | "letterSpacing">}
 */
function readTextFontMetrics(style) {
  return {
    fontFamily: style.getPropertyValue("font-family"),
    fontStyle: style.getPropertyValue("font-style"),
    fontWeight: style.getPropertyValue("font-weight"),
    letterSpacing: style.getPropertyValue("letter-spacing"),
  };
}

/**
 * Returns the CSS font size that makes the HTML input's text advance match
 * the SVG text advance. SVG bbox height is not reliable for caret metrics.
 *
 * @param {TextState} state
 * @param {SVGTextElement} textElement
 * @param {{width: number, height: number}} rect
 * @param {CSSStyleDeclaration} style
 * @returns {number}
 */
function readSvgEditorFontSize(state, textElement, rect, style) {
  const svgFontSize = finiteNumber(
    textElement.getAttribute("font-size"),
    state.curText.size,
  );
  const measuredTextLength =
    typeof textElement.getComputedTextLength === "function"
      ? textElement.getComputedTextLength()
      : 0;
  if (measuredTextLength > 0 && rect.width > 0) {
    return Math.max(1, (rect.width / measuredTextLength) * svgFontSize);
  }
  return Math.max(
    1,
    finiteNumber(
      Number.parseFloat(style.getPropertyValue("font-size")),
      state.viewport.boardCoordinateToLayout(svgFontSize),
    ),
  );
}

/**
 * Expands the visible SVG text bounds to include the input border, padding,
 * and a little room for the caret at the end of the line.
 *
 * @param {{left: number, top: number, width: number, height: number}} rect
 * @param {number} fontSize
 * @returns {{left: number, top: number, width: number, height: number}}
 */
function expandedEditorClientRect(rect, fontSize) {
  return {
    left: rect.left - TEXT_INPUT_HORIZONTAL_PADDING_PX - TEXT_INPUT_BORDER_PX,
    top: rect.top - TEXT_INPUT_BORDER_PX,
    width:
      Math.max(TEXT_INPUT_MIN_WIDTH_PX, rect.width) + TEXT_INPUT_EXTRA_WIDTH_PX,
    height: Math.max(fontSize, rect.height) + TEXT_INPUT_BORDER_PX * 2,
  };
}

/** @typedef {{rect: {left: number, top: number, width: number, height: number}, metrics: EditorMetrics}} EditorLayout */

/** Measure only the active SVG text. Empty text uses the insertion point
 * for placement but keeps the measured font when available.
 * @param {TextState} state
 * @returns {EditorLayout}
 */
function measureEditor(state) {
  const element = getActiveTextElement(state);
  const bounds = element?.getBoundingClientRect();
  const textRect = state.viewport.boardRectToLayoutRect({
    x: state.curText.x,
    y: state.curText.y - state.curText.size,
    width: 0,
    height: state.curText.size,
  });
  const height = Math.max(1, textRect.height);
  const fallback = {
    left:
      textRect.left - TEXT_INPUT_HORIZONTAL_PADDING_PX - TEXT_INPUT_BORDER_PX,
    top: textRect.top - TEXT_INPUT_BORDER_PX,
    width: TEXT_INPUT_MIN_WIDTH_PX + TEXT_INPUT_EXTRA_WIDTH_PX,
    height: height + TEXT_INPUT_BORDER_PX * 2,
  };
  if (!element || !bounds)
    return {
      rect: fallback,
      metrics: {
        fontSize: height,
        fontFamily: "serif",
        caretColor: state.curText.color || "#000",
      },
    };
  const style = getComputedStyle(element);
  const fontSize = readSvgEditorFontSize(state, element, bounds, style);
  return {
    rect:
      bounds.width > 0 && bounds.height > 0
        ? state.viewport.clientRectToLayoutRect(
            expandedEditorClientRect(bounds, fontSize),
          )
        : fallback,
    metrics: {
      fontSize,
      ...readTextFontMetrics(style),
      caretColor:
        style.getPropertyValue("fill") ||
        element.getAttribute("fill") ||
        state.curText.color ||
        "#000",
    },
  };
}

/** @param {TextState} state @param {EditorLayout} layout */
function paintEditor(state, layout) {
  applyEditorMetrics(state.input, layout.metrics);
  state.editorOverlay.syncLayoutRect(layout.rect);
}

/** @param {TextState} state */
function scheduleEditorLayout(state) {
  if (state.active) state.editorPreview.invalidate();
}

/** @param {TextState} state */
function blurEditor(state) {
  if (state.active) return;
  state.editorOverlay.hide();
  state.input.style.top = "-1000px";
}

/** @param {TextState} state */
function stopEdit(state) {
  state.privacyWarning.reset();
  state.input.removeEventListener("input", state.boundTextChangeHandler);
  state.input.removeEventListener("keyup", state.boundTextChangeHandler);
  state.input.removeEventListener("blur", state.boundTextChangeHandler);
  state.input.removeEventListener("blur", state.boundBlur);
  state.board.board.removeEventListener(
    VIEWPORT_LAYOUT_EVENT,
    state.editorPreview.invalidate,
  );
  state.editorPreview.cancel();
  if (state.curText.timeout !== null) {
    clearTimeout(state.curText.timeout);
    state.curText.timeout = null;
  }
  try {
    state.input.blur();
  } catch {
    /* Internet Explorer */
  }
  state.active = false;
  blurEditor(state);
  state.curText.id = "";
  state.curText.sentText = "";
  state.input.value = "";
}

/** @param {TextState} state */
function startEdit(state) {
  state.active = true;
  state.privacyWarning.update(state.input.value);
  // Focus requires the editor to be attached in the initiating gesture.
  paintEditor(state, measureEditor(state));
  state.board.board.addEventListener(
    VIEWPORT_LAYOUT_EVENT,
    state.editorPreview.invalidate,
  );
  state.input.focus();
  state.input.addEventListener("input", state.boundTextChangeHandler);
  state.input.addEventListener("keyup", state.boundTextChangeHandler);
  state.input.addEventListener("blur", state.boundTextChangeHandler);
  state.input.addEventListener("blur", state.boundBlur);
}

/**
 * @param {TextState} state
 * @param {SVGTextElement & {id: string}} elem
 */
function editOldText(state, elem) {
  state.curText.id = elem.id;
  state.curText.sentText = elem.textContent || "";
  state.curText.size =
    Number(elem.getAttribute("font-size")) || state.curText.size;
  state.curText.x = Number(elem.getAttribute("x")) || state.curText.x;
  state.curText.y = Number(elem.getAttribute("y")) || state.curText.y;
  state.curText.opacity = Number(elem.getAttribute("opacity")) || 1;
  state.curText.color = elem.getAttribute("fill") || "#000";
  state.input.value = elem.textContent || "";
  startEdit(state);
}

/** @param {TextState} state */
function createTextMessage(state) {
  return {
    tool: toolCode,
    type: MutationType.CREATE,
    id: state.curText.id,
    color: state.curText.color,
    size: state.curText.size,
    opacity: state.curText.opacity,
    x: state.curText.x,
    y: state.curText.y,
  };
}

/** @param {TextState} state */
function updateTextMessage(state) {
  return {
    tool: toolCode,
    type: MutationType.UPDATE,
    id: state.curText.id,
    txt: truncateText(state.input.value),
  };
}

/**
 * @param {TextState} state
 * @param {Event | KeyboardEvent | FocusEvent} evt
 */
function textChangeHandler(state, evt) {
  if (evt instanceof KeyboardEvent && evt.key === "Enter") {
    state.curText.y += 1.5 * state.curText.size;
    normalizeCurrentTextPosition(state);
    stopEdit(state);
    startEdit(state);
    return;
  }
  if (evt instanceof KeyboardEvent && evt.key === "Escape") {
    stopEdit(state);
    return;
  }
  const nextText = truncateText(state.input.value);
  if (state.input.value !== nextText) state.input.value = nextText;
  if (evt.type === "input") state.privacyWarning.update(nextText);
  if (state.curText.id === "" && nextText !== "") {
    if (!state.ids.alias) return;
    state.curText.id = state.ids.generateCreatorID(CREATOR_PREFIX_BY_TOOL.text);
    state.writes.drawAndSend(createTextMessage(state));
  }
  const activeTextElement = getActiveTextElement(state);
  if (activeTextElement) activeTextElement.textContent = nextText;
  scheduleEditorLayout(state);
  if (performance.now() - state.curText.lastSending <= 100) {
    if (state.curText.timeout !== null) clearTimeout(state.curText.timeout);
    state.curText.timeout = window.setTimeout(() => {
      textChangeHandler(state, evt);
    }, 500);
    return;
  }
  if (state.curText.id === "" || state.curText.sentText === nextText) return;
  state.writes.drawAndSend(updateTextMessage(state));
  state.curText.sentText = nextText;
  state.curText.lastSending = performance.now();
}

/**
 * @param {TextState} state
 * @param {string} id
 * @param {string} text
 */
function updateActiveEditorText(state, id, text) {
  if (!state.active || state.curText.id !== id) return;
  state.input.value = text;
  state.curText.sentText = text;
  state.privacyWarning.update(text);
  scheduleEditorLayout(state);
}

/**
 * @param {{tool?: unknown, type?: unknown, id?: unknown, transform?: unknown, _children?: unknown}} message
 * @param {number} type
 * @param {string} activeId
 * @returns {boolean}
 */
function messageTargetsActiveText(message, type, activeId) {
  if (message.type === type && message.id === activeId) {
    return true;
  }
  if (!Array.isArray(message._children)) return false;
  for (const child of message._children) {
    if (!child || typeof child !== "object") continue;
    const record = /** @type {{type?: unknown, id?: unknown}} */ (child);
    if (record.type === type && record.id === activeId) return true;
  }
  return false;
}

/**
 * @param {TextState} state
 * @param {TextCreateMessage} fieldData
 * @returns {SVGElement}
 */
function createTextField(state, fieldData) {
  const elem = state.board.createSVGElement("text");
  elem.id = fieldData.id;
  elem.setAttribute("x", String(fieldData.x || 0));
  elem.setAttribute("y", String(fieldData.y || 0));
  elem.setAttribute("font-size", String(fieldData.size || 0));
  elem.setAttribute("fill", fieldData.color || "#000");
  elem.setAttribute(
    "opacity",
    String(Math.max(0.1, Math.min(1, Number(fieldData.opacity) || 1))),
  );
  state.board.drawingArea.appendChild(elem);
  return elem;
}

/** @param {ToolBootContext} ctx */
export function boot(ctx) {
  const input = document.createElement("input");
  input.id = "textToolInput";
  input.type = "text";
  input.setAttribute("autocomplete", "off");
  const state = createInitialState(ctx, input);
  state.boundTextChangeHandler = (evt) => textChangeHandler(state, evt);
  state.boundBlur = () => blurEditor(state);
  return state;
}

/**
 * @param {TextState} state
 * @param {unknown} data
 * @param {boolean} isLocal
 */
export function draw(state, data, isLocal) {
  state.interaction.drawingEvent = true;
  if (!isTextMessage(data)) {
    logFrontendEvent("error", "tool.text.draw_invalid_type", {
      mutationType: /** @type {{type?: unknown}} */ (data)?.type,
      message: data,
    });
    return;
  }
  if (data.type === MutationType.CREATE) {
    createTextField(state, data);
    return;
  }
  if (data.type === MutationType.UPDATE) {
    const textField = document.getElementById(data.id);
    if (!textField || String(textField.tagName).toLowerCase() !== "text") {
      logFrontendEvent("warn", "tool.text.update_missing_target", {
        id: data.id,
      });
      return;
    }
    textField.textContent = data.txt;
    if (!isLocal) updateActiveEditorText(state, data.id, data.txt);
    return;
  }
}

/**
 * @param {TextState} state
 * @param {{tool?: unknown, type?: unknown, id?: unknown, txt?: unknown, transform?: unknown, _children?: unknown}} message
 */
export function onMessage(state, message) {
  if (!state.active) return;
  const activeId = state.curText.id;
  if (
    message.type === MutationType.CLEAR ||
    messageTargetsActiveText(message, MutationType.DELETE, activeId)
  ) {
    stopEdit(state);
    return;
  }
  if (
    message.tool === toolCode &&
    message.type === MutationType.UPDATE &&
    message.id === activeId &&
    typeof message.txt === "string"
  ) {
    updateActiveEditorText(state, activeId, message.txt);
    return;
  }
  if (
    message.tool === TOOL_CODE_BY_ID.hand &&
    messageTargetsActiveText(message, MutationType.UPDATE, activeId)
  ) {
    scheduleEditorLayout(state);
  }
}

/**
 * @param {TextState} state
 * @param {number} x
 * @param {number} y
 * @param {MouseEvent | TouchEvent} evt
 * @param {boolean} isTouchEvent
 */
export function press(state, x, y, evt, isTouchEvent) {
  void isTouchEvent;
  if (evt.target === state.input) return;
  if (isExistingTextElement(evt.target)) {
    editOldText(state, evt.target);
    evt.preventDefault();
    return;
  }
  state.curText.rawSize = state.preferences.getSize();
  state.curText.size = clampSize(Math.round(state.curText.rawSize * 1.5 + 120));
  state.curText.opacity = state.preferences.getOpacity();
  state.curText.color = state.preferences.getColor();
  state.curText.x = x;
  state.curText.y = y + state.curText.size / 2;
  normalizeCurrentTextPosition(state);
  stopEdit(state);
  startEdit(state);
  evt.preventDefault();
}

/** @param {TextState} state */
export function onstart(state) {
  state.curText.oldSize = state.preferences.getSize();
  state.preferences.setSize(state.curText.rawSize);
}

/** @param {TextState} state */
export function onquit(state) {
  stopEdit(state);
  state.preferences.setSize(state.curText.oldSize);
}

/**
 * @param {TextState} state
 * @param {{id?: string}} message
 */
export function onMutationRejected(state, message) {
  if (message.id === state.curText.id) {
    stopEdit(state);
  }
}
