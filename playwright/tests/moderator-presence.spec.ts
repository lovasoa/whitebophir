import {
  USER_GROUPS,
  UserGroup,
} from "../../client-data/js/moderation_groups.js";
import translations from "../../server/http/translations.json";
import { openModerationStore } from "../../server/persistence/moderation_store.mjs";
import { createBoardPage, expect, test as base } from "../fixtures/test";

const moderatorSecret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const test = base.extend({
  serverOptions: {
    useJWT: false,
    env: {
      WBO_MODERATOR_REQUIRED_BOARDS: "anonymous,moderated",
      WBO_BOARD_MODERATORS: `anonymous:${moderatorSecret} moderated:${moderatorSecret}`,
    },
  },
});

test("the user menu shows reputation and offers only the earned ban durations", async ({
  boardPage,
  browser,
  context,
  page,
  server,
}, testInfo) => {
  const boardName = "moderated";
  const regularSecret = "11111111111111111111111111111111";
  const sproutSecret = "22222222222222222222222222222222";
  const day = 86_400_000;
  const now = Date.now();
  const store = openModerationStore(server.dataPath);
  try {
    for (let i = 1; i < USER_GROUPS[UserGroup.REGULAR].activeDays; i++)
      store.recordConnection(boardName, regularSecret, "", now - i * day);
    for (let i = 1; i < USER_GROUPS[UserGroup.SPROUT].activeDays; i++)
      store.recordConnection(boardName, sproutSecret, "", now - i * day);
  } finally {
    store.close();
  }

  const sproutContext = await browser.newContext();
  try {
    await context.addCookies([
      {
        name: "wbo-user-secret-v1",
        value: regularSecret,
        url: server.serverUrl,
      },
    ]);
    await sproutContext.addCookies([
      {
        name: "wbo-user-secret-v1",
        value: sproutSecret,
        url: server.serverUrl,
      },
    ]);
    const sprout = createBoardPage(await sproutContext.newPage(), server);
    await Promise.all([
      boardPage.gotoBoard(boardName),
      sprout.gotoBoard(boardName),
    ]);
    await Promise.all([
      boardPage.waitForSocketConnected(),
      sprout.waitForSocketConnected(),
    ]);
    await expect(boardPage.tool("text")).toBeVisible();
    await expect(boardPage.tool("eraser")).toBeVisible();
    await expect(boardPage.tool("clear")).toBeHidden();
    await expect(boardPage.statusIndicator).toBeHidden();
    await expect(sprout.tool("pencil")).toBeVisible();
    await expect(sprout.tool("text")).toBeHidden();
    await expect(sprout.tool("eraser")).toBeHidden();

    await boardPage.connectedUsersToggle.click();
    const badge = page.locator(
      ".connected-user-row-self .connected-user-reputation",
    );
    const target = page.locator(
      ".connected-user-row:not(.connected-user-row-self) .connected-user-reputation",
    );
    await expect(badge).toHaveText("🌿");
    await expect(badge).toHaveAttribute(
      "title",
      translations.en.reputation_regular,
    );
    await expect(target).toHaveText("🌱");
    await expect(target).toHaveAttribute(
      "title",
      translations.en.reputation_new,
    );
    await page.screenshot({ path: testInfo.outputPath("reputation-menu.png") });

    await boardPage.reportFirstRemoteUser();
    const dialog = page.locator(".moderation-action-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".moderation-action-duration")).toContainText([
      "Warn",
      "15m",
      "30m",
    ]);
    await expect(
      dialog.getByRole("button", { name: "24h", exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "7d", exact: true }),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "30m", exact: true }).click();
    await dialog
      .getByRole("button", {
        name: translations.en.rules_spam_title,
        exact: true,
      })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() => window.WBOApp.presence.bans[0]?.moderationRule),
      )
      .toBe("spam");
    await sprout.gotoBoard(boardName);
    await sprout.waitForSocketConnected();
    if (!(await boardPage.connectedUsersPanel.isVisible()))
      await boardPage.connectedUsersToggle.click();
    await expect(target).toHaveText("🥀");
    await expect(target).toHaveAttribute(
      "title",
      translations.en.reputation_previously_banned,
    );
  } finally {
    await sproutContext.close();
  }
});

