import {
  getMutationType,
  MutationType,
} from "../../client-data/js/message_tool_metadata.js";
import {
  BOARD_CAPABILITY,
  BOARD_CAPABILITY_FLAG_BY_CAPABILITY,
  TOOL_CODE_BY_ID,
} from "../../client-data/tools/manifest.js";
import { forbidden } from "../http/boundary_errors.mjs";
import { roleInBoard } from "./board_jwt.mjs";
import { isConfiguredModerator } from "./board_moderators.mjs";

/** @typedef {{AUTH_SECRET_KEY: string, BOARD_MODERATORS?: Map<string, Set<string>>, MODERATOR_REQUIRED_BOARDS?: string[]}} BoardCapabilityConfig */
/** @typedef {{name: string, readonly?: boolean, isReadOnly?: () => boolean}} BoardCapabilityBoard */
/** @typedef {{token?: string | null, userSecret?: string | null}} BoardCapabilityUserInfo */
/** @import { ModerationAccess } from "../persistence/moderation_store.mjs" */
/** @typedef {import("../../types/app-runtime").BoardCapabilities} BoardCapabilities */
/** @typedef {import("../../types/app-runtime").BoardCapability} BoardCapability */
/** @typedef {import("../../types/app-runtime").AppBoardState} RenderedBoardState */
/** @typedef {{tool?: unknown, type?: unknown, _children?: unknown}} CapabilityMessage */

const CURSOR_TOOL_CODE = TOOL_CODE_BY_ID.cursor;
const NO_MODERATION = { banExpiresAt: 0, temporaryModeratorExpiresAt: 0 };

/** @param {BoardCapabilityConfig} config @param {string} boardName */
export function requiresOnlineModerator(config, boardName) {
  return (
    config.MODERATOR_REQUIRED_BOARDS?.includes(boardName.toLowerCase()) === true
  );
}

/**
 * @param {BoardCapabilityBoard} board
 * @returns {boolean}
 */
function isBoardReadOnly(board) {
  if (typeof board.isReadOnly === "function") return board.isReadOnly();
  return board.readonly === true;
}

/**
 * @param {unknown} role
 * @returns {boolean}
 */
function isEditCapableRole(role) {
  return role === "editor" || role === "moderator";
}

/**
 * @param {unknown} role
 * @returns {boolean}
 */
function isClearCapableRole(role) {
  return role === "moderator";
}

/**
 * @param {BoardCapabilityConfig} config
 * @param {string} boardName
 * @param {BoardCapabilityUserInfo | undefined} userInfo
 * @returns {"moderator" | "editor" | "reader" | "forbidden"}
 */
function roleForBoard(config, boardName, userInfo) {
  if (isConfiguredModerator(config, boardName, userInfo?.userSecret))
    return "moderator";
  if (config.AUTH_SECRET_KEY === "") return "editor";
  const token = userInfo?.token;
  return token ? roleInBoard(config, token, boardName) : "forbidden";
}

/**
 * @param {BoardCapabilities} capabilities
 * @param {BoardCapability} capability
 * @returns {boolean}
 */
function capabilitiesGrant(capabilities, capability) {
  return capabilities[BOARD_CAPABILITY_FLAG_BY_CAPABILITY[capability]] === true;
}

/**
 * Creates a per-request/per-socket resolver so JWT verification happens once
 * for a board and the resulting compatibility role stays inside this module.
 *
 * The caller supplies absolute moderation expiries. Comparing them to the
 * clock here keeps both authorization and client refresh delays up to date.
 *
 * @param {{config: BoardCapabilityConfig, boardName: string, userInfo?: BoardCapabilityUserInfo, readModeration?: () => ModerationAccess, hasOnlineModerator?: () => boolean}} input
 * @returns {{
 *   canOpen: () => boolean,
 *   canBan: () => boolean,
 *   moderatorExpiresAt: () => number,
 *   canUnban: () => boolean,
 *   canGrantTemporaryModerator: () => boolean,
 *   canReport: () => boolean,
 *   resolveCapabilities: (board: BoardCapabilityBoard) => BoardCapabilities,
 *   boardState: (board: BoardCapabilityBoard) => RenderedBoardState,
 *   requireOpen: () => void,
 *   canApplyBoardMessage: (board: BoardCapabilityBoard, message: CapabilityMessage) => boolean,
 * }}
 */
