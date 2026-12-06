import type { Page } from "@playwright/test";
import translations from "../../server/http/translations.json";
import { createBoardPage, expect, test } from "../fixtures/test";

const boardName = "selection-size-limit";
const moderatorSecret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test.use({
  serverOptions: {
    useJWT: false,
    env: {
      WBO_MAX_CHILDREN: "2",
      WBO_BOARD_MODERATORS: `${boardName}:${moderatorSecret}`,
    },
  },
});

async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...to);
  await page.mouse.up();
}

test("large selections can be exported even when their edits would be rejected", async ({
  boardPage,
  page,
  browser,
  server,
}, testInfo) => {
  const ids = ["shape-a", "shape-b", "shape-c"];
  const readHorizontalOffsets = async () => {
    const board = await server.readStoredBoard(server.dataPath, boardName);
    return ids.map((id) => board[id] && (board[id].transform?.e ?? 0));
  };
  await server.writeBoard(
    server.dataPath,
    boardName,
    Object.fromEntries(
      ids.map((id, index) => [
        id,
        {
          id,
          type: "rect",
          tool: "rectangle",
          x: 2000 + index * 1000,
          x2: 2500 + index * 1000,
          y: 2000,
          y2: 2500,
          color: "#123456",
          size: 4,
        },
      ]),
    ),
  );
  await boardPage.gotoBoard(boardName);
  await boardPage.waitForBoardWritable();
  await boardPage.selectTool("hand");
  await drag(page, [180, 180], [470, 270]);

  const hint = page.getByText(translations.en.selection_too_large_to_edit);
  const download = page.locator("#selectionButton-download");
  await expect(hint).toBeVisible();
  await expect(download).toBeVisible();
  for (const action of ["delete", "duplicate", "scaleHandle"]) {
    await expect(page.locator(`#selectionButton-${action}`)).toBeHidden();
  }
  await page.mouse.move(220, 220);
  await page.mouse.down();
  await page.mouse.move(240, 235);
  await expect(page.locator("#shape-a")).not.toHaveAttribute("transform");
  await page.mouse.up();
  await page.keyboard.press("Delete");
  await page.keyboard.press("d");
  await expect(page.locator("#drawingArea > *")).toHaveCount(3);
  await page.screenshot({
    path: testInfo.outputPath("oversized-selection.png"),
  });
  const exported = await boardPage.downloadSvg(download);
  for (const id of ids) expect(exported.svg).toContain(`id="${id}"`);

  // A fresh selection at the configured limit remains editable.
  await page.mouse.click(160, 180);
  await drag(page, [180, 180], [370, 270]);
  await expect(hint).toBeHidden();
  await expect(page.locator("#selectionButton-scaleHandle")).toBeVisible();
  await drag(page, [220, 220], [240, 235]);
  await expect.poll(readHorizontalOffsets).toEqual([200, 200, 0]);

  const moderatorContext = await browser.newContext();
  try {
    await moderatorContext.addCookies([
      {
        name: "wbo-user-secret-v1",
        value: moderatorSecret,
        url: server.serverUrl,
      },
    ]);
    const moderator = await moderatorContext.newPage();
    const moderatorBoard = createBoardPage(moderator, server);
    await moderatorBoard.gotoBoard(boardName);
    await moderatorBoard.waitForBoardWritable();
    await moderatorBoard.selectTool("hand");
    await drag(moderator, [180, 180], [470, 285]);
    await expect(
      moderator.locator("#selectionButton-scaleHandle"),
    ).toBeVisible();
    await drag(moderator, [240, 235], [260, 250]);
    await expect.poll(readHorizontalOffsets).toEqual([400, 400, 200]);
  } finally {
    await moderatorContext.close();
  }
});
