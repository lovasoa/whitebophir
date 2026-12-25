import * as BoardMessageReplay from "./board_message_replay.js";
import { normalizeBoardState } from "./board_page_state.js";
import { getAuthoritativeBaselineUrl } from "./board_replay_module.js";
import {
  buildSocketParams,
  normalizeSocketIOExtraHeaders,
} from "./board_transport.js";
import { recordRateLimit } from "./drawing_performance.js";
import { getModerationRule } from "./moderation_rules.js";
import { ModerationDisconnectSources, SocketEvents } from "./socket_events.js";

/** @import { AppToolsState, BoardConnectionState, ModerationDisconnectPayload, SocketHeaders } from "../../types/app-runtime" */
/** @typedef {{banDurationMs: number, moderationRule?: string, source: import("../../types/app-runtime").ModerationDisconnectSource, acknowledged: boolean, disconnected: boolean}} PendingModerationDisconnect */
const ACCESS_REFRESH_GRACE_MS = 50;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_RESET_AFTER_MS = 30_000;
const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_BROWSER_TIMEOUT_MS = 2_147_483_647;
/** @type {Promise<typeof io> | null} */
let socketIoReady = null;

/**
 * @returns {Promise<typeof io>}
 */
function whenSocketIoReady() {
  if (typeof io !== "undefined") return Promise.resolve(io);
  if (socketIoReady) return socketIoReady;

  socketIoReady = new Promise((resolve, reject) => {
    const script = document.getElementById("socketio-client");
    if (!(script instanceof HTMLScriptElement)) {
      reject(new Error("Missing Socket.IO client script."));
      return;
    }
    script.addEventListener(
      "load",
      () => {
        if (typeof io !== "undefined") {
          resolve(io);
        } else {
          reject(
            new Error("Socket.IO client script loaded without global io."),
          );
        }
      },
      { once: true },
    );
    script.addEventListener(
      "error",
      () => reject(new Error("Socket.IO client script failed to load.")),
      { once: true },
    );
  });
  return socketIoReady;
}

/**
 * @param {unknown} payload
 * @returns {ModerationDisconnectPayload}
 */
export function normalizeModerationDisconnectPayload(payload) {
  /** @type {Record<string, unknown> | null} */
  const payloadRecord =
    payload !== null && typeof payload === "object"
      ? /** @type {Record<string, unknown>} */ (payload)
      : null;
  const hasExplicitBanDuration =
    payloadRecord !== null &&
    Object.prototype.hasOwnProperty.call(payloadRecord, "banDurationMs");
  const rawDuration = payloadRecord?.banDurationMs;
  const raw = typeof rawDuration === "number" ? rawDuration : 0;
  const moderationRule =
    payloadRecord !== null && "moderationRule" in payloadRecord
      ? getModerationRule(
          typeof payloadRecord.moderationRule === "string"
            ? payloadRecord.moderationRule
            : undefined,
        )?.id
      : undefined;
  const source =
    payloadRecord !== null &&
    payloadRecord.source === ModerationDisconnectSources.PEER_REPORT &&
    hasExplicitBanDuration &&
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration === 0 &&
    !("moderationRule" in payloadRecord)
      ? ModerationDisconnectSources.PEER_REPORT
      : ModerationDisconnectSources.MODERATOR;
  return {
    banDurationMs:
      Number.isFinite(raw) && raw > 0 ? Math.max(0, Math.floor(raw)) : 0,
    source,
    ...(moderationRule === undefined ? {} : { moderationRule }),
  };
}

/**
 * @param {ModerationDisconnectPayload} notice
 * @returns {{kind: "ban" | "report" | "warning", titleKey: string, messageKey: string}}
 */
export function getModerationDisconnectNoticeDescriptor(notice) {
  if (notice.source === ModerationDisconnectSources.PEER_REPORT) {
    return {
      kind: "report",
      titleKey: "peer_report_disconnect_title",
      messageKey: "peer_report_disconnect_body",
    };
  }
  return notice.banDurationMs > 0
    ? {
        kind: "ban",
        titleKey: "moderation_ban_title",
        messageKey: "moderation_ban_body",
      }
    : {
        kind: "warning",
        titleKey: "moderation_warning_title",
        messageKey: "moderation_warning_body",
      };
}

