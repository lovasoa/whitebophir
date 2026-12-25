import { createHash, randomUUID, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  MAX_REPUTATION_DAYS,
  reputationGroup,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
import { MAX_NICKNAME_LENGTH } from "../../client-data/js/nickname.js";
import { USER_SECRET_MAX_AGE_SECONDS } from "../auth/user_secret_cookie.mjs";

/** @import { ActiveBan } from "../../types/app-runtime.d.ts" */
/** @import { Group } from "../../client-data/js/moderation_groups.js" */
/** @typedef {{banExpiresAt: number, temporaryModeratorExpiresAt: number, reputation?: Group}} ModerationAccess */
/** @typedef {ReturnType<typeof createModerationStore>} ModerationStore */
/** @typedef {{userSecret: string, ip: string, name: string, moderationRule?: string}} BanTarget */

const SCHEMA_VERSION = 6;
const DAY_MS = 86_400_000;
const NICKNAME_CHANGE_INTERVAL_MS = DAY_MS / 2;
const IDENTITY_IDLE_MS = USER_SECRET_MAX_AGE_SECONDS * 1000;

/** @param {DatabaseSync} db */
function migrate(db) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === SCHEMA_VERSION) return;
  if (typeof version !== "number" || version < 0 || version > SCHEMA_VERSION) {
    throw new Error(`Unsupported moderation database version: ${version}`);
  }
  db.exec("BEGIN IMMEDIATE");
  if (version < 3) migrateReputationTables(db, version);
  if (version < 4) {
    db.exec(`
      CREATE TABLE nicknames (
        user_id_fingerprint BLOB NOT NULL PRIMARY KEY
          CHECK (length(user_id_fingerprint) = 32),
        nickname TEXT CHECK (length(nickname) BETWEEN 1 AND ${MAX_NICKNAME_LENGTH}),
        changed_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX nicknames_by_last_seen ON nicknames (last_seen_at);
    `);
  }
  if (version < 5)
    db.exec(
      `ALTER TABLE bans ADD COLUMN issuer_group INTEGER NOT NULL DEFAULT ${UserGroup.MODERATOR}`,
    );
  if (version < 6)
    db.exec(`
    CREATE TABLE creator_aliases (
      board TEXT NOT NULL,
      user_id_fingerprint BLOB NOT NULL CHECK (length(user_id_fingerprint) = 32),
      alias TEXT NOT NULL CHECK (length(alias) = 8),
      PRIMARY KEY (board, user_id_fingerprint),
      UNIQUE (board, alias)
    ) STRICT;
  `);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
}

/** @param {DatabaseSync} db @param {number} version */
function migrateReputationTables(db, version) {
  if (version !== 0) {
    db.exec(`
      ALTER TABLE bans RENAME TO legacy_bans;
      ALTER TABLE temporary_moderator_grants RENAME TO legacy_grants;
    `);
  }
  if (version === 2) {
    db.exec("ALTER TABLE user_connections RENAME TO legacy_user_connections");
  }
  db.exec(`
    CREATE TABLE bans (
      board TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      moderation_rule TEXT,
      banned_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      user_id_fingerprint BLOB,
      ip TEXT,
      PRIMARY KEY (board, id),
      CHECK (user_id_fingerprint IS NOT NULL OR ip IS NOT NULL)
    ) STRICT;

    CREATE TABLE temporary_moderator_grants (
      board TEXT NOT NULL,
      user_id_fingerprint BLOB NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (board, user_id_fingerprint)
    ) STRICT;

    CREATE TABLE user_connections (
      board TEXT NOT NULL,
      user_id_fingerprint BLOB NOT NULL,
      connected_at INTEGER NOT NULL
    ) STRICT;
  `);
  if (version !== 0) {
    db.exec(`
      INSERT INTO bans (board, id, name, moderation_rule, banned_at, expires_at, user_id_fingerprint, ip)
        SELECT board, id, name, moderation_rule, banned_at, expires_at, unhex(cookie_fingerprint), ip
        FROM legacy_bans;
      INSERT INTO temporary_moderator_grants (board, user_id_fingerprint, expires_at)
        SELECT board, unhex(cookie_fingerprint), expires_at FROM legacy_grants;
      DROP TABLE legacy_bans;
      DROP TABLE legacy_grants;
    `);
  }
  if (version === 2) {
    db.exec(`
      INSERT INTO user_connections (board, user_id_fingerprint, connected_at)
        SELECT board, unhex(cookie_fingerprint), connected_at FROM legacy_user_connections;
      DROP TABLE legacy_user_connections;
    `);
  }
  db.exec(`
    CREATE INDEX bans_by_identity ON bans (board, user_id_fingerprint, expires_at);
    CREATE INDEX bans_by_ip ON bans (board, ip, expires_at);
    CREATE INDEX bans_by_board_expiry ON bans (board, expires_at);
    CREATE INDEX grants_by_expiry ON temporary_moderator_grants (expires_at);
    CREATE INDEX connections_by_identity ON user_connections (board, user_id_fingerprint, connected_at);
  `);
}

