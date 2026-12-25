const { spawnSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { UserGroup } = require("../client-data/js/moderation_groups.js");
const {
  USER_SECRET_MAX_AGE_SECONDS,
} = require("../server/auth/user_secret_cookie.mjs");
const {
  createModerationStore,
  openModerationStore,
} = require("../server/persistence/moderation_store.mjs");
const { withTemporaryHistoryDir } = require("./test_helpers.js");

const first = {
  name: "First",
  userSecret: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ip: "203.0.113.1",
  moderationRule: "harassment",
};
const second = {
  name: "Second",
  userSecret: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  ip: first.ip,
};
const day = 86_400_000;
const fingerprint = (/** @type {string} */ userSecret) =>
  createHash("sha256").update(userSecret).digest();

test("the private moderation database retains exact decisions across reopen", async () => {
  await withTemporaryHistoryDir("wbo-moderation-", async ({ historyDir }) => {
    let store = openModerationStore(historyDir);
    const now = 1000;
    store.recordConnection("Board", first.userSecret, first.ip, now - 1);
    store.addBan("Board", first, now, 5000, UserGroup.MODERATOR);
    store.setTemporaryModerator("Board", second.userSecret, 7000);
    const bans = store.listBans("board", now);
    store.close();

    const directory = path.join(historyDir, "state");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const db = new DatabaseSync(path.join(directory, "wbo.sqlite"));
    store = createModerationStore(db);
    try {
      assert.equal(
        db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "delete",
      );
      assert.equal(db.prepare("PRAGMA synchronous").get()?.synchronous, 3);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 7);
      for (const [table, userSecret] of Object.entries({
        bans: first.userSecret,
        temporary_moderator_grants: second.userSecret,
        user_connections: first.userSecret,
      })) {
        assert.deepEqual(
          db.prepare(`SELECT user_id_fingerprint FROM ${table}`).get()
            ?.user_id_fingerprint,
          new Uint8Array(fingerprint(userSecret)),
        );
      }

      assert.equal(bans.length, 1);
      assert.deepEqual(store.listBans("board", now + 1), bans);
      assert.deepEqual(bans[0], {
        id: bans[0]?.id,
        name: first.name,
        bannedAt: now,
        expiresAt: 6000,
        moderationRule: first.moderationRule,
      });
      assert.equal(
        store.getAccess("Board", first.userSecret, "").banExpiresAt,
        6000,
      );
      assert.equal(store.getAccess("board", "", first.ip).banExpiresAt, 6000);
      assert.equal(store.getAccess("board", "", "203.0.113.2").banExpiresAt, 0);
      assert.equal(
        store.getAccess("board", second.userSecret, "")
          .temporaryModeratorExpiresAt,
        7000,
      );
      assert.equal(
        store.getAccess("other", second.userSecret, first.ip)
          .temporaryModeratorExpiresAt,
        0,
      );
      assert.deepEqual(store.listBans("other", now), []);

      store.pruneExpiredState(6000);
      assert.deepEqual(store.listBans("board", 6000), []);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM bans").get()?.count,
        1,
      );
      assert.equal(
        store.getAccess("board", first.userSecret, first.ip, true).reputation,
        UserGroup.PREVIOUSLY_BANNED,
      );
      assert.equal(
        store.getAccess("board", second.userSecret, "")
          .temporaryModeratorExpiresAt,
        7000,
      );
      store.pruneExpiredState(7000);
      assert.equal(
        store.getAccess("board", second.userSecret, "")
          .temporaryModeratorExpiresAt,
        0,
      );
    } finally {
      store.close();
    }
  });
});

