const test = require("node:test");
const assert = require("node:assert/strict");

const RateLimitCommon = require("../client-data/js/rate_limit_common.js");
const RateLimitHistory = require("../client-data/js/rate_limit_history.js");
const { MutationType } = require("../client-data/js/message_tool_metadata.js");
const {
  TOOL_BY_ID: { pencil: Pencil, text: Text },
} = require("../client-data/tools/manifest.js");

test("server fixed windows preserve counts until the period expires", () => {
  const initial = RateLimitCommon.createRateLimitState(1_000);
  const consumed = RateLimitCommon.consumeFixedWindowRateLimit(
    initial,
    2,
    5_000,
    2_000,
  );

  assert.deepEqual(initial, {
    windowStart: 1_000,
    count: 0,
    lastSeen: 1_000,
  });
  assert.deepEqual(consumed, {
    windowStart: 1_000,
    count: 2,
    lastSeen: 2_000,
  });
  assert.equal(
    RateLimitCommon.getRateLimitRemainingMs(consumed, 5_000, 2_500),
    3_500,
  );
  assert.deepEqual(
    RateLimitCommon.normalizeRateLimitState(consumed, 5_000, 6_500),
    {
      windowStart: 6_500,
      count: 0,
      lastSeen: 6_500,
    },
  );
});

test("emission history expires enough cost for an atomic batch", () => {
  let history = RateLimitHistory.recordRateLimitUsage(null, 3, 0);
  history = RateLimitHistory.recordRateLimitUsage(history, 2, 500);
  history = RateLimitHistory.recordRateLimitUsage(history, 4, 900);
  assert.equal(
    RateLimitHistory.getRateLimitHistoryWaitMs(history, 2, 10, 1_000, 999),
    1,
  );
  assert.equal(
    RateLimitHistory.getRateLimitHistoryWaitMs(history, 2, 10, 1_000, 1_000),
    0,
  );
  assert.equal(
    RateLimitHistory.getRateLimitHistoryWaitMs(history, 5, 10, 1_000, 1_000),
    500,
  );
  assert.equal(
    RateLimitHistory.getRateLimitHistoryWaitMs(history, 1, 10, 1_000, 2_000),
    0,
  );
  assert.equal(history.total, 0);
  assert.equal(
    RateLimitHistory.getRateLimitHistoryWaitMs(history, 11, 10, 1_000, 2_000),
    0,
  );
});

test("emission history stays bounded across many windows", () => {
  let history = null;
  for (let now = 0; now < 10_000; now++) {
    assert.equal(
      RateLimitHistory.getRateLimitHistoryWaitMs(history, 1, 1_000, 1_000, now),
      0,
    );
    history = RateLimitHistory.recordRateLimitUsage(history, 1, now);
    assert.ok(history.entries.length <= 4_004);
  }
  assert.ok(history);
  assert.equal(history.total, 1_000);
});

test("effective rate-limit definitions honor board overrides", () => {
  const definition = {
    limit: 240,
    periodMs: 60_000,
    overrides: {
      anonymous: {
        limit: 120,
        periodMs: 45_000,
      },
    },
  };

  assert.deepEqual(
    RateLimitCommon.getEffectiveRateLimitDefinition(definition, "team-board"),
    {
      limit: 240,
      periodMs: 60_000,
    },
  );
  assert.deepEqual(
    RateLimitCommon.getEffectiveRateLimitDefinition(definition, "anonymous"),
    {
      limit: 120,
      periodMs: 45_000,
    },
  );
});

test("anonymous fixed-window limits reopen exactly after the remaining wait", () => {
  const definition = {
    limit: 10,
    anonymousLimit: 1,
    periodMs: 1_000,
  };
  const effective = RateLimitCommon.getEffectiveRateLimitDefinition(
    definition,
    "anonymous",
  );
  const consumed = RateLimitCommon.consumeFixedWindowRateLimit(
    RateLimitCommon.createRateLimitState(1_000),
    1,
    effective.periodMs,
    1_000,
  );

  assert.deepEqual(effective, {
    limit: 1,
    periodMs: 1_000,
  });
  assert.equal(
    RateLimitCommon.getRateLimitRemainingMs(
      consumed,
      effective.periodMs,
      1_500,
    ),
    500,
  );
  assert.equal(
    RateLimitCommon.normalizeRateLimitState(consumed, effective.periodMs, 2_000)
      .count,
    0,
  );
});