/** @param {string} userSecret */
function fingerprintUserId(userSecret) {
  return userSecret ? createHash("sha256").update(userSecret).digest() : null;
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
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS nicknames_by_name ON nicknames (nickname)",
    );

    // Only a ban targeting this identity resets its active days.
    const readAccess = db.prepare(`
      SELECT (SELECT MAX(expires_at) FROM bans
              WHERE board = $board AND user_id_fingerprint = $fingerprint) AS identityBanEndsAt,
             COALESCE((SELECT expires_at FROM temporary_moderator_grants
                       WHERE board = $board AND user_id_fingerprint = $fingerprint), 0)
               AS temporaryModeratorExpiresAt
    `);
    // A lower-ranked user may have banned someone else sharing this IP.
    // Filter before taking the maximum so overlapping bans expire independently.
    const readBanExpiry = db.prepare(`
      SELECT COALESCE(MAX(expires_at), 0) AS expiry FROM (
        SELECT issuer_group, expires_at FROM bans
        WHERE board = $board AND user_id_fingerprint = $fingerprint
        UNION ALL
        SELECT issuer_group, expires_at FROM bans
        WHERE board = $board AND ip = $ip
      ) WHERE issuer_group > $group
    `);
    const insertConnection = db.prepare(`
      INSERT INTO user_connections (board, user_id_fingerprint, connected_at)
      VALUES (?, ?, ?)
    `);
    const findConnectionInRange = db.prepare(`
      SELECT 1 FROM user_connections
      WHERE board = ? AND user_id_fingerprint = ? AND connected_at >= ? AND connected_at < ?
      LIMIT 1
    `);
    // Seek once per UTC date, skipping all reconnects within that date.
    const countDays = db.prepare(`
      WITH RECURSIVE visits(connected_at, day_count) AS (
        SELECT MAX(connected_at), 1 FROM user_connections
        WHERE board = $board AND user_id_fingerprint = $fingerprint AND connected_at >= $since
        UNION ALL
        SELECT (
          SELECT MAX(connected_at) FROM user_connections
          WHERE board = $board AND user_id_fingerprint = $fingerprint AND connected_at >= $since
            AND connected_at < visits.connected_at / ${DAY_MS} * ${DAY_MS}
        ), day_count + 1
        FROM visits WHERE connected_at IS NOT NULL AND day_count < ${MAX_REPUTATION_DAYS}
      )
      SELECT COUNT(connected_at) AS days FROM visits
    `);
    const insertBan = db.prepare(`
      INSERT INTO bans (board, id, name, moderation_rule, banned_at, expires_at, user_id_fingerprint, ip, issuer_group)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const endBan = db.prepare(
      "UPDATE bans SET expires_at = ? WHERE board = ? AND id = ? AND expires_at > ?",
    );
    const readBans = db.prepare(`
      SELECT id, name, banned_at AS bannedAt, expires_at AS expiresAt,
             moderation_rule AS moderationRule
      FROM bans
      WHERE board = ? AND expires_at > ?
      ORDER BY banned_at DESC, id
    `);
    const setGrant = db.prepare(`
      INSERT INTO temporary_moderator_grants (board, user_id_fingerprint, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT (board, user_id_fingerprint) DO UPDATE SET expires_at = excluded.expires_at
    `);
    const deleteGrant = db.prepare(
      "DELETE FROM temporary_moderator_grants WHERE board = ? AND user_id_fingerprint = ?",
    );
    const pruneGrants = db.prepare(
      "DELETE FROM temporary_moderator_grants WHERE expires_at <= ?",
    );

    /** @param {string} board @param {Buffer | null} fingerprint @param {string} ip @param {boolean} withReputation */
    function accessForIdentity(board, fingerprint, ip, withReputation) {
      const identity = { $board: board, $fingerprint: fingerprint };
      const { identityBanEndsAt, temporaryModeratorExpiresAt } =
        /** @type {{identityBanEndsAt: number | null, temporaryModeratorExpiresAt: number}} */ (
          readAccess.get(identity)
        );
      const since = identityBanEndsAt ?? 0;
      const days =
        withReputation && fingerprint
          ? activeDays(board, fingerprint, since)
          : null;
      const reputation =
        days === null
          ? undefined
          : reputationGroup(days, identityBanEndsAt !== null);
      const banExpiresAt = Number(
        readBanExpiry.get({
          ...identity,
          $ip: ip || null,
          $group: reputation ?? UserGroup.NEW,
        })?.expiry,
      );
      return {
        since,
        days: days ?? 0,
        access: { banExpiresAt, temporaryModeratorExpiresAt, reputation },
      };
    }

    /** @param {string} board @param {Buffer} fingerprint @param {number} since */
    function activeDays(board, fingerprint, since) {
      return Number(
        countDays.get({
          $board: board,
          $fingerprint: fingerprint,
          $since: since,
        })?.days,
      );
    }

    const readNickname = db.prepare(`
      SELECT nickname, changed_at FROM nicknames
      WHERE user_id_fingerprint = ? AND last_seen_at > ?
    `);
    const writeNickname = db.prepare(`
      INSERT INTO nicknames (user_id_fingerprint, nickname, changed_at, last_seen_at)
      SELECT $key, $nickname, $now, $now
      WHERE NOT EXISTS (SELECT 1 FROM nicknames WHERE nickname = $nickname)
      ON CONFLICT (user_id_fingerprint) DO UPDATE SET
        nickname = excluded.nickname,
        changed_at = excluded.changed_at,
        last_seen_at = excluded.last_seen_at
    `);
    const touchNickname = db.prepare(`
      UPDATE nicknames SET last_seen_at = ?
      WHERE user_id_fingerprint = ? AND last_seen_at > ? RETURNING nickname
    `);
    const pruneNicknames = db.prepare(
      "DELETE FROM nicknames WHERE last_seen_at <= ?",
    );

    const getCreatorAlias = db.prepare(
      "SELECT alias FROM creator_aliases WHERE board = ? AND user_id_fingerprint = ?",
    );
    const insertCreatorAlias = db.prepare(
      "INSERT OR IGNORE INTO creator_aliases (board, user_id_fingerprint, alias) VALUES (?, ?, ?)",
    );
    return {
      /** @param {string} board @param {string} userSecret */
      creatorAlias(board, userSecret) {
        const fingerprint = fingerprintUserId(userSecret);
        if (!fingerprint) return randomBytes(6).toString("base64url");
        for (;;) {
          const existing = getCreatorAlias.get(board, fingerprint);
          if (existing) return /** @type {string} */ (existing.alias);
          const alias = randomBytes(6).toString("base64url");
          if (insertCreatorAlias.run(board, fingerprint, alias).changes)
            return alias;
        }
      },
      /** @param {string} userSecret @param {number} now */
      getNickname(userSecret, now) {
        return userSecret
          ? /** @type {string | null} */ (
              touchNickname.get(
                now,
                fingerprintUserId(userSecret),
                now - IDENTITY_IDLE_MS,
              )?.nickname ?? null
            )
          : null;
      },
      /** @param {string} userSecret @param {string | null} nickname @param {number} now */
      setNickname(userSecret, nickname, now) {
        const key = fingerprintUserId(userSecret);
        const previous = readNickname.get(key, now - IDENTITY_IDLE_MS);
        if ((previous?.nickname ?? null) === nickname) return "unchanged";
        if (
          previous &&
          now - Number(previous.changed_at) < NICKNAME_CHANGE_INTERVAL_MS
        )
          return "rate_limited";
        // Keep a cleared row so resetting cannot bypass the change limit.
        const { changes } = writeNickname.run({ key, nickname, now });
        return changes ? "changed" : "taken";
      },
      /**
       * @param {string} boardName @param {string} userSecret @param {string} ip
       * @param {boolean} [withReputation]
       * @returns {ModerationAccess}
       */
      getAccess(boardName, userSecret, ip, withReputation = false) {
        return accessForIdentity(
          boardName.toLowerCase(),
          fingerprintUserId(userSecret),
          ip,
          withReputation,
        ).access;
      },
      /** Returns whether the connection promoted this identity on the board.
       * @param {string} boardName @param {string} userSecret @param {string} ip @param {number} now
       */
      recordConnection(boardName, userSecret, ip, now) {
        const fingerprint = fingerprintUserId(userSecret);
        if (!fingerprint) return false;
        const board = boardName.toLowerCase();
        const { access, since, days } = accessForIdentity(
          board,
          fingerprint,
          ip,
          true,
        );
        if (access.banExpiresAt > now) return false;
        const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
        const alreadyActiveToday = findConnectionInRange.get(
          board,
          fingerprint,
          Math.max(dayStart, since),
          dayStart + DAY_MS,
        );
        insertConnection.run(board, fingerprint, now);
        if (alreadyActiveToday) return false;
        return reputationGroup(days + 1, since > 0) !== access.reputation;
      },
      /**
       * @param {string} boardName @param {BanTarget} target
       * @param {number} now @param {number} durationMs @param {Group} issuerGroup
       */
      addBan(boardName, target, now, durationMs, issuerGroup) {
        insertBan.run(
          boardName.toLowerCase(),
          randomUUID(),
          target.name,
          target.moderationRule ?? null,
          now,
          now + durationMs,
          fingerprintUserId(target.userSecret),
          target.ip || null,
          issuerGroup,
        );
      },
      /** @param {string} boardName @param {string} id @param {number} now */
      revokeBan(boardName, id, now) {
        return endBan.run(now, boardName.toLowerCase(), id, now).changes > 0;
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
        const fingerprint = fingerprintUserId(userSecret);
        if (expiresAt === null) deleteGrant.run(board, fingerprint);
        else setGrant.run(board, fingerprint, expiresAt);
      },
      /** @param {number} now */
      pruneExpiredState(now) {
        pruneGrants.run(now);
        pruneNicknames.run(now - IDENTITY_IDLE_MS);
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
