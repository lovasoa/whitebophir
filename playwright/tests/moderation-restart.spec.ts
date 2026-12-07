import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { MutationType } from "../../client-data/js/mutation_type.js";
import { TOOL_CODE_BY_ID } from "../../client-data/tools/manifest.js";
import type { AppBoardState } from "../../types/app-runtime";
import { createBoardPage, expect, test } from "../fixtures/test";
import { startTestServer, stopTestServer } from "../helpers/testServer";
import { TOKENS } from "../helpers/tokens";

test.use({ serverOptions: { useJWT: true } });

async function socketId(page: Page) {
  const id = await page.evaluate(() => window.WBOApp.connection.socket?.id);
  if (!id) throw new Error("Missing board socket ID");
  return id;
}

async function renderedBoardState(page: Page): Promise<AppBoardState> {
  return JSON.parse((await page.locator("#board-state").textContent()) ?? "");
}

test("published grants and bans survive abrupt restarts", async ({
  browser,
  page,
  server,
}, testInfo) => {
  const boardName = "moderation-restart";
  const durationMs = 900_000;
  const temporary = await browser.newContext();
  const banned = await browser.newContext();
  const temporaryPage = await temporary.newPage();
  const bannedPage = await banned.newPage();
  const targetIp = "198.51.100.142";
  let running = server;

  async function restart() {
    const exited = once(running.child, "exit");
    expect(running.child.kill("SIGKILL")).toBe(true);
    expect(await exited).toEqual([null, "SIGKILL"]);
    running = await startTestServer(
      { useJWT: true, historyDir: server.dataPath },
      testInfo,
    );
  }

  async function connect(target: Page, token?: string) {
    const board = createBoardPage(target, running);
    await board.gotoBoard(boardName, { token, tokenQuery: "" });
    await board.waitForSocketConnected();
  }

  try {
    for (const [target, ip] of [
      [page, "198.51.100.140"],
      [temporaryPage, "198.51.100.141"],
      [bannedPage, targetIp],
    ] as const) {
      await createBoardPage(target, running).setSocketHeaders({
        "X-Forwarded-For": ip,
      });
    }
    await connect(page, TOKENS.globalModerator);
    await connect(temporaryPage, TOKENS.globalEditor);
    const database = new DatabaseSync(
      join(server.dataPath, "state", "wbo.sqlite"),
      { readOnly: true },
    );
    try {
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM bans").get()?.count,
      ).toBe(0);
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM temporary_moderator_grants")
          .get()?.count,
      ).toBe(0);
    } finally {
      database.close();
    }
    const grantTarget = await socketId(temporaryPage);
    const requestedAt = Date.now();
    await page.evaluate(
      ({ socketId, durationMs }) => {
        window.WBOApp.connection.socket?.emit("set_temporary_moderator", {
          socketId,
          durationMs,
        });
      },
      { socketId: grantTarget, durationMs },
    );
    await expect
      .poll(() => temporaryPage.evaluate(() => window.WBOApp.access.canBan))
      .toBe(true);
    const publishedAt = Date.now();
    await restart();

    const requestStartedAt = Date.now();
    await connect(temporaryPage);
    const state = await renderedBoardState(temporaryPage);
    expect(state).toMatchObject({
      canBan: true,
      canClear: false,
      canUnban: false,
    });
    const remaining = state.accessRefreshAfterMs ?? 0;
    expect(remaining + requestStartedAt).toBeLessThanOrEqual(
      publishedAt + durationMs,
    );
    expect(remaining + Date.now()).toBeGreaterThanOrEqual(
      requestedAt + durationMs,
    );

    await connect(bannedPage, TOKENS.globalEditor);
    await temporaryPage.evaluate(
      ({ socketId, durationMs }) => {
        window.WBOApp.connection.socket?.emit("report_user", {
          socketId,
          banDurationMs: durationMs,
          moderationRule: "harassment",
        });
      },
      { socketId: await socketId(bannedPage), durationMs },
    );
    const activeBans = () =>
      temporaryPage.evaluate(() => window.WBOApp.presence.bans);
    await expect.poll(activeBans).toHaveLength(1);
    const [ban] = await activeBans();
    if (!ban) throw new Error("Missing published ban");
    expect(ban.expiresAt - ban.bannedAt).toBe(durationMs);
    await restart();

    await connect(page, TOKENS.globalModerator);
    await expect
      .poll(() => page.evaluate(() => window.WBOApp.presence.bans))
      .toEqual([ban]);
    await connect(bannedPage, TOKENS.globalEditor);
    expect(await renderedBoardState(bannedPage)).toMatchObject({
      canEdit: false,
      canReport: false,
    });

    const sharedIp = await page.request.get(
      createBoardPage(page, running).buildBoardUrl(boardName, {
        token: TOKENS.globalEditor,
      }),
      { headers: { "X-Forwarded-For": targetIp } },
    );
    expect(sharedIp.ok()).toBe(true);
    expect(await sharedIp.text()).toMatch(
      /id="board-state">[^<]*"canEdit":false/,
    );

    const rejection = await bannedPage.evaluate(
      ({ tool, type }) => {
        const socket = window.WBOApp.connection.socket;
        if (!socket) throw new Error("Missing board socket");
        return new Promise((resolve) => {
          socket.once("mutation_rejected", resolve);
          socket.emit("broadcast", {
            tool,
            type,
            id: "blocked-rectangle",
            color: "#123456",
            size: 10,
            x: 10,
            y: 10,
            x2: 30,
            y2: 30,
          });
        });
      },
      { tool: TOOL_CODE_BY_ID.rectangle, type: MutationType.CREATE },
    );
    expect(rejection).toMatchObject({ reason: "write_blocked" });

    await page.evaluate((banId) => {
      window.WBOApp.connection.socket?.emit("unban_user", { banId });
    }, ban.id);
    await expect
      .poll(() => bannedPage.evaluate(() => window.WBOApp.access.canEdit))
      .toBe(true);

    await connect(temporaryPage);
    await page.evaluate(
      (socketId) => {
        window.WBOApp.connection.socket?.emit("set_temporary_moderator", {
          socketId,
          durationMs: 0,
        });
      },
      await socketId(temporaryPage),
    );
    await expect
      .poll(() =>
        temporaryPage.evaluate(
          () => window.WBOApp.connection.socket?.connected === true,
        ),
      )
      .toBe(false);
    expect(
      (
        await temporary.request.get(`${running.serverUrl}/boards/${boardName}`)
      ).status(),
    ).toBe(403);
  } finally {
    await Promise.all([temporary.close(), banned.close()]);
    if (running !== server) await stopTestServer(running, testInfo);
  }
});
