import { MODERATION_RULES } from "../../client-data/js/moderation_rules.js";
import { expect, test } from "../fixtures/test";

test("every rule icon repaints when its accent color changes", async ({
  page,
  server,
}) => {
  await page.goto(`${server.serverUrl}/rules`);
  for (const { id } of MODERATION_RULES) {
    const row = page.locator(`[data-rule-id="${id}"]`);
    const icon = row.locator(".moderation-rule-icon");
    const before = await icon.screenshot({ animations: "disabled" });
    await row.evaluate((element) => {
      element.style.setProperty("--wbo-icon-accent", "magenta");
    });
    const after = await icon.screenshot({ animations: "disabled" });
    expect(after.equals(before), `Rule icon ${id} should change color`).toBe(
      false,
    );
  }
});

test("the rules explain reputation ranks and limits on a narrow screen", async ({
  page,
  server,
}, testInfo) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await page.goto(`${server.serverUrl}/rules?lang=en`);
  const reputation = page.locator(".rules-reputation");
  await expect(reputation.getByRole("listitem")).toHaveText([
    /🥀 Previously banned.*2 new active days/s,
    /🌱 New user.*2 days/s,
    /🌿 Regular.*10 days.*30 minutes/s,
    /🌷 Old timer.*100 days.*24 hours.*lets new visitors draw/s,
    /🌸 Moderator.*7 days.*lets new visitors draw/s,
  ]);
  await reputation.screenshot({
    path: testInfo.outputPath("reputation-rules.png"),
  });
});
