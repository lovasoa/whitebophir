const assert = require("node:assert/strict");
const { stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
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
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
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

      store.pruneExpired(6000);
      assert.equal(
        store.getAccess("board", first.userSecret, first.ip).banExpiresAt,
        0,
      );
      assert.equal(
        store.getAccess("board", second.userSecret, "")
          .temporaryModeratorExpiresAt,
        7000,
      );
      store.pruneExpired(7000);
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
