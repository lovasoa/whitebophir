import * as socketIO from "socket.io";
import { normalizeNickname } from "../../client-data/js/nickname.js";
import { SocketEvents } from "../../client-data/js/socket_events.js";
import { fingerprintUserId } from "../auth/user_secret_cookie.mjs";
import { requiresModerationCoverage } from "../auth/board_capabilities.mjs";
import { BoardData } from "../board/data.mjs";
import { clearSaveTimeout, hasDirtyItems } from "../board/data_persistence.mjs";
import {
  deleteLoadedBoard,
  discardPinnedReplayBaselinesBefore,
  getLoadedBoard,
  getMinPinnedReplayBaselineSeq,
  getNextReplayPinExpiry,
  listLoadedBoards,
  resetBoardRegistry,
  setLoadedBoard,
} from "../board/registry.mjs";
import { getBoardSession } from "../board/session.mjs";
import observability from "../observability/index.mjs";
import {
  boardMutationTraceAttributes,
  handleBroadcastWriteMessage,
  shouldTraceBroadcast,
} from "./broadcasts.mjs";
import {
  boardPermissionsForSocket,
  clientIpFallback,
  getClientIp,
  normalizeBroadcastData,
} from "./policy.mjs";
import {
  boardUserDebugFields,
  buildUserId,
  buildUserName,
  cleanupBoardUserMap,
  clearBoardUsers,
  buildBoardUserRecord as createBoardUserRecord,
  emitBoardUsersToSocket,
  emitUserJoinedToBoard,
  emitUserUpdatedToBoard,
  ensureBoardUser,
  findBoardUsersBySecret,
  getBoardUserMap,
  nextModeratorExpiry,
  removeBoardUser,
  resetBoardUserMaps,
  updateBoardUserCapabilities,
  updateModerationPresence,
} from "./presence.mjs";
import {
  consumeFixedWindowRateLimit,
  countConstructiveActions,
  countDestructiveActions,
  countTextCreationActions,
  createRateLimitState,
  enforceBroadcastPreNormalization,
  limitSocketHandshakes,
  rateLimitTestInternals,
  resetRateLimitMaps as resetSocketRateLimitMaps,
} from "./rate_limits.mjs";
import {
  createConnectionReplayError,
  prepareConnectionReplay,
} from "./replay.mjs";
import {
  getLastUserReportLog as getLastSocketUserReportLog,
  handleReportBoardMessage,
  handleReportUserMessage,
  resetSocketReports,
} from "./reports.mjs";
import { getSocketUserSecret } from "./request.mjs";
import { handleSetTemporaryModeratorMessage } from "./temporary_moderator_actions.mjs";
import { handleTurnstileTokenMessage } from "./turnstile.mjs";

const { Server } = socketIO;
const { logger, metrics, tracing } = observability;
const HIDDEN_TAB_TIMEOUT_MS = 15 * 60 * 1000;

/** @import { AppSocket, MessageData, ModerationStore, NormalizedMessageData, ServerConfig, SetTemporaryModeratorPayload, TurnstileAckCallback } from "../../types/server-runtime.d.ts" */
/** @typedef {{type: number, fromSeq: number, seq: number, _children: NormalizedMessageData[]}} ConnectionReplayBatch */
/** @typedef {{ok: true, boardName: string, board: BoardData, baselineSeq: number, latestSeq: number, minReplayableSeq: number, replayBatch: ConnectionReplayBatch, outcome: "empty" | "replayed"} | {ok: false, reason: string, boardName?: string, baselineSeq?: number, latestSeq?: number, minReplayableSeq?: number, error?: unknown}} ConnectionReplayBootstrap */
/** @type {Map<string, AppSocket>} */
const activeSockets = new Map();
/** @type {Set<string>} */
const syncedPersistentSockets = new Set();
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const banExpiryTimers = new Map();
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const grantExpiryTimers = new Map();
let connectedUsersTotal = 0;
let invalidIpSourceLogged = false;
/** @type {import("socket.io").Server | undefined} */
let io;
let shuttingDown = false;
/**
 * @param {BoardData} board
 * @param {{[key: string]: unknown}=} extras
 * @returns {{[key: string]: unknown}}
 */
function boardDebugFields(board, extras) {
  return {
    board: board.name,
    "wbo.board.instance": board.instanceId,
    "wbo.board.seq": board.getSeq(),
    "wbo.board.persisted_seq": board.getPersistedSeq(),
    "wbo.board.min_replayable_seq": board.minReplayableSeq(),
    "wbo.board.has_persisted_baseline": board.hasPersistedBaseline,
    "wbo.board.users": board.users.size,
    ...(extras || {}),
  };
}
/**
 * Wraps a socket event handler with standard error logging and metrics.
 * @template {any[]} Args
 * @param {(...args: Args) => unknown} fn
 * @param {string=} eventName
 * @returns {(...args: Args) => Promise<unknown | undefined>}
 */
