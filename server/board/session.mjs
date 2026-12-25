import { SerialTaskQueue } from "./serial_task_queue.mjs";

/** @typedef {import("../../types/server-runtime.d.ts").MutationLogEntry} MutationLogEntry */
/** @typedef {import("../../types/server-runtime.d.ts").NormalizedMessageData} NormalizedMessageData */
/** @typedef {import("./data.mjs").BoardMutationResult} BoardMutationResult */
/**
 * @typedef {{
 *   name: string,
 *   processMessage: (message: NormalizedMessageData) => BoardMutationResult,
 *   recordPersistentMutation: (message: NormalizedMessageData, acceptedAtMs?: number) => MutationLogEntry,
 * }} BoardSessionBoard
 */
/**
 * @typedef {{
 *   board: BoardSessionBoard,
 *   drain: () => Promise<void>,
 *   acceptPersistentMutation: (
 *     mutation: NormalizedMessageData,
 *     nowMs?: number,
 *     validate?: () => string | null,
 *   ) => Promise<
 *     | {ok: true, value: NormalizedMessageData, entry: MutationLogEntry}
 *     | {ok: false, reason: string, followup?: MutationLogEntry[]}
 *   >,
 * }} BoardSession
 */

/** @type {WeakMap<BoardSessionBoard, BoardSession>} */
const BOARD_SESSIONS = new WeakMap();

/**
 * @param {BoardSessionBoard} board
 * @returns {BoardSession}
 */
export function createBoardSession(board) {
  const queue = new SerialTaskQueue();
  return {
    board,
    drain: () => queue.pending,
    async acceptPersistentMutation(mutation, nowMs = Date.now(), validate) {
      return queue.runExclusive(() => {
        const reason = validate?.();
        if (reason) return { ok: false, reason };
        const result = board.processMessage(mutation);
        if (result.ok === false) {
          const followup = result.effects?.map((effect) =>
            board.recordPersistentMutation(effect, nowMs),
          );
          return {
            ok: false,
            reason: result.reason,
            ...(followup?.length ? { followup } : {}),
          };
        }
        // Replay sends bare mutations. Keep capacity removals on the same
        // mutation so live delivery and catch-up share one sequence boundary.
        const entry = board.recordPersistentMutation(
          result.expired ? { ...mutation, expired: result.expired } : mutation,
          nowMs,
        );
        return { ok: true, value: mutation, entry };
      });
    },
  };
}

/**
 * @param {BoardSessionBoard} board
 * @returns {BoardSession}
 */
export function getBoardSession(board) {
  const existing = BOARD_SESSIONS.get(board);
  if (existing) return existing;
  const created = createBoardSession(board);
  BOARD_SESSIONS.set(board, created);
  return created;
}
