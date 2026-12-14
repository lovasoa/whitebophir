const assert = require("node:assert/strict");
const test = require("node:test");
const { createSocketScenario } = require("./test_helpers.js");
const { MODERATION_RULES } = require("../client-data/js/moderation_rules.js");
const { UserGroup } = require("../client-data/js/moderation_groups.js");

const boardName = "strict-moderation-reports";
const moderatorSecret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaabb";
const scenario = {
  boardName,
  config: {
    BOARD_MODERATORS: new Map([[boardName, new Set([moderatorSecret])]]),
  },
};

test("moderation rejects payloads the dialog cannot send without side effects", async () => {
  await createSocketScenario(
    scenario,
    async ({ connect, invoke, moderation, test: socketTest }) => {
      const moderator = await connect({
        id: "strict-mod",
        headers: { cookie: `wbo-user-secret-v1=${moderatorSecret}` },
        remoteAddress: "203.0.113.1",
      });
      const peer = await connect({
        id: "strict-peer",
        remoteAddress: "203.0.113.2",
      });
      const target = await connect({
        id: "strict-target",
        remoteAddress: "203.0.113.3",
      });
      const socketId = target.socket.id;
      const valid = {
        socketId,
        banDurationMs: 900_000,
        moderationRule: "harassment",
      };
      const invalid = [
        undefined,
        null,
        true,
        42,
        "report",
        [],
        [valid],
        { ...valid, socketId: null },
        { ...valid, socketId: "" },
        { socketId },
        { socketId, moderationRule: "harassment" },
        { socketId, banDurationMs: 900_000 },
        ...[
          undefined,
          null,
          false,
          123,
          {},
          [],
          "",
          "unknown",
          " Harassment ",
        ].map((moderationRule) => ({ ...valid, moderationRule })),
        ...[
          undefined,
          null,
          false,
          "0",
          "900000",
          [],
          {},
          NaN,
          Infinity,
          -1,
          1,
          1000,
          900_000.5,
          2 * 60 * 60 * 1000,
          604_800_001,
        ].map((banDurationMs) => ({ ...valid, banDurationMs })),
        { socketId, banDurationMs: 0 },
        { ...valid, clientMutationId: "extra" },
        Object.assign(Object.create({ moderationRule: "harassment" }), {
          socketId,
          banDurationMs: 900_000,
          extra: true,
        }),
      ];
      const eventCounts = [moderator, peer, target].map(
        (created) => created.emitted.length,
      );
      for (const payload of invalid)
        await invoke(moderator, "report_user", payload);
      for (const payload of [
        valid,
        { socketId, banDurationMs: 0 },
        { socketId, moderationRule: "harassment" },
        { socketId, extra: true },
      ]) {
        await invoke(peer, "report_user", payload);
      }
      assert.deepEqual(
        [moderator, peer, target].map((created) => created.emitted.length),
        eventCounts,
      );
      for (const created of [moderator, peer, target]) {
        assert.equal(created.socket.client.conn.closeCalls.length, 0);
        assert.equal(created.socket.disconnectCalls.length, 0);
      }
      assert.deepEqual(moderation.listBans(boardName, Date.now()), []);
      assert.equal(socketTest.getLastUserReportLog(), null);
    },
  );
});

test("moderation accepts every dialog rule and duration with the reason intact", async () => {
  await createSocketScenario(
    scenario,
    async ({ connect, invoke, moderation }) => {
      const moderator = await connect({
        id: "valid-mod",
        headers: { cookie: `wbo-user-secret-v1=${moderatorSecret}` },
        remoteAddress: "203.0.113.10",
      });
      const durations = [0, 900_000, 1_800_000, 86_400_000, 604_800_000];
      for (const [index, rule] of MODERATION_RULES.entries()) {
        const target = await connect({
          id: `valid-target-${index}`,
          remoteAddress: `203.0.113.${20 + index}`,
        });
        const banDurationMs = durations[index % durations.length];
        assert.notEqual(banDurationMs, undefined);
        await invoke(moderator, "report_user", {
          socketId: target.socket.id,
          banDurationMs,
          moderationRule: rule.id,
        });
        assert.equal(target.socket.client.conn.closeCalls.length, 1);
        assert.deepEqual(
          target.emitted
            .filter((event) => event.event === "moderation_disconnect")
            .map((event) => event.payload),
          [{ banDurationMs, moderationRule: rule.id, source: "moderator" }],
        );
        const ban = moderation
          .listBans(boardName, Date.now())
          .find((entry) => entry.moderationRule === rule.id);
        if (banDurationMs === 0) assert.equal(ban, undefined);
        else {
          assert.ok(ban);
          assert.equal(ban.expiresAt - ban.bannedAt, banDurationMs);
        }
      }
      assert.equal(moderator.socket.client.conn.closeCalls.length, 0);
    },
  );
});