function wrapSocketEventHandler(fn, eventName) {
  return async function wrappedSocketEventHandler(...args) {
    const startedAt = eventName ? Date.now() : 0;
    /** @type {unknown} */
    let eventErrorType;
    const recordEventMetric = () => {
      if (!eventName) return;
      metrics.recordSocketEvent({
        event: eventName,
        durationMs: Date.now() - startedAt,
        errorType: eventErrorType,
      });
    };
    /**
     * @param {unknown} error
     */
    const logError = (error) => {
      eventErrorType = error;
      logger.error("socket.event_failed", {
        "wbo.socket.event": eventName,
        error: error,
      });
    };
    try {
      return await fn(...args);
    } catch (error) {
      logError(error);
      return undefined;
    } finally {
      recordEventMetric();
    }
  };
}

/**
 * Registers a socket event handler with standard error logging and metrics.
 * @template {any[]} Args
 * @param {AppSocket} socket
 * @param {string} eventName
 * @param {(...args: Args) => unknown} handler
 * @returns {void}
 */
function onSocketEvent(socket, eventName, handler) {
  socket.on(eventName, wrapSocketEventHandler(handler, eventName));
}

function updateLoadedBoardsGauge() {
  metrics.setLoadedBoards(listLoadedBoards().length);
}

function updateActiveSocketConnectionsGauge() {
  metrics.setActiveSocketConnections(activeSockets.size);
}

function updateConnectedUsersGauge() {
  metrics.setConnectedUsers(connectedUsersTotal);
}

/**
 * @param {BoardData} board
 * @returns {AppSocket[]}
 */
function detachBoardSockets(board) {
  const socketIds = [...board.users];
  board.users.clear();
  if (socketIds.length > 0) {
    connectedUsersTotal = Math.max(0, connectedUsersTotal - socketIds.length);
    updateConnectedUsersGauge();
  }
  clearBoardUsers(board.name);
  clearBoardBanExpiryTimer(board.name);
  clearBoardGrantExpiryTimer(board.name);
  /** @type {AppSocket[]} */
  const sockets = [];
  for (const socketId of socketIds) {
    const socket = activeSockets.get(socketId);
    if (socket) {
      sockets.push(socket);
      activeSockets.delete(socketId);
    }
    syncedPersistentSockets.delete(socketId);
  }
  updateActiveSocketConnectionsGauge();
  return sockets;
}

/**
 * @param {BoardData} board
 * @param {{
 *   actualFileSeq?: number,
 *   baselineSeq?: number,
 *   durationMs?: number,
 *   logEvent?: string,
 *   persistedFileSeq?: number,
 *   reason?: string,
 *   saveTargetSeq?: number,
 * }=} details
 * @returns {Promise<boolean>}
 */
async function dropLoadedBoardInstance(board, details) {
  const loadedBoard = getLoadedBoard(board.name);
  if (!loadedBoard) return false;
  const currentBoard = await loadedBoard;
  if (currentBoard !== board) return false;

  const socketsToDisconnect = detachBoardSockets(board);
  deleteLoadedBoard(board.name);
  updateLoadedBoardsGauge();
  board.dispose();

  logger.warn(
    details?.logEvent || "board.stale_instance_dropped",
    boardDebugFields(board, {
      "wbo.board.actual_file_seq": details?.actualFileSeq,
      "wbo.board.persisted_file_seq": details?.persistedFileSeq,
      "wbo.board.save_target_seq": details?.saveTargetSeq,
      "wbo.socket.baseline_seq": details?.baselineSeq,
      duration_ms: details?.durationMs,
      "wbo.board.disconnected_sockets": socketsToDisconnect.length,
      reason: details?.reason,
    }),
  );

  socketsToDisconnect.forEach((socket) => {
    socket.disconnect(true);
  });
  return true;
}

/**
 * @param {BoardData} board
 * @param {{
 *   actualFileSeq?: number,
 *   durationMs?: number,
 *   saveTargetSeq?: number,
 * }=} details
 * @returns {Promise<void>}
 */
async function handleStaleBoardSave(board, details) {
  await dropLoadedBoardInstance(board, {
    ...details,
    reason: "save_seq_mismatch",
  });
}

/**
 * @param {AppSocket} socket
 * @returns {void}
 */
function closeReportedSocket(socket) {
  // A transport close lets Socket.IO reconnect after moderation.
  const closeConnection = socket.client?.conn?.close;
  if (typeof closeConnection === "function") {
    closeConnection.call(socket.client.conn);
    return;
  }
  socket.disconnect(true);
}

/**
 * @param {string} socketId
 * @returns {AppSocket | undefined}
 */
function getActiveSocket(socketId) {
  return activeSockets.get(socketId);
}

/**
 * Publishes public ban details and schedules the next expiry without polling.
 * @param {BoardData} board
 * @param {ServerConfig} config
 * @param {ModerationStore} moderation
 * @returns {void}
 */
