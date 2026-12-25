import type { Page } from "@playwright/test";
import { createBoardPage, expect, test } from "../fixtures/test";

type BootPhaseSnapshot = {
  phase: string;
  left: number;
  top: number;
  boardPhase: string;
};

async function installBootPhaseRecorder(page: Page) {
  await page.addInitScript(() => {
    (window as any).__bootPhaseSnapshots = [];
    document.addEventListener("wbo:board-phase", (event) => {
      const detail =
        event instanceof CustomEvent && event.detail
          ? (event.detail as { phase?: unknown })
          : null;
      const phase = typeof detail?.phase === "string" ? detail.phase : "";
      (window as any).__bootPhaseSnapshots.push({
        phase,
        left: window.scrollX || document.documentElement.scrollLeft,
        top: window.scrollY || document.documentElement.scrollTop,
        boardPhase: document.documentElement.dataset.boardPhase ?? "",
      });
    });
  });
}

async function readBootPhaseSnapshots(
  page: Page,
): Promise<BootPhaseSnapshot[]> {
  return page.evaluate(
    () =>
      ((window as any).__bootPhaseSnapshots as
        | BootPhaseSnapshot[]
        | undefined) ?? [],
  );
}

async function waitForRecordedPhase(page: Page, phase: string) {
  await page.waitForFunction(
    (targetPhase) =>
      Array.isArray((window as any).__bootPhaseSnapshots) &&
      (window as any).__bootPhaseSnapshots.some(
        (entry: { phase?: unknown } | undefined) =>
          entry?.phase === targetPhase,
      ),
    phase,
  );
}

async function expectViewportRestoreBeforeConnect(
  page: Page,
  left: number,
  top: number,
) {
  await waitForRecordedPhase(page, "viewport-restored");
  await waitForRecordedPhase(page, "connecting");
  const phases = await readBootPhaseSnapshots(page);
  const viewportRestoredIndex = phases.findIndex(
    (entry) => entry.phase === "viewport-restored",
  );
  const connectingIndex = phases.findIndex(
    (entry) => entry.phase === "connecting",
  );
  expect(viewportRestoredIndex).toBeGreaterThanOrEqual(0);
  expect(connectingIndex).toBeGreaterThanOrEqual(0);
  expect(viewportRestoredIndex).toBeLessThan(connectingIndex);
  expect(phases[viewportRestoredIndex]).toMatchObject({
    phase: "viewport-restored",
    left,
    top,
    boardPhase: "viewport-restored",
  });
}

async function readBoardTouchAction(page: Page) {
  return page.evaluate(() => {
    const board = document.getElementById("board");
    const svg = document.getElementById("canvas");
    return {
      board: board ? getComputedStyle(board).touchAction : "",
      svg: svg ? getComputedStyle(svg).touchAction : "",
    };
  });
}

