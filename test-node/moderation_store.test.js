const assert = require("node:assert/strict");
const { stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { UserGroup } = require("../client-data/js/moderation_groups.js");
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

test("the private moderation database retains exact decisions across reopen", async () => {
  await withTemporaryHistoryDir("wbo-moderation-", async ({ historyDir }) => {
    let store = openModerationStore(historyDir);
    const now = 1000;
    store.addBan("Board", first, now, 5000);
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
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
      for (const table of ["bans", "temporary_moderator_grants"]) {
        const fingerprint = db
          .prepare(`SELECT cookie_fingerprint FROM ${table}`)
          .get()?.cookie_fingerprint;
        assert.match(String(fingerprint), /^[a-f0-9]{64}$/);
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

      store.pruneExpiredGrants(6000);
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
      store.pruneExpiredGrants(7000);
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

test("revoking a ban preserves other decisions for the same cookie or IP", () => {
  const store = createModerationStore(new DatabaseSync(":memory:"));
  try {
    store.addBan("board", first, 1000, 5000);
    store.addBan("board", second, 2000, 5000);
    store.addBan("board", { ...first, ip: "" }, 3000, 1000);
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

test("the schema upgrade preserves live bans and temporary grants", () => {
  const db = new DatabaseSync(":memory:");
  const original = createModerationStore(db);
  original.addBan("board", first, 1000, 5000);
  original.setTemporaryModerator("board", second.userSecret, 7000);
  db.exec(`
    DROP TABLE user_connections;
    DROP INDEX bans_by_board_expiry;
    CREATE INDEX bans_by_expiry ON bans (expires_at);
    PRAGMA user_version = 1;
  `);
  const upgraded = createModerationStore(db);
  try {
    assert.equal(
      upgraded.getAccess("board", first.userSecret, "", true).reputation,
      UserGroup.PREVIOUSLY_BANNED,
    );
    assert.equal(upgraded.listBans("board", 5999)[0]?.expiresAt, 6000);
    assert.equal(
      upgraded.getAccess("board", second.userSecret, "")
        .temporaryModeratorExpiresAt,
      7000,
    );
  } finally {
    upgraded.close();
  }
});

test("only distinct connection dates since the last ban ended count toward reputation", () => {
  const db = new DatabaseSync(":memory:");
  const store = createModerationStore(db);
  const day = 86_400_000;
  const start = 10 * day;
  const group = (secret = first.userSecret, board = "board") =>
    store.getAccess(board, secret, first.ip, true).reputation;
  const visit = (/** @type {number} */ at, secret = first.userSecret) =>
    store.recordConnection("Board", secret, first.ip, at);
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal(visit(start + i * day), i === 4);
      assert.equal(visit(start + i * day + 1000), false);
    }
    assert.equal(group(), UserGroup.SPROUT);
    assert.equal(group(first.userSecret, "other"), UserGroup.NEW);
    assert.equal(visit(start, ""), false);
    const banStart = start + 4 * day + 2000;
    store.addBan("board", first, banStart, day);
    assert.equal(group(), UserGroup.PREVIOUSLY_BANNED);
    assert.equal(group(second.userSecret), UserGroup.NEW);
    assert.equal(visit(banStart + 1000), false);
    assert.equal(visit(banStart + 1000, second.userSecret), false);
    const ban = store.listBans("board", banStart)[0];
    assert.ok(ban);
    const revokedAt = banStart + 3000;
    assert.equal(store.revokeBan("board", ban.id, revokedAt), true);
    visit(revokedAt);
    for (let i = 1; i < 4; i++) visit(revokedAt + i * day);
    assert.equal(group(), UserGroup.PREVIOUSLY_BANNED);
    assert.equal(visit(revokedAt + 4 * day), true);
    assert.equal(group(), UserGroup.SPROUT);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM user_connections").get()?.count,
      9,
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
      assert.throws(() => openModerationStore(historyDir), /not a database/);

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
