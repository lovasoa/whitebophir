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
  await expect(reputation.getByText(/^Each day/)).toContainText(
    "even if you visit more than once that day",
  );
  await expect(reputation.getByRole("listitem")).toHaveText([
    /🌱 New user.*2 days.*15 minutes/s,
    /🌿 Regular.*10 days.*30 minutes/s,
    /🌷 Old timer.*100 days.*24 hours.*New visitors can draw/s,
    /🌸 Moderator.*7 days.*New visitors can draw/s,
    /🥀 Previously banned.*After your ban ends.*2 different days/s,
  ]);
  await reputation.screenshot({
    animations: "disabled",
    path: testInfo.outputPath("reputation-rules.png"),
  });
});