/**
 * Keeps access-refresh timers inside the browser's reliable timeout range.
 * Invalid server state cancels an existing timer instead of causing a rapid
 * reconnect loop.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeAccessRefreshDelayMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.min(
    Math.floor(value),
    MAX_BROWSER_TIMEOUT_MS - ACCESS_REFRESH_GRACE_MS,
  );
}

/**
 * @param {(level: "error" | "log" | "warn", event: string, fields?: {[key: string]: unknown}) => void} logBoardEvent
 * @returns {SocketHeaders | null}
 */
export function readSocketIOExtraHeaders(logBoardEvent) {
  let socketIOExtraHeaders = normalizeSocketIOExtraHeaders(
    window.socketio_extra_headers,
  );
  if (!socketIOExtraHeaders) {
    try {
      const storedHeaders = sessionStorage.getItem("socketio_extra_headers");
      if (storedHeaders) {
        socketIOExtraHeaders = normalizeSocketIOExtraHeaders(
          JSON.parse(storedHeaders),
        );
      }
    } catch (err) {
      logBoardEvent("warn", "boot.socket_headers_load_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (socketIOExtraHeaders) {
    window.socketio_extra_headers = socketIOExtraHeaders;
  }
  return socketIOExtraHeaders;
}

export class ConnectionModule {
  /**
   * @param {() => AppToolsState} getTools
   * @param {(level: "error" | "log" | "warn", event: string, fields?: {[key: string]: unknown}) => void} logBoardEvent
   */
  constructor(getTools, logBoardEvent) {
    this.getTools = getTools;
    this.logBoardEvent = logBoardEvent;
    this.socket = null;
    this.generation = 0;
    this.starting = /** @type {Promise<void> | null} */ (null);
    this.reconnectTimerId = 0;
    this.reconnectAttempts = 0;
    this.reconnectOnVisibleAt = /** @type {number | null} */ (null);
    this.reloadRequired = false;
    this.state = /** @type {BoardConnectionState} */ ("idle");
    this.hasConnectedOnce = false;
    this.socketIOExtraHeaders = /** @type {SocketHeaders | null} */ (null);
    this.pendingModerationDisconnect =
      /** @type {PendingModerationDisconnect | null} */ (null);
    this.accessRefreshTimerId = /** @type {number | null} */ (null);
  }

  cancelAccessRefresh() {
    if (this.accessRefreshTimerId === null) return;
    window.clearTimeout(this.accessRefreshTimerId);
    this.accessRefreshTimerId = null;
  }

  /**
   * Schedules one authoritative access refresh at the server-provided ban
   * boundary. Every newer board state replaces the timer; unrestricted state
   * cancels it. A short grace avoids reconnecting just before server expiry.
   *
   * @param {unknown} refreshAfterMs
   */
  scheduleAccessRefresh(refreshAfterMs) {
    this.cancelAccessRefresh();
    const delayMs = normalizeAccessRefreshDelayMs(refreshAfterMs);
    if (delayMs === null) return;
    this.accessRefreshTimerId = window.setTimeout(() => {
      this.accessRefreshTimerId = null;
      this.logBoardEvent("log", "access.expiry_refresh", { delayMs });
      this.start();
    }, delayMs + ACCESS_REFRESH_GRACE_MS);
  }

  /** @param {number} [delayMs] */
  scheduleSocketReconnect(delayMs) {
    if (this.reloadRequired || this.reconnectTimerId) return;
    this.cancelAccessRefresh();
    if (document.hidden) {
      this.reconnectOnVisibleAt = performance.now() + (delayMs ?? 0);
      return;
    }
    const synchronizedAt = this.getTools().replay.synchronizedAt;
    if (
      synchronizedAt !== null &&
      performance.now() - synchronizedAt >= RECONNECT_RESET_AFTER_MS
    ) {
      this.reconnectAttempts = 0;
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.suspendUntilReload();
      return;
    }
    const retryDelay =
      delayMs ?? INITIAL_RECONNECT_DELAY_MS * 2 ** this.reconnectAttempts;
    this.reconnectTimerId = window.setTimeout(() => {
      this.reconnectTimerId = 0;
      if (document.hidden) {
        this.reconnectOnVisibleAt = performance.now();
        return;
      }
      this.reconnectAttempts++;
      this.start();
    }, retryDelay);
  }

  handleVisibilityChange() {
    if (this.socket?.connected)
      this.socket.emit(SocketEvents.TAB_HIDDEN, document.hidden);
    if (!document.hidden && this.reconnectOnVisibleAt !== null) {
      const delay = Math.max(0, this.reconnectOnVisibleAt - performance.now());
      this.reconnectOnVisibleAt = null;
      this.scheduleSocketReconnect(delay);
    }
  }

  /** @param {PendingModerationDisconnect} notice */
  resumeAfterModerationDisconnect(notice) {
    if (this.pendingModerationDisconnect !== notice) return;
    if (!notice.acknowledged || !notice.disconnected) return;
    this.pendingModerationDisconnect = null;
    this.scheduleSocketReconnect(0);
  }

  start() {
    if (this.reloadRequired) return;
    if (document.hidden) {
      this.reconnectOnVisibleAt ??= performance.now();
      return;
    }
    if (this.starting) return this.starting;
    window.clearTimeout(this.reconnectTimerId);
    this.reconnectOnVisibleAt = null;
    const Tools = this.getTools();
    Tools.ids?.clearCreatorIdentity?.();
    if (this.socket)
      Tools.replay.beginAuthoritativeResync({
        preserveBufferedWrites: Tools.writes.isWritePaused(),
      });
    const generation = ++this.generation;
    this.socket?.disconnect?.();
    this.socket = null;
    this.reconnectTimerId = 0;
    this.state = "connecting";
    Tools.replay.synchronizedAt = null;
    Tools.replay.awaitingSnapshot = true;
    Tools.presence.clearConnectedUsers();

    this.starting = (async () => {
      if (Tools.dom.status !== "attached") {
        this.scheduleSocketReconnect();
        return;
      }
      if (Tools.replay.refreshBaselineBeforeConnect) {
        try {
          await Tools.replay.refreshAuthoritativeBaseline();
          if (generation !== this.generation) return;
          Tools.replay.refreshBaselineBeforeConnect = false;
        } catch (error) {
          if (generation !== this.generation) return;
          const nextReconnectDelayMs = 1000;
          this.logBoardEvent("warn", "replay.baseline_refresh_failed", {
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            baselineUrl: getAuthoritativeBaselineUrl(),
            nextReconnectDelayMs,
            navigatorOnline: navigator.onLine,
            documentVisibility: document.visibilityState,
            incomingBroadcastQueue: Tools.replay.incomingBroadcastQueue.length,
            bufferedWrites: Tools.writes.bufferedWrites.length,
            optimisticJournalSize: Tools.optimistic.journal.size(),
            pendingPreSnapshotMessages: Tools.replay.preSnapshotMessages.length,
          });
          this.scheduleSocketReconnect(nextReconnectDelayMs);
          return;
        }
      }

      const socketParams = buildSocketParams(
        window.location.pathname,
        this.socketIOExtraHeaders,
        Tools.identity.token,
        Tools.identity.boardName,
        {
          baselineSeq: String(Tools.replay.authoritativeSeq),
          creatorFormat: "2",
          tool: Tools.preferences.initial.tool,
          color: Tools.preferences.getColor(),
          size: String(Tools.preferences.getSize()),
        },
      );

      const ioClient = await whenSocketIoReady();
      if (generation !== this.generation) return;
      if (document.hidden) {
        this.reconnectOnVisibleAt ??= performance.now();
        return;
      }
      const socket = ioClient.connect("", socketParams);
      this.socket = socket;

      /**
       * Ignore events from a superseded connection or replay generation.
       * @type {import("../../types/app-runtime").AppSocket["on"]}
       * @param {string} event
       * @param {(...args: unknown[]) => void} handler
       */
      const on = (event, handler) => {
        socket.on(
          event,
          (/** @type {unknown} */ payload, /** @type {unknown} */ ack) => {
            if (generation === this.generation && socket === this.socket)
              handler(payload, ack);
          },
        );
      };

      // Receive draw instructions from the server.
      on(SocketEvents.CONNECT, () => {
        const hadConnectedBefore = Tools.connection.hasConnectedOnce;
        Tools.connection.state = "connected";
        this.logBoardEvent(
          "log",
          hadConnectedBefore ? "socket.reconnected" : "socket.connected",
        );
        Tools.connection.hasConnectedOnce = true;
        if (document.hidden) socket.emit(SocketEvents.TAB_HIDDEN, true);
        Tools.status.syncWriteStatusIndicator();
      });
      on(SocketEvents.BROADCAST, (msg) => {
        Tools.replay.enqueueIncomingBroadcast(msg);
      });
      on(SocketEvents.BOARDSTATE, (boardState) => {
        if (
          typeof boardState?.creatorFingerprint === "string" &&
          typeof boardState.serverTime === "number"
        ) {
          Tools.ids?.setCreatorIdentity?.(
            boardState.creatorFingerprint,
            boardState.serverTime,
          );
        }
        Tools.access.applyBoardState(normalizeBoardState(boardState));
      });
      on(SocketEvents.MUTATION_REJECTED, (payload) => {
        if (payload.clientMutationId) {
          // Rollback already removed dependent writes. Keep the original error visible.
          if (!Tools.writes.resolveBufferedWrite(payload.clientMutationId))
            return;
          Tools.optimistic.rejectMutation(
            payload.clientMutationId,
            payload.reason,
          );
        }
        if (
          payload.reason === "creator_id_time" &&
          typeof payload.serverTime === "number"
        ) {
          Tools.ids.setCreatorIdentity(Tools.ids.alias, payload.serverTime);
          Tools.status.showBoardStatus(
            {
              hidden: false,
              state: "paused",
              title: Tools.i18n.t("creator_id_time_error"),
              detail: "",
            },
            8000,
          );
        } else if (payload.reason === "invalid_creator_id") {
          Tools.status.showReloadNotice("creator_id_reload_error");
        } else {
          Tools.status.showUnknownMutationError(payload.reason);
        }
      });
      on(SocketEvents.CONNECT_ERROR, (error) => {
        const data = error.data;
        const reason = data?.reason || error.message || "connect_error";
        this.logBoardEvent("warn", "socket.connect_error", {
          reason,
          ...(data?.latestSeq === undefined
            ? {}
            : { latestSeq: data.latestSeq }),
          ...(data?.minReplayableSeq === undefined
            ? {}
            : { minReplayableSeq: data.minReplayableSeq }),
          authoritativeSeq: Tools.replay.authoritativeSeq,
        });
        Tools.connection.state = "disconnected";
        if (reason === "cookie_required") {
          this.suspendUntilReload("cookie_required");
          return;
        }
        // Socket.IO forwards the failed HTTP polling request with this error.
        if (
          error.description === 429 &&
          error.context instanceof XMLHttpRequest
        ) {
          const retryAfter = error.context.getResponseHeader("Retry-After");
          const retryAfterMs =
            retryAfter && /^\d+$/.test(retryAfter)
              ? normalizeAccessRefreshDelayMs(Number(retryAfter) * 1000)
              : null;
          if (retryAfterMs !== null) {
            this.socket = null;
            socket.disconnect?.();
            this.scheduleSocketReconnect(retryAfterMs);
            if (!this.reloadRequired) {
              Tools.status.showRateLimitNotice("", retryAfterMs);
            }
            return;
          }
        }
        if (reason === "baseline_not_replayable") {
          this.logBoardEvent("warn", "replay.baseline_not_replayable", {
            authoritativeSeq: Tools.replay.authoritativeSeq,
            latestSeq: BoardMessageReplay.normalizeSeq(data?.latestSeq),
            minReplayableSeq: BoardMessageReplay.normalizeSeq(
              data?.minReplayableSeq,
            ),
          });
          Tools.replay.beginAuthoritativeResync();
          if (socket === Tools.connection.socket) {
            Tools.connection.socket = null;
            socket.disconnect?.();
          }
        }
        this.scheduleSocketReconnect();
      });
      on(SocketEvents.ACTIVE_BANS, (bans) => {
        Tools.presence.setActiveBans(bans);
      });
      on(SocketEvents.USER_JOINED, function onUserJoined(user) {
        Tools.presence.upsertConnectedUser(user);
      });
      on(SocketEvents.USER_LEFT, function onUserLeft(user) {
        Tools.presence.removeConnectedUser(user.socketId);
      });
      on(SocketEvents.USER_REPORTED, function onUserReported(payload) {
        Tools.status.showUserReportNotice(payload);
      });
      on(
        SocketEvents.MODERATION_DISCONNECT,
        /**
         * @param {unknown} payload
         * @param {(() => void) | undefined} [ack]
         */
        function onModerationDisconnect(payload, ack) {
          const normalized = normalizeModerationDisconnectPayload(payload);
          const descriptor =
            getModerationDisconnectNoticeDescriptor(normalized);
          /** @type {PendingModerationDisconnect} */
          const notice = {
            banDurationMs: normalized.banDurationMs,
            moderationRule: normalized.moderationRule,
            source: normalized.source,
            acknowledged: false,
            disconnected: false,
          };
          Tools.connection.pendingModerationDisconnect = notice;
          if (typeof ack === "function") ack();
          const rule = getModerationRule(normalized.moderationRule);
          void Tools.ui
            .showModerationDisconnectNotice({
              banDurationMs: normalized.banDurationMs,
              kind: descriptor.kind,
              title: Tools.i18n.t(descriptor.titleKey),
              message: Tools.i18n.t(descriptor.messageKey),
              acknowledgeLabel: Tools.i18n.t("moderation_acknowledge"),
              rulesLabel: Tools.i18n.t("community_rules_link"),
              privateBoardLabel: Tools.i18n.t("create_private_board"),
              countdownLabel: Tools.i18n.t("moderation_countdown"),
              countdownDoneLabel: Tools.i18n.t("moderation_countdown_done"),
              countdownUnitPatterns: {
                day: Tools.i18n.t("relative_days_short"),
                hour: Tools.i18n.t("relative_hours_short"),
                minute: Tools.i18n.t("relative_minutes_short"),
                second: Tools.i18n.t("relative_seconds_short"),
              },
              ruleHeading: Tools.i18n.t("moderation_rule_focus"),
              ruleTitle: rule ? Tools.i18n.t(rule.titleKey) : undefined,
              ruleBody: rule ? Tools.i18n.t(rule.bodyKeys[0] || "") : undefined,
              ruleIconUrl: rule
                ? Tools.assets.resolveAssetPath(`rules/${rule.iconFile}`)
                : undefined,
            })
            .then(() => {
              notice.acknowledged = true;
              Tools.connection.resumeAfterModerationDisconnect(notice);
            });
        },
      );
      on(SocketEvents.RATE_LIMITED, function onRateLimited(payload) {
        const retryAfterMs = Math.max(0, Number(payload.retryAfterMs) || 0);
        recordRateLimit("server", payload.kind, retryAfterMs, payload.scope);
        Tools.writes.serverRateLimitedUntil = Date.now() + retryAfterMs;
        Tools.writes.deferBufferedWritesUntil(
          Tools.writes.serverRateLimitedUntil,
          true,
        );
        window.setTimeout(() => {
          Tools.writes.pumpBufferedWrites();
        }, retryAfterMs);
        Tools.status.showRateLimitNotice(
          Tools.i18n.t("rate_limit_disconnect_message"),
          retryAfterMs,
        );
        Tools.status.syncWriteStatusIndicator();
      });
      on(SocketEvents.DISCONNECT, (reason) => {
        if (reason === "io client disconnect") return;
        Tools.connection.state = "disconnected";
        Tools.ids?.clearCreatorIdentity?.();
        Tools.messages.markUnreadCountUnknown();
        const moderationNotice = Tools.connection.pendingModerationDisconnect;
        if (moderationNotice) {
          moderationNotice.disconnected = true;
          this.logBoardEvent("warn", "socket.disconnected", {
            reason: SocketEvents.MODERATION_DISCONNECT,
            socketReason: reason,
            banDurationMs: moderationNotice.banDurationMs,
            source: moderationNotice.source,
          });
          Tools.replay.beginAuthoritativeResync();
          Tools.connection.resumeAfterModerationDisconnect(moderationNotice);
          return;
        }
        this.logBoardEvent("warn", "socket.disconnected", { reason });
        Tools.replay.beginAuthoritativeResync({
          preserveBufferedWrites: Tools.writes.isWritePaused(),
        });
        this.scheduleSocketReconnect();
      });
      socket.connect();
    })().finally(() => {
      this.starting = null;
      if (generation !== this.generation && !this.reconnectTimerId)
        void this.start();
    });
    return this.starting;
  }

  suspendUntilReload(messageKey = "unknown_error_reload_page") {
    this.reloadRequired = true;
    this.generation++;
    window.clearTimeout(this.reconnectTimerId);
    this.reconnectOnVisibleAt = null;
    this.cancelAccessRefresh();
    this.socket?.disconnect?.();
    this.socket = null;
    this.state = "disconnected";
    const Tools = this.getTools();
    Tools.writes.clearBufferedWriteTimer();
    Tools.presence.clearConnectedUsers();
    Tools.dom.clearBoardCursors();
    Tools.status.showReloadNotice(messageKey);
  }
}
