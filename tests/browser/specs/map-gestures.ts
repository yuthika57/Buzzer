import { expect, type Page } from "@playwright/test";

export async function transform(page: Page) {
  return page.locator("canvas").evaluate((c) => {
    const { k, x, y } = (c as any).__zoom;
    return { k, x, y };
  });
}
export async function zoomAt(
  page: Page,
  point: number[],
  factor: number,
  band = 0,
) {
  const canvas = page.locator("canvas");
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const before = await transform(page);
  const target = Math.min(4096, Math.max(1, before.k * factor));
  const local = [
    (point[0] - before.x) / before.k,
    (point[1] + band - before.y) / before.k,
  ];
  // Small successive gestures let a person keep aiming at a tiny polygon even
  // though native cursor coordinates are rounded to physical pixels.
  while (Math.abs((await transform(page)).k - target) > 0.00001) {
    const current = await transform(page);
    const step = Math.min(4, Math.max(0.25, target / current.k));
    await page.mouse.move(
      box.x + 2 + local[0] * current.k + current.x,
      box.y + 2 + local[1] * current.k + current.y,
    );
    // Chromium CDP on macOS scales injected wheel deltas by emulated DPR.
    const dpr = await page.evaluate(() => devicePixelRatio);
    await page.mouse.wheel(0, (-Math.log2(step) / 0.002) * dpr);
    await expect
      .poll(async () => (await transform(page)).k)
      .toBeCloseTo(current.k * step, 4);
    await page.waitForTimeout(180); // D3's wheel gesture ends after 150 ms.
  }
}