test("action counters classify constructive and destructive batch costs", () => {
  const batch = {
    _children: [
      { type: MutationType.DELETE, id: "shape-1" },
      { type: MutationType.COPY, id: "shape-2", newid: "shape-3" },
      { type: MutationType.APPEND, parent: "line-1", x: 10, y: 20 },
      { type: MutationType.CLEAR, id: "" },
    ],
  };

  assert.equal(RateLimitCommon.countDestructiveActions(batch), 2);
  assert.equal(RateLimitCommon.countConstructiveActions(batch), 1);
  assert.equal(
    RateLimitCommon.isConstructiveAction({
      type: MutationType.CREATE,
      id: "rect-1",
    }),
    true,
  );
  assert.equal(
    RateLimitCommon.isConstructiveAction({
      type: MutationType.UPDATE,
      id: "rect-1",
    }),
    false,
  );
});

test("text creation counters charge creates and url-like text updates", () => {
  const batch = {
    _children: [
      { tool: Text.id, type: MutationType.CREATE, id: "text-1" },
      {
        tool: Text.id,
        type: MutationType.UPDATE,
        id: "text-1",
        txt: "hello",
      },
      {
        tool: Text.id,
        type: MutationType.UPDATE,
        id: "text-1",
        txt: "https://example.com/demo",
      },
      {
        tool: Text.id,
        type: MutationType.UPDATE,
        id: "text-2",
        txt: "www.example.com/demo",
      },
      { tool: Pencil.id, type: MutationType.CREATE, id: "line-1" },
    ],
  };

  assert.equal(RateLimitCommon.countTextCreationActions(batch), 3);
  assert.equal(
    RateLimitCommon.countTextCreationActions({
      tool: Text.id,
      type: MutationType.CREATE,
      id: "text-3",
    }),
    1,
  );
  assert.equal(
    RateLimitCommon.countTextCreationActions({
      tool: Text.id,
      type: MutationType.UPDATE,
      id: "text-3",
      txt: "plain text",
    }),
    0,
  );
  assert.equal(
    RateLimitCommon.countTextCreationActions({
      tool: Text.id,
      type: MutationType.UPDATE,
      id: "text-3",
      txt: "http://example.com",
    }),
    1,
  );
});

test("live reputation scales board overrides without penalizing previously banned users", () => {
  const {
    RateLimitModule,
  } = require("../client-data/js/board_full_runtime_modules.js");
  const { UserGroup } = require("../client-data/js/moderation_groups.js");
  const {
    DEFAULT_BOARD_STATE,
  } = require("../client-data/js/board_page_state.js");
  const access = { boardState: { ...DEFAULT_BOARD_STATE } };
  const rates = new RateLimitModule(
    {
      serverConfig: {
        RATE_LIMITS: {
          general: {
            limit: 50,
            periodMs: 5000,
            overrides: { shared: { limit: 10, periodMs: 1000 } },
          },
        },
      },
    },
    { boardName: "shared", token: null },
    access,
  );
  for (const [group, expected] of /** @type {const} */ ([
    [UserGroup.PREVIOUSLY_BANNED, 10],
    [UserGroup.NEW, 10],
    [UserGroup.SPROUT, 20],
    [UserGroup.REGULAR, 40],
    [UserGroup.OLD_TIMER, 80],
    [UserGroup.MODERATOR, 160],
  ])) {
    access.boardState.group = group;
    assert.deepEqual(rates.getEffectiveRateLimit("general"), {
      limit: expected,
      periodMs: 1000,
    });
  }
});
