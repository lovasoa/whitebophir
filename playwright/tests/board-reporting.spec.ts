import { MODERATION_RULES } from "../../client-data/js/moderation_rules.js";
import { SocketEvents } from "../../client-data/js/socket_events.js";
import translations from "../../server/http/translations.json";
import { expect, test } from "../fixtures/test";
import { TOKENS } from "../helpers/tokens";

const jwtTest = test.extend({ serverOptions: { useJWT: true } });

jwtTest(
  "a lone read-only viewer can report the board from the users footer",
  async ({ boardPage, page, server }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await server.writeBoard(
      server.dataPath,
      "readonly-test",
      {},
      { readonly: true },
    );
    await boardPage.gotoBoard("readonly-test", {
      token: TOKENS.readOnlyViewer,
    });
    await boardPage.waitForSocketConnected();
    await expect(boardPage.tool("pencil")).toBeHidden();
    await boardPage.connectedUsersToggle.click();
    await expect.poll(() => boardPage.readConnectedUsers()).toHaveLength(1);
    const flag = page.locator("#reportBoard");
    await expect(flag).toHaveAccessibleName("Report this board");
    await expect(flag).toBeEnabled();
    await expect(page.locator("#reportBoard + #rulesSafetyLink")).toBeVisible();
    await expect(flag).toHaveCSS("width", "24px");
    await expect(flag).toHaveCSS("height", "24px");
    await page.screenshot({
      path: testInfo.outputPath("board-report-footer.png"),
    });

    const dialog = page.getByRole("dialog", { name: "Report this board" });
    await flag.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".moderation-action-rule-label")).toHaveText(
      MODERATION_RULES.map(
        (rule) =>
          translations.en[rule.titleKey as keyof typeof translations.en],
      ),
    );
    await expect(dialog.locator(".moderation-action-duration")).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("board-report-dialog.png"),
    });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(flag).toBeEnabled();
    await expect(flag).toBeFocused();
    await expect(page.locator("#boardReportFeedback")).toBeEmpty();

    const socketId = await page.evaluate(
      () => window.WBOApp.connection.socket?.id,
    );
    await flag.press("Enter");
    await dialog
      .getByRole("button", {
        name: translations.en.rules_violence_title,
        exact: true,
      })
      .click();
    await expect(flag).toHaveAccessibleName("Report sent");
    await expect(flag).toBeDisabled();
    await expect(flag.locator(".connected-user-report-check")).toBeVisible();
    await expect(page.locator("#boardReportFeedback")).toHaveText(
      "Report sent",
    );
    expect(await page.evaluate(() => window.WBOApp.connection.socket?.id)).toBe(
      socketId,
    );
  },
);

test("a rate-limited board report leaves the flag available and the socket connected", async ({
  page,
  boardPage,
}) => {
  await boardPage.gotoBoard("board-report-limited");
  await boardPage.waitForSocketConnected();
  const socketId = await page.evaluate(async (event) => {
    const socket = window.WBOApp.connection.socket;
    if (!socket) throw new Error("Missing socket");
    for (let i = 0; i < 3; i++) {
      const result = await socket
        .timeout(5000)
        .emitWithAck(event, { moderationRule: "spam" });
      if (!result.ok) throw new Error("Could not fill report budget");
    }
    return socket.id;
  }, SocketEvents.REPORT_BOARD);
  await boardPage.connectedUsersToggle.click();
  const flag = page.locator("#reportBoard");
  await flag.click();
  await page
    .getByRole("dialog", { name: "Report this board" })
    .getByRole("button", {
      name: translations.en.rules_spam_title,
      exact: true,
    })
    .click();
  await expect(page.locator("#boardReportFeedback")).toHaveText(
    translations.en.slow_down_briefly,
  );
  await expect(flag).toHaveAccessibleName("Report this board");
  await expect(flag).toBeEnabled();
  await expect(flag.locator(".connected-user-report-flag")).toBeVisible();
  expect(await page.evaluate(() => window.WBOApp.connection.socket?.id)).toBe(
    socketId,
  );
});
