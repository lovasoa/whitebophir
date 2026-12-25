import type { Page } from "@playwright/test";
import { MutationType } from "../../client-data/js/mutation_type.js";
import { TOOL_CODE_BY_ID } from "../../client-data/tools/tool-order.js";
import { createBoardPage, expect, test } from "../fixtures/test";
import { TOKENS } from "../helpers/tokens";
import type { BoardPage } from "../pages/BoardPage";

const bufferedModeratorTest = test.extend({
  serverOptions: {
    useJWT: true,
    env: {
      WBO_MAX_EMIT_COUNT: "*:2/1s",
    },
  },
});

const bufferedWriteTest = test.extend({
  serverOptions: {
    env: {
      WBO_MAX_EMIT_COUNT: "*:1/2s",
    },
  },
});

const edgeTextTest = test.extend({
  serverOptions: {
    env: {
      WBO_MAX_BOARD_SIZE: "2000",
    },
  },
});

const CREATE_MUTATION = 1;
const DELETE_MUTATION = 3;

async function drawMarkerRectangle(boardPage: BoardPage, page: Page) {
  await boardPage.selectTool("rectangle");
  await page.mouse.move(260, 260);
  await page.mouse.down();
  await page.mouse.move(320, 320);
  await page.mouse.up();
}

async function drawScreenRectangle(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
}