function emitBoardBans(board, config, moderation) {
  const boardName = board.name;
  clearBoardBanExpiryTimer(boardName);
  const now = Date.now();
  const bans = moderation.listBans(boardName, now);
  let hasListeners = false;
  for (const user of getBoardUserMap(boardName).values()) {
    const socket = activeSockets.get(user.socketId);
    if (!socket || !socket.rooms.has(boardName)) continue;
    hasListeners = true;
    socket.emit(SocketEvents.ACTIVE_BANS, bans);
  }
  if (!hasListeners || bans.length === 0) return;
  const nextExpiry = bans.reduce(
    (first, ban) => Math.min(first, ban.expiresAt),
    Infinity,
  );
  const timer = setTimeout(
    wrapSocketEventHandler(() => {
      refreshBoardAccess(board, config, moderation);
      emitBoardBans(board, config, moderation);
    }),
    Math.max(1, nextExpiry - now),
  );
  timer.unref?.();
  banExpiryTimers.set(boardName, timer);
}

/** @param {string} boardName */
function clearBoardBanExpiryTimer(boardName) {
  const timer = banExpiryTimers.get(boardName);
  if (timer) clearTimeout(timer);
  banExpiryTimers.delete(boardName);
}

function clearAccessExpiryTimers() {
  for (const timer of banExpiryTimers.values()) clearTimeout(timer);
  banExpiryTimers.clear();
  for (const timer of grantExpiryTimers.values()) clearTimeout(timer);
  grantExpiryTimers.clear();
}

/** @param {string} boardName */
function clearBoardGrantExpiryTimer(boardName) {
  const timer = grantExpiryTimers.get(boardName);
  if (timer) clearTimeout(timer);
  grantExpiryTimers.delete(boardName);
}

/** @param {BoardData} board @param {ServerConfig} config
 * @param {ModerationStore} moderation
 * @param {{moderationChanged?: boolean, userSecret?: string}} [options]
 */
function refreshBoardAccess(
  board,
  config,
  moderation,
  { moderationChanged = false, userSecret } = {},
) {
  const members = [];
  for (const user of getBoardUserMap(board.name).values()) {
    if (userSecret !== undefined && user.userSecret !== userSecret) continue;
    const socket = activeSockets.get(user.socketId);
    if (!socket || !socket.rooms.has(board.name)) continue;
    if (moderationChanged)
      socket.boardPermissionContext?.invalidateModeration();
    const permissions = boardPermissionsForSocket(
      config,
      board.name,
      socket,
      moderation,
    );
    members.push({ user, socket, permissions });
  }
  if (moderationChanged) {
    // Update coverage before reporting anyone's access.
    for (const { socket, permissions } of members) {
      updateModerationPresence(
        board.name,
        socket.id,
        permissions.moderationPresence(),
      );
    }
  }
  for (const { user, socket, permissions } of members) {
    if (!permissions.canOpen()) {
      socket.disconnect(true);
      continue;
    }
    const state = permissions.boardState(board);
    const changed = updateBoardUserCapabilities(user, state);
    socket.emit(SocketEvents.BOARDSTATE, state);
    if (changed) emitUserUpdatedToBoard(socket, board.name, user);
  }
  scheduleGrantExpiry(board, config, moderation);
}

/** @param {BoardData} board @param {ServerConfig} config @param {ModerationStore} moderation */
function scheduleGrantExpiry(board, config, moderation) {
  clearBoardGrantExpiryTimer(board.name);
  const now = Date.now();
  const nextExpiry = nextModeratorExpiry(board.name, now);
  if (!Number.isFinite(nextExpiry)) return;
  const timer = setTimeout(
    wrapSocketEventHandler(() => refreshBoardAccess(board, config, moderation)),
    Math.max(1, nextExpiry - now),
  );
  timer.unref?.();
  grantExpiryTimers.set(board.name, timer);
}

