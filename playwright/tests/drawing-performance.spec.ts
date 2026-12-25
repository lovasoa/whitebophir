import { MutationType } from "../../client-data/js/mutation_type.js";
import { TOOL_CODE_BY_ID } from "../../client-data/tools/tool-order.js";
import type { DrawingPerformanceSummary } from "../../types/app-runtime";
import { createBoardPage, expect, test } from "../fixtures/test";

declare global {
  interface Window {
    drawingSummaries: DrawingPerformanceSummary[];
    drawingMeasures: PerformanceMeasure[];
  }
}

async function collectDrawingMeasures(
  page: import("@playwright/test").Page,
  boardName: string,
) {
  await page.route(`**/boards/${boardName}?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(
        "<html",
        '<html data-wbo-performance="true"',
      ),
    });
  });
  await page.addInitScript(() => {
    window.drawingMeasures = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        if (entry.name === "wbo.drawing")
          window.drawingMeasures.push(entry as PerformanceMeasure);
    }).observe({ type: "measure", buffered: true });
  });
}

const limitedTest = test.extend({
  serverOptions: { env: { WBO_MAX_EMIT_COUNT: "*:2/5s" } },
});

limitedTest(
  "drawing telemetry separates local pacing from an explicit server cutoff",
  async ({ boardPage, page }) => {
    const boardName = "drawing-limit";
    await collectDrawingMeasures(page, boardName);
    await boardPage.gotoBoard(boardName);
    await boardPage.selectTool("pencil");
    await boardPage.waitForBoardWritable();
    await page.mouse.move(170, 220);
    await page.mouse.down();
    await page.mouse.move(370, 230, { steps: 5 });
    await expect
      .poll(() =>
        page.evaluate(() => window.WBOApp.writes.localRateLimitedUntil),
      )
      .toBeGreaterThan(0);
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(() => window.drawingMeasures[0]?.detail.drawing),
      )
      .toMatchObject({
        terminationReason: "release",
        rateLimitSource: "client",
        rateLimitKind: "general",
        rateLimitScope: "user",
      });
    expect(
      await page.evaluate(
        () => window.drawingMeasures[0]?.detail.drawing.rateLimitWaitMs,
      ),
    ).toBeGreaterThan(0);

    await page.mouse.move(180, 240);
    await page.mouse.down();
    await page.mouse.move(300, 260, { steps: 3 });
    // Bypass local pacing so the server rejects an actual message mid-stroke.
    await page.evaluate(
      ({ tool, type }) =>
        window.WBOApp.connection.socket?.emit("broadcast", {
          tool,
          type,
          id: "extra-write",
          color: "#123456",
          size: 10,
        }),
      { tool: TOOL_CODE_BY_ID.pencil, type: MutationType.CREATE },
    );
    await expect
      .poll(() =>
        page.evaluate(() => window.drawingMeasures[1]?.detail.drawing),
      )
      .toMatchObject({
        terminationReason: "rate-limit",
        rateLimitSource: "server",
        rateLimitKind: "general",
        rateLimitScope: "user",
      });
    await page.mouse.up();
  },
);

test("opt-in User Timing exposes drawing context and bounds retained history", async ({
  page,
  boardPage,
  server,
}) => {
  const boardName = "user-timing";
  await collectDrawingMeasures(page, boardName);
  await boardPage.gotoBoard(boardName);
  await expect(page.locator("html")).toHaveAttribute(
    "data-wbo-performance",
    "true",
  );
  await boardPage.selectTool("pencil");
  await boardPage.waitForBoardWritable();
  for (let i = 0; i < 3; i++) {
    await page.mouse.move(150, 240 + i * 30);
    await page.mouse.down();
    await page.mouse.move(450, 250 + i * 30, { steps: 10 });
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.drawingMeasures.length))
      .toBe(i + 1);
  }
  const result = await page.evaluate(async () => {
    // A late exporter can recover the latest sample without retaining every
    // stroke. The active observer above must still receive all three.
    const buffered = await new Promise<PerformanceMeasure[]>((resolve) => {
      const observer = new PerformanceObserver((list) => {
        observer.disconnect();
        resolve(list.getEntries() as PerformanceMeasure[]);
      });
      observer.observe({ type: "measure", buffered: true });
    });
    const entry = buffered.find((entry) => entry.name === "wbo.drawing");
    if (!entry) throw Error("Missing drawing measure");
    const drawingArea = window.WBOApp.dom.drawingArea;
    if (!drawingArea) throw Error("Drawing area is not attached");
    return {
      retained: performance.getEntriesByName("wbo.drawing", "measure").length,
      buffered: buffered.filter((entry) => entry.name === "wbo.drawing").length,
      ready: performance.getEntriesByName("wbo.ready", "mark").length,
      drawing: entry.detail.drawing,
      duration: entry.duration,
      start: performance.timeOrigin + entry.startTime,
      current: {
        boardItemCount: drawingArea.childElementCount,
        zoom: window.WBOApp.viewportState.controller.getScale(),
        connectedUserCount: window.WBOApp.presence.users.size,
        connectionState: window.WBOApp.connection.state,
      },
    };
  });
  expect(result.retained).toBe(1);
  expect(result.buffered).toBe(1);
  expect(result.ready).toBe(1);
  expect(result.drawing).toMatchObject({
    ...result.current,
    toolId: "pencil",
    inputType: "mouse",
    terminationReason: "release",
    userGroup: "new",
    rateLimitSource: "none",
    rateLimitKind: "none",
    rateLimitWaitMs: 0,
    pointIntervalMs: 16,
    strokeStartTimeMs: result.start,
    strokeDurationMs: result.duration,
  });
  expect(result.drawing.feedbackCount).toBeGreaterThan(0);
  expect(result.drawing.maxFeedbackWaitMs).toBe(
    Math.max(
      result.drawing.maxMovingFeedbackWaitMs,
      result.drawing.maxReleaseFeedbackWaitMs,
    ),
  );
  expect(result.drawing.over100ms).toBe(
    Number(result.drawing.maxFeedbackWaitMs > 100),
  );
  const batch = await page.evaluate(() => {
    window.WBOApp.toolRegistry.flushPendingDraws();
    const [measure] = performance.getEntriesByName(
      "wbo.ink_batch",
      "measure",
    ) as PerformanceMeasure[];
    return { ...measure?.detail.inkBatch, duration: measure?.duration };
  });
  expect(batch.size).toBeGreaterThan(0);
  expect(batch.commitMs).toBe(batch.duration);
  await server.waitForStoredBoard(
    server.dataPath,
    boardName,
    (board) => Object.values(board).length === 3,
  );
});

test("expiry applies to the writer and replay without losing pending ink", async ({
  boardPage,
  page,
}) => {
  await boardPage.gotoBoard("expiry-rendering");
  await boardPage.selectTool("pencil");
  await boardPage.waitForBoardWritable();
  const result = await page.evaluate(
    async ({ pencil, create, batch }) => {
      const app = window.WBOApp;
      const replay = app.replay;
      const area = app.dom.drawingArea;
      const socket = app.connection.socket?.id;
      if (!area || !socket) throw Error("Board unavailable");
      const stroke = (id: string) => ({
        tool: pencil,
        type: create,
        id,
        color: "#123456",
        size: 10,
      });
      const ids = () => Array.from(area.children, (node) => node.id);
      await app.messages.messageForTool(stroke("old"));
      app.toolRegistry.flushPendingDraws();
      // The local path has already been drawn when its acknowledgement arrives.
      await app.messages.messageForTool(stroke("local"));
      const seq = replay.authoritativeSeq + 1;
      await replay.processIncomingBroadcast({
        seq,
        acceptedAtMs: 1,
        mutation: { ...stroke("local"), socket, expired: ["old"] },
      });
      const during = ids();
      app.toolRegistry.flushPendingDraws();
      const writer = ids();
      await replay.processIncomingBroadcast({
        type: batch,
        fromSeq: seq,
        seq: seq + 2,
        _children: [
          { ...stroke("first"), expired: ["local"] },
          { ...stroke("last"), expired: ["first"] },
        ],
      });
      app.toolRegistry.flushPendingDraws();
      return {
        during,
        writer,
        replayed: ids(),
        advanced: replay.authoritativeSeq - seq,
      };
    },
    {
      pencil: TOOL_CODE_BY_ID.pencil,
      create: MutationType.CREATE,
      batch: MutationType.BATCH,
    },
  );
  expect(result).toEqual({
    during: ["old"],
    writer: ["local"],
    replayed: ["last"],
    advanced: 2,
  });
});

test("collaborative drawing bounds rendering work per update", async ({
  page,
  boardPage,
  server,
}) => {
  await boardPage.gotoBoard("collaborative-rendering-budget");
  await boardPage.selectTool("pencil");
  await boardPage.waitForBoardWritable();
  await page.mouse.move(150, 240);
  await page.mouse.down();
  await page.mouse.move(180, 250);
  const work = await page.evaluate(
    async ({ pencil, rectangle, hand, create, append, update }) => {
      const app = window.WBOApp;
      const remoteCount = 7;
      const movedCount = 8;
      await app.toolRegistry.bootTool("hand");
      for (let i = 0; i < movedCount; i++) {
        app.replay.incomingBroadcastQueue.push({
          tool: rectangle,
          type: create,
          id: `moved-${i}`,
          color: "#123456",
          size: 10,
          x: i * 20,
          y: 100,
          x2: i * 20 + 10,
          y2: 120,
        });
      }
      await app.replay.drainIncomingBroadcastQueue();
      // Exercise the real receive pipeline, without socket delivery or machine
      // speed determining how many points happen to arrive in a rendering step.
      for (let i = 0; i < remoteCount; i++) {
        app.replay.incomingBroadcastQueue.push({
          tool: pencil,
          type: create,
          id: `remote-${i}`,
          color: "#123456",
          size: 10,
          socket: `peer-${i}`,
        });
      }
      await app.replay.drainIncomingBroadcastQueue();
      const records: MutationRecord[] = [];
      const observer = new MutationObserver((batch) => records.push(...batch));
      const drawingArea = document.getElementById("drawingArea");
      if (!drawingArea) throw Error("Missing drawing area");
      observer.observe(document.getElementById("board") ?? drawingArea, {
        attributes: true,
        childList: true,
        subtree: true,
      });
      try {
        for (let step = 0; step < 3; step++) {
          for (let point = step * 64; point < (step + 1) * 64; point++) {
            for (let i = 0; i < remoteCount; i++) {
              app.replay.incomingBroadcastQueue.push({
                tool: pencil,
                type: append,
                parent: `remote-${i}`,
                x: 100 + point * 3,
                y: 400 + i * 10 + (point % 2),
                socket: `peer-${i}`,
              });
            }
          }
          app.replay.incomingBroadcastQueue.push({
            tool: hand,
            _children: Array.from({ length: movedCount }, (_, i) => ({
              type: update,
              id: `moved-${i}`,
              transform: { a: 1, b: 0, c: 0, d: 1, e: step * 10, f: step * 5 },
            })),
          });
          await app.replay.drainIncomingBroadcastQueue();
          await new Promise(requestAnimationFrame);
          const endpoints = Array.from(
            document.querySelectorAll<SVGPathElement>("#board path"),
            (path) =>
              path.getAttribute("d")?.trim().split(/\s+/).slice(-2).map(Number),
          );
          for (let i = 0; i < remoteCount; i++) {
            if (
              !endpoints.some(
                (point) =>
                  point?.[0] === 100 + ((step + 1) * 64 - 1) * 3 &&
                  point[1] === 401 + i * 10,
              )
            )
              throw Error("Remote feedback did not reach the current endpoint");
          }
        }
        records.push(...observer.takeRecords());
        return {
          densePathWrites: records.filter(
            (record) =>
              record.attributeName === "d" &&
              drawingArea.contains(record.target),
          ).length,
          totalPathWrites: records.filter(
            (record) => record.attributeName === "d",
          ).length,
          visualWrites: records.length,
          remoteCount,
          movedCount,
        };
      } finally {
        observer.disconnect();
      }
    },
    {
      pencil: TOOL_CODE_BY_ID.pencil,
      rectangle: TOOL_CODE_BY_ID.rectangle,
      hand: TOOL_CODE_BY_ID.hand,
      create: MutationType.CREATE,
      append: MutationType.APPEND,
      update: MutationType.UPDATE,
    },
  );
  await page.mouse.up();
  const endpoints = await page.evaluate(() => {
    window.WBOApp.toolRegistry.flushPendingDraws();
    return Array.from({ length: 7 }, (_, i) => {
      const line = document.querySelector<SVGPathElement>(`#remote-${i}`);
      if (!line) throw Error("Missing remote path");
      return line.getAttribute("d")?.trim().split(/\s+/).slice(-2).map(Number);
    });
  });
  expect(endpoints).toEqual(
    Array.from({ length: 7 }, (_, i) => [673, 401 + i * 10]),
  );
  await boardPage.waitForBufferedWritesDrained();
  await server.waitForStoredBoard(
    server.dataPath,
    "collaborative-rendering-budget",
    (board) => Object.values(board).some((item) => item?.tool === "pencil"),
  );
  // Generous per-stroke headroom, independent of CPU speed and point count.
  expect(work.densePathWrites).toBeLessThanOrEqual(work.remoteCount * 2);
  expect(work.totalPathWrites).toBeLessThanOrEqual(work.remoteCount * 3 * 2);
  expect(work.visualWrites).toBeLessThanOrEqual(
    (work.remoteCount + work.movedCount) * 3 * 20,
  );
});

