import { MODERATION_DURATIONS } from "../../client-data/js/moderation_rules.js";
import { boardPermissionsForSocket } from "./policy.mjs";
import { getBoardUser } from "./presence.mjs";

/** @import { AppSocket, ModerationStore, ServerConfig, SetTemporaryModeratorPayload } from "../../types/server-runtime.d.ts" */
/** @typedef {{socket: AppSocket, boardName: string, message: SetTemporaryModeratorPayload | undefined, config: ServerConfig, moderation: ModerationStore, now: number, getActiveSocket: (socketId: string) => AppSocket | undefined, refreshAccess: () => void}} Context */

/** @param {Context} context */
export function handleSetTemporaryModeratorMessage(context) {
  const { socket, boardName, message, config, moderation } = context;
  const socketId =
    typeof message?.socketId === "string" ? message.socketId : "";
  const durationMs = message?.durationMs;
  if (
    !socketId ||
    !Number.isSafeInteger(durationMs) ||
    !MODERATION_DURATIONS.has(/** @type {number} */ (durationMs)) ||
    !socket.rooms.has(boardName)
  ) {
    return;
  }
  if (
    !boardPermissionsForSocket(
      config,
      boardName,
      socket,
      moderation,
    ).canGrantTemporaryModerator()
  )
    return;

  const actor = getBoardUser(boardName, socket.id);
  const target = getBoardUser(boardName, socketId);
  const targetSocket = context.getActiveSocket(socketId);
  if (!actor || !target || !targetSocket?.rooms.has(boardName)) return;
  if (!target.userSecret || actor.userSecret === target.userSecret) {
    return;
  }
  if (
    boardPermissionsForSocket(
      config,
      boardName,
      targetSocket,
      moderation,
    ).canGrantTemporaryModerator()
  )
    return;

  moderation.setTemporaryModerator(
    boardName,
    target.userSecret,
    durationMs ? context.now + durationMs : null,
  );
  context.refreshAccess();
}
