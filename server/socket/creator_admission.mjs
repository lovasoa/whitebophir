import {
  CREATOR_ID_MAX_AGE_MS,
  CREATOR_PREFIX_BY_TOOL,
  decodeCreatorId,
} from "../../client-data/js/creator_id.js";
import {
  MutationType,
  getToolId,
} from "../../client-data/js/message_tool_metadata.js";

/** @import {BoardData} from "../board/data.mjs" */
/** @import {NormalizedMessageData} from "../../types/server-runtime.d.ts" */

/**
 * @param {BoardData} board
 * @param {NormalizedMessageData} message
 * @param {string | undefined} alias
 * @param {number} now
 */
export function validateCreatorIds(board, message, alias, now) {
  /** @param {string} destination @param {string | undefined} tool */
  function check(destination, tool) {
    const id = decodeCreatorId(destination);
    if (
      !id ||
      id.alias !== alias ||
      !tool ||
      id.prefix !==
        CREATOR_PREFIX_BY_TOOL[
          /** @type {keyof typeof CREATOR_PREFIX_BY_TOOL} */ (tool)
        ]
    )
      return "invalid_creator_id";
    if (board.itemsById.has(destination)) return "duplicate_creator_id";
    if (Math.abs(id.timestamp - now) > CREATOR_ID_MAX_AGE_MS)
      return "creator_id_time";
    return null;
  }

  if (!("_children" in message)) {
    if (message.type !== MutationType.CREATE) return null;
    return check(message.id, getToolId(message.tool));
  }
  // Copies can reference earlier destinations in the same atomic batch.
  const copies = new Map();
  for (const child of message._children) {
    if (child.type !== MutationType.COPY) continue;
    if (copies.has(child.newid)) return "duplicate_creator_id";
    const tool = copies.get(child.id) ?? board.itemsById.get(child.id)?.tool;
    const reason = check(child.newid, tool);
    if (reason) return reason;
    copies.set(child.newid, tool);
  }
  return null;
}