test("the no-moderator action opens a new writable private board", async ({
  page,
  boardPage,
}) => {
  await boardPage.gotoBoard("anonymous");
  const notice = page.locator("#boardNotice");
  const createBoard = notice.getByRole("link", {
    name: translations.en.create_private_board,
  });
  await expect(createBoard).toBeVisible();
  await expect(createBoard).toHaveAttribute("href", "../random");
  await createBoard.click();
  await expect(page).toHaveURL(/\/boards\/(?!anonymous(?:[?#]|$))[^/?#]+$/);
  await boardPage.waitForSocketConnected();
  await expect
    .poll(() => page.evaluate(() => window.WBOApp.access.canEdit))
    .toBe(true);
  await expect(notice).toBeHidden();
  await boardPage.selectTool("text");
  await page.mouse.click(260, 240);
  await page.locator("#textToolInput").fill("Private board");
  await expect(page.locator("#drawingArea text")).toHaveText("Private board");
});

test("moderators do not see the no-moderator notice while their connection is pending", async ({
  page,
  context,
  boardPage,
  server,
}, testInfo) => {
  await context.addCookies([
    {
      name: "wbo-user-secret-v1",
      value: moderatorSecret,
      url: server.serverUrl,
    },
  ]);
  let releaseConnection!: () => void;
  const connectionReady = new Promise<void>((resolve) => {
    releaseConnection = resolve;
  });
  await page.route("**/socket.io/**", async (route) => {
    if (route.request().resourceType() !== "script") await connectionReady;
    await route.continue();
  });
  try {
    await boardPage.gotoBoard("moderated");
    await expect
      .poll(() => page.evaluate(() => window.WBOApp.access.boardState))
      .toMatchObject({
        canBan: true,
        canEdit: false,
        moderationUnavailable: true,
      });
    await expect(page.locator("#boardNotice")).toBeHidden();
    await expect(
      boardPage.tool("hand").locator(".secondaryIcon"),
    ).toBeVisible();
    await expect(boardPage.statusTitle).toHaveText(translations.en.loading);
    await page.screenshot({
      path: testInfo.outputPath("moderator-connecting.png"),
    });
    releaseConnection();
    await boardPage.waitForSocketConnected();
    await expect
      .poll(() => page.evaluate(() => window.WBOApp.access.canEdit))
      .toBe(true);
    await expect(page.locator("#boardNotice")).toBeHidden();
  } finally {
    releaseConnection();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("old timer presence opens editing and departure cancels an interrupted move", async ({
  page,
  boardPage,
  browser,
  server,
}, testInfo) => {
  const oldTimerSecret = "33333333333333333333333333333333";
  const now = Date.now();
  const store = openModerationStore(server.dataPath);
  try {
    for (
      let days = 1;
      days < USER_GROUPS[UserGroup.OLD_TIMER].activeDays;
      days++
    ) {
      store.recordConnection(
        "moderated",
        oldTimerSecret,
        "",
        now - days * 86_400_000,
      );
    }
  } finally {
    store.close();
  }
  await server.writeBoard(server.dataPath, "moderated", {
    shape: {
      id: "shape",
      tool: "rectangle",
      x: 3600,
      y: 3200,
      x2: 4200,
      y2: 3600,
      color: "#123456",
      size: 40,
    },
  });
  await boardPage.gotoBoard("moderated");
  await boardPage.waitForSocketConnected();
  await page.evaluate(() => window.WBOApp.viewportState.controller.setScale(1));
  await page.locator("#boardNoticeDismiss").click();
  await expect(boardPage.tool("rectangle")).toBeHidden();
  // Incoming replay can mount a tool before the viewer can use its button.
  await page.evaluate(async () => {
    await window.WBOApp.toolRegistry.bootTool("rectangle");
  });
  await boardPage.selectTool("hand");
  const shape = page.locator("#shape");
  await shape.click({ position: { x: 1, y: 20 } });
  const download = page.locator("#selectionButton-download");
  const scaleHandle = page.locator("#selectionButton-scaleHandle");
  await expect(download).toBeVisible();
  await expect(scaleHandle).toBeHidden();

  const oldTimer = await browser.newContext();
  let committedTransform: string | null = null;
  try {
    await oldTimer.addCookies([
      {
        name: "wbo-user-secret-v1",
        value: oldTimerSecret,
        url: server.serverUrl,
      },
    ]);
    const oldTimerBoard = createBoardPage(await oldTimer.newPage(), server);
    await oldTimerBoard.gotoBoard("moderated");
    await boardPage.waitForBoardWritable();
    await oldTimerBoard.connectedUsersToggle.click();
    const self = oldTimerBoard.connectedUsersPanel.locator(
      ".connected-user-row-self",
    );
    await expect(self.locator(".connected-user-reputation")).toHaveText("🌷");
    await self.locator(".nickname-trigger").click();
    const nickname = self.locator("input");
    const badge = await self
      .locator(".connected-user-reputation")
      .boundingBox();
    const field = await nickname.boundingBox();
    expect(badge && field && badge.y + badge.height > field.y).toBe(true);
    await nickname.fill("willow");
    await nickname.press("Enter");
    await expect(self.locator(".nickname-trigger")).toHaveText("@willow");
    await expect(self.locator(".connected-user-reputation")).toHaveText("🌷");
    await oldTimerBoard.connectedUsersToggle.click();
    const coveredShell = await page.request.get(
      `${server.serverUrl}/boards/moderated`,
    );
    await expect(coveredShell).toBeOK();
    expect(await coveredShell.text()).toMatch(
      /id="toolID-text"(?![^>]*hidden)[^>]*>/,
    );
    await expect(scaleHandle).toBeVisible();
    await expect(download).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("editable-selector.png"),
    });

    const bounds = await shape.boundingBox();
    if (!bounds) throw new Error("Missing selection shape");
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 40, y);
    await page.mouse.up();
    await server.waitForStoredBoard(
      server.dataPath,
      "moderated",
      (storedBoard) => storedBoard.shape?.transform?.e === 40,
    );
    committedTransform = await shape.getAttribute("transform");

    await page.keyboard.press("r");
    await boardPage.expectCurrentTool("rectangle");
    await boardPage.selectTool("hand");
    await shape.click({ position: { x: 1, y: 20 } });
    await expect(scaleHandle).toBeVisible();
    await page.mouse.move(x + 40, y);
    await page.mouse.down();
    await expect(download).toBeHidden();
    await page.evaluate(
      ({ x, y }) => {
        // Force a preview frame without submitting another transform.
        const now = performance.now;
        performance.now = () => 0;
        try {
          document.getElementById("board")?.dispatchEvent(
            new MouseEvent("mousemove", {
              clientX: x + 65,
              clientY: y,
              buttons: 1,
              cancelable: true,
            }),
          );
        } finally {
          performance.now = now;
        }
      },
      { x, y },
    );
    await expect(shape).not.toHaveAttribute(
      "transform",
      committedTransform ?? "",
    );
  } finally {
    await oldTimer.close();
  }
  await expect(boardPage.tool("rectangle")).toBeHidden();
  await expect(page.locator("#selectionRectOverlay")).toBeHidden();
  await page.mouse.move(650, 370);
  await page.mouse.up();
  await expect(shape).toHaveAttribute("transform", committedTransform ?? "");
  await expect(page.locator("html")).toHaveAttribute(
    "data-active-tool-mode",
    "Selector",
  );
  await page.locator("#boardNoticeDismiss").click();
  await shape.click({ position: { x: 1, y: 20 } });
  await expect(download).toBeVisible();
  await expect(scaleHandle).toBeHidden();
});

test("moderator presence resumes editing and personal-info publications alert moderators", async ({
  page,
  context,
  boardPage,
  browser,
  server,
}, testInfo) => {
  await context.addCookies([
    {
      name: "wbo_anonymous_welcome_v1",
      value: "dismissed",
      url: server.serverUrl,
    },
  ]);
  await boardPage.gotoBoard("anonymous");
  const notice = page.locator("#boardNotice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(
    translations.en.moderation_unavailable_message,
  );
  await expect(notice.locator("p")).toHaveCount(1);
  await expect(notice).not.toContainText(/sex|predator/i);
  await expect
    .poll(() => page.evaluate(() => window.WBOApp?.access.canEdit))
    .toBe(false);
  await expect(boardPage.tool("pencil")).toBeHidden();
  await page.screenshot({
    path: testInfo.outputPath("unmoderated-desktop.png"),
  });
  await notice.getByRole("button", { name: "Got it" }).click();
  await expect(notice).toBeHidden();
  await expect(boardPage.statusIndicator).toBeVisible();
  await expect(boardPage.statusTitle).toHaveText(
    translations.en.moderation_unavailable_title,
  );

  const moderatorContext = await browser.newContext();
  try {
    await moderatorContext.addCookies([
      {
        name: "wbo-user-secret-v1",
        value: moderatorSecret,
        url: server.serverUrl,
      },
      {
        name: "wbo_anonymous_welcome_v1",
        value: "dismissed",
        url: server.serverUrl,
      },
    ]);
    const moderatorPage = await moderatorContext.newPage();
    const moderatorBoard = createBoardPage(moderatorPage, server);
    await moderatorBoard.gotoBoard("anonymous");
    await expect
      .poll(() => page.evaluate(() => window.WBOApp?.access.canEdit))
      .toBe(true);
    await expect(notice).toBeHidden();
    await expect(boardPage.tool("pencil")).toBeVisible();
    await boardPage.selectTool("text");
    await page.mouse.click(260, 240);
    await page.locator("#textToolInput").fill("alex@example.org");
    await expect(page.locator("#textPrivacyWarning")).toBeVisible();
    await expect(moderatorBoard.statusTitle).toContainText("Automatic report:");
    await expect(moderatorBoard.statusTitle).toContainText(
      "despite the warning",
    );
    await expect(moderatorBoard.statusTitle).not.toContainText(
      "alex@example.org",
    );
    await expect(moderatorPage.locator("#drawingArea text")).toHaveText(
      "alex@example.org",
    );
    await moderatorPage.screenshot({
      path: testInfo.outputPath("auto-report.png"),
    });
  } finally {
    await moderatorContext.close();
  }
  await expect
    .poll(() => page.evaluate(() => window.WBOApp?.access.canEdit))
    .toBe(false);
  await expect(notice).toBeVisible();
  await expect(boardPage.tool("text")).toBeHidden();
  await expect(page.locator("#textPrivacyWarning")).toBeHidden();
  await page.setViewportSize({ width: 360, height: 640 });
  await page.screenshot({
    path: testInfo.outputPath("unmoderated-mobile.png"),
  });
});

test("the read-only explanation and user list share space on short screens", async ({
  page,
  boardPage,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 300 });
  await boardPage.gotoBoard("moderated");
  const notice = page.locator("#boardNotice");
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(boardPage.statusIndicator).toBeHidden();
  await boardPage.connectedUsersToggle.click();
  await expect(notice).toBeHidden();
  await expect(boardPage.statusTitle).toHaveText(
    translations.en.moderation_unavailable_title,
  );
  await expect(boardPage.statusIndicator).toBeInViewport({ ratio: 1 });
  await expect(boardPage.connectedUsersPanel).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("readonly-users.png") });
  await boardPage.connectedUsersToggle.click();
  await expect(boardPage.statusIndicator).toBeHidden();
  await expect(notice).toBeVisible();
});

for (const language of ["ar", "fr", "ja", "my", "ru"] as const) {
  test(`moderation notice fits a narrow screen in ${language}`, async ({
    page,
    boardPage,
  }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await boardPage.gotoBoard("moderated", { lang: language });
    const notice = page.locator("#boardNotice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(
      translations[language].moderation_unavailable_title,
    );
    await expect(notice.locator("p")).toHaveText(
      translations[language].moderation_unavailable_message,
    );
    await expect(
      notice.getByRole("link", {
        name: translations[language].create_private_board,
      }),
    ).toBeVisible();
    await expect(notice).toHaveAttribute(
      "dir",
      language === "ar" ? "rtl" : "ltr",
    );
    const bounds = await notice.boundingBox();
    if (!bounds) throw new Error("Moderation notice has no visible bounds");
    expect(bounds.x).toBeGreaterThanOrEqual(60);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(360);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(640);
    expect(
      await notice.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await notice.locator("button").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`unmoderated-${language}.png`),
    });
    await notice.locator("button").click();
    await expect(notice).toBeHidden();
  });
}