test("deferred remote ink survives editing, idle commit and baseline replacement", async ({
  page,
  boardPage,
  context,
  server,
}) => {
  const boardName = "remote-ink-lifecycle";
  await boardPage.gotoBoard(boardName);
  await boardPage.selectTool("pencil");
  await boardPage.waitForBoardWritable();
  const peerPage = await context.newPage();
  const peer = createBoardPage(peerPage, server);
  await peer.gotoBoard(boardName);
  await peer.waitForBoardWritable();
  const create = (id: string) =>
    peer.emitBroadcast({
      tool: TOOL_CODE_BY_ID.pencil,
      type: MutationType.CREATE,
      id,
      color: "#123456",
      size: 10,
    });
  const append = (parent: string, x: number, y: number) =>
    peer.emitBroadcast({
      tool: TOOL_CODE_BY_ID.pencil,
      type: MutationType.APPEND,
      parent,
      x,
      y,
    });
  const feedback = (x: number, y: number) =>
    page.waitForFunction(
      ({ x, y }) =>
        Array.from(
          document.querySelectorAll<SVGPathElement>("#board path"),
        ).some((path) => {
          const point = path
            .getAttribute("d")
            ?.trim()
            .split(/\s+/)
            .slice(-2)
            .map(Number);
          return point?.[0] === x && point[1] === y;
        }),
      { x, y },
      { timeout: 5000 },
    );

  await page.mouse.move(150, 240);
  await page.mouse.down();
  await page.mouse.move(180, 250);
  const inkId = await peer.createItemId("l");
  const copyId = await peer.createItemId("l");
  const idleId = await peer.createItemId("l");
  await create(inkId);
  await append(inkId, 1000, 900);
  await append(inkId, 1400, 1100);
  await feedback(1400, 1100);
  const snapshot = await page.evaluate(
    ({ eraser, inkId }) => {
      const rollback = window.WBOApp.optimistic.captureRollback({
        tool: eraser,
        type: 3,
        id: inkId,
      });
      if (rollback.kind !== "items") throw Error("Missing item snapshot");
      return rollback.snapshots[0]?.outerHTML;
    },
    { eraser: TOOL_CODE_BY_ID.eraser, inkId },
  );
  expect(snapshot).toContain("1400 1100");
  expect(snapshot).not.toContain("visibility: hidden");
  await append(inkId, 1500, 1200);
  await feedback(1500, 1200);
  await peer.emitBroadcast({
    tool: TOOL_CODE_BY_ID.hand,
    _children: [{ type: MutationType.COPY, id: inkId, newid: copyId }],
  });
  await expect
    .poll(() =>
      page.evaluate(
        ({ inkId, copyId }) => {
          const source = document.getElementById(inkId)?.getAttribute("d");
          const copy = document.getElementById(copyId)?.getAttribute("d");
          return !!copy && copy === source && copy.endsWith("1500 1200");
        },
        { inkId, copyId },
      ),
    )
    .toBe(true);
  await append(inkId, 1600, 1300);
  await peer.emitBroadcast({
    tool: TOOL_CODE_BY_ID.eraser,
    type: MutationType.DELETE,
    id: inkId,
  });
  await expect(page.locator(`#${inkId}`)).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator(`#${inkId}`)).toHaveCount(0);

  await create(idleId);
  await append(idleId, 1700, 1400);
  await expect(page.locator(`#drawingArea #${idleId}`)).toHaveCount(1);
  await page.mouse.down();
  await append(idleId, 1800, 1500);
  await feedback(1800, 1500);
  // refreshAuthoritativeBaseline reads stored SVG; wait for that authoritative
  // snapshot rather than assuming the save has completed with the broadcast.
  await server.waitForStoredBoard(
    server.dataPath,
    boardName,
    (board) => board[idleId]?.childCount === 2,
  );
  await page.evaluate(() =>
    window.WBOApp.replay.refreshAuthoritativeBaseline(),
  );
  await page.mouse.up();
  await expect(page.locator(`#drawingArea #${idleId}`)).toHaveAttribute(
    "d",
    /1800 1500$/,
  );
  expect(
    await page.evaluate(() =>
      Array.from(
        document.querySelectorAll("#board > svg:not(#canvas) path"),
      ).filter((path) => path.getAttribute("d")),
    ),
  ).toEqual([]);
  await server.waitForStoredBoard(
    server.dataPath,
    boardName,
    (board) => !board[inkId] && board[copyId] && board[idleId],
  );
  await peerPage.close();
});

