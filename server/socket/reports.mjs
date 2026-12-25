import {
  consumeFixedWindowRateLimit,
  isRateLimitStateStale,
} from "../../client-data/js/rate_limit_common.js";
import { fingerprintUserId } from "../auth/user_secret_cookie.mjs";
import observability from "../observability/index.mjs";
import { privateInfoKind } from "../../client-data/tools/text/personal_information.js";
import {
  USER_GROUPS,
  canModerate,
  reportAction,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
import {
  MODERATION_DURATIONS,
  MODERATION_RULE_IDS,
} from "../../client-data/js/moderation_rules.js";
import {
  ModerationDisconnectSources,
  SocketEvents,
} from "../../client-data/js/socket_events.js";
import {
  capToMaxSize,
  pruneStaleEntries,
  touchExisting,
} from "./bounded_state_map.mjs";
import { getBoardUser, getBoardUserMap } from "./presence.mjs";
import { boardPermissionsForSocket } from "./policy.mjs";

const { logger, tracing } = observability;
const MODERATION_DISCONNECT_CLOSE_TIMEOUT_MS = 150;

/** @import { AppSocket, ModerationDisconnectPayload, ModerationDisconnectSource, ModerationStore, ReportUserPayload, ServerConfig } from "../../types/server-runtime.d.ts" */
/** @import { ReportBoardAck, UserReportedPayload } from "../../types/app-runtime.d.ts" */
/** @import { BoardUser } from "./presence.mjs" */
/** @typedef {{board: string, reporter_socket: string, reported_socket: string, reporter_ip: string, reported_ip: string, reporter_user_agent: string, reported_user_agent: string, reporter_language: string, reported_language: string, reporter_name: string, reported_name: string, banned: boolean}} UserReportLog */
/** @typedef {(socketId: string) => AppSocket | undefined} GetActiveSocket */
/** @typedef {(socket: AppSocket) => void} CloseSocket */
/** @typedef {{socket: AppSocket, boardName: string, message: unknown, config: ServerConfig, moderation: ModerationStore, now: number, getActiveSocket: GetActiveSocket, closeSocket: CloseSocket, onBansChanged: () => void}} ReportUserContext */

/** @type {UserReportLog | null} */
let lastUserReportLog = null;

const BOARD_REPORT_WINDOW_MS = 60 * 60 * 1000;
/** @type {Map<string, ReturnType<typeof consumeFixedWindowRateLimit>>} */
const boardReportsByIdentity = new Map();
/** @type {Map<string, ReturnType<typeof consumeFixedWindowRateLimit>>} */
const boardReportsByIp = new Map();

/**
 * Reporting budgets span boards and reconnects. Unlike drawing limits,
 * exceeding one only rejects the report.
 * @param {typeof boardReportsByIdentity} map
 * @param {string} key
 * @param {number} limit
 * @param {number} now
 */
function consumeBoardReportBudget(map, key, limit, now) {
  const previous = touchExisting(map, key);
  if (!previous) {
    pruneStaleEntries(
      map,
      (state) => isRateLimitStateStale(state, BOARD_REPORT_WINDOW_MS, now),
      16,
    );
  }
  const state = consumeFixedWindowRateLimit(
    previous,
    1,
    BOARD_REPORT_WINDOW_MS,
    now,
  );
  map.set(key, state);
  capToMaxSize(map, 4096);
  return state.count <= limit;
}

/**
 * @param {Pick<ReportUserContext, "socket" | "boardName" | "message" | "config" | "moderation" | "now">} context
 * @returns {ReportBoardAck}
 */
export function handleReportBoardMessage({
  socket,
  boardName,
  message,
  config,
  moderation,
  now,
}) {
  if (
    !message ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    Object.keys(message).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(message, "moderationRule") ||
    !("moderationRule" in message) ||
    typeof message.moderationRule !== "string" ||
    !MODERATION_RULE_IDS.has(message.moderationRule)
  ) {
    return { ok: false, reason: "invalid" };
  }
  const reporter = getBoardUser(boardName, socket.id);
  if (
    !socket.rooms.has(boardName) ||
    !reporter ||
    !boardPermissionsForSocket(
      config,
      boardName,
      socket,
      moderation,
      true,
    ).canReport()
  ) {
    return { ok: false, reason: "unavailable" };
  }
  const identity = fingerprintUserId(reporter.userSecret)?.toString("hex");
  if (!identity) return { ok: false, reason: "unavailable" };
  if (
    !consumeBoardReportBudget(boardReportsByIdentity, identity, 3, now) ||
    !consumeBoardReportBudget(boardReportsByIp, reporter.ip, 20, now)
  ) {
    return { ok: false, reason: "rate_limited" };
  }
  // The operator needs the canonical board name, never a URL or viewer credentials.
  logger.warn("board.reported", {
    board: boardName,
    moderationRule: message.moderationRule,
  });
  return { ok: true };
}

/**
 * Reject shapes and values the current role's UI cannot send.
 * @param {unknown} message
 * @param {import("../../client-data/js/moderation_groups.js").Group} actor
 * @returns {ReportUserPayload | null}
 */
function validateReportUserPayload(message, actor) {
  if (!message || typeof message !== "object" || Array.isArray(message))
    return null;
  const payload = /** @type {Record<string, unknown>} */ (message);
  if (
    !Object.prototype.hasOwnProperty.call(payload, "socketId") ||
    typeof payload.socketId !== "string" ||
    !payload.socketId
  )
    return null;
  const keyCount = Object.keys(payload).length;
  if (!canModerate(actor))
    return keyCount === 1 ? { socketId: payload.socketId } : null;
  if (
    keyCount !== 3 ||
    !Object.prototype.hasOwnProperty.call(payload, "banDurationMs") ||
    typeof payload.banDurationMs !== "number" ||
    !MODERATION_DURATIONS.has(payload.banDurationMs) ||
    payload.banDurationMs > USER_GROUPS[actor].maxBanDurationMs ||
    !Object.prototype.hasOwnProperty.call(payload, "moderationRule") ||
    typeof payload.moderationRule !== "string" ||
    !MODERATION_RULE_IDS.has(payload.moderationRule)
  )
    return null;
  return {
    socketId: payload.socketId,
    banDurationMs: payload.banDurationMs,
    moderationRule: payload.moderationRule,
  };
}

/**
 * @returns {void}
 */
function ignoreReportedUser(result = "ignored") {
  tracing.setActiveSpanAttributes({
    "wbo.board.result": result,
  });
}

/**
 * Creates an object with properties to log a user report.
 * @param {string} boardName
 * @param {BoardUser} reporter
 * @param {BoardUser} reported
 * @param {boolean} banned
 * @returns {UserReportLog}
 */
function buildUserReportLog(boardName, reporter, reported, banned) {
  return {
    board: boardName,
    reporter_socket: reporter.socketId,
    reported_socket: reported.socketId,
    reporter_ip: reporter.ip,
    reported_ip: reported.ip,
    reporter_user_agent: reporter.userAgent,
    reported_user_agent: reported.userAgent,
    reporter_language: reporter.language,
    reported_language: reported.language,
    reporter_name: reporter.generatedName,
    reported_name: reported.generatedName,
    banned,
  };
}

/**
 * @param {Pick<ReportUserContext, "boardName" | "config" | "moderation" | "getActiveSocket">} context
 * @param {UserReportedPayload} payload
 * @returns {boolean}
 */
function notifyBoardModeratorsOfReport(context, payload) {
  let notified = false;
  getBoardUserMap(context.boardName).forEach(function notifyUser(user) {
    const socket = context.getActiveSocket(user.socketId);
    if (
      !socket ||
      !socket.rooms.has(context.boardName) ||
      boardPermissionsForSocket(
        context.config,
        context.boardName,
        socket,
        context.moderation,
      ).group() !== UserGroup.MODERATOR
    ) {
      return;
    }
    socket.emit(SocketEvents.USER_REPORTED, payload);
    notified = true;
  });
  return notified;
}

/** Only accepted publications can trigger this server-owned alert. Never include
 * the detected personal information in notifications or logs.
 * @param {Pick<ReportUserContext, "socket" | "boardName" | "config" | "moderation" | "now" | "getActiveSocket">} context
 * @param {string} text
 */
export function reportPersonalInformation(context, text) {
  // Live text updates arrive while typing; do not flood moderators per keystroke.
  if (
    context.socket.personalInfoReportAt !== undefined &&
    context.now - context.socket.personalInfoReportAt < 60_000
  )
    return;
  if (privateInfoKind(text) === null) return;
  const user = getBoardUser(context.boardName, context.socket.id);
  if (!user) return;
  const notified = notifyBoardModeratorsOfReport(context, {
    reporterName: "",
    reportedName: user.name,
    automatic: true,
  });
  if (!notified) return;
  context.socket.personalInfoReportAt = context.now;
  logger.warn("user.auto_reported", {
    board: context.boardName,
    reported_socket: user.socketId,
    reported_name: user.generatedName,
    moderationRule: "personal_information",
  });
}

/**
 * @param {AppSocket} targetSocket
 * @param {CloseSocket} closeSocket
 * @param {{banDurationMs: number, source: ModerationDisconnectSource, moderationRule?: string}} details
 * @returns {void}
 */
function notifyModerationDisconnectThenClose(
  targetSocket,
  closeSocket,
  { banDurationMs, source, moderationRule },
) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timeout = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (timeout !== null) {
      clearTimeout(timeout);
      timeout = null;
    }
    closeSocket(targetSocket);
  };
  /** @type {ModerationDisconnectPayload} */
  const payload = {
    banDurationMs: Math.max(0, Math.floor(banDurationMs)),
    source,
  };
  if (moderationRule !== undefined) payload.moderationRule = moderationRule;
  targetSocket.emit(SocketEvents.MODERATION_DISCONNECT, payload, close);
  if (closed) return;
  timeout = setTimeout(close, MODERATION_DISCONNECT_CLOSE_TIMEOUT_MS);
  timeout.unref?.();
}