function forBoard(input) {
  const jwtEnabled = input.config.AUTH_SECRET_KEY !== "";
  const role = roleForBoard(input.config, input.boardName, input.userInfo);
  const permanentModerator = isClearCapableRole(role);
  const moderatorRequired = requiresOnlineModerator(
    input.config,
    input.boardName,
  );
  const readModeration = input.readModeration || (() => NO_MODERATION);

  function moderationUnavailable() {
    return moderatorRequired && !input.hasOnlineModerator?.();
  }

  function moderatorExpiresAt() {
    return permanentModerator
      ? Infinity
      : readModeration().temporaryModeratorExpiresAt;
  }

  function readAccessState() {
    if (permanentModerator) {
      return { moderator: true, banned: false, refreshAfterMs: null };
    }
    const { banExpiresAt, temporaryModeratorExpiresAt } = readModeration();
    const now = Date.now();
    if (temporaryModeratorExpiresAt > now) {
      return {
        moderator: true,
        banned: false,
        refreshAfterMs: temporaryModeratorExpiresAt - now,
      };
    }
    const banned = banExpiresAt > now;
    return {
      moderator: false,
      banned,
      refreshAfterMs: banned ? banExpiresAt - now : null,
    };
  }

  function canBan() {
    return moderatorExpiresAt() > Date.now();
  }

  function canOpen() {
    return !jwtEnabled || role !== "forbidden" || canBan();
  }

  /**
   * Reporting is available to every board viewer except an identity with an
   * active moderation ban. Moderators retain their existing ban bypass.
   * Keeping this decision beside the other board permissions prevents callers
   * from inferring ban state from the broader edit flag.
   *
   * @returns {boolean}
   */
  function canReport() {
    return canOpen() && !readAccessState().banned;
  }

  /**
   * @param {BoardCapabilityBoard} board
   * @param {{moderator: boolean, banned: boolean}} accessState
   * @param {boolean} [unavailable]
   * @returns {BoardCapabilities}
   */
  function resolveCapabilitiesForAccessState(
    board,
    accessState,
    unavailable = moderationUnavailable(),
  ) {
    const readonly = isBoardReadOnly(board);
    if (!jwtEnabled && !accessState.moderator) {
      return {
        canOpen: true,
        canEdit: !unavailable && !readonly && !accessState.banned,
        canClear: false,
      };
    }

    const open =
      !jwtEnabled || role !== "forbidden" || accessState.moderator === true;
    return {
      canOpen: open,
      canEdit:
        open &&
        !unavailable &&
        !accessState.banned &&
        (!readonly || accessState.moderator || isEditCapableRole(role)),
      canClear: !unavailable && permanentModerator,
    };
  }

  /**
   * @param {BoardCapabilityBoard} board
   * @returns {BoardCapabilities}
   */
  function resolveCapabilities(board) {
    return resolveCapabilitiesForAccessState(board, readAccessState());
  }

  /**
   * @param {BoardCapabilityBoard} board
   * @returns {RenderedBoardState}
   */
  function boardState(board) {
    const accessState = readAccessState();
    const unavailable = moderationUnavailable();
    const capabilities = resolveCapabilitiesForAccessState(
      board,
      accessState,
      unavailable,
    );
    return {
      ...boardStateForCapabilities(board, capabilities),
      ...(unavailable ? { readonly: true, moderationUnavailable: true } : {}),
      canBan: accessState.moderator,
      canUnban: permanentModerator,
      canGrantTemporaryModerator: permanentModerator,
      canReport: capabilities.canOpen && !accessState.banned,
      ...(accessState.refreshAfterMs === null
        ? {}
        : { accessRefreshAfterMs: accessState.refreshAfterMs }),
    };
  }

  /**
   * @returns {void}
   */
  function requireOpen() {
    if (!canOpen()) throw forbidden("access_forbidden");
  }

  /**
   * @param {BoardCapabilityBoard} board
   * @param {CapabilityMessage} message
   * @returns {boolean}
   */
  function canApplyBoardMessage(board, message) {
    return canApplyBoardMessageWithCapabilities(
      resolveCapabilities(board),
      message,
    );
  }

  return {
    canOpen,
    canReport,
    resolveCapabilities,
    boardState,
    requireOpen,
    canApplyBoardMessage,
    canBan,
    moderatorExpiresAt,
    canUnban: () => permanentModerator,
    canGrantTemporaryModerator: () => permanentModerator,
  };
}

/**
 * @param {{config: BoardCapabilityConfig, board: BoardCapabilityBoard, userInfo?: BoardCapabilityUserInfo}} input
 * @returns {BoardCapabilities}
 */
function resolveCapabilities(input) {
  return forBoard({
    config: input.config,
    boardName: input.board.name,
    userInfo: input.userInfo,
  }).resolveCapabilities(input.board);
}

/**
 * @param {BoardCapabilityBoard} board
 * @param {BoardCapabilities} capabilities
 * @returns {RenderedBoardState}
 */
function boardStateForCapabilities(board, capabilities) {
  return {
    readonly: isBoardReadOnly(board),
    canEdit: capabilities.canEdit,
    canClear: capabilities.canClear,
    canWrite: capabilities.canEdit,
  };
}

/**
 * @param {BoardCapabilities} capabilities
 * @param {CapabilityMessage} message
 * @returns {boolean}
 */
function canApplyBoardMessageWithCapabilities(capabilities, message) {
  if (message.tool === CURSOR_TOOL_CODE) {
    return capabilitiesGrant(capabilities, BOARD_CAPABILITY.OPEN);
  }
  if (getMutationType(message) === MutationType.CLEAR) {
    return capabilitiesGrant(capabilities, BOARD_CAPABILITY.CLEAR);
  }
  return capabilitiesGrant(capabilities, BOARD_CAPABILITY.EDIT);
}

export {
  boardStateForCapabilities,
  canApplyBoardMessageWithCapabilities,
  forBoard,
  resolveCapabilities,
};
