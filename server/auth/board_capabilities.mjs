import {
  getTool,
  getMutationType,
  MutationType,
} from "../../client-data/js/message_tool_metadata.js";
import {
  USER_GROUPS,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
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
/** @import { Group } from "../../client-data/js/moderation_groups.js" */
/** @typedef {import("../../types/app-runtime").BoardCapabilities} BoardCapabilities */
/** @typedef {import("../../types/app-runtime").BoardCapability} BoardCapability */
/** @typedef {import("../../types/app-runtime").AppBoardState} RenderedBoardState */
/** @typedef {{tool?: unknown, type?: unknown, _children?: unknown}} CapabilityMessage */
/** @typedef {{moderatorExpiresAt: number, earnedCoverageStartsAt: number}} ModerationPresence */

const CURSOR_TOOL_CODE = TOOL_CODE_BY_ID.cursor;
/** @type {ModerationAccess} */
const NO_MODERATION = { banExpiresAt: 0, temporaryModeratorExpiresAt: 0 };

/** @param {BoardCapabilityConfig} config @param {string} boardName */
export function requiresModerationCoverage(config, boardName) {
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
 * @param {{config: BoardCapabilityConfig, boardName: string, userInfo?: BoardCapabilityUserInfo, readModeration?: (withReputation: boolean) => ModerationAccess, hasModerationCoverage?: () => boolean}} input
 * @returns {{
 *   canOpen: () => boolean,
 *   group: () => Group,
 *   moderationPresence: () => ModerationPresence,
 *   canUnban: () => boolean,
 *   canGrantTemporaryModerator: () => boolean,
 *   canReport: () => boolean,
 *   resolveCapabilities: (board: BoardCapabilityBoard) => BoardCapabilities,
 *   boardState: (board: BoardCapabilityBoard) => RenderedBoardState,
 *   requireOpen: () => void,
 * }}
 */
function forBoard(input) {
  const jwtEnabled = input.config.AUTH_SECRET_KEY !== "";
  const role = roleForBoard(input.config, input.boardName, input.userInfo);
  const permanentModerator = role === "moderator";
  const coverageRequired = requiresModerationCoverage(
    input.config,
    input.boardName,
  );
  const readModeration = () =>
    input.readModeration?.(coverageRequired) ?? NO_MODERATION;

  function moderationUnavailable() {
    return coverageRequired && !input.hasModerationCoverage?.();
  }

  /** @returns {ModerationPresence} */
  function moderationPresence() {
    if (permanentModerator) {
      return { moderatorExpiresAt: Infinity, earnedCoverageStartsAt: Infinity };
    }
    const { banExpiresAt, temporaryModeratorExpiresAt, reputation } =
      readModeration();
    const hasEarnedCoverage =
      coverageRequired &&
      role !== "forbidden" &&
      USER_GROUPS[reputation ?? UserGroup.NEW].keepsBoardWritable === true;
    // A grant can expire while the socket still provides earned coverage.
    return {
      moderatorExpiresAt: temporaryModeratorExpiresAt,
      earnedCoverageStartsAt: hasEarnedCoverage ? banExpiresAt : Infinity,
    };
  }

  /** @returns {{group: Group, banned: boolean, refreshAfterMs: number | null}} */
  function readAccessState() {
    if (permanentModerator) {
      return {
        group: UserGroup.MODERATOR,
        banned: false,
        refreshAfterMs: null,
      };
    }
    const { banExpiresAt, temporaryModeratorExpiresAt, reputation } =
      readModeration();
    const now = Date.now();
    if (temporaryModeratorExpiresAt > now) {
      return {
        group: UserGroup.MODERATOR,
        banned: false,
        refreshAfterMs: temporaryModeratorExpiresAt - now,
      };
    }
    const banned = banExpiresAt > now;
    return {
      group: coverageRequired ? (reputation ?? UserGroup.NEW) : UserGroup.NEW,
      banned,
      refreshAfterMs: banned ? banExpiresAt - now : null,
    };
  }

  function canOpen() {
    return (
      role !== "forbidden" ||
      readModeration().temporaryModeratorExpiresAt > Date.now()
    );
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
   * @param {ReturnType<typeof readAccessState>} accessState
   * @param {boolean} [unavailable]
   * @returns {BoardCapabilities}
   */
  function resolveCapabilitiesForAccessState(
    board,
    accessState,
    unavailable = moderationUnavailable(),
  ) {
    const { group, banned } = accessState;
    const moderator = group === UserGroup.MODERATOR;
    const open = role !== "forbidden" || moderator;
    // A moderator joins the coverage index before their socket gets write access.
    const canDrawWithoutCoverage = !moderator && group >= UserGroup.SPROUT;
    const canEdit =
      open &&
      !banned &&
      (!unavailable || canDrawWithoutCoverage) &&
      (!isBoardReadOnly(board) ||
        moderator ||
        (jwtEnabled && role === "editor"));
    return {
      canOpen: open,
      canEdit,
      canUseRestrictedTools:
        canEdit && (!unavailable || group >= UserGroup.REGULAR),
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
    const { group } = accessState;
    const unavailable = moderationUnavailable();
    const capabilities = resolveCapabilitiesForAccessState(
      board,
      accessState,
      unavailable,
    );
    const readOnlyForModeration = unavailable && !capabilities.canEdit;
    return {
      readonly: isBoardReadOnly(board) || readOnlyForModeration,
      canEdit: capabilities.canEdit,
      canClear: capabilities.canClear,
      canWrite: capabilities.canEdit,
      ...(capabilities.canEdit && !capabilities.canUseRestrictedTools
        ? { canUseRestrictedTools: false }
        : {}),
      ...(readOnlyForModeration ? { moderationUnavailable: true } : {}),
      ...(coverageRequired ? { group } : {}),
      canBan: !accessState.banned && USER_GROUPS[group].maxBanDurationMs > 0,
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

  return {
    canOpen,
    canReport,
    resolveCapabilities,
    boardState,
    requireOpen,
    group: () => readAccessState().group,
    moderationPresence,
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
  if (!capabilities.canEdit) return false;
  if (capabilities.canUseRestrictedTools) return true;
  if (
    getTool(message.tool)?.requiredCapability ===
    BOARD_CAPABILITY.RESTRICTED_TOOLS
  )
    return false;
  // The Hand tool can also erase a selection through a batch of deletes.
  return (
    !Array.isArray(message._children) ||
    !message._children.some((child) => child?.type === MutationType.DELETE)
  );
}

export { canApplyBoardMessageWithCapabilities, forBoard, resolveCapabilities };
