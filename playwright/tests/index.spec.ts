import { expect, test } from "../fixtures/test";
import { rootUrl } from "../helpers/testServer";

test.describe("index page board naming", () => {
  test("named board form canonicalizes before navigation", async ({
    page,
    server,
  }) => {
    await page.goto(rootUrl(server.serverUrl));

    const boardInput = page.locator("#board");
    await boardInput.fill("ТЕСТ Board %42");
    await expect(boardInput).toHaveValue("ТЕСТ Board %42");

    await page.locator("#named-board-form input[type='submit']").click();
    await expect(page).toHaveURL(
      `${server.serverUrl}/boards/${encodeURIComponent("тест-board-42")}`,
    );
  });

  test("named board form keeps invalid-only input on the landing page", async ({
    page,
    server,
  }) => {
    await page.goto(rootUrl(server.serverUrl));

    const boardInput = page.locator("#board");
    await boardInput.fill(":/?#");
    await expect(boardInput).toHaveValue(":/?#");

    await page.locator("#named-board-form input[type='submit']").click();
    await expect(page).toHaveURL(rootUrl(server.serverUrl));
    await expect(boardInput).toHaveValue("");
  });

  test("__proto__ board name creates and loads a valid board without crashing", async ({
    boardPage,
  }) => {
    await boardPage.gotoBoard("__proto__");
    await expect(boardPage.page).toHaveURL(/\/boards\/__proto__/);

    await boardPage.waitForBoardWritable();
    await boardPage.selectTool("pencil");

    await boardPage.drawPencilPaths([
      {
        color: "#123456",
        points: [
          { x: 100, y: 200 },
          { x: 300, y: 400 },
        ],
      },
    ]);
    await expect(
      boardPage.page.locator("path[stroke='#123456']"),
    ).toBeVisible();
  });
});

test("recent boards recover old names and record visits after pageshow", async ({
  page,
  server,
}, testInfo) => {
  const home = rootUrl(server.serverUrl);
  const links = page.locator("#recent-boards a");
  await page.goto(home);
  await page.evaluate(() => {
    localStorage.setItem(
      "recent-boards",
      JSON.stringify(["Team Café", "team-café", "Board--Two", "???"]),
    );
  });
  await page.reload();
  await expect(links).toHaveText(["team-café", "board-two"]);
  await expect(links.first()).toHaveAttribute(
    "href",
    `boards/${encodeURIComponent("team-café")}`,
  );

  await page.addInitScript(() => {
    window.addEventListener("pageshow", () => {
      document.documentElement.dataset.pageShown = "true";
    });
  });
  let releaseRuntime!: () => void;
  const runtimeCanLoad = new Promise<void>((resolve) => {
    releaseRuntime = resolve;
  });
  await page.route("**/js/board.js", async (route) => {
    await runtimeCanLoad;
    await route.continue();
  });

  try {
    await page.goto(`${server.serverUrl}/boards/fresh-board`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator("html")).toHaveAttribute(
      "data-page-shown",
      "true",
    );
  } finally {
    releaseRuntime();
  }
  await expect(page.locator("html")).toHaveAttribute(
    "data-board-phase",
    "ready",
  );
  await page.goto(home);
  await expect(links).toHaveText(["fresh-board", "team-café", "board-two"]);
  await page.screenshot({ path: testInfo.outputPath("recent-boards.png") });
});
