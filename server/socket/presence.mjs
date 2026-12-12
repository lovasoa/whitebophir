import WBOMessageCommon from "../../client-data/js/message_common.js";
import {
  extractMessageColor,
  extractMessagePosition,
  extractMessageSize,
} from "../../client-data/js/message_shape.js";
import { getToolId } from "../../client-data/js/message_tool_metadata.js";
import {
  groupForUser,
  USER_GROUPS,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
import { SocketEvents } from "../../client-data/js/socket_events.js";
import { TOOL_CODE_BY_ID } from "../../client-data/tools/manifest.js";
import { buildPronounceableName } from "../shared/pronounceable_name.mjs";
import {
  getSocketHeaderValue,
  getSocketQueryValue,
  getSocketUserSecret,
} from "./request.mjs";

/** @import { AppSocket, ConnectedUserPayload, NormalizedMessageData, ServerConfig } from "../../types/server-runtime.d.ts" */
/** @import { AppBoardState } from "../../types/app-runtime.d.ts" */
/** @import { Group } from "../../client-data/js/moderation_groups.js" */
/** @import { ModerationPresence } from "../auth/board_capabilities.mjs" */
/** @typedef {{socketId: string, userId: string, userSecret: string, readonly nicknameEditable: boolean, readonly name: string, readonly generatedName: string, networkWord: string, nickname: string | null, ip: string, userAgent: string, language: string, color: string, size: number, lastTool: string, lastSeen: number, joinedAt: number, position: {x: number, y: number}, canEdit: boolean, canClear: boolean, canBan: boolean, group: Group, canGrantTemporaryModerator: boolean}} BoardUser */
/** @typedef {(socket: AppSocket, boardName: string, config: ServerConfig) => string} ResolveClientIp */
/** @typedef {Pick<AppBoardState, "canEdit" | "canClear" | "canBan" | "group" | "canGrantTemporaryModerator">} UserCapabilities */

/** @type {Map<string, Map<string, BoardUser>>} */
const boardUsers = new Map();

// Keep coverage checks on the drawing path limited to eligible sockets.
/** @type {Map<string, Map<string, ModerationPresence>>} */
const moderationPresenceByBoard = new Map();
const moderatorKeepsBoardWritable =
  USER_GROUPS[UserGroup.MODERATOR].keepsBoardWritable;

/** @param {BoardUser} user @param {UserCapabilities} capabilities */
function updateBoardUserCapabilities(user, capabilities) {
  const group = groupForUser(capabilities);
  const changed =
    user.canEdit !== (capabilities.canEdit === true) ||
    user.canClear !== (capabilities.canClear === true) ||
    user.canBan !== (capabilities.canBan === true) ||
    user.group !== group ||
    user.canGrantTemporaryModerator !==
      (capabilities.canGrantTemporaryModerator === true);
  user.canEdit = capabilities.canEdit === true;
  user.canClear = capabilities.canClear === true;
  user.canBan = capabilities.canBan === true;
  user.group = group;
  user.canGrantTemporaryModerator =
    capabilities.canGrantTemporaryModerator === true;
  return changed;
}

/** Returns whether the socket was added, updated, or removed from the coverage index.
 * @param {string} boardName @param {string} socketId @param {ModerationPresence} [presence]
 */
export function updateModerationPresence(boardName, socketId, presence) {
  let providers = moderationPresenceByBoard.get(boardName);
  if (
    !presence ||
    (presence.moderatorExpiresAt <= Date.now() &&
      !Number.isFinite(presence.earnedCoverageStartsAt))
  ) {
    const removed = providers?.delete(socketId) ?? false;
    if (providers?.size === 0) moderationPresenceByBoard.delete(boardName);
    return removed;
  }
  if (!providers) {
    providers = new Map();
    moderationPresenceByBoard.set(boardName, providers);
  }
  providers.set(socketId, presence);
  return true;
}

/** Returns the next live temporary grant expiry, or Infinity.
 * @param {string} boardName @param {number} now
 */
export function nextModeratorExpiry(boardName, now) {
  let nextExpiry = Infinity;
  for (const { moderatorExpiresAt } of moderationPresenceByBoard
    .get(boardName)
    ?.values() || []) {
    if (moderatorExpiresAt > now)
      nextExpiry = Math.min(nextExpiry, moderatorExpiresAt);
  }
  return nextExpiry;
}

/** @param {string} boardName */
export function hasModerationCoverage(boardName) {
  const providers = moderationPresenceByBoard.get(boardName);
  if (!providers) return false;
  const now = Date.now();
  for (const {
    moderatorExpiresAt,
    earnedCoverageStartsAt,
  } of providers.values()) {
    if (
      (moderatorKeepsBoardWritable && moderatorExpiresAt > now) ||
      earnedCoverageStartsAt <= now
    )
      return true;
  }
  return false;
}

/** @param {string} userSecret */
function buildUserId(userSecret) {
  return buildPronounceableName(userSecret || "anonymous", 2, 3);
}

/**
 * @param {string} ip
 * @param {string} userSecret
 * @returns {string}
 */
function buildUserName(ip, userSecret) {
  return `${buildNetworkWord(ip)} ${buildUserId(userSecret)}`;
}

/** @param {string} ip */
function buildNetworkWord(ip) {
  return buildPronounceableName(ip || "unknown", 2, 2);
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {ServerConfig} config
 * @param {ResolveClientIp} resolveClientIp
 * @param {UserCapabilities} capabilities
 * @param {number} [now]
 * @returns {BoardUser}
 */
function buildBoardUserRecord(
  socket,
  boardName,
  config,
  resolveClientIp,
  capabilities,
  now,
) {
  const userSecret = getSocketUserSecret(socket);
  const ip = resolveClientIp(socket, boardName, config);
  const userId = buildUserId(userSecret);
  const networkWord = buildNetworkWord(ip);
  const size = WBOMessageCommon.clampSize(
    parseInt(getSocketQueryValue(socket, "size"), 10),
  );
  const color = WBOMessageCommon.normalizeColor(
    getSocketQueryValue(socket, "color"),
  );
  return {
    socketId: socket.id,
    userId,
    userSecret,
    generatedName: `${networkWord} ${userId}`,
    get nicknameEditable() {
      return !!this.userSecret && this.group >= UserGroup.SPROUT;
    },
    get name() {
      return this.nickname
        ? `${networkWord} @${this.nickname}`
        : this.generatedName;
    },
    networkWord,
    nickname: null,
    ip,
    userAgent: getSocketHeaderValue(socket, "user-agent"),
    language: getSocketHeaderValue(socket, "accept-language"),
    color: color || "#001f3f",
    size,
    lastTool: getToolId(getSocketQueryValue(socket, "tool")) || "hand",
    lastSeen: now || Date.now(),
    joinedAt: now || Date.now(),
    position: { x: 0, y: 0 },
    canEdit: capabilities.canEdit === true,
    canClear: capabilities.canClear === true,
    canBan: capabilities.canBan === true,
    group: groupForUser(capabilities),
    canGrantTemporaryModerator:
      capabilities.canGrantTemporaryModerator === true,
  };
}

/**
 * @param {string} boardName
 * @returns {Map<string, BoardUser>}
 */
function getBoardUserMap(boardName) {
  let users = boardUsers.get(boardName);
  if (users) return users;
  users = new Map();
  boardUsers.set(boardName, users);
  return users;
}

/**
 * @param {string} boardName
 * @returns {void}
 */
function cleanupBoardUserMap(boardName) {
  const users = boardUsers.get(boardName);
  if (users && users.size === 0) boardUsers.delete(boardName);
}

/**
 * @param {string} boardName
 * @returns {void}
 */
function clearBoardUsers(boardName) {
  moderationPresenceByBoard.delete(boardName);
  const users = boardUsers.get(boardName);
  if (!users) return;
  users.clear();
  cleanupBoardUserMap(boardName);
}

/**
 * @param {BoardUser} user
 * @param {boolean} [self]
 * @returns {ConnectedUserPayload}
 */
function serializeBoardUser(user, self = false) {
  return {
    socketId: user.socketId,
    userId: user.userId,
    name: user.name,
    networkWord: user.networkWord,
    ...(self
      ? { nickname: user.nickname, nicknameEditable: user.nicknameEditable }
      : {}),
    color: user.color,
    size: user.size,
    lastTool: user.lastTool,
    joinedAt: user.joinedAt,
    position: user.position,
    canEdit: user.canEdit,
    canClear: user.canClear,
    canBan: user.canBan,
    group: user.group,
    ...(user.userSecret ? {} : { hasIdentity: false }),
    canGrantTemporaryModerator: user.canGrantTemporaryModerator,
  };
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {ServerConfig} config
 * @param {ResolveClientIp} resolveClientIp
 * @param {UserCapabilities} capabilities
 * @returns {BoardUser}
 */
function ensureBoardUser(
  socket,
  boardName,
  config,
  resolveClientIp,
  capabilities,
) {
  const users = getBoardUserMap(boardName);
  const existing = users.get(socket.id);
  if (existing) return existing;

  const user = buildBoardUserRecord(
    socket,
    boardName,
    config,
    resolveClientIp,
    capabilities,
  );
  users.set(socket.id, user);
  return user;
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @returns {void}
 */
function emitBoardUsersToSocket(socket, boardName) {
  const users = getBoardUserMap(boardName);
  users.forEach(function emitUserJoined(user) {
    socket.emit(
      SocketEvents.USER_JOINED,
      serializeBoardUser(user, user.socketId === socket.id),
    );
  });
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {BoardUser} user
 * @returns {void}
 */
function emitUserJoinedToBoard(socket, boardName, user) {
  socket.broadcast
    .to(boardName)
    .emit(SocketEvents.USER_JOINED, serializeBoardUser(user));
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {BoardUser} user
 * @returns {void}
 */
function emitUserUpdatedToBoard(socket, boardName, user) {
  const payload = serializeBoardUser(user);
  socket.emit(SocketEvents.USER_JOINED, serializeBoardUser(user, true));
  socket.broadcast.to(boardName).emit(SocketEvents.USER_JOINED, payload);
}

/** @param {string} userSecret */
function* findBoardUsersBySecret(userSecret) {
  for (const [boardName, users] of boardUsers) {
    for (const user of users.values()) {
      if (user.userSecret === userSecret) yield { boardName, user };
    }
  }
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @returns {boolean} Whether the socket had a coverage entry
 */
function removeBoardUser(socket, boardName) {
  const hadPresence = updateModerationPresence(boardName, socket.id);
  const users = boardUsers.get(boardName);
  if (users?.delete(socket.id)) {
    socket.broadcast.to(boardName).emit(SocketEvents.USER_LEFT, {
      socketId: socket.id,
    });
    cleanupBoardUserMap(boardName);
  }
  return hadPresence;
}

/**
 * @param {string} boardName
 * @param {string} socketId
 * @returns {BoardUser | undefined}
 */
function getBoardUser(boardName, socketId) {
  return getBoardUserMap(boardName).get(socketId);
}

/**
 * @param {string} boardName
 * @param {string} socketId
 * @returns {{[key: string]: unknown}}
 */
function boardUserDebugFields(boardName, socketId) {
  const user = getBoardUser(boardName, socketId);
  if (!user) return {};
  return {
    "user.name": user.generatedName,
    "client.address": user.ip,
  };
}

/**
 * @param {AppSocket} socket
 * @param {string} boardName
 * @param {NormalizedMessageData} data
 * @param {number} now
 * @returns {BoardUser | undefined}
 */
function updateBoardUserFromMessage(socket, boardName, data, now) {
  const user = getBoardUser(boardName, socket.id);
  if (!user) return undefined;

  user.lastSeen = now;
  const color = extractMessageColor(data);
  if (color) user.color = color;
  const size = extractMessageSize(data);
  if (size) user.size = size;
  const toolId =
    data.tool === TOOL_CODE_BY_ID.cursor && "activeTool" in data
      ? getToolId(data.activeTool)
      : getToolId(data.tool);
  if (toolId && (data.tool !== TOOL_CODE_BY_ID.cursor || toolId !== "cursor")) {
    user.lastTool = toolId;
  }
  const position = extractMessagePosition(data);
  if (position) user.position = position;
  return user;
}

/**
 * @returns {void}
 */
function resetBoardUserMaps() {
  boardUsers.clear();
  moderationPresenceByBoard.clear();
}

export {
  boardUserDebugFields,
  buildBoardUserRecord,
  buildUserId,
  buildUserName,
  cleanupBoardUserMap,
  clearBoardUsers,
  emitBoardUsersToSocket,
  emitUserJoinedToBoard,
  emitUserUpdatedToBoard,
  ensureBoardUser,
  findBoardUsersBySecret,
  getBoardUser,
  getBoardUserMap,
  removeBoardUser,
  resetBoardUserMaps,
  updateBoardUserCapabilities,
  updateBoardUserFromMessage,
};