/** @param {BoardData} board @param {ServerConfig} config @param {ModerationStore} moderation */
function moderationPresenceChanged(board, config, moderation) {
  if (requiresModerationCoverage(config, board.name)) {
    refreshBoardAccess(board, config, moderation);
  } else {
    scheduleGrantExpiry(board, config, moderation);
  }
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {{[key: string]: any}} extras
 * @returns {{[key: string]: any}}
 */
function buildSocketLogInfo(socket, boardName, extras) {
  return {
    board: boardName,
    socket: socket.id,
    ...extras,
  };
}

/**
 * @param {string} eventName
 * @param {{[key: string]: unknown}=} extras
 * @returns {{[key: string]: unknown}}
 */
function socketTraceAttributes(eventName, extras) {
  return {
    "wbo.socket.event": eventName,
    ...extras,
  };
}

/**
 * @param {AppSocket} socket
 * @param {string} eventName
 * @param {string} reason
 * @param {{[key: string]: unknown}=} extras
 * @returns {void}
 */
function rejectSocketRequest(socket, eventName, reason, extras) {
  tracing.setActiveSpanAttributes({
    "wbo.board.result": "rejected",
    "wbo.rejection.reason": reason,
  });
  logger.warn("socket.request_rejected", {
    socket: socket.id,
    "wbo.socket.event": eventName,
    reason,
    ...(extras || {}),
  });
}

/**
 * @param {AppSocket} socket
 * @param {string} clientIp
 * @returns {string}
 */
function getSocketUserName(socket, clientIp) {
  return buildUserName(clientIp, getSocketUserSecret(socket));
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {ServerConfig} config
 * @returns {string}
 */
function resolveClientIp(socket, boardName, config) {
  try {
    return getClientIp(config, socket);
  } catch (err) {
    if (!invalidIpSourceLogged) {
      invalidIpSourceLogged = true;
      logger.warn(
        "socket.ip_resolve_failed",
        buildSocketLogInfo(socket, boardName, {
          error: err,
        }),
      );
    }
    return clientIpFallback(socket);
  }
}

/**
 * @param {any} app
 * @param {ServerConfig} config
 * @param {ModerationStore} moderation
 * @returns {Promise<import("socket.io").Server>}
 */
async function startIO(app, config, moderation) {
  shuttingDown = false;
  io = new Server(app, { path: "/socket.io" });
  io.engine.use(limitSocketHandshakes(config));
  io.use(
    (
      /** @type {AppSocket} */ socket,
      /** @type {(error?: Error) => void} */ next,
    ) => {
      prepareConnectionReplay(
        socket,
        config,
        moderation,
        getBoard,
        dropLoadedBoardInstance,
        boardDebugFields,
      )
        .then((replay) => {
          if (replay.ok === true) {
            socket.replayBootstrap = replay;
            next();
            return;
          }
          next(createConnectionReplayError(replay));
        })
        .catch((error) => {
          next(error instanceof Error ? error : new Error(String(error)));
        });
    },
  );
  io.on(
    "connection",
    wrapSocketEventHandler(function onConnection(socket) {
      return handleSocketConnection(socket, config, moderation);
    }, "connection"),
  );
  return io;
}

/** Returns a promise to a BoardData with the given name
 * @param {string} name
 * @param {ServerConfig} config
 * @returns {Promise<BoardData>}
 */
function getBoard(name, config) {
  const loadedBoard = getLoadedBoard(name);
  if (loadedBoard) {
    if (logger.isEnabled("debug")) {
      logger.debug("board.cache_hit", {
        board: name,
      });
    }
    return loadedBoard;
  } else {
    if (shuttingDown) throw new Error("Server is shutting down");
    const board = BoardData.load(name, config)
      .then((loaded) => {
        /**
         * @param {{actualFileSeq?: number, durationMs?: number, saveTargetSeq?: number}} details
         * @returns {Promise<void>}
         */
        loaded.onStaleSave = function onStaleSave(details) {
          return handleStaleBoardSave(loaded, details);
        };
        return loaded;
      })
      .catch((error) => {
        if (getLoadedBoard(name) === board) deleteLoadedBoard(name);
        updateLoadedBoardsGauge();
        throw error;
      });
    setLoadedBoard(name, board);
    updateLoadedBoardsGauge();
    if (logger.isEnabled("debug")) {
      logger.debug("board.cache_miss", {
        board: name,
      });
    }
    return board;
  }
}

const socketBroadcastRuntime = {
  getActiveSocket,
  getBoard,
  getSocketUserName,
  resolveClientIp,
  isSyncedPersistentSocket: function isSyncedPersistentSocket(
    /** @type {AppSocket} */ socket,
  ) {
    return syncedPersistentSockets.has(socket.id);
  },
};

/**
 * Executes on every new connection
 * @param {AppSocket} socket
 * @param {ConnectionReplayBootstrap & {ok: true}} replay
 * @param {ServerConfig} config
 * @param {ModerationStore} moderation
 * @returns {Promise<void>}
 */
async function bootstrapSocketBoard(socket, replay, config, moderation) {
  const { board, boardName } = replay;
  const replayCount = replay.replayBatch._children.length;
  return tracing.withActiveSpan(
    "socket.connect_board",
    {
      kind: tracing.SpanKind.INTERNAL,
      attributes: socketTraceAttributes("connect_board", {
        board: boardName,
      }),
    },
    async function traceConnectBoard() {
      if (!socket.rooms.has(boardName)) socket.join(boardName);
      if (logger.isEnabled("debug")) {
        logger.debug(
          "socket.board_bootstrap",
          boardDebugFields(board, {
            socket: socket.id,
            "wbo.socket.baseline_seq": replay.baselineSeq,
            "wbo.socket.latest_seq": replay.latestSeq,
          }),
        );
      }
      // Capabilities the joining socket has on this board. Reused both as the
      // socket's own BOARDSTATE and as the capabilities other users see for it.
      const permissions = boardPermissionsForSocket(
        config,
        boardName,
        socket,
        moderation,
      );
      const wasJoined = board.users.has(socket.id);
      board.users.add(socket.id);
      if (!wasJoined || !getBoardUserMap(boardName).has(socket.id)) {
        const presenceChanged = updateModerationPresence(
          boardName,
          socket.id,
          permissions.moderationPresence(),
        );
        const boardState = permissions.boardState(board);
        const user = ensureBoardUser(
          socket,
          boardName,
          config,
          resolveClientIp,
          boardState,
        );
        user.nickname = moderation.getNickname(user.userSecret, Date.now());
        if (!wasJoined) {
          connectedUsersTotal += 1;
          updateConnectedUsersGauge();
        }
        emitBoardUsersToSocket(socket, boardName);
        emitUserJoinedToBoard(socket, boardName, user);
        tracing.setActiveSpanAttributes({
          "user.name": user.generatedName,
          "wbo.board.users": board.users.size,
          "wbo.board.result": "success",
          "wbo.socket.replay.count": replayCount,
        });
        logger.info("board.joined", {
          board: boardName,
          socket: socket.id,
          "user.name": user.generatedName,
          "client.address": user.ip,
          users: board.users.size,
          "wbo.socket.replay.count": replayCount,
        });
        if (presenceChanged)
          moderationPresenceChanged(board, config, moderation);
      }
      socket.creatorFingerprint = fingerprintUserId(getSocketUserSecret(socket))
        ?.subarray(0, 8)
        .toString("base64url");
      socket.emit(SocketEvents.BOARDSTATE, {
        ...permissions.boardState(board),
        creatorFingerprint: socket.creatorFingerprint,
        serverTime: Date.now(),
      });
      syncedPersistentSockets.delete(socket.id);
      socket.emit(SocketEvents.BROADCAST, replay.replayBatch);
      syncedPersistentSockets.add(socket.id);
      if (socket.handshake.query.creatorFormat !== "2") {
        socket.emit(SocketEvents.MUTATION_REJECTED, {
          reason: "invalid_creator_id",
        });
      }
      // Refresh every peer: a connection can arrive before a due expiry callback.
      emitBoardBans(board, config, moderation);
      tracing.setActiveSpanAttributes({
        "wbo.socket.replay.outcome": replay.outcome,
        "wbo.socket.replay.count": replayCount,
        "wbo.socket.baseline_seq": replay.baselineSeq,
        "wbo.socket.latest_seq": replay.latestSeq,
      });
    },
  );
}

/**
 * Executes on every new connection
 * @param {AppSocket} socket
 * @param {ServerConfig} config
 * @param {ModerationStore} moderation
 */
async function handleSocketConnection(socket, config, moderation) {
  const replayBootstrap = /** @type {ConnectionReplayBootstrap | undefined} */ (
    socket.replayBootstrap
  );
  const replay =
    replayBootstrap?.ok === true
      ? replayBootstrap
      : await prepareConnectionReplay(
          socket,
          config,
          moderation,
          getBoard,
          dropLoadedBoardInstance,
          boardDebugFields,
        );
  if (replay.ok === false) {
    rejectSocketRequest(socket, "connection", replay.reason);
    socket.disconnect(true);
    return;
  }
  const { board, boardName } = replay;
  if (shuttingDown) {
    socket.disconnect(true);
    return;
  }
  // The handshake may have waited on disk while a grant was revoked.
  socket.boardPermissionContext?.invalidateModeration();
  if (
    !boardPermissionsForSocket(config, boardName, socket, moderation).canOpen()
  ) {
    rejectSocketRequest(socket, "connection", "access_forbidden");
    socket.disconnect(true);
    return;
  }
  if (requiresModerationCoverage(config, boardName)) {
    const userSecret = getSocketUserSecret(socket);
    let promoted;
    try {
      promoted = moderation.recordConnection(
        boardName,
        userSecret,
        resolveClientIp(socket, boardName, config),
        Date.now(),
      );
    } catch (error) {
      logger.error("reputation.connection_failed", { board: boardName, error });
      socket.disconnect(true);
      return;
    }
    socket.boardPermissionContext?.invalidateModeration();
    if (promoted)
      refreshBoardAccess(board, config, moderation, {
        moderationChanged: true,
        userSecret,
      });
  }
  activeSockets.set(socket.id, socket);
  updateActiveSocketConnectionsGauge();
  metrics.recordSocketConnection("connected");

  function publishBansChanged() {
    refreshBoardAccess(board, config, moderation, { moderationChanged: true });
    emitBoardBans(board, config, moderation);
  }

  onSocketEvent(
    socket,
    SocketEvents.SET_NICKNAME,
    (/** @type {unknown} */ payload, /** @type {unknown} */ ack) => {
      if (typeof ack !== "function") return;
      const user = getBoardUserMap(boardName).get(socket.id);
      if (
        !user ||
        !boardPermissionsForSocket(
          config,
          boardName,
          socket,
          moderation,
        ).canOpen()
      ) {
        ack({ ok: false, reason: "unavailable" });
        return;
      }
      const nickname = normalizeNickname(
        payload && typeof payload === "object" && "nickname" in payload
          ? payload.nickname
          : undefined,
      );
      if (nickname === undefined) {
        ack({ ok: false, reason: "invalid" });
        return;
      }
      let result;
      try {
        result = moderation.setNickname(user.userSecret, nickname, Date.now());
      } catch (error) {
        logger.error("nickname.save_failed", { error });
        ack({ ok: false, reason: "unavailable" });
        return;
      }
      if (result === "rate_limited" || result === "taken") {
        ack({ ok: false, reason: result });
        return;
      }
      if (result === "changed") {
        for (const match of findBoardUsersBySecret(user.userSecret)) {
          match.user.nickname = nickname;
          const peer = activeSockets.get(match.user.socketId);
          if (peer) emitUserUpdatedToBoard(peer, match.boardName, match.user);
        }
      }
      ack({ ok: true });
    },
  );

  // The browser only reports transitions. It need not run a timer while hidden.
  let hiddenTabTimer =
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined);
  onSocketEvent(
    socket,
    SocketEvents.TAB_HIDDEN,
    (/** @type {unknown} */ hidden) => {
      if (hidden === false) {
        clearTimeout(hiddenTabTimer);
        hiddenTabTimer = undefined;
      } else if (hidden === true && hiddenTabTimer === undefined) {
        hiddenTabTimer = setTimeout(
          () => socket.disconnect(true),
          HIDDEN_TAB_TIMEOUT_MS,
        );
        hiddenTabTimer.unref?.();
      }
    },
  );

  onSocketEvent(socket, "error", function onSocketError(error) {
    logger.error("socket.error", {
      socket: socket.id,
      error: error,
    });
  });

  onSocketEvent(
    socket,
    "turnstile_token",
    async function onTurnstileToken(
      /** @type {string} */ token,
      /** @type {TurnstileAckCallback | undefined} */ ack,
    ) {
      return tracing.withActiveSpan(
        "socket.turnstile_token",
        {
          kind: tracing.SpanKind.INTERNAL,
          attributes: socketTraceAttributes("turnstile_token"),
        },
        async function traceTurnstileToken() {
          const clientIp = resolveClientIp(socket, boardName, config);
          if (
            !enforceBroadcastPreNormalization({
              socket,
              boardName,
              data: undefined,
              clientIp,
              user: getBoardUserMap(boardName).get(socket.id),
              userName: getSocketUserName(socket, clientIp),
              now: Date.now(),
              config,
            })
          ) {
            return;
          }
          return handleTurnstileTokenMessage(
            socket,
            boardName,
            token,
            ack,
            config,
            resolveClientIp,
            getSocketUserName,
          );
        },
      );
    },
  );

  onSocketEvent(
    socket,
    "broadcast",
    async function onBroadcast(/** @type {MessageData | undefined} */ data) {
      const now = Date.now();
      const normalizedName = boardName;

      async function handleBroadcastWrite() {
        return handleBroadcastWriteMessage(
          socket,
          normalizedName,
          data,
          now,
          config,
          moderation,
          socketBroadcastRuntime,
        );
      }

      if (!shouldTraceBroadcast(data)) {
        return handleBroadcastWrite();
      }

      return tracing.withActiveSpan(
        "socket.broadcast_write",
        {
          kind: tracing.SpanKind.INTERNAL,
          attributes: boardMutationTraceAttributes(
            normalizedName,
            undefined,
            data,
          ),
        },
        handleBroadcastWrite,
      );
    },
  );

  onSocketEvent(
    socket,
    SocketEvents.REPORT_BOARD,
    (/** @type {unknown} */ message, /** @type {unknown} */ ack) => {
      if (typeof ack !== "function") return;
      ack(
        handleReportBoardMessage({
          socket,
          boardName,
          message,
          config,
          moderation,
          now: Date.now(),
        }),
      );
    },
  );

  onSocketEvent(
    socket,
    "report_user",
    function onReportUser(/** @type {unknown} */ message) {
      const normalizedName = boardName;
      return tracing.withActiveSpan(
        "socket.report_user",
        {
          kind: tracing.SpanKind.INTERNAL,
          attributes: socketTraceAttributes("report_user", {
            board: normalizedName,
          }),
        },
        function traceReportUser() {
          handleReportUserMessage({
            socket,
            boardName: normalizedName,
            message,
            config,
            moderation,
            now: Date.now(),
            getActiveSocket,
            closeSocket: closeReportedSocket,
            onBansChanged: publishBansChanged,
          });
        },
      );
    },
  );

  onSocketEvent(
    socket,
    SocketEvents.UNBAN_USER,
    function onUnbanUser(/** @type {unknown} */ message) {
      if (
        !message ||
        typeof message !== "object" ||
        Array.isArray(message) ||
        !("banId" in message) ||
        typeof message.banId !== "string" ||
        message.banId.length !== 36 ||
        !socket.rooms.has(boardName) ||
        !boardPermissionsForSocket(
          config,
          boardName,
          socket,
          moderation,
        ).canUnban()
      )
        return;
      const removed = moderation.revokeBan(
        boardName,
        message.banId,
        Date.now(),
      );
      if (!removed) return;
      publishBansChanged();
    },
  );

  onSocketEvent(
    socket,
    SocketEvents.SET_TEMPORARY_MODERATOR,
    function onSetTemporaryModerator(
      /** @type {SetTemporaryModeratorPayload | undefined} */ message,
    ) {
      return handleSetTemporaryModeratorMessage({
        socket,
        boardName,
        message,
        config,
        moderation,
        now: Date.now(),
        getActiveSocket,
        refreshAccess: () =>
          refreshBoardAccess(board, config, moderation, {
            moderationChanged: true,
          }),
      });
    },
  );

  onSocketEvent(
    socket,
    "disconnecting",
    async function onDisconnecting(/** @type {string} */ _reason) {
      clearTimeout(hiddenTabTimer);
      activeSockets.delete(socket.id);
      syncedPersistentSockets.delete(socket.id);
      updateActiveSocketConnectionsGauge();
      metrics.recordSocketConnection("disconnected");
      // Remove coverage synchronously, before waiting for the loaded board.
      const presenceChanged = removeBoardUser(socket, boardName);
      await Promise.all(
        [...socket.rooms].map(
          async function disconnectFrom(/** @type {string} */ room) {
            const boardPromise = getLoadedBoard(room);
            if (boardPromise) {
              const board = await boardPromise;
              if (logger.isEnabled("debug")) {
                logger.debug(
                  "socket.board_disconnecting",
                  boardDebugFields(board, {
                    socket: socket.id,
                  }),
                );
              }
              const removed = board.users.delete(socket.id);
              if (presenceChanged && !shuttingDown)
                moderationPresenceChanged(board, config, moderation);
              const userCount = board.users.size;
              if (removed) {
                connectedUsersTotal = Math.max(0, connectedUsersTotal - 1);
                updateConnectedUsersGauge();
              }
              if (logger.isEnabled("debug")) {
                logger.debug(
                  "socket.board_disconnected",
                  boardDebugFields(board, {
                    socket: socket.id,
                    "wbo.board.user_removed": removed,
                  }),
                );
              }
              if (userCount === 0) {
                clearBoardBanExpiryTimer(room);
                clearBoardGrantExpiryTimer(room);
                if (!shuttingDown) unloadBoard(room);
              }
            }
          },
        ),
      );
    },
  );

  await bootstrapSocketBoard(socket, replay, config, moderation);
}

/**
 * Unloads a board from memory.
 * @param {string} boardName
 **/
async function unloadBoard(boardName) {
  if (shuttingDown) return;
  const loadedBoard = getLoadedBoard(boardName);
  if (loadedBoard) {
    return tracing.withRecordingActiveSpan(
      "board.unload",
      {
        attributes: {
          board: boardName,
          "wbo.board.operation": "unload",
        },
      },
      async function traceBoardUnload() {
        const startedAt = Date.now();
        const board = await loadedBoard;
        if (shuttingDown) return;
        if (logger.isEnabled("debug")) {
          logger.debug("board.unload_started", boardDebugFields(board));
        }
        try {
          const saveResult = await board.save();
          if (shuttingDown) return;
          if (saveResult.status === "stale") {
            if (logger.isEnabled("debug")) {
              logger.debug("board.unload_stale", boardDebugFields(board));
            }
            return;
          }
          if (saveResult.status === "failed") {
            logger.warn(
              "board.unload_aborted_save_failed",
              boardDebugFields(board),
            );
            return;
          }
          if (board.users.size > 0) {
            if (logger.isEnabled("debug")) {
              logger.debug("board.unload_aborted", boardDebugFields(board));
            }
            return;
          }
          const minPinnedBaselineSeq = getMinPinnedReplayBaselineSeq(
            boardName,
            Date.now(),
          );
          if (
            minPinnedBaselineSeq !== null &&
            minPinnedBaselineSeq < board.getPersistedSeq()
          ) {
            const nextReplayPinExpiry = getNextReplayPinExpiry(
              boardName,
              Date.now(),
            );
            if (nextReplayPinExpiry !== null) {
              const retryDelayMs = Math.max(
                1,
                nextReplayPinExpiry - Date.now(),
              );
              setTimeout(() => {
                if (getLoadedBoard(boardName) === loadedBoard)
                  void unloadBoard(boardName);
              }, retryDelayMs).unref();
            }
            if (logger.isEnabled("debug")) {
              logger.debug(
                "board.unload_delayed_for_replay_pins",
                boardDebugFields(board, {
                  "wbo.board.min_pinned_baseline_seq": minPinnedBaselineSeq,
                }),
              );
            }
            return;
          }
          discardPinnedReplayBaselinesBefore(
            boardName,
            board.getPersistedSeq(),
            Date.now(),
          );
          board.dispose();
          if (logger.isEnabled("debug")) {
            logger.debug("board.unload_completed", boardDebugFields(board));
          }
          tracing.setActiveSpanAttributes({
            board: boardName,
            "wbo.board.result": "success",
          });
          metrics.recordBoardOperationDuration(
            "unload",
            boardName,
            (Date.now() - startedAt) / 1000,
          );
          deleteLoadedBoard(boardName);
          updateLoadedBoardsGauge();
        } catch (error) {
          tracing.recordActiveSpanError(error, {
            board: boardName,
            "wbo.board.result": "error",
          });
          metrics.recordBoardOperationDuration(
            "unload",
            boardName,
            (Date.now() - startedAt) / 1000,
            error,
          );
          throw error;
        }
      },
    );
  }
}

/**
 * @param {BoardData} board
 */
async function saveBoardForShutdown(board) {
  await getBoardSession(board).drain();
  clearSaveTimeout(board);
  let result;
  try {
    result = await board.save();
  } catch (error) {
    logger.warn("board.shutdown_save_retry", { board: board.name, error });
  }
  if (!result || result.status === "failed") result = await board.save();
  if (
    result.status === "failed" ||
    board.getSeq() !== board.getPersistedSeq() ||
    hasDirtyItems(board)
  ) {
    throw new Error(`Final SVG save returned ${result.status}`);
  }
}

/**
 * Persist and unload every loaded board.
 * @returns {Promise<void>}
 */
async function shutdownBoards() {
  const currentIo = io;
  shuttingDown = true;
  clearAccessExpiryTimers();
  io = undefined;
  if (currentIo) {
    currentIo.disconnectSockets(true);
    currentIo.engine.close();
  }
  const loadedBoards = listLoadedBoards();
  const results = await Promise.allSettled(
    loadedBoards.map(async (boardName) => {
      const board = await getLoadedBoard(boardName);
      if (!board) return;
      try {
        await saveBoardForShutdown(board);
      } finally {
        board.dispose();
      }
    }),
  );
  resetBoardRegistry();
  const failures = results.flatMap((result, index) => {
    if (result.status === "fulfilled") return [];
    const board = loadedBoards[index];
    logger.error("board.shutdown_save_failed", { board, error: result.reason });
    return [board];
  });
  if (failures.length > 0) {
    throw new Error(
      `Could not save boards on shutdown: ${failures.join(", ")}`,
    );
  }
}

export const __test = {
  buildBoardUserRecord: function buildBoardUserRecordForTest(
    /** @type {AppSocket} */ socket,
    /** @type {string} */ boardName,
    /** @type {ServerConfig} */ config,
    /** @type {number | undefined} */ now,
  ) {
    return createBoardUserRecord(
      socket,
      boardName,
      config,
      resolveClientIp,
      {
        canEdit: true,
        canClear: false,
        canBan: false,
        canGrantTemporaryModerator: false,
      },
      now,
    );
  },
  buildUserId,
  buildUserName,
  handleSocketConnection: function handleSocketConnectionForTest(
    /** @type {AppSocket} */ socket,
    /** @type {ServerConfig} */ config,
    /** @type {ModerationStore} */ moderation,
  ) {
    return handleSocketConnection(socket, config, moderation);
  },
  consumeFixedWindowRateLimit,
  countDestructiveActions,
  countConstructiveActions,
  countTextCreationActions,
  createRateLimitState,
  rateLimitTestInternals,
  getClientIp,
  normalizeBroadcastData,
  prepareConnectionReplay: function prepareConnectionReplayForTest(
    /** @type {AppSocket} */ socket,
    /** @type {ServerConfig} */ config,
    /** @type {ModerationStore} */ moderation,
  ) {
    return prepareConnectionReplay(
      socket,
      config,
      moderation,
      getBoard,
      dropLoadedBoardInstance,
      boardDebugFields,
    );
  },
  cleanupBoardUserMap,
  getBoardUserMap,
  boardUserDebugFields,
  getLoadedBoard: function getLoadedBoardForTest(/** @type {string} */ name) {
    return getLoadedBoard(name);
  },
  listLoadedBoards,
  getLastUserReportLog: function getLastUserReportLog() {
    return getLastSocketUserReportLog();
  },
  resetRateLimitMaps: function resetRateLimitMaps() {
    resetSocketRateLimitMaps();
    clearAccessExpiryTimers();
    resetBoardUserMaps();
    activeSockets.clear();
    syncedPersistentSockets.clear();
    connectedUsersTotal = 0;
    resetSocketReports();
    invalidIpSourceLogged = false;
    shuttingDown = false;
    io = undefined;
    resetBoardRegistry();
  },
};

export { shutdownBoards as shutdown, startIO as start };
