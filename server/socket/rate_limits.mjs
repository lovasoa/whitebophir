import { ServerResponse } from "node:http";
import {
  USER_GROUPS,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
import { TOOL_CODE_BY_ID } from "../../client-data/tools/manifest.js";
import RateLimitCommon, {
  CURSOR_LIMIT,
} from "../../client-data/js/rate_limit_common.js";
import { SocketEvents } from "../../client-data/js/socket_events.js";
import observability from "../observability/index.mjs";
import {
  capToMaxSize,
  pruneStaleEntries,
  touchExisting,
} from "./bounded_state_map.mjs";
import { resolveRequestClientIpSafe } from "./policy.mjs";

const {
  countConstructiveActions,
  countDestructiveActions,
  countTextCreationActions,
  createRateLimitState,
} = RateLimitCommon;
const consumeFixedWindowRateLimit = RateLimitCommon.consumeFixedWindowRateLimit;
const getRateLimitRemainingMs = RateLimitCommon.getRateLimitRemainingMs;
const getEffectiveRateLimitDefinition =
  RateLimitCommon.getEffectiveRateLimitDefinition;
const isRateLimitStateStale = RateLimitCommon.isRateLimitStateStale;
const SERVER_RATE_LIMIT_CONFIG_FIELDS =
  /** @type {{[key in BroadcastRateLimitKind]: keyof ServerConfig}} */ (
    RateLimitCommon.SERVER_RATE_LIMIT_CONFIG_FIELDS
  );
const { logger, metrics, tracing } = observability;

/** @import { AppSocket, MessageData, NormalizedMessageData, RateLimitState as BaseRateLimitState, ServerConfig } from "../../types/server-runtime.d.ts" */
/** @typedef {"general" | "constructive" | "destructive" | "text"} BroadcastRateLimitKind */
/** @typedef {BroadcastRateLimitKind | "cursor"} WriteRateLimitKind */
/** @typedef {WriteRateLimitKind | "connection"} RateLimitKind */
/** @typedef {"disconnect" | "exceeded" | "expired" | "pruned"} RateLimitWindowOutcome */
/**
 * @typedef {BaseRateLimitState & {
 *   scope?: "user" | "ip",
 *   metricBoardAnonymous?: boolean,
 *   metricLimit?: number,
 *   metricPeriodMs?: number,
 *   metricRecordedWindowStart?: number,
 * }} RateLimitState
 * @typedef {{
 *   socket: AppSocket,
 *   boardName: string,
 *   data: MessageData | NormalizedMessageData | undefined,
 *   clientIp: string,
 *   userName: string,
 *   user: Pick<import("./presence.mjs").BoardUser, "userSecret" | "group"> | undefined,
 *   now: number,
 *   config: ServerConfig,
 *   boardState?: {canClear?: boolean} | null,
 * }} RateLimitRequest
 */

const CONNECTIONS_PER_MINUTE = 30;
const CONNECTION_WINDOW_MS = 60_000;
const RATE_LIMIT_MAP_MAX_SIZE = 4096;
const RATE_LIMIT_STALE_SCAN_LIMIT = 16;

/** @type {{[key in RateLimitKind]: Map<string, RateLimitState>}} */
const ipRateLimitMaps = {
  cursor: new Map(),
  connection: new Map(),
  general: new Map(),
  constructive: new Map(),
  destructive: new Map(),
  text: new Map(),
};

/** @type {Record<WriteRateLimitKind, Map<string, RateLimitState>>} */
const userRateLimitMaps = {
  cursor: new Map(),
  general: new Map(),
  constructive: new Map(),
  destructive: new Map(),
  text: new Map(),
};

/**
 * @param {BroadcastRateLimitKind} kind
 * @param {string} boardName
 * @param {ServerConfig} config
 * @returns {{limit: number, periodMs: number}}
 */
function getEffectiveRateLimitConfig(kind, boardName, config) {
  return getEffectiveRateLimitDefinition(
    /** @type {import("../../types/app-runtime.d.ts").ConfiguredRateLimitDefinition | undefined} */ (
      config[SERVER_RATE_LIMIT_CONFIG_FIELDS[kind]]
    ),
    boardName,
  );
}

/**
 * @param {RateLimitKind} kind
 * @param {RateLimitState} state
 * @param {RateLimitWindowOutcome} outcome
 * @returns {void}
 */
function recordCompletedRateLimitWindow(kind, state, outcome) {
  const limit = Number(state.metricLimit);
  const periodMs = Number(state.metricPeriodMs);
  const used = Number(state.count);
  const windowStart = Number(state.windowStart);
  if (!(limit > 0) || !(periodMs > 0) || !(used > 0)) return;
  if (!Number.isFinite(windowStart)) return;
  if (kind === "connection" || state.metricRecordedWindowStart === windowStart)
    return;
  metrics.recordRateLimitWindowUtilization({
    boardAnonymous: state.metricBoardAnonymous,
    kind: kind,
    limit: limit,
    outcome: outcome,
    periodMs: periodMs,
    scope: state.scope ?? "ip",
    used: used,
  });
  state.metricRecordedWindowStart = windowStart;
}

/**
 * @param {RateLimitKind} kind
 * @param {RateLimitState} state
 * @param {number} now
 * @returns {void}
 */
function recordExpiredRateLimitWindowIfNeeded(kind, state, now) {
  const periodMs = Number(state.metricPeriodMs);
  if (!(periodMs > 0)) return;
  if (!(state.count > 0)) return;
  if (now - state.windowStart < periodMs) return;
  recordCompletedRateLimitWindow(kind, state, "expired");
}

/**
 * @param {Map<string, RateLimitState>} map
 * @param {RateLimitKind} kind
 * @param {number} periodMs
 * @param {number} now
 * @returns {number}
 */
function pruneOldestStaleRateLimitEntries(map, kind, periodMs, now) {
  if (!(periodMs > 0)) return 0;
  return pruneStaleEntries(
    map,
    (state) =>
      isRateLimitStateStale(state, state.metricPeriodMs ?? periodMs, now),
    RATE_LIMIT_STALE_SCAN_LIMIT,
    (state) => recordCompletedRateLimitWindow(kind, state, "pruned"),
  );
}

/**
 * @param {Map<string, RateLimitState>} map
 * @param {RateLimitKind} kind
 * @returns {number}
 */
function capRateLimitMap(map, kind) {
  return capToMaxSize(map, RATE_LIMIT_MAP_MAX_SIZE, (state) =>
    recordCompletedRateLimitWindow(kind, state, "pruned"),
  );
}

/**
 * @param {RateLimitKind} kind
 * @param {string} key
 * @param {number} now
 * @param {number} periodMs
 * @param {Map<string, RateLimitState>} [map]
 * @returns {RateLimitState}
 */
function getRateLimitState(
  kind,
  key,
  now,
  periodMs,
  map = ipRateLimitMaps[kind],
) {
  const existing = touchExisting(map, key);
  if (existing) return existing;

  // Only new identities grow the map. Avoid scanning it on every point.
  pruneOldestStaleRateLimitEntries(map, kind, periodMs, now);
  const state = createRateLimitState(now);
  map.set(key, state);
  capRateLimitMap(map, kind);
  return state;
}

/**
 * @param {RateLimitKind} kind
 * @param {string} key
 * @param {number} now
 * @param {number} periodMs
 * @param {number} cost
 * @param {Map<string, RateLimitState>} [map]
 */
function consumeRateLimit(
  kind,
  key,
  now,
  periodMs,
  cost,
  map = ipRateLimitMaps[kind],
) {
  const state = getRateLimitState(kind, key, now, periodMs, map);
  recordExpiredRateLimitWindowIfNeeded(kind, state, now);
  const next = consumeFixedWindowRateLimit(state, cost, periodMs, now);
  state.windowStart = next.windowStart;
  state.count = next.count;
  state.lastSeen = next.lastSeen;
  return state;
}

/** @param {ServerConfig} config */
export function limitSocketHandshakes(config) {
  return (
    /** @type {import("node:http").IncomingMessage & {_query: {sid?: string, transport?: string}}} */ request,
    /** @type {unknown} */ response,
    /** @type {() => void} */ next,
  ) => {
    // Engine.IO exposes its parsed query to middleware. Polling and upgrades
    // for an established session carry a sid and spend no handshake budget.
    const { sid, transport } = request._query;
    if (
      sid ||
      request.method !== "GET" ||
      (transport !== "polling" && transport !== "websocket")
    ) {
      next();
      return;
    }

    const clientIp = resolveRequestClientIpSafe(config, request);
    const now = Date.now();
    const state = consumeRateLimit(
      "connection",
      clientIp,
      now,
      CONNECTION_WINDOW_MS,
      1,
    );
    if (state.count <= CONNECTIONS_PER_MINUTE) {
      next();
      return;
    }

    const seconds = Math.ceil(
      getRateLimitRemainingMs(state, CONNECTION_WINDOW_MS, now) / 1000,
    );
    if (response instanceof ServerResponse) {
      response.writeHead(429, {
        "Retry-After": seconds,
        "Cache-Control": "no-store",
      });
      response.end();
    } else {
      // Engine.IO has handed the HTTP upgrade stream off to us here.
      const socket = request.socket;
      socket.once("error", () => socket.destroy());
      socket.end(
        [
          "HTTP/1.1 429 Too Many Requests",
          `Retry-After: ${seconds}`,
          "Cache-Control: no-store",
          "Content-Length: 0",
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
        () => socket.destroy(),
      );
    }
  };
}

/**
 * @param {RateLimitRequest} request
 * @param {WriteRateLimitKind} kind
 * @param {number} cost
 */
function enforceRateLimit(request, kind, cost) {
  if (!(cost > 0)) return true;
  const base =
    kind === "cursor"
      ? CURSOR_LIMIT
      : getEffectiveRateLimitConfig(kind, request.boardName, request.config);
  const multiplier =
    kind === "cursor"
      ? 1
      : USER_GROUPS[request.user?.group ?? UserGroup.NEW].rateMultiplier;
  // Charge the shared budget only for traffic admitted by the individual budget.
  return (
    consumeBudget(
      request,
      kind,
      cost,
      base.limit * multiplier,
      base.periodMs,
      "user",
    ) &&
    consumeBudget(
      request,
      kind,
      cost,
      base.limit * request.config.RATE_LIMIT_IP_MULTIPLIER,
      base.periodMs,
      "ip",
    )
  );
}

/**
 * @param {RateLimitRequest} request
 * @param {WriteRateLimitKind} kind
 * @param {number} cost
 * @param {number} limit
 * @param {number} periodMs
 * @param {"user" | "ip"} scope
 */
function consumeBudget(request, kind, cost, limit, periodMs, scope) {
  const personal = scope === "user";
  const key = (personal && request.user?.userSecret) || request.clientIp;
  const rateLimitState = consumeRateLimit(
    kind,
    key,
    request.now,
    periodMs,
    cost,
    personal ? userRateLimitMaps[kind] : ipRateLimitMaps[kind],
  );
  rateLimitState.scope = scope;
  rateLimitState.metricBoardAnonymous = request.boardName === "anonymous";
  rateLimitState.metricLimit = limit;
  rateLimitState.metricPeriodMs = periodMs;
  if (rateLimitState.count <= limit) return true;
  recordCompletedRateLimitWindow(kind, rateLimitState, "exceeded");
  if (kind === "cursor") return false;
  const retryAfterMs = getRateLimitRemainingMs(
    rateLimitState,
    periodMs,
    request.now,
  );
  const costLogField = kind === "general" ? undefined : `${kind}_cost`;
  const costTraceField = kind === "general" ? undefined : `wbo.${kind}_cost`;
  /** @type {{[key: string]: unknown}} */
  const traceExtras = {
    "wbo.board": request.boardName,
    "user.name": request.userName,
    "wbo.rate_limit.kind": kind,
    "wbo.rate_limit.scope": scope,
    "wbo.rejection.reason": "rate_limit",
  };
  if (costTraceField) traceExtras[costTraceField] = cost;

  tracing.annotateActiveSpan("socket.rate_limited", {
    "wbo.socket.event": "broadcast_write",
    ...traceExtras,
  });
  /** @type {{[key: string]: unknown}} */
  const logInfo = {
    kind,
    scope,
    socket: request.socket.id,
    board: request.boardName,
    "client.address": request.clientIp,
    "user.name": request.userName,
    count: rateLimitState.count,
    limit,
    period_ms: periodMs,
    retry_after_ms: retryAfterMs,
  };
  if (costLogField) logInfo[costLogField] = cost;
  logger.warn("socket.rate_limited", logInfo);
  metrics.recordBoardMessage(
    { board: request.boardName, ...(request.data || {}) },
    `rate_limit.${kind}`,
  );
  request.socket.emit(SocketEvents.RATE_LIMITED, {
    event: `${kind.toUpperCase()}_RATE_LIMIT_EXCEEDED`,
    scope,
    kind,
    limit,
    periodMs,
    retryAfterMs,
  });
  request.socket.disconnect(true);
  return false;
}

/** @param {RateLimitRequest} request */
function enforceBroadcastPreNormalization(request) {
  return enforceRateLimit(
    request,
    request.data?.tool === TOOL_CODE_BY_ID.cursor ? "cursor" : "general",
    1,
  );
}

/** @param {RateLimitRequest} request */
function enforceBroadcastPostNormalization(request) {
  return (
    (request.boardState?.canClear === true ||
      enforceRateLimit(
        request,
        "destructive",
        countDestructiveActions(request.data),
      )) &&
    enforceRateLimit(
      request,
      "constructive",
      countConstructiveActions(request.data),
    ) &&
    enforceRateLimit(request, "text", countTextCreationActions(request.data))
  );
}

/**
 * @returns {void}
 */
function resetRateLimitMaps() {
  for (const map of Object.values(ipRateLimitMaps)) map.clear();
  for (const map of Object.values(userRateLimitMaps)) map.clear();
}

const rateLimitTestInternals = {
  RATE_LIMIT_MAP_MAX_SIZE,
  RATE_LIMIT_STALE_SCAN_LIMIT,
  getMapSize: function getRateLimitMapSize(/** @type {RateLimitKind} */ kind) {
    return ipRateLimitMaps[kind].size;
  },
  hasState: function hasRateLimitState(
    /** @type {RateLimitKind} */ kind,
    /** @type {string} */ clientIp,
  ) {
    return ipRateLimitMaps[kind].has(clientIp);
  },
  setState: function setRateLimitState(
    /** @type {RateLimitKind} */ kind,
    /** @type {string} */ clientIp,
    /** @type {RateLimitState} */ state,
  ) {
    ipRateLimitMaps[kind].set(clientIp, state);
  },
  touchState: function touchRateLimitState(
    /** @type {RateLimitKind} */ kind,
    /** @type {string} */ clientIp,
    /** @type {number} */ now,
    /** @type {number} */ periodMs,
  ) {
    return getRateLimitState(kind, clientIp, now, periodMs);
  },
};

export {
  consumeFixedWindowRateLimit,
  countConstructiveActions,
  countDestructiveActions,
  countTextCreationActions,
  createRateLimitState,
  enforceBroadcastPostNormalization,
  enforceBroadcastPreNormalization,
  rateLimitTestInternals,
  recordCompletedRateLimitWindow,
  resetRateLimitMaps,
};
