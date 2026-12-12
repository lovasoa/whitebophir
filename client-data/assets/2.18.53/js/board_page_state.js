import { canonicalizeBoardName, isValidBoardName } from "./board_name.js";
import { errorLogFields, logFrontendEvent } from "./frontend_logging.js";

/** @typedef {import("../../types/app-runtime").AppBoardState} BoardState */

export const DEFAULT_BOARD_STATE = /** @type {BoardState} */ (
  Object.freeze({
    readonly: false,
    canEdit: true,
    canClear: false,
    canBan: false,
    canUnban: false,
    canGrantTemporaryModerator: false,
    canReport: true,
    canWrite: true,
  })
);

/**
 * @param {string} elementId
 * @returns {HTMLElement}
 */
export function getRequiredElement(elementId) {
  const element = document.getElementById(elementId);
  if (!element) throw new Error(`Missing required element: #${elementId}`);
  return element;
}

/**
 * @template T
 * @param {string} elementId
 * @param {T} fallback
 * @returns {T}
 */
export function parseEmbeddedJson(elementId, fallback) {
  const element = document.getElementById(elementId);
  const text =
    element?.textContent ??
    /** @type {{text?: string} | null} */ (element)?.text;
  if (!text) return fallback;
  try {
    return /** @type {T} */ (JSON.parse(text));
  } catch (error) {
    logFrontendEvent("warn", "boot.embedded_json_invalid", {
      elementId,
      ...errorLogFields(error),
    });
    return fallback;
  }
}

/**
 * @param {unknown} value
 * @returns {BoardState}
 */
export function normalizeBoardState(value) {
  if (!value || typeof value !== "object") {
    return DEFAULT_BOARD_STATE;
  }
  const state = /** @type {Partial<BoardState>} */ (value);
  const canEdit = state.canEdit === true || state.canWrite === true;
  const accessRefreshAfterMs =
    typeof state.accessRefreshAfterMs === "number" &&
    Number.isFinite(state.accessRefreshAfterMs) &&
    state.accessRefreshAfterMs >= 0
      ? Math.floor(state.accessRefreshAfterMs)
      : undefined;
  return {
    readonly: state.readonly === true,
    canEdit,
    ...(state.canUseRestrictedTools === false
      ? { canUseRestrictedTools: false }
      : {}),
    canClear: state.canClear === true,
    canBan: state.canBan === true,
    ...(state.group === undefined ? {} : { group: state.group }),
    canUnban: state.canUnban === true,
    canGrantTemporaryModerator: state.canGrantTemporaryModerator === true,
    canReport: state.canReport !== false,
    canWrite: canEdit,
    ...(state.moderationUnavailable === true
      ? { moderationUnavailable: true }
      : {}),
    ...(accessRefreshAfterMs === undefined ? {} : { accessRefreshAfterMs }),
  };
}

/**
 * @param {string} pathname
 * @returns {string}
 */
export function resolveBoardName(pathname) {
  const path = pathname.split("/");
  const encodedName = path[path.length - 1] || "";
  return decodeURIComponent(encodedName);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeRecentBoards(value) {
  if (!Array.isArray(value)) return [];
  const recentBoards = new Set();
  for (const name of value) {
    const boardName = canonicalizeBoardName(name);
    if (boardName !== "anonymous" && isValidBoardName(boardName)) {
      recentBoards.add(boardName);
      if (recentBoards.size === 20) break;
    }
  }
  return [...recentBoards];
}

/**
 * @param {unknown} storedBoards
 * @param {string} boardName
 * @returns {string[]}
 */
export function updateRecentBoards(storedBoards, boardName) {
  return normalizeRecentBoards([
    boardName,
    ...(Array.isArray(storedBoards) ? storedBoards : []),
  ]);
}

/**
 * @param {string} toolName
 * @param {string[]} blockedTools
 * @returns {boolean}
 */
export function isBlockedToolName(toolName, blockedTools) {
  if (toolName.includes(",")) {
    throw new Error("Tool Names must not contain a comma");
  }
  return blockedTools.includes(toolName);
}

/**
 * @template T
 * @param {{[name: string]: T[]}} pendingMessages
 * @param {string} toolName
 * @returns {T[]}
 */
export function drainPendingMessages(pendingMessages, toolName) {
  const pending = pendingMessages[toolName];
  if (!pending) return [];
  delete pendingMessages[toolName];
  return pending;
}