test("nicknames use change time independently of activity and preserve existing moderation state", async () => {
  await withTemporaryHistoryDir("wbo-nicknames-", async ({ historyDir }) => {
    const initial = openModerationStore(historyDir);
    const secret = first.userSecret;
    const now = 100_000;
    const year = USER_SECRET_MAX_AGE_SECONDS * 1000;
    initial.addBan("board", first, now, year, UserGroup.MODERATOR);
    initial.setTemporaryModerator("other", secret, now + year);
    initial.close();
    const db = new DatabaseSync(path.join(historyDir, "state", "wbo.sqlite"));
    db.exec(
      "DROP TABLE nicknames; ALTER TABLE bans DROP COLUMN issuer_group; PRAGMA user_version = 3;",
    );
    const store = createModerationStore(db);
    try {
      assert.equal(
        store.getAccess("board", secret, "").banExpiresAt,
        now + year,
      );
      assert.equal(
        store.getAccess("other", secret, "").temporaryModeratorExpiresAt,
        now + year,
      );
      assert.equal(store.getNickname(secret, now), null);
      assert.equal(store.setNickname(secret, "fern", now), "changed");
      assert.equal(store.setNickname(secret, null, now + 1), "rate_limited");
      assert.equal(store.setNickname(secret, "fern", now + 1), "unchanged");
      const halfDay = 12 * 60 * 60 * 1000;
      assert.equal(store.setNickname("other", "fern", now), "taken");
      assert.equal(store.setNickname("other", "alba", now), "changed");
      assert.equal(store.getNickname(secret, now + halfDay - 1), "fern");
      assert.equal(
        store.setNickname(secret, null, now + halfDay - 1),
        "rate_limited",
      );
      assert.equal(store.setNickname(secret, null, now + halfDay), "changed");
      assert.equal(
        store.setNickname(secret, "fern", now + halfDay + 1),
        "rate_limited",
      );
      assert.equal(
        store.setNickname(secret, "fern", now + 2 * halfDay),
        "changed",
      );
      const active = now + year - 1;
      assert.equal(store.getNickname(secret, active), "fern");
      const row = db.prepare("SELECT * FROM nicknames").get();
      assert.deepEqual(
        row?.user_id_fingerprint,
        new Uint8Array(fingerprint(secret)),
      );
      assert.ok(row);
      assert.equal(row.changed_at, now + 2 * halfDay);
      assert.equal(row.last_seen_at, active);
      assert.equal(store.getNickname(secret, active + year - 1), "fern");
      store.pruneExpiredState(active + 2 * year - 1);
      assert.equal(
        db.prepare("SELECT count(*) AS count FROM nicknames").get()?.count,
        0,
      );
    } finally {
      store.close();
    }
  });
});

test("a longer ban from a peer on the same IP cannot extend a higher rank’s ban", () => {
  const store = createModerationStore(new DatabaseSync(":memory:"));
  try {
    const { userSecret, ip } = second;
    const now = 3 * day;
    store.recordConnection("board", userSecret, ip, day);
    store.recordConnection("board", userSecret, ip, 2 * day);
    store.addBan("board", first, now, 900_000, UserGroup.SPROUT);
    store.addBan("board", first, now, 60_000, UserGroup.REGULAR);
    const access = store.getAccess("board", userSecret, ip, true);
    assert.equal(access.reputation, UserGroup.SPROUT);
    assert.equal(access.banExpiresAt, now + 60_000);
    assert.equal(
      store.getAccess("board", first.userSecret, "", true).banExpiresAt,
      now + 900_000,
    );
  } finally {
    store.close();
  }
});

test("revoking a ban preserves other decisions for the same cookie or IP", () => {
  const store = createModerationStore(new DatabaseSync(":memory:"));
  try {
    store.addBan("board", first, 1000, 5000, UserGroup.MODERATOR);
    store.addBan("board", second, 2000, 5000, UserGroup.MODERATOR);
    store.addBan(
      "board",
      { ...first, ip: "" },
      3000,
      1000,
      UserGroup.MODERATOR,
    );
    const [laterCookieBan, newerIpBan, olderBan] = store.listBans(
      "board",
      3000,
    );
    assert.ok(laterCookieBan && newerIpBan && olderBan);
    assert.equal(
      store.getAccess("board", first.userSecret, first.ip).banExpiresAt,
      7000,
    );
    assert.equal(
      store.getAccess("board", first.userSecret, "").banExpiresAt,
      6000,
    );
    assert.equal(store.revokeBan("other-board", olderBan.id, 3000), false);
    assert.equal(store.revokeBan("board", olderBan.id, 3000), true);
    assert.equal(store.getAccess("board", "", first.ip).banExpiresAt, 7000);
    assert.equal(
      store.getAccess("board", first.userSecret, "").banExpiresAt,
      4000,
    );
    assert.equal(store.revokeBan("board", laterCookieBan.id, 4000), false);
    assert.equal(store.revokeBan("board", newerIpBan.id, 4000), true);
    assert.deepEqual(store.listBans("board", 4000), []);
    assert.equal(
      store.getAccess("board", second.userSecret, "").banExpiresAt,
      4000,
    );
  } finally {
    store.close();
  }
});

