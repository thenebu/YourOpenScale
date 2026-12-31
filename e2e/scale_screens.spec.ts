import { expect, test, type Page } from "@playwright/test";

const values = (page: Page) =>
  page.locator("#edit-user-1 ol.screen-list li:not(.screen-fixed) input").evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));

test("scale screens: tick, reorder by arrow and by drag, save", async ({ page, colorScheme }) => {
  test.skip(colorScheme === "dark", "changes shared data: run once");
  await page.goto("/users");
  await page.locator('[data-open-dialog="edit-user-1"]').click();
  const dialog = page.locator("#edit-user-1");
  await dialog.locator(".screen-order > summary").click();
  await expect.poll(() => values(page)).toEqual(["1"]);

  await dialog.locator('.screen-more input[value="16"]').check();
  await dialog.locator('.screen-more input[value="6"]').check();
  await expect.poll(() => values(page)).toEqual(["1", "16", "6"]);

  await dialog.locator('ol.screen-list li:has(input[value="16"]) [data-move-screen="up"]').click();
  await expect.poll(() => values(page)).toEqual(["16", "1", "6"]);

  const handle = dialog.locator('ol.screen-list li:has(input[value="6"]) [data-drag-screen]');
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const to = (await dialog.locator('ol.screen-list li:has(input[value="16"])').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, to.y + 4, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => values(page)).toEqual(["6", "16", "1"]);

  await dialog.locator('ol.screen-list input[value="1"]').uncheck();
  await dialog.locator('select[name="body_type"]').selectOption("athlete");
  if (process.env.SHOTS) {
    await dialog.screenshot({ path: `${process.env.SHOTS}/desktop.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.locator(".screen-order").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOTS}/mobile.png` });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await dialog.locator('form[action="/users/1"] .dialog-actions button').first().click();

  await page.goto("/users");
  expect(await values(page)).toEqual(["6", "16"]);
  await expect(page.locator('#edit-user-1 select[name="body_type"]')).toHaveValue("athlete");
});