test("earned moderation enforces rank and duration on a shared IP", async () => {
  await createSocketScenario(
    {
      ...scenario,
      config: { ...scenario.config, MODERATOR_REQUIRED_BOARDS: [boardName] },
    },
    async ({ connect, invoke, moderation }) => {
      const now = Date.now();
      const day = 86_400_000;
      const ip = "203.0.113.42";
      /** @param {string} id @param {number} days @param {string} secret */
      async function member(id, days, secret) {
        for (let daysAgo = days - 1; daysAgo > 0; daysAgo--)
          moderation.recordConnection(
            boardName,
            secret,
            ip,
            now - daysAgo * day,
          );
        return connect({
          id,
          headers: { cookie: `wbo-user-secret-v1=${secret}` },
          remoteAddress: ip,
        });
      }
      const sprout = await member("sprout", 2, "1".repeat(32));
      const regular = await member("regular", 10, "2".repeat(32));
      const regularPeer = await member("regular-peer", 10, "3".repeat(32));
      const oldTimer = await member("old-timer", 100, "4".repeat(32));
      const novice = await member("novice", 1, "5".repeat(32));
      const warned = await member("warned", 1, "b".repeat(32));
      const mod = await member("moderator", 0, moderatorSecret);
      const otherMod = await member("temporary-moderator", 0, "6".repeat(32));
      await invoke(mod, "set_temporary_moderator", {
        socketId: otherMod.socket.id,
        durationMs: 900_000,
      });
      const lastState = (/** @type {typeof regular} */ client) =>
        client.emitted
          .filter(({ event }) => event === "boardstate")
          .slice(-1)[0]?.payload;
      assert.equal(lastState(oldTimer).group, UserGroup.OLD_TIMER);
      assert.equal(lastState(otherMod).group, UserGroup.MODERATOR);

      const act = (
        /** @type {typeof regular} */ actor,
        /** @type {typeof regular} */ target,
        /** @type {number} */ banDurationMs,
      ) =>
        invoke(actor, "report_user", {
          socketId: target.socket.id,
          banDurationMs,
          moderationRule: "spam",
        });
      for (const target of [regularPeer, oldTimer, mod])
        await act(regular, target, 1_800_000);
      await act(sprout, regular, 0);
      await act(sprout, novice, 1_800_000);
      await act(regular, sprout, day);
      await act(oldTimer, regular, 7 * day);
      await act(mod, otherMod, day);
      assert.deepEqual(moderation.listBans(boardName, now), []);
      assert.equal(regular.socket.client.conn.closeCalls.length, 0);

      const returningSecret = "8".repeat(32);
      moderation.addBan(
        boardName,
        { name: "returning", userSecret: returningSecret, ip: "" },
        now - day,
        900_000,
        UserGroup.MODERATOR,
      );
      for (const reverse of [false, true]) {
        const returning = await member(
          `returning-${reverse}`,
          1,
          returningSecret,
        );
        const fresh = await member(`fresh-${reverse}`, 1, "9".repeat(32));
        assert.equal(lastState(returning).group, UserGroup.PREVIOUSLY_BANNED);
        const [from, to] = reverse ? [fresh, returning] : [returning, fresh];
        await invoke(from, "report_user", { socketId: to.socket.id });
        assert.equal(from.socket.client.conn.closeCalls.length, 1);
        assert.equal(to.socket.client.conn.closeCalls.length, 1);
      }

      const reporter = await member("reporter", 1, "7".repeat(32));
      await invoke(reporter, "report_user", { socketId: sprout.socket.id });
      assert.equal(reporter.socket.client.conn.closeCalls.length, 1);
      assert.equal(sprout.socket.client.conn.closeCalls.length, 0);
      assert.equal(
        mod.emitted.filter(({ event }) => event === "user_reported").length,
        3,
      );

      assert.equal(lastState(sprout).canBan, true);
      await act(sprout, warned, 0);
      assert.equal(warned.socket.client.conn.closeCalls.length, 1);
      await act(sprout, novice, 900_000);
      assert.equal(sprout.socket.client.conn.closeCalls.length, 0);
      assert.equal(novice.socket.client.conn.closeCalls.length, 1);

      assert.equal(lastState(sprout).canBan, true);
      assert.equal(lastState(regular).canBan, true);
      const newIdentity = await member("new-identity", 1, "c".repeat(32));
      assert.equal(lastState(newIdentity).canReport, false);

      await act(regular, sprout, 1_800_000);
      assert.equal(sprout.socket.client.conn.closeCalls.length, 1);
      assert.equal(lastState(sprout).group, UserGroup.PREVIOUSLY_BANNED);
      assert.equal(lastState(sprout).canReport, false);
      assert.equal(lastState(regularPeer).canBan, true);
      await act(oldTimer, regular, day);
      assert.equal(regular.socket.client.conn.closeCalls.length, 1);
      assert.equal(lastState(regularPeer).canBan, false);
      assert.equal(lastState(oldTimer).canBan, true);
      const bans = moderation.listBans(boardName, now);
      assert.deepEqual(
        bans
          .map(({ bannedAt, expiresAt }) => expiresAt - bannedAt)
          .sort((a, b) => a - b),
        [900_000, 1_800_000, day],
      );
    },
  );
});
