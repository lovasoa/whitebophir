import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** @import { ActiveBan } from "../../types/app-runtime.d.ts" */
/** @typedef {{banExpiresAt: number, temporaryModeratorExpiresAt: number}} ModerationAccess */
/** @typedef {ReturnType<typeof createModerationStore>} ModerationStore */
/** @typedef {{userSecret: string, ip: string, name: string, moderationRule?: string}} BanTarget */

const SCHEMA_VERSION = 1;

/** @param {DatabaseSync} db */
function migrate(db) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === SCHEMA_VERSION) return;
  if (version !== 0) {
    throw new Error(`Unsupported moderation database version: ${version}`);
  }
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE bans (
      board TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      moderation_rule TEXT,
      banned_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      cookie_fingerprint TEXT,
      ip TEXT,
      PRIMARY KEY (board, id),
      CHECK (cookie_fingerprint IS NOT NULL OR ip IS NOT NULL)
    ) STRICT;
    CREATE INDEX bans_by_cookie ON bans (board, cookie_fingerprint, expires_at);
    CREATE INDEX bans_by_ip ON bans (board, ip, expires_at);
    CREATE INDEX bans_by_expiry ON bans (expires_at);

    CREATE TABLE temporary_moderator_grants (
      board TEXT NOT NULL,
      cookie_fingerprint TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (board, cookie_fingerprint)
    ) STRICT;
    CREATE INDEX grants_by_expiry ON temporary_moderator_grants (expires_at);
    PRAGMA user_version = ${SCHEMA_VERSION};
    COMMIT;
  `);
}

/** @param {string} userSecret */
function cookieFingerprint(userSecret) {
  return userSecret
    ? createHash("sha256").update(userSecret).digest("hex")
    : null;
}

/** Takes ownership of this connection, including on initialization failure.
 * @param {DatabaseSync} db
 */
export function createModerationStore(db) {
  try {
    const journalMode = db.prepare("PRAGMA journal_mode = DELETE").get();
    if (journalMode?.journal_mode !== "delete" && db.location() !== null) {
      throw new Error(
        "Could not enable the moderation database rollback journal",
      );
    }
    db.exec("PRAGMA synchronous = EXTRA");
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
      throw new Error("Moderation database failed SQLite quick_check");
    }
    migrate(db);

    // Keep every decision until expiry or revocation. A shared IP can match
    // several active bans even when the connecting browser changed cookies.
    const readAccess = db.prepare(`
      SELECT MAX(
        COALESCE((SELECT MAX(expires_at) FROM bans
                  WHERE board = $board AND cookie_fingerprint = $cookie), 0),
        COALESCE((SELECT MAX(expires_at) FROM bans
                  WHERE board = $board AND ip = $ip), 0)
      ) AS banExpiresAt,
      COALESCE((SELECT expires_at FROM temporary_moderator_grants
                WHERE board = $board AND cookie_fingerprint = $cookie), 0)
        AS temporaryModeratorExpiresAt
    `);
    const insertBan = db.prepare(`
      INSERT INTO bans (board, id, name, moderation_rule, banned_at, expires_at, cookie_fingerprint, ip)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteBan = db.prepare(
      "DELETE FROM bans WHERE board = ? AND id = ? AND expires_at > ?",
    );
    const readBans = db.prepare(`
      SELECT id, name, banned_at AS bannedAt, expires_at AS expiresAt,
             moderation_rule AS moderationRule
      FROM bans
      WHERE board = ? AND expires_at > ?
      ORDER BY banned_at DESC, id
    `);
    const setGrant = db.prepare(`
      INSERT INTO temporary_moderator_grants (board, cookie_fingerprint, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT (board, cookie_fingerprint) DO UPDATE SET expires_at = excluded.expires_at
    `);
    const deleteGrant = db.prepare(
      "DELETE FROM temporary_moderator_grants WHERE board = ? AND cookie_fingerprint = ?",
    );
    const pruneBans = db.prepare("DELETE FROM bans WHERE expires_at <= ?");
    const pruneGrants = db.prepare(
      "DELETE FROM temporary_moderator_grants WHERE expires_at <= ?",
    );

    return {
      /**
       * @param {string} boardName @param {string} userSecret @param {string} ip
       * @returns {ModerationAccess}
       */
      getAccess(boardName, userSecret, ip) {
        return /** @type {ModerationAccess} */ (
          readAccess.get({
            $board: boardName.toLowerCase(),
            $cookie: cookieFingerprint(userSecret),
            $ip: ip || null,
          })
        );
      },
      /**
       * @param {string} boardName @param {BanTarget} target
       * @param {number} now @param {number} durationMs
       */
      addBan(boardName, target, now, durationMs) {
        insertBan.run(
          boardName.toLowerCase(),
          randomUUID(),
          target.name,
          target.moderationRule ?? null,
          now,
          now + durationMs,
          cookieFingerprint(target.userSecret),
          target.ip || null,
        );
      },
      /** @param {string} boardName @param {string} id @param {number} now */
      revokeBan(boardName, id, now) {
        return deleteBan.run(boardName.toLowerCase(), id, now).changes > 0;
      },
      /** @param {string} boardName @param {number} now @returns {ActiveBan[]} */
      listBans(boardName, now) {
        const rows =
          /** @type {(Omit<ActiveBan, "moderationRule"> & {moderationRule: string | null})[]} */ (
            readBans.all(boardName.toLowerCase(), now)
          );
        return rows.map(({ moderationRule, ...ban }) =>
          moderationRule ? { ...ban, moderationRule } : ban,
        );
      },
      /** @param {string} boardName @param {string} userSecret @param {number | null} expiresAt */
      setTemporaryModerator(boardName, userSecret, expiresAt) {
        const board = boardName.toLowerCase();
        const fingerprint = cookieFingerprint(userSecret);
        if (expiresAt === null) deleteGrant.run(board, fingerprint);
        else setGrant.run(board, fingerprint, expiresAt);
      },
      /** @param {number} now */
      pruneExpired(now) {
        pruneBans.run(now);
        pruneGrants.run(now);
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** @param {string} historyDir */
export function openModerationStore(historyDir) {
  const directory = join(historyDir, "state");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) {
    throw new Error(`Moderation state path is not a directory: ${directory}`);
  }
  if ((stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  return createModerationStore(new DatabaseSync(join(directory, "wbo.sqlite")));
}