/**
 * @param {ReportUserContext} context
 * @returns {void}
 */
function handleReportUserMessage(context) {
  const { boardName, socket, config, moderation } = context;
  if (!socket.rooms.has(boardName)) {
    ignoreReportedUser();
    return;
  }

  const permissions = boardPermissionsForSocket(
    config,
    boardName,
    socket,
    moderation,
  );
  const actor = permissions.group();
  if (!permissions.canReport()) {
    ignoreReportedUser("blocked_reporter_ignored");
    return;
  }
  const message = validateReportUserPayload(context.message, actor);
  if (!message) {
    ignoreReportedUser("invalid_report_ignored");
    return;
  }
  const reporter = getBoardUser(boardName, socket.id);
  const reported = getBoardUser(boardName, message.socketId);
  if (!reporter || !reported) {
    ignoreReportedUser();
    return;
  }

  if (reporter.userSecret === reported.userSecret) {
    ignoreReportedUser("self_report_ignored");
    if (canModerate(actor)) {
      logger.warn("user.ban_skipped_self_report", {
        board: boardName,
        reporter_socket: reporter.socketId,
        reported_socket: reported.socketId,
        reporter_name: reporter.generatedName,
        reported_name: reported.generatedName,
      });
    }
    return;
  }

  const reportedSocket = context.getActiveSocket(reported.socketId);
  if (!reportedSocket || !reportedSocket.rooms.has(boardName)) {
    ignoreReportedUser("target_not_found");
    return;
  }
  const target = boardPermissionsForSocket(
    config,
    boardName,
    reportedSocket,
    moderation,
  ).group();
  const action = reportAction(actor, target);
  if (action === null) {
    ignoreReportedUser("protected_report_ignored");
    logger.warn("user.report_skipped_protected_target", {
      board: boardName,
      reporter_socket: reporter.socketId,
      reported_socket: reported.socketId,
      reporter_name: reporter.generatedName,
      reported_name: reported.generatedName,
    });
    return;
  }

  const { banDurationMs, moderationRule } = message;
  const banned = banDurationMs !== undefined && banDurationMs > 0;
  if (banned) {
    moderation.addBan(
      boardName,
      {
        name: reported.name,
        userSecret: reported.userSecret,
        ip: reported.ip,
        moderationRule,
      },
      context.now,
      banDurationMs,
      actor,
    );
  }
  if (action === "report") {
    tracing.setActiveSpanAttributes({
      "wbo.board.result": "reported",
      "user.name": reporter.generatedName,
      "wbo.reported_user.name": reported.generatedName,
    });
  }
  lastUserReportLog = buildUserReportLog(boardName, reporter, reported, banned);
  logger.warn("user.reported", lastUserReportLog);

  if (banDurationMs !== undefined) {
    if (banned) context.onBansChanged();
    notifyModerationDisconnectThenClose(reportedSocket, context.closeSocket, {
      banDurationMs,
      source: ModerationDisconnectSources.MODERATOR,
      moderationRule,
    });
    return;
  }

  notifyBoardModeratorsOfReport(context, {
    reporterName: reporter.name,
    reportedName: reported.name,
  });
  // Unestablished reporters also disconnect to discourage drive-by reports.
  context.closeSocket(socket);
  // New and previously banned users are peers regardless of their badge.
  if (canModerate(target)) return;
  const targetSocket = context.getActiveSocket(reported.socketId);
  if (targetSocket && targetSocket !== socket) {
    notifyModerationDisconnectThenClose(targetSocket, context.closeSocket, {
      banDurationMs: 0,
      source: ModerationDisconnectSources.PEER_REPORT,
    });
  }
}

/**
 * @returns {UserReportLog | null}
 */
function getLastUserReportLog() {
  return lastUserReportLog;
}

/**
 * @returns {void}
 */
function resetSocketReports() {
  lastUserReportLog = null;
  boardReportsByIdentity.clear();
  boardReportsByIp.clear();
}

export { getLastUserReportLog, handleReportUserMessage, resetSocketReports };