test.describe("single-page interactions", () => {
  test("tool buttons activate once with Enter and Space", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("native-tool-buttons");
    await boardPage.waitForToolBooted("rectangle");
    const button = boardPage.tool("rectangle");
    await button.focus();
    await button.press("Enter");
    await boardPage.expectCurrentTool("rectangle");
    await expect(page.locator("html")).toHaveAttribute(
      "data-active-tool-secondary",
      "false",
    );
    await button.press("Space");
    await expect(page.locator("html")).toHaveAttribute(
      "data-active-tool-secondary",
      "true",
    );
    await button.press("Enter");
    await expect(page.locator("html")).toHaveAttribute(
      "data-active-tool-secondary",
      "false",
    );
  });

  test("authoritative delete removes queued copies that depend on a removed copy", async ({
    boardPage,
    server,
    page,
    context,
  }) => {
    const boardName = "copy-chain-peer-delete";
    const rectangle = {
      tool: "rectangle",
      x: 1000,
      y: 1000,
      x2: 1600,
      y2: 1400,
      color: "#123456",
      size: 40,
    };
    await server.writeBoard(server.dataPath, boardName, {
      "seed-rect": { ...rectangle, id: "seed-rect" },
      "unrelated-rect": {
        ...rectangle,
        id: "unrelated-rect",
        x: 2500,
        x2: 3100,
      },
    });
    const peer = await context.newPage();
    const peerBoard = createBoardPage(peer, server);
    await boardPage.gotoBoard(boardName);
    await peerBoard.gotoBoard(boardName);
    await boardPage.waitForBoardWritable();
    await peerBoard.waitForBoardWritable();
    await boardPage.selectTool("hand");
    const copyId = await boardPage.createItemId("r");
    const queued = await page.evaluate(async (copyId) => {
      const app = window.WBOApp;
      const js = "/js/";
      const tools = "/tools/";
      const { MutationType } = await import(`${js}message_tool_metadata.js`);
      const { TOOL_CODE_BY_ID } = await import(`${tools}tool-order.js`);
      const originalBudgetWait = app.writes.getBufferedWriteBudgetWaitMs;
      const testState = window as unknown as { restoreCopyBudget: () => void };
      testState.restoreCopyBudget = () => {
        app.writes.getBufferedWriteBudgetWaitMs = originalBudgetWait;
      };
      // Keep these generated copies local until the peer's delete arrives.
      app.writes.getBufferedWriteBudgetWaitMs = () => 60_000;
      for (const [id, newid] of [
        ["seed-rect", "queued-copy-source"],
        ["queued-copy-source", "queued-copy-child"],
        ["unrelated-rect", copyId],
      ]) {
        app.writes.drawAndSend({
          tool: TOOL_CODE_BY_ID.hand,
          _children: [{ type: MutationType.COPY, id, newid }],
        });
      }
      const entries = app.optimistic.journal.list();
      const firstEntry = entries[0];
      if (!firstEntry) throw new Error("Missing optimistic mutation");
      return {
        buffered: app.writes.bufferedWrites.length,
        journal: entries.length,
        dependent: entries[1]?.dependsOn.has(firstEntry.clientMutationId),
        independent: entries[2]?.dependsOn.size === 0,
      };
    }, copyId);
    expect(queued).toEqual({
      buffered: 3,
      journal: 3,
      dependent: true,
      independent: true,
    });
    await expect(
      page.locator("#queued-copy-source, #queued-copy-child"),
    ).toHaveCount(2);
    await peerBoard.selectTool("eraser");
    await peerBoard.eraseShapeById("seed-rect");
    await expect(
      page.locator("#seed-rect, #queued-copy-source, #queued-copy-child"),
    ).toHaveCount(0);
    await expect(
      peer.locator("#seed-rect, #queued-copy-source, #queued-copy-child"),
    ).toHaveCount(0);
    await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (stored) =>
        Object.keys(stored).length === 1 && !!stored["unrelated-rect"],
    );
    const pending = await page.evaluate(() => ({
      buffered: window.WBOApp.writes.bufferedWrites.length,
      journal: window.WBOApp.optimistic.journal.list().length,
    }));
    expect(pending).toEqual({ buffered: 1, journal: 1 });
    await page.evaluate(() => {
      const app = window.WBOApp;
      (
        window as unknown as { restoreCopyBudget: () => void }
      ).restoreCopyBudget();
      for (const write of app.writes.bufferedWrites) write.notBeforeMs = 0;
      app.writes.pumpBufferedWrites();
    });
    await expect(page.locator(`#${copyId}`)).toHaveCount(1);
    await expect(peer.locator(`#${copyId}`)).toHaveCount(1);
    await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (stored) =>
        Object.keys(stored).length === 2 &&
        !!stored["unrelated-rect"] &&
        !!stored[copyId],
    );
  });

  test("selector cancels scaling when a peer removes a selected element", async ({
    boardPage,
    server,
    page,
    context,
  }) => {
    const boardName = "selector-peer-delete";
    await server.writeBoard(server.dataPath, boardName, {
      "seed-rect": {
        id: "seed-rect",
        tool: "rectangle",
        x: 1000,
        y: 1000,
        x2: 1600,
        y2: 1400,
        color: "#123456",
        size: 40,
      },
    });
    const peer = await context.newPage();
    const peerBoard = createBoardPage(peer, server);
    await boardPage.gotoBoard(boardName);
    await peerBoard.gotoBoard(boardName);
    await boardPage.waitForBoardWritable();
    await peerBoard.waitForBoardWritable();
    await boardPage.selectTool("hand");
    const shapeBounds = await page.locator("#seed-rect").boundingBox();
    if (!shapeBounds) throw new Error("Missing selected rectangle bounds");
    await page.mouse.move(shapeBounds.x - 10, shapeBounds.y - 10);
    await page.mouse.down();
    await page.mouse.move(
      shapeBounds.x + shapeBounds.width + 10,
      shapeBounds.y + shapeBounds.height + 10,
      { steps: 4 },
    );
    await page.mouse.up();
    const handle = page.locator("#selectionButton-scaleHandle");
    await expect(handle).toBeVisible();
    await handle.dispatchEvent("mousedown");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const overlay = document.getElementById("selectionRectOverlay");
          if (!overlay) throw new Error("Missing selection overlay");
          const selection =
            window.WBOApp.viewportState.controller.clientRectToBoardRect(
              overlay.getBoundingClientRect(),
            );
          window.WBOApp.toolRegistry.current?.listeners.move?.(
            selection.x + selection.width * 1.5,
            selection.y + selection.height * 1.5,
            new MouseEvent("mousemove"),
            false,
          );
          const rect = document.getElementById(
            "seed-rect",
          ) as unknown as SVGGraphicsElement;
          return rect.transform.baseVal[0]?.matrix.a ?? 1;
        }),
      )
      .toBeGreaterThan(1);
    await peerBoard.selectTool("eraser");
    await peerBoard.eraseShapeById("seed-rect");
    await expect(page.locator("#seed-rect")).toHaveCount(0);
    await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (stored) => Object.keys(stored).length === 0,
    );
    await page.evaluate(() => {
      const tool = window.WBOApp.toolRegistry.current;
      tool?.listeners.move?.(260, 220, new MouseEvent("mousemove"), false);
      tool?.listeners.release?.(260, 220, new MouseEvent("mouseup"), false);
    });
    await expect(handle).toBeHidden();
    await expect(page.locator("#selectionRectOverlay")).toBeHidden();
    await expect(page.locator("#seed-rect")).toHaveCount(0);
    await expect(peer.locator("#seed-rect")).toHaveCount(0);
  });

  test("selector single-click selection follows repeated scaling and reflection", async ({
    boardPage,
    server,
    page,
  }) => {
    const boardName = "selector-repeated-scale";
    await server.writeBoard(server.dataPath, boardName, {
      rectangle: {
        id: "rectangle",
        tool: "rectangle",
        x: 3000,
        y: 3000,
        x2: 3600,
        y2: 3400,
        color: "#123456",
        size: 40,
      },
    });
    await boardPage.gotoBoard(boardName);
    await boardPage.selectTool("hand");
    await boardPage.moveSelection(
      "rectangle",
      { x: 320, y: 320 },
      { x: 320, y: 320 },
    );
    const selection = page.locator("#selectionRectOverlay");
    const handle = page.locator("#selectionButton-scaleHandle");
    await expect(selection).toBeVisible();
    await expect(handle).toBeVisible();
    for (const [ratio, x, y, width, height] of [
      [2, 300, 300, 60, 40],
      [-1, 300, 300, 120, 80],
      [0.5, 180, 220, 120, 80],
    ] as const) {
      expect(await selection.boundingBox()).toEqual({ x, y, width, height });
      const transform = await page.evaluate((ratio) => {
        const app = window.WBOApp;
        const overlay = document.getElementById("selectionRectOverlay");
        if (!overlay) throw new Error("Missing selection overlay");
        const bounds = app.viewportState.controller.clientRectToBoardRect(
          overlay.getBoundingClientRect(),
        );
        document
          .getElementById("selectionButton-scaleHandle")
          ?.dispatchEvent(new MouseEvent("mousedown"));
        const x = bounds.x + bounds.width * ratio;
        const y = bounds.y + bounds.height * ratio;
        const tool = app.toolRegistry.current;
        if (!tool) throw new Error("Missing selected tool");
        tool.listeners.move?.(x, y, new MouseEvent("mousemove"), false);
        tool.listeners.release?.(x, y, new MouseEvent("mouseup"), false);
        const element = document.getElementById(
          "rectangle",
        ) as unknown as SVGGraphicsElement;
        const matrix = element.transform.baseVal[0]?.matrix;
        if (!matrix) throw new Error("Missing transform");
        return { a: matrix.a, d: matrix.d, e: matrix.e, f: matrix.f };
      }, ratio);
      await server.waitForStoredBoard(server.dataPath, boardName, (board) =>
        Object.entries(transform).every(
          ([key, value]) => board.rectangle?.transform?.[key] === value,
        ),
      );
    }
    expect(await selection.boundingBox()).toEqual({
      x: 180,
      y: 220,
      width: 60,
      height: 40,
    });
    const transform = await page.locator("#rectangle").evaluate((element) => {
      const { a, b, c, d, e, f } = (
        element as SVGGraphicsElement
      ).transform.baseVal.getItem(0).matrix;
      return { a, b, c, d, e, f };
    });
    expect(transform).toEqual({ a: -1, b: 0, c: 0, d: -1, e: 5400, f: 5600 });
  });

  test("selector moves existing rectangle", async ({
    boardPage,
    server,
    page,
  }) => {
    await server.writeBoard(server.dataPath, "selector-test", {
      "seed-rect": {
        id: "seed-rect",
        tool: "rectangle",
        x: 1000,
        y: 1000,
        x2: 1600,
        y2: 1400,
        color: "#123456",
        size: 40,
      },
    });

    await boardPage.gotoBoard("selector-test");
    await expect(boardPage.tool("hand")).toBeVisible();
    await expect(page.locator("#seed-rect")).toBeVisible();
    await boardPage.selectTool("hand");

    const result = await boardPage.moveSelection(
      "seed-rect",
      { x: 110, y: 110 },
      { x: 150, y: 135 },
    );
    expect(result.selectorActive).toBe(true);
    expect(result.translation.e).toBe(40);
    expect(result.translation.f).toBe(25);

    await server.waitForStoredBoard(
      server.dataPath,
      "selector-test",
      (storedBoard) => {
        const rect = storedBoard["seed-rect"];
        return rect?.transform?.e === 40 && rect?.transform?.f === 25;
      },
    );
    await page.reload();
    await expect(page.locator("#seed-rect")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const rect = document.getElementById("seed-rect");
          const transform = rect?.getAttribute("transform") ?? "";
          const values = (transform.match(/matrix\(([^)]+)\)/)?.[1] ?? "")
            .split(/[ ,]+/)
            .filter(Boolean)
            .map(Number);
          return {
            e: values[4],
            f: values[5],
          };
        }),
      )
      .toMatchObject({ e: 40, f: 25 });
  });

  test("style settings panel supports hover, click, and keyboard modes", async ({
    boardPage,
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await boardPage.gotoBoard("style-settings-disclosure-test");

    const styleTool = page.locator("#styleTool");
    const styleSummary = page.locator("#styleSummary");
    const stylePanel = page.locator("#stylePanel");

    await expect(styleTool).not.toHaveAttribute("open", "");
    await expect(stylePanel).toBeHidden();

    await styleTool.hover();
    await expect(stylePanel).toBeVisible();
    const toolBox = await styleSummary.boundingBox();
    if (!toolBox) throw new Error("Missing style panel geometry");
    // The panel slides in via a CSS translateX transition, so poll until
    // the rendered gap reflects the final positioned offset.
    await expect
      .poll(async () => {
        const box = await stylePanel.boundingBox();
        return box ? box.x - (toolBox.x + toolBox.width) : -1;
      })
      .toBeGreaterThan(4);
    const panelBox = await stylePanel.boundingBox();
    if (!panelBox) throw new Error("Missing style panel geometry");
    const panelGap = panelBox.x - (toolBox.x + toolBox.width);
    expect(panelGap).toBeLessThan(12);
    expect(Math.abs(panelBox.y - toolBox.y)).toBeLessThan(5);
    await page.mouse.move(panelBox.x + 8, panelBox.y + 8, { steps: 8 });
    await expect(stylePanel).toBeVisible();

    await page.mouse.move(700, 300);
    await expect(stylePanel).toBeHidden();

    await styleSummary.click();
    await expect(styleTool).toHaveAttribute("open", "");
    await page.mouse.move(700, 300);
    await expect(stylePanel).toBeVisible();

    await styleSummary.click();
    await expect(styleTool).not.toHaveAttribute("open", "");
    await expect(stylePanel).toBeHidden();

    await styleSummary.focus();
    await page.keyboard.press("Enter");
    await expect(styleTool).toHaveAttribute("open", "");
    await expect(stylePanel).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 610 });
    await expect
      .poll(async () => {
        const compactToolBox = await styleSummary.boundingBox();
        const compactPanelBox = await stylePanel.boundingBox();
        if (!compactToolBox || !compactPanelBox) {
          return Number.POSITIVE_INFINITY;
        }
        return Math.abs(
          compactPanelBox.y +
            compactPanelBox.height -
            (compactToolBox.y + compactToolBox.height),
        );
      })
      .toBeLessThan(5);
  });

  test("zoom clicks in and out", async ({ boardPage }) => {
    await boardPage.gotoBoard("zoom-test", { lang: "fr" });
    await expect(boardPage.tool("zoom")).toBeVisible();
    await expect(boardPage.tool("zoom")).toContainText("Zoom");
    await boardPage.selectTool("zoom");

    const result = await boardPage.zoomClickInAndOut({ x: 200, y: 200 });
    expect(Math.abs(result.scaleAfterZoomIn - 0.15)).toBeLessThan(0.01);
    expect(Math.abs(result.scaleAfterZoomOut - 0.075)).toBeLessThan(0.01);
  });

  test("wheel zoom is owned by the board viewport", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("wheel-viewport-test");
    await boardPage.forceScrollTopLeft();
    const before = await page.evaluate(() =>
      window.WBOApp.viewportState.controller.getScale(),
    );

    await page.mouse.move(300, 300);
    await page.mouse.wheel(0, 400);

    await page.waitForFunction((previousScale) => {
      return window.WBOApp.viewportState.controller.getScale() < previousScale;
    }, before);
    await expect
      .poll(() => boardPage.scrollPosition())
      .toMatchObject({
        top: 0,
      });
  });

  test("app gesture tools ignore browser-owned touch sequences", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("browser-owned-touch-test");
    await boardPage.selectTool("pencil");
    await expect
      .poll(() => readBoardTouchAction(page))
      .toMatchObject({
        board: "none",
        svg: "none",
      });

    await page.evaluate(() => {
      const board = document.getElementById("board");
      if (!board) throw new Error("Missing board");
      const touch = {
        identifier: 1,
        target: board,
        clientX: 200,
        clientY: 200,
        pageX: 200,
        pageY: 200,
      };
      const movedTouch = {
        ...touch,
        clientY: 240,
        pageY: 240,
      };
      const dispatchTouch = (
        type: string,
        touches: unknown[],
        changedTouches: unknown[],
      ) => {
        const event = new Event(type, {
          bubbles: true,
          cancelable: false,
        });
        Object.defineProperty(event, "touches", { value: touches });
        Object.defineProperty(event, "targetTouches", { value: touches });
        Object.defineProperty(event, "changedTouches", {
          value: changedTouches,
        });
        board.dispatchEvent(event);
      };

      dispatchTouch("touchstart", [touch], [touch]);
      dispatchTouch("touchmove", [movedTouch], [movedTouch]);
      dispatchTouch("touchend", [], [movedTouch]);
    });

    await expect(page.locator("#drawingArea path")).toHaveCount(0);
  });

  test("pencil cancels an active stroke when touch becomes multi-touch", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("pencil-multitouch-cancel-test");
    await boardPage.selectTool("pencil");

    await page.evaluate(() => {
      const board = document.getElementById("board");
      if (!board) throw new Error("Missing board");
      const first = {
        identifier: 1,
        target: board,
        clientX: 200,
        clientY: 200,
        pageX: 200,
        pageY: 200,
      };
      const second = {
        identifier: 2,
        target: board,
        clientX: 260,
        clientY: 200,
        pageX: 260,
        pageY: 200,
      };
      const movedFirst = {
        ...first,
        clientX: 240,
        pageX: 240,
      };
      const dispatchTouch = (
        type: string,
        touches: unknown[],
        changedTouches: unknown[],
      ) => {
        const event = new Event(type, {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "touches", { value: touches });
        Object.defineProperty(event, "targetTouches", { value: touches });
        Object.defineProperty(event, "changedTouches", {
          value: changedTouches,
        });
        board.dispatchEvent(event);
      };

      dispatchTouch("touchstart", [first], [first]);
      dispatchTouch("touchstart", [first, second], [second]);
      dispatchTouch("touchmove", [movedFirst, second], [movedFirst, second]);
      dispatchTouch("touchend", [movedFirst], [second]);
      dispatchTouch("touchmove", [movedFirst], [movedFirst]);
      dispatchTouch("touchend", [], [movedFirst]);
    });

    await expect(page.locator("#drawingArea path")).toHaveCount(0);
  });

  test("pencil renders active stroke and commits it on release", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("pencil-live-overlay-board-svg-test");
    await boardPage.selectTool("pencil");
    const stroke = "#13579b";
    const strokeWidth = "12";
    await page.evaluate(
      ({ color, size }) => {
        window.WBOApp.preferences.setColor(color);
        window.WBOApp.preferences.setSize(size);
      },
      { color: stroke, size: Number(strokeWidth) },
    );
    const visibleStroke = page.locator(
      `#board path[stroke='${stroke}'][stroke-width='${strokeWidth}'][d]:not([d=''])`,
    );

    await page.mouse.move(220, 220);
    await page.mouse.down();
    await page.mouse.move(280, 280, { steps: 4 });
    await expect(visibleStroke).toHaveCount(1);

    await page.mouse.up();
    const finalStroke = page.locator(`#drawingArea path[stroke='${stroke}']`);
    await expect(finalStroke).toHaveCount(1);
    await expect(finalStroke).toHaveAttribute("stroke-width", strokeWidth);
    await expect(finalStroke).toHaveAttribute("d", /.+/);
  });

  test("shift wheel pans without zooming", async ({ boardPage, page }) => {
    await boardPage.gotoBoard("shift-wheel-pan-test");
    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.ensureBoardExtentForPoint(
        5000,
        5000,
      );
      window.WBOApp.viewportState.controller.setScale(1);
      window.scrollTo(0, 0);
    });
    const before = await page.evaluate(() =>
      window.WBOApp.viewportState.controller.getScale(),
    );

    await page.mouse.move(500, 400);
    await page.keyboard.down("Shift");
    await page.mouse.wheel(0, 300);
    await page.keyboard.up("Shift");

    await expect
      .poll(() => boardPage.scrollPosition())
      .toMatchObject({
        top: 300,
      });
    expect(
      await page.evaluate(() =>
        window.WBOApp.viewportState.controller.getScale(),
      ),
    ).toBe(before);
  });

  test("zoomed-out board does not scroll past the scaled svg", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("zoomed-out-scroll-bounds-test");

    const metrics = await page.evaluate(() => {
      const tools = window.WBOApp;
      if (tools.dom.status !== "attached") {
        throw new Error("Board runtime is not attached.");
      }
      const dom = tools.dom;
      tools.viewportState.controller.ensureBoardExtentForPoint(10000, 8000);
      tools.viewportState.controller.setScale(1);
      tools.viewportState.controller.setScale(0.5);
      window.scrollTo(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

      const scale = tools.viewportState.controller.getScale();
      const expectedWidth = Math.max(
        window.innerWidth,
        dom.svg.width.baseVal.value * scale,
      );
      const expectedHeight = Math.max(
        window.innerHeight,
        dom.svg.height.baseVal.value * scale,
      );
      const boardRect = dom.board.getBoundingClientRect();
      const svgRect = dom.svg.getBoundingClientRect();
      return {
        expectedWidth,
        expectedHeight,
        documentWidth: document.documentElement.scrollWidth,
        documentHeight: document.documentElement.scrollHeight,
        boardWidth: boardRect.width,
        boardHeight: boardRect.height,
        svgWidth: svgRect.width,
        svgHeight: svgRect.height,
        rightAfterMaxScroll:
          document.documentElement.scrollLeft + window.innerWidth,
        bottomAfterMaxScroll:
          document.documentElement.scrollTop + window.innerHeight,
      };
    });

    expect(
      Math.abs(metrics.boardWidth - metrics.expectedWidth),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(metrics.boardHeight - metrics.expectedHeight),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(metrics.svgWidth - metrics.expectedWidth),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(metrics.svgHeight - metrics.expectedHeight),
    ).toBeLessThanOrEqual(1);
    expect(metrics.documentWidth).toBeLessThanOrEqual(
      Math.ceil(metrics.expectedWidth) + 1,
    );
    expect(metrics.documentHeight).toBeLessThanOrEqual(
      Math.ceil(metrics.expectedHeight) + 1,
    );
    expect(metrics.rightAfterMaxScroll).toBeLessThanOrEqual(
      Math.ceil(metrics.expectedWidth) + 1,
    );
    expect(metrics.bottomAfterMaxScroll).toBeLessThanOrEqual(
      Math.ceil(metrics.expectedHeight) + 1,
    );
  });

  test("hand drag pans through the central viewport controller", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("hand-pan-test");
    await expect(boardPage.tool("hand")).toBeVisible();
    await page.evaluate(() => {
      if (window.WBOApp.toolRegistry.current?.name !== "hand")
        window.WBOApp.toolRegistry.change("hand");
      if (window.WBOApp.toolRegistry.current?.secondary?.active === true) {
        window.WBOApp.toolRegistry.change("hand");
      }
    });
    await boardPage.expectCurrentTool("hand");
    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.ensureBoardExtentForPoint(
        5000,
        5000,
      );
      window.WBOApp.viewportState.controller.setScale(1);
      window.scrollTo(0, 0);
    });

    await page.mouse.move(800, 500);
    await page.mouse.down();
    await page.mouse.move(600, 350);
    await page.mouse.up();

    await expect
      .poll(() => boardPage.scrollPosition())
      .toMatchObject({
        left: 200,
        top: 150,
      });
  });

  test("hand touch panning policy survives authoritative resync", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("hand-touch-policy-resync-test");
    await expect(boardPage.tool("hand")).toBeVisible();
    await boardPage.expectCurrentTool("hand");

    await expect
      .poll(() => readBoardTouchAction(page))
      .toMatchObject({
        board: "pan-x pan-y",
        svg: "pan-x pan-y",
      });

    await page.evaluate(() => {
      window.WBOApp.replay.beginAuthoritativeResync();
    });

    await boardPage.expectCurrentTool("hand");
    await expect
      .poll(() => readBoardTouchAction(page))
      .toMatchObject({
        board: "pan-x pan-y",
        svg: "pan-x pan-y",
      });

    await boardPage.tool("hand").click();
    await expect
      .poll(() => readBoardTouchAction(page))
      .toMatchObject({
        board: "none",
        svg: "none",
      });

    await boardPage.tool("hand").click();
    await expect
      .poll(() => readBoardTouchAction(page))
      .toMatchObject({
        board: "pan-x pan-y",
        svg: "pan-x pan-y",
      });
  });

  test("hand transform expands the zoomed-out scroll extent", async ({
    boardPage,
    server,
    page,
  }) => {
    await server.writeBoard(server.dataPath, "hand-transform-extent-test", {
      "seed-rect": {
        id: "seed-rect",
        tool: "rectangle",
        x: 1000,
        y: 1000,
        x2: 1600,
        y2: 1400,
        color: "#123456",
        size: 40,
      },
    });

    await boardPage.gotoBoard("hand-transform-extent-test");
    await boardPage.selectTool("hand");
    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.02);
      window.scrollTo(0, 0);
    });

    await boardPage.moveSelection(
      "seed-rect",
      { x: 110, y: 110 },
      { x: 100110, y: 80110 },
    );

    await page.evaluate(() => {
      window.scrollTo(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    });
    const position = await boardPage.scrollPosition();
    expect(position.left).toBeGreaterThan(0);
    expect(position.top).toBeGreaterThan(0);
  });

  test("saved SVG padding cannot scroll past the drawing limit", async ({
    boardPage,
    server,
    page,
  }) => {
    const limit = 655360;
    await server.writeBoard(server.dataPath, "edge-padding", {
      edge: {
        id: "edge",
        tool: "rectangle",
        x: limit - 300,
        y: limit - 200,
        x2: limit,
        y2: limit,
        color: "#123456",
        size: 8,
      },
    });
    await boardPage.gotoBoard("edge-padding");
    await boardPage.selectTool("pencil");

    for (const scale of [1, 0.5]) {
      const end = await page.evaluate((zoom) => {
        window.WBOApp.viewportState.controller.setScale(zoom);
        window.scrollTo(1e7, 1e7);
        const root = document.documentElement;
        return [scrollX + root.clientWidth, scrollY + root.clientHeight];
      }, scale);
      expect(end).toEqual([limit * scale, limit * scale]);
    }
  });

  test("minimum zoom scrollbar reaches the full board end", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("minimum-zoom-scroll-end-test");

    const metrics = await page.evaluate(() => {
      const tools = window.WBOApp;
      if (tools.dom.status !== "attached") {
        throw new Error("Board runtime is not attached.");
      }
      tools.viewportState.controller.setScale(0);
      window.scrollTo(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

      const scale = tools.viewportState.controller.getScale();
      const maxBoardSize = tools.config.serverConfig.MAX_BOARD_SIZE || 655360;
      const expectedWidth = Math.max(window.innerWidth, maxBoardSize * scale);
      const expectedHeight = Math.max(window.innerHeight, maxBoardSize * scale);
      return {
        expectedWidth,
        expectedHeight,
        documentWidth: document.documentElement.scrollWidth,
        documentHeight: document.documentElement.scrollHeight,
        rightAfterMaxScroll:
          document.documentElement.scrollLeft + window.innerWidth,
        bottomAfterMaxScroll:
          document.documentElement.scrollTop + window.innerHeight,
      };
    });

    expect(metrics.documentWidth).toBeGreaterThanOrEqual(
      Math.floor(metrics.expectedWidth) - 1,
    );
    expect(metrics.documentHeight).toBeGreaterThanOrEqual(
      Math.floor(metrics.expectedHeight) - 1,
    );
    expect(metrics.rightAfterMaxScroll).toBeGreaterThanOrEqual(
      Math.floor(metrics.expectedWidth) - 1,
    );
    expect(metrics.bottomAfterMaxScroll).toBeGreaterThanOrEqual(
      Math.floor(metrics.expectedHeight) - 1,
    );
  });

  test("reload applies the viewport encoded in the URL hash", async ({
    boardPage,
    page,
  }) => {
    const left = 1600;
    const top = 1200;
    const url = `${boardPage.buildBoardUrl("hash-reload-test")}#${left},${top},1.0`;

    await installBootPhaseRecorder(page);

    await page.goto(url);
    await expectViewportRestoreBeforeConnect(page, left, top);
    await page.waitForFunction(() => {
      const phase = document.documentElement.dataset.boardPhase;
      return phase === "ready" || phase === "error";
    });

    await page.reload();
    await expectViewportRestoreBeforeConnect(page, left, top);
    await page.waitForFunction(() => {
      const phase = document.documentElement.dataset.boardPhase;
      return phase === "ready" || phase === "error";
    });

    await expect
      .poll(() => boardPage.scrollPosition())
      .toMatchObject({
        left,
        top,
      });
  });

  test("draw tools disable at giant shape zoom threshold", async ({
    boardPage,
  }) => {
    await boardPage.gotoBoard("zoom-threshold-test");
    await expect(boardPage.tool("hand")).toBeVisible();
    await expect(boardPage.tool("pencil")).toBeVisible();
    await boardPage.selectTool("pencil");
    await boardPage.page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.04);
    });

    await boardPage.expectCurrentTool("pencil");
    await expect(boardPage.tool("pencil")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(boardPage.tool("pencil")).toHaveAttribute(
      "aria-current",
      "true",
    );
    await expect(boardPage.tool("rectangle")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect
      .poll(() =>
        boardPage.page.evaluate(
          () =>
            window.getComputedStyle(window.WBOApp.dom.svg as SVGSVGElement)
              .cursor,
        ),
      )
      .toBe("not-allowed");
    await expect
      .poll(() =>
        boardPage
          .tool("pencil")
          .evaluate((tool) => getComputedStyle(tool).borderColor),
      )
      .toContain("124, 45, 18");

    // Drawing is unavailable at this scale, but selecting its tool remains valid.
    await boardPage.tool("pencil").click({ force: true });
    await boardPage.expectCurrentTool("pencil");

    await boardPage.page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.05);
    });
    await expect(boardPage.tool("pencil")).toHaveAttribute(
      "aria-disabled",
      "false",
    );
    await expect
      .poll(() =>
        boardPage.page.evaluate(
          () =>
            window.getComputedStyle(window.WBOApp.dom.svg as SVGSVGElement)
              .cursor,
        ),
      )
      .not.toBe("not-allowed");

    await boardPage.selectTool("pencil");
  });

  test("toolbar tools stay disabled until their modules are mounted", async ({
    boardPage,
  }) => {
    let releaseRectangleModule!: () => void;
    const rectangleModuleCanLoad = new Promise<void>((resolve) => {
      releaseRectangleModule = resolve;
    });
    const rectangleModuleRequested = new Promise<void>((resolve) => {
      void boardPage.page.route(
        "**/tools/rectangle/index.js",
        async (route) => {
          resolve();
          await rectangleModuleCanLoad;
          await route.continue();
        },
      );
    });

    await boardPage.gotoBoardShell("tool-ready-state-test");
    await rectangleModuleRequested;

    await expect(boardPage.statusIndicator).toBeVisible();
    await expect(boardPage.statusTitle).toHaveText("Loading");
    await expect(boardPage.tool("rectangle")).toHaveClass(/disabledTool/);
    await expect(boardPage.tool("rectangle")).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    releaseRectangleModule();
    await boardPage.page.waitForFunction(
      () => document.documentElement.dataset.boardPhase === "ready",
    );
    await expect(boardPage.tool("rectangle")).toHaveAttribute(
      "aria-disabled",
      "false",
    );
    await expect(boardPage.tool("rectangle")).not.toHaveClass(/disabledTool/);
    await expect(boardPage.statusIndicator).toBeHidden();
  });

  test("download exports SVG at default zoom regardless of the viewport", async ({
    boardPage,
    server,
    page,
    context,
  }) => {
    await server.writeBoard(server.dataPath, "download-test", {
      "download-rect": {
        id: "download-rect",
        tool: "rectangle",
        x: 1000,
        y: 1000,
        x2: 1600,
        y2: 1400,
        color: "#123456",
        size: 40,
      },
    });

    await boardPage.gotoBoard("download-test");
    await expect(boardPage.page.locator("#download-rect")).toBeVisible();
    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.5);
      window.scrollTo(100, 100);
    });
    const downloaded = await boardPage.downloadSvg();
    expect(downloaded.name).toBe("download-test.svg");
    const exported = await context.newPage();
    await exported.goto(
      `data:image/svg+xml,${encodeURIComponent(downloaded.svg)}`,
    );
    const rect = await exported.locator("#download-rect").boundingBox();
    expect(rect?.x).toBeCloseTo(98);
    expect(rect?.y).toBeCloseTo(98);
    expect(rect?.width).toBeCloseTo(64);
    expect(rect?.height).toBeCloseTo(44);
    await expect(exported.locator("#download-rect")).toHaveCSS("fill", "none");
    expect(downloaded.svg).not.toMatch(/board-hud|opcursor|hand-selection/);
  });

  test("read-only selector exports cropped objects without allowing edits", async ({
    boardPage,
    server,
    page,
    context,
  }, testInfo) => {
    await server.writeBoard(
      server.dataPath,
      "selection-download",
      {
        "selected-back": {
          id: "selected-back",
          tool: "rectangle",
          x: 2000,
          y: 1500,
          x2: 2600,
          y2: 1900,
          color: "#123456",
          size: 40,
          transform: { a: 1.5, b: 0, c: 0, d: 2, e: 1000, f: 1000 },
        },
        "selected-front": {
          id: "selected-front",
          tool: "straight-line",
          x: 2200,
          y: 1600,
          x2: 2800,
          y2: 1600,
          color: "#ff0000",
          size: 60,
        },
        unselected: {
          id: "unselected",
          tool: "rectangle",
          x: 8000,
          y: 1500,
          x2: 8500,
          y2: 1900,
          color: "#123456",
          size: 40,
        },
      },
      { readonly: true },
    );
    await boardPage.gotoBoard("selection-download");
    await boardPage.waitForSocketConnected();
    await expect(boardPage.tool("pencil")).toBeHidden();
    await boardPage.selectTool("hand");
    const back = await page.locator("#selected-back").boundingBox();
    const front = await page.locator("#selected-front").boundingBox();
    if (!back || !front) throw new Error("Missing selection shapes");
    const left = Math.min(back.x, front.x) - 10;
    const top = Math.min(back.y, front.y) - 10;
    const right = Math.max(back.x + back.width, front.x + front.width) + 10;
    const bottom = Math.max(back.y + back.height, front.y + front.height) + 10;
    await page.mouse.move(left, top);
    await page.mouse.down();
    await page.mouse.move(right, bottom, { steps: 4 });
    await page.mouse.up();
    const download = page.locator("#selectionButton-download");
    await expect(download).toBeVisible();
    await expect(page.locator("#selectionButton-delete")).toBeHidden();
    await expect(page.locator("#selectionButton-duplicate")).toBeHidden();
    await expect(page.locator("#selectionButton-scaleHandle")).toBeHidden();
    const original = await page.locator("#drawingArea").innerHTML();
    await page.mouse.move(left + 10, top + 10);
    await page.mouse.down();
    await page.mouse.move(right + 30, bottom + 30);
    await page.mouse.up();
    await page.keyboard.press("Delete");
    await page.locator("body").dispatchEvent("keydown", { key: "d" });
    await expect(page.locator("#drawingArea")).toHaveJSProperty(
      "innerHTML",
      original,
    );
    await page.screenshot({
      path: testInfo.outputPath("readonly-selector.png"),
    });
    await page.evaluate(() =>
      window.WBOApp.viewportState.controller.setScale(0.2),
    );
    const captured = await boardPage.downloadSvg(download);
    expect(captured.name).toBe("selection-download-selection.svg");
    const exported = await context.newPage();
    await exported.goto(
      `data:image/svg+xml,${encodeURIComponent(captured.svg)}`,
    );
    expect(
      await exported
        .locator("#drawingArea > *")
        .evaluateAll((elements) => elements.map((element) => element.id)),
    ).toEqual(["selected-back", "selected-front"]);
    await expect(exported.locator("#selected-back")).toHaveCSS("fill", "none");
    // Correct sizes alone are insufficient: off-canvas objects render a blank SVG.
    const crop = await exported.locator("svg").boundingBox();
    const drawing = await exported.locator("#drawingArea").boundingBox();
    if (!crop || !drawing) throw new Error("Missing exported geometry");
    expect(drawing.x).toBeCloseTo(crop.x, 1);
    expect(drawing.y).toBeCloseTo(crop.y, 1);
    expect(drawing.width).toBeCloseTo(crop.width, 1);
    expect(drawing.height).toBeCloseTo(crop.height, 1);
    expect(crop.width).toBeCloseTo(
      Math.max(back.x + back.width, front.x + front.width) -
        Math.min(back.x, front.x),
    );
    expect(crop.height).toBeCloseTo(
      Math.max(back.y + back.height, front.y + front.height) -
        Math.min(back.y, front.y),
    );
    expect(captured.svg).not.toMatch(/board-hud|opcursor|hand-selection/);
    await expect(page.locator("#drawingArea")).toHaveJSProperty(
      "innerHTML",
      original,
    );
    await expect(download).toBeVisible();
  });

  test("selector duplicate and delete persist", async ({
    boardPage,
    server,
    page,
  }) => {
    await server.writeBoard(server.dataPath, "selector-advanced-test", {
      "seed-rect": {
        id: "seed-rect",
        tool: "rectangle",
        x: 1000,
        y: 1000,
        x2: 1600,
        y2: 1400,
        color: "#123456",
        size: 40,
      },
    });

    await boardPage.gotoBoard("selector-advanced-test");
    await expect(boardPage.tool("hand")).toBeVisible();
    await expect(page.locator("#seed-rect")).toBeVisible();
    await boardPage.selectTool("hand");

    const measurement = await page
      .locator("#seed-rect")
      .evaluate(async (element) => {
        const { transformedBBox } = await import(
          window.WBOApp.assets.resolveAssetPath("js/intersect.js")
        );
        const before = element.getAttribute("transform");
        const bounds = transformedBBox(element);
        return { before, after: element.getAttribute("transform"), bounds };
      });
    expect(measurement.before).toBeNull();
    expect(measurement.after).toBeNull();
    expect(measurement.bounds).toEqual({
      r: [1000, 1000],
      a: [600, 0],
      b: [0, 400],
    });

    const result = await boardPage.duplicateSelectionAndDelete("seed-rect");
    expect(result.afterDuplicate).toHaveLength(2);
    expect(result.afterDuplicate.includes("seed-rect")).toBe(true);
    expect(result.afterDelete).toHaveLength(1);
    expect(result.afterDelete[0]).not.toBe("seed-rect");

    await server.waitForStoredBoard(
      server.dataPath,
      "selector-advanced-test",
      (storedBoard) => {
        const ids = Object.keys(storedBoard);
        return ids.length === 1 && ids[0] !== "seed-rect";
      },
    );
    await page.reload();
    await expect(page.locator("#drawingArea rect")).toHaveCount(1);
    await expect(page.locator("#seed-rect")).toHaveCount(0);
  });
});