for (const version of [1, 2]) {
  test(`schema v${version} upgrades hex fingerprints without losing moderation history`, () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE bans (
        board TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        moderation_rule TEXT,
        banned_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        cookie_fingerprint TEXT,
        ip TEXT,
        PRIMARY KEY (board, id)
      ) STRICT;
      CREATE INDEX bans_by_ip ON bans (board, ip, expires_at);
      CREATE TABLE temporary_moderator_grants (
        board TEXT NOT NULL,
        cookie_fingerprint TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (board, cookie_fingerprint)
      ) STRICT;
      CREATE INDEX grants_by_expiry ON temporary_moderator_grants (expires_at);
      PRAGMA user_version = ${version};
    `);
    const cookie = fingerprint(first.userSecret).toString("hex");
    const grantee = fingerprint(second.userSecret).toString("hex");
    db.prepare(`
      INSERT INTO bans VALUES
        ('board', 'legacy', 'First', 'harassment', 1000, 6000, ?, NULL),
        ('board', 'ip-only', 'IP only', NULL, 1000, 4000, NULL, ?)
    `).run(cookie, first.ip);
    db.prepare(
      "INSERT INTO temporary_moderator_grants VALUES ('board', ?, 7000)",
    ).run(grantee);
    if (version === 2) {
      db.exec(`
        CREATE TABLE user_connections (
          board TEXT NOT NULL,
          cookie_fingerprint TEXT NOT NULL,
          utc_day INTEGER NOT NULL,
          connected_at INTEGER NOT NULL,
          PRIMARY KEY (board, cookie_fingerprint, utc_day)
        ) WITHOUT ROWID, STRICT;
      `);
      db.prepare("INSERT INTO user_connections VALUES ('board', ?, 1, ?)").run(
        grantee,
        day + 1000,
      );
    }

    const upgraded = createModerationStore(db);
    try {
      assert.equal(
        upgraded.getAccess("board", first.userSecret, "", true).reputation,
        UserGroup.PREVIOUSLY_BANNED,
      );
      assert.equal(
        upgraded.getAccess("board", first.userSecret, "").banExpiresAt,
        6000,
      );
      assert.equal(
        upgraded.getAccess("board", "", first.ip).banExpiresAt,
        4000,
      );
      assert.equal(upgraded.listBans("board", 5999)[0]?.expiresAt, 6000);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM bans").get()?.count,
        2,
      );
      assert.equal(
        upgraded.getAccess("board", second.userSecret, "")
          .temporaryModeratorExpiresAt,
        7000,
      );
      if (version === 2) {
        assert.deepEqual(
          db
            .prepare("SELECT * FROM user_connections")
            .all()
            .map((row) => ({ ...row })),
          [
            {
              board: "board",
              user_id_fingerprint: new Uint8Array(
                fingerprint(second.userSecret),
              ),
              connected_at: day + 1000,
            },
          ],
        );
        assert.equal(
          upgraded.recordConnection("board", second.userSecret, "", 2 * day),
          true,
        );
      }
    } finally {
      upgraded.close();
    }
  });
}

test("only distinct connection dates since the last ban ended count toward reputation", () => {
  const db = new DatabaseSync(":memory:");
  const store = createModerationStore(db);
  const start = 10 * day;
  const group = (secret = first.userSecret, board = "board") =>
    store.getAccess(board, secret, first.ip, true).reputation;
  const visit = (/** @type {number} */ at, secret = first.userSecret) =>
    store.recordConnection("Board", secret, first.ip, at);
  try {
    assert.equal(visit(start), false);
    assert.equal(visit(start), false);
    assert.equal(visit(start + 1000), false);
    assert.equal(group(), UserGroup.NEW);
    const nextVisit = start + 2 * day;
    assert.equal(visit(nextVisit), true);
    assert.equal(visit(nextVisit + 1000), false);
    assert.equal(group(), UserGroup.SPROUT);
    assert.equal(group(first.userSecret, "other"), UserGroup.NEW);
    assert.equal(visit(start, ""), false);
    const banStart = nextVisit + 2000;
    store.addBan("board", first, banStart, day, UserGroup.MODERATOR);
    assert.equal(group(), UserGroup.PREVIOUSLY_BANNED);
    assert.equal(group(second.userSecret), UserGroup.NEW);
    assert.equal(visit(banStart + 1000), false);
    assert.equal(visit(banStart + 1000, second.userSecret), false);
    const ban = store.listBans("board", banStart)[0];
    assert.ok(ban);
    const revokedAt = banStart + 3000;
    assert.equal(store.revokeBan("board", ban.id, revokedAt), true);
    assert.equal(visit(revokedAt), false);
    assert.equal(visit(revokedAt + 1000), false);
    assert.equal(group(), UserGroup.PREVIOUSLY_BANNED);
    assert.equal(visit(nextVisit + day), true);
    assert.equal(group(), UserGroup.SPROUT);
    assert.deepEqual(
      db
        .prepare(
          "SELECT connected_at FROM user_connections ORDER BY connected_at",
        )
        .all()
        .map((row) => row.connected_at),
      [
        start,
        start,
        start + 1000,
        nextVisit,
        nextVisit + 1000,
        revokedAt,
        revokedAt + 1000,
        nextVisit + day,
      ],
    );
  } finally {
    store.close();
  }
});

test("an unreadable database or failed schema update stops initialization", async () => {
  await withTemporaryHistoryDir(
    "wbo-moderation-broken-",
    async ({ historyDir }) => {
      openModerationStore(historyDir).close();
      const file = path.join(historyDir, "state", "wbo.sqlite");
      await writeFile(file, "unreadable SQLite data");
      const startup = spawnSync(
        process.execPath,
        [require.resolve("../server/server.mjs")],
        {
          env: {
            ...process.env,
            WBO_HISTORY_DIR: historyDir,
            WBO_SILENT: "true",
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      assert.equal(startup.status, 1);
      assert.match(startup.stderr, /not a database/);

      const conflictFile = path.join(historyDir, "conflict.sqlite");
      const conflict = new DatabaseSync(conflictFile);
      conflict.exec("CREATE TABLE temporary_moderator_grants (conflict TEXT)");
      assert.throws(() => createModerationStore(conflict), /already exists/);
      const reopened = new DatabaseSync(conflictFile);
      try {
        assert.equal(
          reopened.prepare("PRAGMA user_version").get()?.user_version,
          0,
        );
        assert.equal(
          reopened
            .prepare("SELECT name FROM sqlite_schema WHERE name = 'bans'")
            .get(),
          undefined,
        );
      } finally {
        reopened.close();
      }
    },
  );
});

test("new databases omit legacy aliases, and upgrades retain existing aliases", () => {
  const db = new DatabaseSync(":memory:");
  const store = createModerationStore(db);
  assert.equal(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE name = 'creator_aliases'")
      .get(),
    undefined,
  );
  store.addBan("board", first, 1000, 5000, UserGroup.MODERATOR);
  db.exec(`CREATE TABLE creator_aliases (
      board TEXT NOT NULL,
      user_id_fingerprint BLOB NOT NULL CHECK (length(user_id_fingerprint) = 32),
      alias TEXT NOT NULL CHECK (length(alias) = 8),
      PRIMARY KEY (board, user_id_fingerprint), UNIQUE (board, alias)
    ) STRICT;
    PRAGMA user_version = 6`);
  db.prepare("INSERT INTO creator_aliases VALUES (?, ?, ?)").run(
    "board",
    fingerprint(first.userSecret),
    "oldalias",
  );
  const upgraded = createModerationStore(db);
  assert.deepEqual(
    { ...db.prepare("SELECT board, alias FROM creator_aliases").get() },
    { board: "board", alias: "oldalias" },
  );
  assert.equal(
    upgraded.getAccess("board", first.userSecret, "").banExpiresAt,
    6000,
  );
  upgraded.close();
});

test("schema version 5 upgrades without creating a legacy alias table", () => {
  const db = new DatabaseSync(":memory:");
  const store = createModerationStore(db);
  store.addBan("board", first, 1000, 5000, UserGroup.MODERATOR);
  db.exec("PRAGMA user_version = 5");
  const upgraded = createModerationStore(db);
  assert.equal(
    upgraded.getAccess("board", first.userSecret, "").banExpiresAt,
    6000,
  );
  assert.equal(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE name = 'creator_aliases'")
      .get(),
    undefined,
  );
  upgraded.close();
});