test.describe("drawing and persistence", () => {
  test("pencil persists and renders in preview", async ({
    boardPage,
    page,
    server,
  }) => {
    const boardName = "drawing-pencil-persist";
    await boardPage.gotoBoard(boardName, { lang: "fr" });
    await expect(boardPage.tool("pencil")).toBeVisible();
    await expect(page).toHaveTitle(/WBO/);
    await boardPage.selectTool("pencil");
    await boardPage.expectCurrentTool("pencil");
    await boardPage.drawPencilPaths([
      {
        color: "#123456",
        points: [
          { x: 100, y: 200 },
          { x: 300, y: 400 },
        ],
      },
      {
        color: "#abcdef",
        points: [
          { x: 0, y: 0 },
          { x: 90, y: 120 },
          { x: 180, y: 0 },
        ],
      },
    ]);

    const firstPath = "path[stroke='#123456']";
    const secondPath = "path[stroke='#abcdef']";

    await expect(page.locator(firstPath)).toBeVisible();
    await expect(page.locator(secondPath)).toBeVisible();
    await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (storedBoard) => {
        const items = Object.values(storedBoard);
        return (
          items.some(
            (item) =>
              item && item.tool === "pencil" && item.color === "#123456",
          ) &&
          items.some(
            (item) =>
              item && item.tool === "pencil" && item.color === "#abcdef",
          )
        );
      },
    );
    await page.reload();
    await expect(page.locator(firstPath)).toBeVisible();
    await expect(page.locator(secondPath)).toBeVisible();

    await boardPage.gotoPreview(boardName);
    await expect(page.locator(firstPath)).toBeVisible();
    await expect(page.locator(secondPath)).toBeVisible();
  });

  test("circle persists and keeps localized label", async ({
    boardPage,
    page,
    server,
  }) => {
    const boardName = "drawing-circle-persist";
    const circleSelector =
      "ellipse[cx='200'][cy='200'][rx='200'][ry='200'][stroke='#112233']";

    await boardPage.gotoBoard(boardName, { lang: "fr" });
    await expect(boardPage.tool("pencil")).toBeVisible();
    await boardPage.selectTool("ellipse");
    await boardPage.drawCircle("#112233", { x: 200, y: 200 }, 200);
    await expect(page.locator(circleSelector)).toBeVisible();
    await server.waitForStoredBoard(server.dataPath, boardName, (storedBoard) =>
      Object.values(storedBoard).some(
        (item) =>
          item &&
          item.tool === "ellipse" &&
          item.color === "#112233" &&
          Math.min(item.x, item.x2) === 0 &&
          Math.max(item.x, item.x2) === 400 &&
          Math.min(item.y, item.y2) === 0 &&
          Math.max(item.y, item.y2) === 400,
      ),
    );

    await page.reload();
    await expect(page.locator(circleSelector)).toBeVisible();

    await boardPage.selectTool("ellipse");
    await boardPage.selectTool("ellipse");
    await expect(boardPage.tool("ellipse")).toContainText("Cercle");
  });

  test("text tool creates persistent text", async ({
    boardPage,
    server,
    page,
  }) => {
    await boardPage.gotoBoard("text-test");
    await expect(boardPage.tool("text")).toBeVisible();
    await boardPage.selectTool("text");
    await boardPage.createText(120, 140, "Hello text");

    await server.waitForStoredBoard(
      server.dataPath,
      "text-test",
      (storedBoard) =>
        Object.values(storedBoard).some(
          (item) => item && item.tool === "text" && item.txt === "Hello text",
        ),
    );
    await page.reload();
    await expect(page.locator("#drawingArea text")).toHaveText("Hello text");
  });

  test("text editor overlays the text being written", async ({
    boardPage,
    page,
  }) => {
    const textValue = "Overlay margin check";

    await boardPage.gotoBoard("text-editor-overlay");
    await boardPage.selectTool("text");
    await page.evaluate(() => {
      window.WBOApp.preferences.setColor("#ff4136");
      window.WBOApp.preferences.setSize(40);
    });
    await page.mouse.click(260, 240);
    await page.keyboard.insertText(textValue);
    await boardPage.expectTextEditorToCoverText();

    const editor = await page.evaluate(() => {
      const input = document.getElementById(
        "textToolInput",
      ) as HTMLInputElement | null;
      const text = document.querySelector("#drawingArea text");
      if (!input || !(text instanceof SVGTextElement)) {
        throw new Error("Missing text editor state");
      }
      const inputStyle = getComputedStyle(input);
      const inputRect = input.getBoundingClientRect();
      const textRect = text.getBoundingClientRect();
      return {
        backgroundColor: inputStyle.backgroundColor,
        borderTopWidth: inputStyle.borderTopWidth,
        caretColor: inputStyle.caretColor,
        color: inputStyle.color,
        coversText:
          inputRect.left <= textRect.left + 1 &&
          inputRect.top <= textRect.top + 1 &&
          inputRect.right >= textRect.right - 1 &&
          inputRect.bottom >= textRect.bottom - 1,
        position: inputStyle.position,
        textHidden: getComputedStyle(text).visibility === "hidden",
        textValue: input.value,
      };
    });

    expect(editor.textValue).toBe(textValue);
    expect(editor.position).toBe("absolute");
    expect(editor.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(editor.borderTopWidth).toBe("1px");
    expect(editor.color).toBe("rgba(0, 0, 0, 0)");
    expect(editor.caretColor).toBe("rgb(255, 65, 54)");
    expect(editor.coversText).toBe(true);
    expect(editor.textHidden).toBe(false);

    await boardPage.selectTool("rectangle");
    await expect(page.locator("#drawingArea text")).toBeVisible();
  });

  test("empty active text editor remains editable", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("text-editor-empty-rewrite");
    await boardPage.selectTool("text");
    await page.mouse.click(260, 240);
    await page.keyboard.insertText("abc");
    await boardPage.expectTextEditorToCoverText();

    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+A" : "Control+A",
    );
    await page.keyboard.press("Backspace");

    const input = page.locator("#textToolInput");
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");

    await page.keyboard.insertText("def");
    await expect(input).toHaveValue("def");
    await expect(page.locator("#drawingArea text")).toHaveText("def");
  });

  test("text editor inserts at the clicked SVG text position", async ({
    boardPage,
    page,
  }) => {
    const prefixBeforeInsertion = "A7mW0iIl1Q9pB8zZ2xM4";
    const suffixAfterInsertion = "iiiWWW";
    const initialText = `${prefixBeforeInsertion}${suffixAfterInsertion}`;
    const expectedText = `${prefixBeforeInsertion}X${suffixAfterInsertion}`;

    await boardPage.gotoBoard("text-editor-svg-caret-hit-test");
    await boardPage.selectTool("text");
    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.22);
    });
    await page.mouse.click(260, 240);
    await page.keyboard.insertText(initialText);
    await boardPage.expectTextEditorToCoverText();

    const insertionPoint = await page.evaluate((clickedCharIndex) => {
      const text = document.querySelector("#drawingArea text");
      if (!(text instanceof SVGTextElement)) {
        throw new Error("Missing SVG text");
      }
      const matrix = text.getScreenCTM();
      if (!matrix) throw new Error("Missing SVG text transform");

      // The glyphs before the insertion point have different widths, so small
      // editor/SVG text metric drift accumulates before the clicked position.
      const clickedChar = text.getExtentOfChar(clickedCharIndex);
      const point = new DOMPoint(
        // Click in the right half of the glyph: browsers place the caret after
        // that glyph, so the inserted marker should land after the prefix.
        clickedChar.x + clickedChar.width * 0.75,
        // Keep the click vertically centered inside the rendered glyph box.
        clickedChar.y + clickedChar.height / 2,
      ).matrixTransform(matrix);
      return { x: point.x, y: point.y };
    }, prefixBeforeInsertion.length - 1);

    await page.mouse.click(insertionPoint.x, insertionPoint.y);
    await page.keyboard.insertText("X");

    await expect(page.locator("#textToolInput")).toHaveValue(expectedText);
    await expect(page.locator("#drawingArea text")).toHaveText(expectedText);
  });

  test("active new text editor follows zoom changes", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("text-editor-zoom");
    await boardPage.selectTool("text");
    await page.mouse.click(260, 240);
    await page.keyboard.insertText("Zoom tracked text");

    await boardPage.expectTextEditorToCoverText();

    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.22);
    });
    await boardPage.expectTextEditorToCoverText();

    await page.evaluate(() => {
      window.WBOApp.viewportState.controller.setScale(0.06);
    });
    await boardPage.expectTextEditorToCoverText();
  });

  test("text editor overlays an existing moved text item", async ({
    boardPage,
    page,
  }) => {
    await boardPage.gotoBoard("text-editor-existing-moved");
    await boardPage.selectTool("text");
    await boardPage.createText(220, 180, "Moved text edit");
    const textId = await page.evaluate(() => {
      const text = document.querySelector("#drawingArea text");
      if (!(text instanceof SVGTextElement)) {
        throw new Error("Missing created text");
      }
      return text.id;
    });

    await boardPage.selectTool("hand");
    await page.evaluate(
      ({ handTool, targetId, updateType }) => {
        window.WBOApp.writes.drawAndSend({
          tool: handTool,
          _children: [
            {
              type: updateType,
              id: targetId,
              transform: { a: 1, b: 0, c: 0, d: 1, e: 900, f: 520 },
            },
          ],
        });
      },
      {
        handTool: TOOL_CODE_BY_ID.hand,
        targetId: textId,
        updateType: MutationType.UPDATE,
      },
    );

    await boardPage.selectTool("text");
    await page.locator(`#${textId}`).click();
    await expect(page.locator("#textToolInput")).toHaveValue("Moved text edit");
    await boardPage.expectTextEditorToCoverText(`#${textId}`);
  });

  test("long text input stays within server admission bounds", async ({
    boardPage,
    server,
    page,
  }) => {
    const boardName = "text-admission-long";
    const longText =
      "Long pasted text should not make the browser send a server-rejected text update. ".repeat(
        3,
      );

    await boardPage.gotoBoard(boardName);
    await boardPage.selectTool("text");
    await page.mouse.click(240, 220);
    await page.keyboard.insertText(longText);

    await drawMarkerRectangle(boardPage, page);
    const storedBoard = await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (board) =>
        Object.values(board).some((item) => item?.tool === "rectangle"),
    );

    await expect(boardPage.statusIndicator).toBeHidden();
    expect(
      Object.values(storedBoard).some(
        (item) => item?.tool === "text" && item.txt === longText,
      ),
    ).toBe(true);
  });

  edgeTextTest(
    "text input near the right board edge is accepted",
    async ({ boardPage, server, page }) => {
      const boardName = "text-admission-right-edge";
      const edgeText = "right edge text";

      await boardPage.gotoBoard(boardName);
      await boardPage.selectTool("text");
      await page.mouse.click(1260, 260);
      await page.keyboard.insertText(edgeText);

      await drawMarkerRectangle(boardPage, page);
      const storedBoard = await server.waitForStoredBoard(
        server.dataPath,
        boardName,
        (board) =>
          Object.values(board).some((item) => item?.tool === "rectangle"),
      );

      await expect(boardPage.statusIndicator).toBeHidden();
      expect(
        Object.values(storedBoard).some(
          (item) => item?.tool === "text" && item.txt === edgeText,
        ),
      ).toBe(true);
    },
  );

  test("passive key on transformed text preserves stored content", async ({
    boardPage,
    server,
    page,
  }) => {
    const boardName = "transformed-text-noop-edit";
    const originalText =
      "Transformed text must survive a passive edit event without being shortened. ".repeat(
        3,
      );

    await server.writeBoard(server.dataPath, boardName, {
      "scaled-text": {
        type: "text",
        id: "scaled-text",
        tool: "text",
        x: 240,
        y: 400,
        size: 360,
        color: "#111111",
        transform: { a: 0.8, b: 0, c: 0, d: 0.8, e: 48, f: 80 },
        txt: originalText,
      },
    });

    await boardPage.gotoBoard(boardName);
    await expect(page.locator("#scaled-text")).toHaveText(originalText);

    await boardPage.selectTool("text");
    await page.locator("#scaled-text").click();
    await expect(page.locator("#textToolInput")).toHaveValue(originalText);
    await page.waitForFunction(() => performance.now() > 150);
    await page.locator("#textToolInput").press("ArrowLeft");
    await boardPage.selectTool("rectangle");
    await drawScreenRectangle(page, { x: 260, y: 260 }, { x: 320, y: 320 });

    const storedBoard = await server.waitForStoredBoard(
      server.dataPath,
      boardName,
      (board) =>
        Object.values(board).some((item) => item?.tool === "rectangle"),
    );
    expect(storedBoard["scaled-text"]?.txt).toBe(originalText);
  });

  bufferedModeratorTest(
    "remote clear drops buffered pencil appends for the removed line",
    async ({ boardPage, context, server, page }) => {
      const boardName = "clear-buffered-pencil";
      const peerPage = await context.newPage();
      const peerBoard = createBoardPage(peerPage, server);

      await boardPage.setSocketHeaders({ "X-Forwarded-For": "198.51.100.10" });
      await peerBoard.setSocketHeaders({ "X-Forwarded-For": "198.51.100.11" });
      await Promise.all([
        boardPage.gotoBoard(boardName, { token: TOKENS.globalEditor }),
        peerBoard.gotoBoard(boardName, { token: TOKENS.globalModerator }),
      ]);
      await Promise.all([
        boardPage.waitForSocketConnected(),
        peerBoard.waitForSocketConnected(),
      ]);
      await expect(peerBoard.tool("clear")).toBeVisible();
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

      await page.mouse.move(300, 300);
      await page.mouse.down();
      await page.mouse.move(360, 300);
      await page.mouse.move(420, 300);
      await expect(visibleStroke).toHaveCount(1);
      await expect(boardPage.statusIndicator).toBeVisible();

      await peerBoard.tool("clear").click();
      await expect(peerPage.locator(".wbo-dialog")).toBeVisible();
      await peerPage.locator(".wbo-dialog-button-danger").click();
      await page.mouse.up();

      await expect(boardPage.statusIndicator).toBeHidden();
      await expect(visibleStroke).toHaveCount(0);
      await peerPage.close();
    },
  );

  bufferedWriteTest(
    "local delete keeps the buffered create it depends on",
    async ({ boardPage, page }) => {
      await boardPage.gotoBoard("delete-buffered-create");
      await boardPage.selectTool("rectangle");

      await drawScreenRectangle(page, { x: 180, y: 180 }, { x: 230, y: 230 });
      await drawScreenRectangle(page, { x: 320, y: 180 }, { x: 370, y: 230 });
      await expect(page.locator("#drawingArea rect")).toHaveCount(2);
      await expect(boardPage.statusIndicator).toBeVisible();
      const deletedRectId = await page
        .locator("#drawingArea rect")
        .nth(1)
        .evaluate((rect) => rect.id);

      await boardPage.selectTool("eraser");
      await page.mouse.click(320, 205);
      await expect(page.locator("#drawingArea rect")).toHaveCount(1);
      const bufferedMutationsForDeletedRect = await page.evaluate(
        (targetId) =>
          (window.WBOApp.writes.bufferedWrites as any[])
            .map((write: any) => write.message)
            .filter((message: any) => message.id === targetId)
            .map((message: any) => message.type),
        deletedRectId,
      );
      expect(bufferedMutationsForDeletedRect).toContain(CREATE_MUTATION);
      expect(
        bufferedMutationsForDeletedRect[
          bufferedMutationsForDeletedRect.length - 1
        ],
      ).toBe(DELETE_MUTATION);
    },
  );

  test("straight line snap persists", async ({ boardPage, server, page }) => {
    await page.goto(`${boardPage.buildBoardUrl("line-test")}#0,0,1`);
    await expect(boardPage.tool("straight-line")).toBeVisible();
    await boardPage.selectTool("straight-line");
    await boardPage.selectTool("straight-line");

    const result = await boardPage.drawStraightLine(
      { x: 300, y: 300 },
      { x: 302, y: 360 },
    );
    expect(result.secondaryActive).toBe(true);
    expect(result.x1).toBe(300);
    expect(result.y1).toBe(300);
    expect(Math.abs(result.x2 - 300)).toBeLessThan(0.5);
    expect(Math.abs(result.y2 - 360)).toBeLessThan(0.5);

    const hitsExistingLine = () =>
      page.locator("#drawingArea line").evaluate((line) => {
        const bounds = line.getBoundingClientRect();
        return (
          document.elementFromPoint(
            bounds.left + bounds.width / 2,
            bounds.top + bounds.height / 2,
          ) === line
        );
      });
    // Drawing needs coordinates; editing tools still need the underlying item.
    await expect.poll(hitsExistingLine).toBe(false);
    await boardPage.selectTool("hand");
    await expect.poll(hitsExistingLine).toBe(true);
    await boardPage.selectTool("eraser");
    await expect.poll(hitsExistingLine).toBe(true);
    await boardPage.selectTool("straight-line");
    await expect.poll(hitsExistingLine).toBe(false);

    await server.waitForStoredBoard(
      server.dataPath,
      "line-test",
      (storedBoard) =>
        Object.values(storedBoard).some(
          (item) =>
            item &&
            item.tool === "straight-line" &&
            Math.abs(item.x2 - 300) < 0.5 &&
            Math.abs(item.y2 - 360) < 0.5,
        ),
    );
    await page.reload();
    await expect(page.locator("#drawingArea line")).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const line = document.querySelector("#drawingArea line");
          return {
            x1: Number(line?.getAttribute("x1")),
            y1: Number(line?.getAttribute("y1")),
            x2: Number(line?.getAttribute("x2")),
            y2: Number(line?.getAttribute("y2")),
          };
        }),
      )
      .toMatchObject({
        x1: 300,
        y1: 300,
        x2: 300,
        y2: 360,
      });
  });

  test("square mode persists", async ({ boardPage, server, page }) => {
    await boardPage.gotoBoard("rectangle-test");
    await expect(boardPage.tool("rectangle")).toBeVisible();
    await boardPage.selectTool("rectangle");
    await boardPage.selectTool("rectangle");

    const result = await boardPage.drawSquare(
      { x: 100, y: 100 },
      { x: 160, y: 130 },
    );
    expect(result.secondaryActive).toBe(true);
    expect(result.x).toBe(100);
    expect(result.y).toBe(100);
    expect(result.width).toBe(60);
    expect(result.height).toBe(60);

    await server.waitForStoredBoard(
      server.dataPath,
      "rectangle-test",
      (storedBoard) =>
        Object.values(storedBoard).some(
          (item) =>
            item &&
            item.tool === "rectangle" &&
            item.x === 100 &&
            item.y === 100 &&
            item.x2 === 160 &&
            item.y2 === 160,
        ),
    );
    await page.reload();
    await expect(page.locator("#drawingArea rect")).toBeVisible();
  });

  test("eraser removes persistent shape", async ({
    boardPage,
    server,
    page,
  }) => {
    await server.writeBoard(server.dataPath, "eraser-test", {
      "erase-rect": {
        id: "erase-rect",
        tool: "rectangle",
        x: 2600,
        y: 1800,
        x2: 3400,
        y2: 2400,
        color: "#123456",
        size: 40,
      },
    });

    await boardPage.gotoBoard("eraser-test");
    await expect(boardPage.tool("eraser")).toBeVisible();
    await expect(page.locator("#erase-rect")).toBeVisible();
    await boardPage.selectTool("eraser");
    await boardPage.eraseShapeById("erase-rect");
    await boardPage.waitForBufferedWritesDrained();
    await page.goto("about:blank");
    await server.waitForStoredBoard(
      server.dataPath,
      "eraser-test",
      (storedBoard) => !("erase-rect" in storedBoard),
    );
    await boardPage.gotoBoard("eraser-test");
    await expect(boardPage.tool("eraser")).toBeVisible();
    await expect(page.locator("#erase-rect")).toHaveCount(0);
  });

  test("cursor updates self cursor", async ({ boardPage }) => {
    await boardPage.gotoBoard("anonymous", { lang: "fr" });
    await expect(boardPage.tool("pencil")).toBeVisible();
    await boardPage.moveCursor("#456123", 150, 200);

    await expect.poll(() => boardPage.readCursorAttributes()).not.toBeNull();
    const state = await boardPage.readCursorAttributes();
    if (!state) throw new Error("Cursor state missing after move");
    expect(state.color).toBe("#456123");
    expect(state.left).toBe("150px");
    expect(state.top).toBe("200px");
    expect(state.name).toBe("");
    expect(state.iconSrc).toBe("");
  });
});

test("an expired creation rolls back and the next drawing uses corrected server time", async ({
  boardPage,
  page,
  server,
}) => {
  const board = "creator-clock";
  await boardPage.gotoBoard(board, { lang: "en" });
  await boardPage.waitForBoardWritable();
  await page.evaluate(() => {
    const { ids } = window.WBOApp;
    ids.setCreatorIdentity(ids.alias, Date.now() - 600_000);
  });
  await boardPage.drawRectangle(
    "#123456",
    { x: 100, y: 100 },
    { x: 240, y: 240 },
  );
  await expect(page.locator("#boardStatusTitle")).toContainText(
    "Time has been synced",
  );
  await expect(page.locator("#drawingArea rect")).toHaveCount(0);
  await boardPage.drawRectangle(
    "#654321",
    { x: 300, y: 300 },
    { x: 400, y: 400 },
  );
  const id = await page.locator("#drawingArea rect").getAttribute("id");
  if (!id) throw new Error("Missing rectangle ID");
  expect(id).toMatch(/^r[A-Za-z0-9_-]{20}$/);
  await server.waitForStoredBoard(
    server.dataPath,
    board,
    (stored) => Object.keys(stored).length === 1 && !!stored[id],
  );
});