test("drawing works with a cached fixed-window rate-limit API", async ({
  page,
  boardPage,
  server,
}) => {
  // A cached common module can predate the rolling-budget exports.
  await page.route("**/js/rate_limit_common.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `import current from "./rate_limit_common.js?complete-api";
        const {recordRateLimitUsage, getRateLimitHistoryWaitMs, ...legacy} = current;
        export default legacy;`,
    }),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const boardName = "feedback-cached-rate-api";
  await boardPage.gotoBoard(boardName);
  await boardPage.selectTool("pencil");
  await page.mouse.move(150, 240);
  await page.mouse.down();
  await page.mouse.move(450, 300, { steps: 25 });
  await page.mouse.up();
  await server.waitForStoredBoard(
    server.dataPath,
    boardName,
    (board) =>
      Object.values(board).filter((item) => item?.tool === "pencil").length ===
      1,
  );
  expect(errors).toEqual([]);
});

for (const tool of ["pencil", "straight-line"]) {
  test(`${tool} waits for write readiness before starting a stroke`, async ({
    page,
    boardPage,
    server,
  }) => {
    let releaseConnection!: () => void;
    const connectionReady = new Promise<void>((resolve) => {
      releaseConnection = resolve;
    });
    await page.route("**/socket.io/**", async (route) => {
      if (route.request().resourceType() !== "script") await connectionReady;
      await route.continue();
    });
    const boardName = `feedback-startup-${tool}`;
    const drawingCursor = () =>
      page.evaluate(() => {
        const target = document.elementFromPoint(150, 240);
        if (!target) throw Error("Missing drawing surface");
        return getComputedStyle(target).cursor;
      });
    try {
      await page.goto(`${server.serverUrl}/boards/${boardName}#0,0,1`);
      await page.waitForFunction(
        () => document.documentElement.dataset.boardPhase === "ready",
      );
      await page.evaluate(async (name) => {
        await window.WBOApp.toolRegistry.activateTool(name);
        // Import the module the release-pinned tool graph uses.
        const { observeDrawingPerformance } = await import(
          new URL(
            `../assets/${document.documentElement.dataset.wboVersion}/js/drawing_performance.js`,
            location.href,
          ).href
        );
        window.drawingSummaries = [];
        observeDrawingPerformance((summary: DrawingPerformanceSummary) =>
          window.drawingSummaries.push(summary),
        );
      }, tool);
      await expect(boardPage.tool(tool)).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await expect(boardPage.tool("hand")).toHaveAttribute(
        "aria-disabled",
        "false",
      );
      await expect(boardPage.statusTitle).toHaveText("Loading");
      await expect.poll(drawingCursor).toBe("not-allowed");
      await page.mouse.move(150, 240);
      await page.mouse.down();
      await page.mouse.move(300, 260, { steps: 10 });
      // Synchronization must not turn this ignored press into orphan updates.
      releaseConnection();
      await expect(boardPage.tool(tool)).toHaveAttribute(
        "aria-disabled",
        "false",
      );
      await expect(page.locator("#canvas")).not.toHaveCSS(
        "cursor",
        "not-allowed",
      );
      await expect
        .poll(drawingCursor)
        .toBe(
          await page
            .locator("#canvas")
            .evaluate((canvas) => getComputedStyle(canvas).cursor),
        );
      await page.mouse.move(500, 290, { steps: 10 });
      await page.mouse.up();
      expect(await page.evaluate(() => window.drawingSummaries)).toEqual([]);
      await expect(page.locator("#drawingArea > *")).toHaveCount(0);
      expect(
        await page.evaluate(() => window.WBOApp.writes.bufferedWrites.length),
      ).toBe(0);

      await page.mouse.move(150, 350);
      await page.mouse.down();
      await page.mouse.move(500, 390, { steps: 20 });
      await page.mouse.up();
      await expect
        .poll(() => page.evaluate(() => window.drawingSummaries.length))
        .toBe(1);
      expect(
        await page.evaluate(() => window.drawingSummaries[0]?.feedbackCount),
      ).toBeGreaterThan(0);
      await server.waitForStoredBoard(
        server.dataPath,
        boardName,
        (board) =>
          Object.values(board).filter((item) => item?.tool === tool).length ===
          1,
      );
    } finally {
      releaseConnection();
    }
  });

  test(`${tool} reports local feedback and preserves authoritative drawing`, async ({
    page,
    boardPage,
    server,
  }) => {
    const boardName = `feedback-${tool}`;
    await boardPage.gotoBoard(boardName);
    await boardPage.selectTool(tool);
    await page.evaluate(async () => {
      const url = new URL(
        `../assets/${document.documentElement.dataset.wboVersion}/js/drawing_performance.js`,
        location.href,
      ).href;
      const { observeDrawingPerformance } = await import(url);
      window.drawingSummaries = [];
      observeDrawingPerformance((summary: DrawingPerformanceSummary) =>
        window.drawingSummaries.push(summary),
      );
    });
    await page.mouse.move(150, 240);
    await page.mouse.down();
    await page.mouse.move(450, 300, { steps: 25 });
    if (tool === "pencil") {
      const endpoint = await page.evaluate(() => {
        const target = document.querySelector(".wbo-pencil-live-overlay");
        if (!target) throw Error("missing overlay");
        // The second input is guaranteed to fall inside Pencil's point
        // interval. It must reach the ink even if no further input arrives.
        for (const x of [460, 470])
          target.dispatchEvent(
            new MouseEvent("mousemove", {
              bubbles: true,
              clientX: x,
              clientY: 310,
              buttons: 1,
            }),
          );
        const coordinates = window.WBOApp.coordinates;
        return ` ${coordinates.pageCoordinateToBoard(470 + scrollX)} ${coordinates.pageCoordinateToBoard(310 + scrollY)}`;
      });
      await expect
        .poll(() =>
          page.evaluate(
            (suffix) =>
              document
                .querySelector(".wbo-pencil-live-path")
                ?.getAttribute("d")
                ?.endsWith(suffix),
            endpoint,
          ),
        )
        .toBe(true);
      await page.mouse.move(470, 310);
    }
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.drawingSummaries.length))
      .toBe(1);
    const summary = await page.evaluate(() => window.drawingSummaries[0]);
    expect(
      await page.evaluate(
        () => performance.getEntriesByName("wbo.drawing", "measure").length,
      ),
    ).toBe(0);
    expect(summary?.toolId).toBe(tool);
    expect(summary?.terminationReason).toBe("release");
    expect(summary?.feedbackCount).toBeGreaterThan(0);
    expect(summary?.maxFeedbackWaitMs).toBeGreaterThan(0);
    expect(summary?.maxFeedbackWaitMs).toBeGreaterThanOrEqual(
      summary?.meanFeedbackWaitMs ?? 0,
    );
    await expect(
      page.locator(`#drawingArea ${tool === "pencil" ? "path" : "line"}`),
    ).toHaveCount(1);
    await server.waitForStoredBoard(server.dataPath, boardName, (board) =>
      Object.values(board).some((item) => item?.tool === tool),
    );
  });
}

