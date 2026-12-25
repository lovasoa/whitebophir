const { createItemId } = require("./test_helpers.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const jsonwebtoken = require("jsonwebtoken");
const { createSocketScenario } = require("./test_helpers.js");
const { parseBoardNamesEnv } = require("../server/configuration/helpers.mjs");
const { MutationType } = require("../client-data/js/mutation_type.js");
const {
  USER_GROUPS,
  UserGroup,
} = require("../client-data/js/moderation_groups.js");
const {
  TOOL_BY_ID: {
    cursor: Cursor,
    eraser: Eraser,
    hand: Hand,
    rectangle: Rectangle,
    text: Text,
  },
} = require("../client-data/tools/manifest.js");
const {
  getBoardUser,
  hasModerationCoverage,
} = require("../server/socket/presence.mjs");

const boardName = "moderated";
const secret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const config = {
  MODERATOR_REQUIRED_BOARDS: [boardName],
  BOARD_MODERATORS: new Map([[boardName, new Set([secret])]]),
};
const moderator = { headers: { cookie: `wbo-user-secret-v1=${secret}` } };

/** @param {{emitted: Array<{event: string, payload: any}>}} created */
function boardState(created) {
  return created.emitted
    .filter((event) => event.event === "boardstate")
    .slice(-1)[0]?.payload;
}

test("moderator-required boards are opt-in, canonicalized and validated at startup", () => {
  for (const value of [undefined, "", " , "]) {
    assert.deepEqual(
      parseBoardNamesEnv("WBO_MODERATOR_REQUIRED_BOARDS", {
        WBO_MODERATOR_REQUIRED_BOARDS: value,
      }),
      [],
    );
  }
  assert.deepEqual(
    parseBoardNamesEnv("BOARDS", { BOARDS: " Anonymous, team " }),
    ["anonymous", "team"],
  );
  assert.throws(
    () =>
      parseBoardNamesEnv("WBO_MODERATOR_REQUIRED_BOARDS", {
        WBO_MODERATOR_REQUIRED_BOARDS: "anonymous other",
      }),
    /Invalid WBO_MODERATOR_REQUIRED_BOARDS/,
  );
});

test("old timer coverage follows ban expiry, grant expiry and disconnects", async (t) => {
  await createSocketScenario(
    { boardName, config },
    async ({ connect, invoke, getLoadedBoard, moderation }) => {
      const visitor = await connect({ id: "visitor" });
      const board = await getLoadedBoard(boardName);
      assert.equal(boardState(visitor).moderationUnavailable, true);
      assert.equal(boardState(visitor).readonly, true);
      const create = {
        tool: Rectangle.id,
        type: MutationType.CREATE,
        id: createItemId(visitor),
        color: "#112233",
        size: 10,
        x: 10,
        y: 10,
        x2: 30,
        y2: 30,
      };
      await invoke(visitor, "broadcast", create);
      assert.equal(board.getSeq(), 0);
      assert.equal(visitor.emitted.slice(-1)[0]?.event, "mutation_rejected");
      await invoke(visitor, "broadcast", {
        tool: Cursor.id,
        type: MutationType.UPDATE,
        x: 20,
        y: 20,
        color: "#112233",
        size: 20,
      });
      assert.equal(visitor.broadcasted.slice(-1)[0]?.event, "broadcast");
      assert.equal(board.getSeq(), 0);

      const oldTimerSecret = "dddddddddddddddddddddddddddddddd";
      const oldTimerIp = "203.0.113.20";
      const now = Date.now();
      for (
        let days = 1;
        days <= USER_GROUPS[UserGroup.OLD_TIMER].activeDays;
        days++
      ) {
        moderation.recordConnection(
          boardName,
          oldTimerSecret,
          "",
          now - days * 86_400_000,
        );
      }
      const durationMs = 900_000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      moderation.addBan(
        boardName,
        { userSecret: "", ip: oldTimerIp, name: "Shared address" },
        now,
        durationMs,
        UserGroup.MODERATOR,
      );
      const oldTimer = await connect({
        id: "old-timer",
        headers: { cookie: `wbo-user-secret-v1=${oldTimerSecret}` },
        remoteAddress: oldTimerIp,
      });
      assert.equal(boardState(oldTimer).group, UserGroup.OLD_TIMER);
      assert.equal(boardState(oldTimer).canClear, false);
      assert.equal(boardState(visitor).canEdit, false);
      t.mock.timers.tick(durationMs);
      assert.equal(boardState(visitor).canEdit, true);
      assert.equal(boardState(visitor).canUseRestrictedTools, undefined);
      assert.equal(boardState(visitor).readonly, false);
      create.id = createItemId(visitor);
      await invoke(visitor, "broadcast", create);
      assert.equal(board.getSeq(), 1);

      const permanent = await connect({ id: "moderator", ...moderator });
      await invoke(permanent, "set_temporary_moderator", {
        socketId: oldTimer.socket.id,
        durationMs,
      });
      assert.equal(boardState(oldTimer).group, UserGroup.MODERATOR);
      await invoke(permanent, "disconnecting", "transport close");
      t.mock.timers.tick(durationMs);
      assert.equal(boardState(oldTimer).group, UserGroup.OLD_TIMER);
      assert.equal(boardState(visitor).canEdit, true);
      await invoke(oldTimer, "disconnecting", "transport close");
      assert.equal(hasModerationCoverage(boardName), false);
      assert.equal(boardState(visitor).canEdit, false);
      await invoke(visitor, "broadcast", {
        tool: Hand.id,
        _children: [{ type: MutationType.DELETE, id: create.id }],
      });
      assert.equal(board.getSeq(), 1);
      assert.ok(board.board[create.id]);
      assert.equal(
        board.isReadOnly(),
        false,
        "the pause must not become stored board state",
      );

      const other = await connect({ id: "other", query: { board: "other" } });
      assert.equal(boardState(other).canEdit, true);
      assert.equal(boardState(other).moderationUnavailable, undefined);
      assert.equal(hasModerationCoverage("other"), false);
      t.mock.timers.reset();
    },
  );
});

test("a connection promotes all identity tabs and restricts text and deletes while moderators are away", async (t) => {
  const memberSecret = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const member = { headers: { cookie: `wbo-user-secret-v1=${memberSecret}` } };
  const day = 86_400_000;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await createSocketScenario(
    { boardName, config },
    async ({ connect, invoke, getLoadedBoard, moderation }) => {
      const tab = await connect({ id: "first-tab", ...member });
      assert.equal(boardState(tab).group, UserGroup.NEW);
      assert.equal(boardState(tab).canEdit, false);
      now += day;
      const promoted = await connect({ id: "second-tab", ...member });
      for (const socket of [tab, promoted]) {
        assert.equal(boardState(socket).group, UserGroup.SPROUT);
        assert.equal(boardState(socket).canEdit, true);
        assert.equal(boardState(socket).canUseRestrictedTools, false);
      }

      const board = await getLoadedBoard(boardName);
      const text = {
        tool: Text.id,
        type: MutationType.CREATE,
        id: createItemId(tab, "t"),
        color: "#112233",
        size: 10,
        x: 10,
        y: 10,
      };
      const shape = createItemId(tab);
      const copy = createItemId(tab);
      await invoke(tab, "broadcast", {
        ...text,
        tool: Rectangle.id,
        id: shape,
        x2: 30,
        y2: 30,
      });
      const erased = {
        tool: Eraser.id,
        type: MutationType.DELETE,
        id: shape,
      };
      const handDelete = {
        tool: Hand.id,
        _children: [
          { type: MutationType.COPY, id: shape, newid: copy },
          { type: MutationType.DELETE, id: shape },
        ],
      };
      for (const message of [text, erased, handDelete]) {
        await invoke(tab, "broadcast", message);
        assert.equal(tab.emitted.slice(-1)[0]?.event, "mutation_rejected");
      }
      assert.equal(board.getSeq(), 1);
      assert.ok(board.board[shape]);
      assert.equal(board.board[copy], undefined);

      const mod = await connect({ id: "moderator", ...moderator });
      assert.equal(boardState(tab).canUseRestrictedTools, undefined);
      await invoke(tab, "broadcast", text);
      assert.ok(board.board[text.id]);
      await invoke(mod, "disconnecting", "transport close");
      assert.equal(boardState(tab).canUseRestrictedTools, false);

      const sproutDays = USER_GROUPS[UserGroup.SPROUT].activeDays;
      const regularDays = USER_GROUPS[UserGroup.REGULAR].activeDays;
      for (let days = sproutDays; days < regularDays - 1; days++) {
        now += day;
        moderation.recordConnection(boardName, memberSecret, "", now);
      }
      now += day;
      const regular = await connect({ id: "regular", ...member });
      assert.equal(boardState(regular).group, UserGroup.REGULAR);
      assert.equal(boardState(tab).canBan, true);
      assert.equal(boardState(tab).canClear, false);
      assert.equal(hasModerationCoverage(boardName), false);
      const another = createItemId(tab, "t");
      await invoke(tab, "broadcast", { ...text, id: another });
      assert.ok(board.board[another]);
      await invoke(tab, "broadcast", erased);
      assert.equal(board.board[shape], undefined);
    },
  );
});

test("temporary moderation covers a board only until expiry, without another client request", async (t) => {
  const authSecret = "temporary-coverage-test";
  const editor = jsonwebtoken.sign({ roles: ["editor"] }, authSecret);
  await createSocketScenario(
    {
      boardName,
      config: {
        ...config,
        AUTH_SECRET_KEY: authSecret,
        SAVE_INTERVAL: 1_000_000,
        MAX_SAVE_DELAY: 1_000_000,
      },
    },
    async ({ connect, invoke, getLoadedBoard, moderation }) => {
      const accessReads = t.mock.method(moderation, "getAccess");
      const permanent = await connect({ id: "permanent", ...moderator });
      const headers = {
        cookie: "wbo-user-secret-v1=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      };
      const grantTarget = await connect({
        id: "grant-target",
        headers,
        token: editor,
      });
      const visitor = await connect({ id: "viewer", token: editor });
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      await invoke(permanent, "set_temporary_moderator", {
        socketId: grantTarget.socket.id,
        durationMs: 900_000,
      });
      await invoke(grantTarget, "disconnecting", "transport close");
      const temporary = await connect({ id: "temporary", headers });
      await invoke(permanent, "disconnecting", "transport close");
      assert.equal(boardState(visitor).canEdit, true);
      assert.equal(boardState(temporary).canBan, true);
      const readsBeforeDrawing = accessReads.mock.callCount();
      const board = await getLoadedBoard(boardName);
      await invoke(visitor, "broadcast", {
        tool: Rectangle.id,
        type: MutationType.CREATE,
        id: createItemId(visitor),
        color: "#112233",
        size: 10,
        x: 10,
        y: 10,
        x2: 30,
        y2: 30,
      });
      assert.equal(board.getSeq(), 1);
      t.mock.timers.tick(900_000);
      assert.equal(hasModerationCoverage(boardName), false);
      assert.equal(boardState(visitor).canEdit, false);
      assert.deepEqual(temporary.socket.disconnectCalls, [true]);
      await invoke(visitor, "broadcast", {
        tool: Rectangle.id,
        type: MutationType.CREATE,
        id: createItemId(visitor),
        color: "#112233",
        size: 10,
        x: 10,
        y: 10,
        x2: 30,
        y2: 30,
      });
      assert.equal(board.getSeq(), 1);
      assert.equal(accessReads.mock.callCount(), readsBeforeDrawing);
      t.mock.timers.reset();
    },
  );
});

test("revoking a temporary moderator updates coverage and all identity tabs", async () => {
  await createSocketScenario(
    { boardName, config },
    async ({ connect, invoke }) => {
      const permanent = await connect({ id: "permanent", ...moderator });
      const options = {
        headers: {
          cookie: "wbo-user-secret-v1=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      };
      const temporary = await connect({ id: "temporary", ...options });
      const tab = await connect({ id: "temporary-tab", ...options });
      await invoke(permanent, "set_temporary_moderator", {
        socketId: temporary.socket.id,
        durationMs: 900_000,
      });
      assert.equal(boardState(tab).canBan, true);
      await invoke(permanent, "set_temporary_moderator", {
        socketId: tab.socket.id,
        durationMs: 0,
      });
      assert.equal(boardState(temporary).canBan, false);
      assert.equal(boardState(tab).canBan, false);
      await invoke(permanent, "disconnecting", "transport close");
      assert.equal(boardState(temporary).canEdit, false);
      assert.equal(boardState(tab).canEdit, false);
    },
  );
});

test("accepted personal-info text auto-reports only to moderators, with a typing cooldown and no bans", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await createSocketScenario(
    { boardName, config },
    async ({ connect, invoke, getLoadedBoard }) => {
      const mod = await connect({ id: "mod", ...moderator });
      const visitor = await connect({
        id: "writer",
        remoteAddress: "203.0.113.10",
      });
      const peer = await connect({ id: "peer", remoteAddress: "203.0.113.11" });
      const reports = () =>
        mod.emitted.filter((event) => event.event === "user_reported");
      const textId = createItemId(visitor, "t");
      const update = (/** @type {string} */ txt, id = textId) =>
        invoke(visitor, "broadcast", {
          tool: Text.id,
          type: MutationType.UPDATE,
          id,
          txt,
        });
      await update("alex@example.org", "missing");
      assert.equal(
        reports().length,
        0,
        "rejected writes must not create alerts",
      );
      await invoke(visitor, "broadcast", {
        tool: Text.id,
        type: MutationType.CREATE,
        id: textId,
        color: "#112233",
        size: 20,
        x: 100,
        y: 100,
      });
      await update("hello");
      assert.equal(reports().length, 0);
      await update("alex@example.org");
      assert.equal(reports().length, 1);
      assert.deepEqual(reports()[0]?.payload, {
        reporterName: "",
        reportedName: getBoardUser(boardName, visitor.socket.id)?.name,
        automatic: true,
      });
      await update("alex@example.org please send photos");
      assert.equal(
        reports().length,
        1,
        "live updates must not flood moderators",
      );
      now += 60_000;
      await update("скинь номер");
      assert.equal(reports().length, 2);
      assert.equal(
        peer.emitted.some((event) => event.event === "user_reported"),
        false,
      );
      assert.equal(
        visitor.emitted.some((event) => event.event === "user_reported"),
        false,
      );
      assert.equal(visitor.socket.disconnected, undefined);
      assert.equal(
        (await getLoadedBoard(boardName)).board[textId].txt,
        "скинь номер",
      );
      await invoke(mod, "report_user", {
        socketId: visitor.socket.id,
        banDurationMs: 900_000,
        moderationRule: "personal_information",
      });
      now += 60_000;
      await update("other@example.org");
      assert.equal(reports().length, 2);
    },
  );
});

test("auto-reports work without the presence gate and missed notifications do not consume cooldown", async () => {
  await createSocketScenario(
    { boardName, config: { ...config, MODERATOR_REQUIRED_BOARDS: [] } },
    async ({ connect, invoke }) => {
      const visitor = await connect({ id: "writer" });
      const textId = createItemId(visitor, "t");
      await invoke(visitor, "broadcast", {
        tool: Text.id,
        type: MutationType.CREATE,
        id: textId,
        color: "#112233",
        size: 20,
        x: 100,
        y: 100,
      });
      await invoke(visitor, "broadcast", {
        tool: Text.id,
        type: MutationType.UPDATE,
        id: textId,
        txt: "alex@example.org",
      });
      const mod = await connect({ id: "mod", ...moderator });
      await invoke(visitor, "broadcast", {
        tool: Text.id,
        type: MutationType.UPDATE,
        id: textId,
        txt: "other@example.org",
      });
      assert.equal(
        mod.emitted.some((event) => event.event === "user_reported"),
        true,
      );
    },
  );
});
