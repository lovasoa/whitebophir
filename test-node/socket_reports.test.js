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

/** @param {(...args: any[]) => any} handler @param {unknown} message */
async function submitBoardReport(
  handler,
  message = { moderationRule: "violence" },
) {
  /** @type {import("../types/app-runtime.d.ts").ReportBoardAck | undefined} */
  let result;
  await handler(
    message,
    (/** @type {import("../types/app-runtime.d.ts").ReportBoardAck} */ ack) => {
      assert.equal(result, undefined);
      result = ack;
    },
  );
  assert.ok(result);
  return result;
}

test("board reports log only the server-bound board and rule without moderation effects", async (t) => {
  const { logger } = require("../server/observability/index.mjs");
  const reports = t.mock.method(logger, "warn", () => {});
  await createSocketScenario(
    scenario,
    async ({
      connect,
      handler,
      moderation,
      getLoadedBoard,
      test: socketTest,
    }) => {
      const viewer = await connect({
        id: "board-reporter",
        remoteAddress: "203.0.113.1",
      });
      const report = handler(viewer, "report_board");
      const board = await getLoadedBoard(boardName);
      const seq = board.getSeq();
      const events = viewer.emitted.length;
      const valid = { moderationRule: "violence" };
      for (const payload of [
        null,
        [],
        "violence",
        {},
        { moderationRule: 1 },
        { moderationRule: "unknown" },
        { ...valid, board: "other-board" },
        { ...valid, token: "secret" },
        { ...valid, socketId: viewer.socket.id },
        { ...valid, banDurationMs: 900_000 },
      ]) {
        assert.deepEqual(await submitBoardReport(report, payload), {
          ok: false,
          reason: "invalid",
        });
      }
      await report(valid); // Missing acknowledgement cannot submit.
      assert.deepEqual(await submitBoardReport(report, valid), { ok: true });
      assert.equal(viewer.emitted.length, events);
      const moderator = await connect({
        id: "board-moderator",
        headers: { cookie: `wbo-user-secret-v1=${moderatorSecret}` },
        remoteAddress: "203.0.113.2",
      });
      const before = [viewer, moderator].map((created) => [
        created.emitted.length,
        created.broadcasted.length,
      ]);
      assert.deepEqual(
        await submitBoardReport(handler(moderator, "report_board"), {
          moderationRule: "illegal",
        }),
        { ok: true },
      );
      assert.deepEqual(
        [viewer, moderator].map((created) => [
          created.emitted.length,
          created.broadcasted.length,
        ]),
        before,
      );
      viewer.socket.rooms.delete(boardName);
      assert.deepEqual(await submitBoardReport(report, valid), {
        ok: false,
        reason: "unavailable",
      });
      for (const created of [viewer, moderator]) {
        assert.equal(created.socket.client.conn.closeCalls.length, 0);
        assert.equal(created.socket.disconnectCalls.length, 0);
      }
      assert.equal(board.getSeq(), seq);
      assert.deepEqual(moderation.listBans(boardName, Date.now()), []);
      assert.equal(socketTest.getLastUserReportLog(), null);
    },
  );
  assert.deepEqual(
    reports.mock.calls
      .filter(({ arguments: args }) => args[0] === "board.reported")
      .map(({ arguments: args }) => args[1]),
    [
      { board: boardName, moderationRule: "violence" },
      { board: boardName, moderationRule: "illegal" },
    ],
  );
});

test("board reports recheck JWT expiry and active bans for read-only viewers", async (t) => {
  const jwt = require("jsonwebtoken");
  const { logger } = require("../server/observability/index.mjs");
  const { writeBoard } = require("./test_helpers.js");
  const reports = t.mock.method(logger, "warn", () => {});
  const secret = "report-test-jwt";
  const cookie = "cccccccccccccccccccccccccccccccc";
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const token = jwt.sign({ roles: [`reader:${boardName}`] }, secret, {
    expiresIn: 60,
  });
  await createSocketScenario(
    { boardName, config: { AUTH_SECRET_KEY: secret } },
    async ({ historyDir, connect, handler, moderation }) => {
      assert.ok(historyDir);
      await writeBoard(historyDir, boardName, {}, { readonly: true });
      const viewer = await connect({
        token,
        headers: { cookie: `wbo-user-secret-v1=${cookie}` },
      });
      assert.equal(
        viewer.emitted.find(({ event }) => event === "boardstate")?.payload
          .canEdit,
        false,
      );
      const report = handler(viewer, "report_board");
      assert.deepEqual(await submitBoardReport(report), { ok: true });
      moderation.addBan(
        boardName,
        { userSecret: cookie, name: "Viewer", ip: "127.0.0.1" },
        now,
        10_000,
        UserGroup.MODERATOR,
      );
      assert.deepEqual(await submitBoardReport(report), {
        ok: false,
        reason: "unavailable",
      });
      clock.mock.mockImplementation(() => now + 61_000);
      assert.deepEqual(await submitBoardReport(report), {
        ok: false,
        reason: "unavailable",
      });
    },
  );
  assert.deepEqual(
    reports.mock.calls
      .filter(({ arguments: args }) => args[0] === "board.reported")
      .map(({ arguments: args }) => args[1]),
    [{ board: boardName, moderationRule: "violence" }],
  );
});

test("board report budgets span sockets and boards without disconnecting reporters", async (t) => {
  const { logger } = require("../server/observability/index.mjs");
  const reports = t.mock.method(logger, "warn", () => {});
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const cookie = "dddddddddddddddddddddddddddddddd";
  await createSocketScenario(scenario, async ({ connect, invoke, handler }) => {
    const first = await connect({
      id: "first",
      headers: { cookie: `wbo-user-secret-v1=${cookie}` },
    });
    for (let i = 0; i < 3; i++)
      assert.deepEqual(
        await submitBoardReport(handler(first, "report_board")),
        { ok: true },
      );
    await invoke(first, "disconnecting");
    const next = await connect({
      id: "next",
      headers: { cookie: `wbo-user-secret-v1=${cookie}` },
      query: { board: "second-board" },
    });
    assert.deepEqual(await submitBoardReport(handler(next, "report_board")), {
      ok: false,
      reason: "rate_limited",
    });
    // 17 more distinct identities on the same IP consume the shared budget.
    for (let i = 0; i < 17; i++) {
      const other = await connect({ id: `other-${i}` });
      assert.deepEqual(
        await submitBoardReport(handler(other, "report_board")),
        { ok: true },
      );
    }
    const blocked = await connect({ id: "ip-limited" });
    assert.deepEqual(
      await submitBoardReport(handler(blocked, "report_board")),
      { ok: false, reason: "rate_limited" },
    );
    assert.equal(blocked.socket.disconnectCalls.length, 0);
    assert.equal(blocked.socket.client.conn.closeCalls.length, 0);
    clock.mock.mockImplementation(() => now + 60 * 60 * 1000);
    assert.deepEqual(await submitBoardReport(handler(next, "report_board")), {
      ok: true,
    });
  });
  assert.equal(
    reports.mock.calls.filter(
      ({ arguments: args }) => args[0] === "board.reported",
    ).length,
    21,
  );
});