test("a pen that dispatches mouse events keeps the faster pencil interval", async ({
  page,
  boardPage,
}) => {
  const name = "feedback-pen";
  await collectDrawingMeasures(page, name);
  await boardPage.gotoBoard(name);
  await boardPage.waitForBoardWritable();
  await boardPage.selectTool("pencil");
  const cdp = await page.context().newCDPSession(page);
  for (const type of ["mousePressed", "mouseMoved", "mouseReleased"] as const) {
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      pointerType: "pen",
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      x: type === "mousePressed" ? 350 : 500,
      y: 240,
      clickCount: 1,
    });
  }
  await expect
    .poll(() => page.evaluate(() => window.drawingMeasures[0]?.detail.drawing))
    .toMatchObject({
      inputType: "pen",
      pointIntervalMs: 8,
      terminationReason: "release",
    });
});

test("touch cancellation publishes the measured portion and deletes the stroke", async ({
  page,
  boardPage,
}) => {
  await boardPage.gotoBoard("feedback-touch-cancel");
  await boardPage.selectTool("pencil");
  await page.evaluate(async () => {
    const url = new URL(
      `../assets/${document.documentElement.dataset.wboVersion}/js/drawing_performance.js`,
      location.href,
    ).href;
    const { observeDrawingPerformance } = await import(url);
    window.drawingSummaries = [];
    observeDrawingPerformance((s: DrawingPerformanceSummary) =>
      window.drawingSummaries.push(s),
    );
    const target = document.querySelector(".wbo-pencil-live-overlay");
    if (!target) throw Error("missing overlay");
    const touch = (x: number) =>
      new Touch({
        identifier: 1,
        target,
        clientX: x,
        clientY: 240,
        pageX: x,
        pageY: 240,
      });
    const send = (type: string, touches: Touch[], changedTouches: Touch[]) =>
      target.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches,
          changedTouches,
        }),
      );
    send("touchstart", [touch(150)], [touch(150)]);
    send("touchmove", [touch(250)], [touch(250)]);
    // A second touch transfers this gesture to the browser and cancels Pencil.
    const second = new Touch({ identifier: 2, target, pageX: 350, pageY: 240 });
    send("touchstart", [touch(250), second], [second]);
  });
  await expect
    .poll(() => page.evaluate(() => window.drawingSummaries.length))
    .toBe(1);
  expect(await page.evaluate(() => window.drawingSummaries[0])).toMatchObject({
    terminationReason: "cancel",
    inputType: "touch",
    pointIntervalMs: 8,
  });
  await expect(page.locator("#drawingArea path")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.WBOApp.writes.bufferedWrites.length))
    .toBe(0);
});
