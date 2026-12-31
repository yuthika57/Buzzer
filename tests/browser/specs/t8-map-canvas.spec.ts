import { test, expect, type Page } from "@playwright/test";
import { zoomAt } from "./map-gestures";

const harness =
  process.env.MAP_HARNESS_URL ??
  "http://127.0.0.1:18082/tests/browser/map-harness.html";

// Compare every backing pixel while allowing only sparse, small edge differences.
async function capture(page: Page, band: number) {
  await page.locator("canvas").evaluate((c: HTMLCanvasElement, band) => {
    (window as any).__geometryPixels = c
      .getContext("2d")!
      .getImageData(
        0,
        band * devicePixelRatio,
        c.width,
        360 * devicePixelRatio,
      ).data;
  }, band);
}
async function unchanged(page: Page, band: number) {
  const diff = await page
    .locator("canvas")
    .evaluate((c: HTMLCanvasElement, band) => {
      const before = (window as any).__geometryPixels as Uint8ClampedArray;
      const after = c
        .getContext("2d")!
        .getImageData(
          0,
          band * devicePixelRatio,
          c.width,
          360 * devicePixelRatio,
        ).data;
      let changed = 0,
        max = 0;
      after.forEach((v, i) => {
        if (v !== before[i]) {
          changed++;
          max = Math.max(max, Math.abs(v - before[i]));
        }
      });
      return {
        fraction: changed / after.length,
        max,
        sameSize: before.length === after.length,
      };
    }, band);
  expect(diff.sameSize).toBe(true);
  expect(diff.fraction).toBeLessThan(0.002);
  expect(diff.max).toBeLessThanOrEqual(64);
}

for (const dpr of [1, 2]) {
  test(`clue band preserves geometry, pointer targets, theme pixels and resize at DPR ${dpr}`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 1100 },
      deviceScaleFactor: dpr,
    });
    const page = await context.newPage();
    try {
      // getImageData can make Chromium switch an accelerated Canvas to CPU
      // rasterization, changing border antialiasing between otherwise identical
      // draws. Request a readback-friendly context from its first creation for
      // this pixel-comparison test; production and other browser tests keep the
      // default context. This still uses native Canvas drawing and readback.
      await page.addInitScript(() => {
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = new Proxy(getContext, {
          apply(target, canvas, [type, options]) {
            return Reflect.apply(target, canvas, [
              type,
              type === "2d"
                ? { ...options, willReadFrequently: true }
                : options,
            ]);
          },
        });
      });
      await page.goto(harness);
      await expect(page.getByLabel("Geometry draw status")).toHaveText(
        "painted",
      );
      const canvas = page.locator("canvas");
      expect(
        await canvas.evaluate(
          (c) => c.getContext("2d")!.getContextAttributes().willReadFrequently,
        ),
      ).toBe(true);
      await capture(page, 0);
      await page.getByRole("button", { name: "Toggle test clue" }).click();
      await expect(page.getByLabel("Clue draw status")).toHaveText("painted");
      await unchanged(page, 144);
      expect(await canvas.evaluate((c) => c.height)).toBe(504 * dpr);
      expect(await canvas.evaluate((c) => getComputedStyle(c).height)).toBe(
        "504px",
      );
      await expect(canvas).toHaveAccessibleDescription(
        "Map clue: A red square beside a blue circle",
      );
      expect(await page.locator("img").count()).toBe(0);
      // The center of the red square must actually be painted by drawImage.
      const red = () =>
        canvas.evaluate((c: HTMLCanvasElement) => {
          const x = c.width / devicePixelRatio / 2 - 53;
          return [
            ...c
              .getContext("2d")!
              .getImageData(x * devicePixelRatio, 72 * devicePixelRatio, 1, 1)
              .data,
          ];
        });
      const imagePixel = await red();
      expect(imagePixel[0]).toBeGreaterThan(150);
      expect(imagePixel[0]).toBeGreaterThan(imagePixel[2] * 2);
      const backing = () =>
        canvas.evaluate((c: HTMLCanvasElement) => [
          ...c
            .getContext("2d")!
            .getImageData(4 * devicePixelRatio, 70 * devicePixelRatio, 1, 1)
            .data,
        ]);
      // CSS and Canvas follow live OS changes until an explicit choice is applied.
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect.poll(backing).toEqual(scheme === "dark" ? [52, 44, 69, 255] : [238, 234, 248, 255]);
        await expect.poll(red).toEqual(imagePixel);
        await page.screenshot({
          path: info.outputPath(`canvas-os-${scheme}-dpr${dpr}.png`),
          fullPage: true,
        });
      }
      // Explicit app themes override the OS and trigger a redraw of the same pixels.
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
      });
      await expect.poll(backing).toEqual([238, 234, 248, 255]);
      expect(await red()).toEqual(imagePixel);
      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(backing).toEqual([238, 234, 248, 255]);
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      await expect.poll(backing).toEqual([52, 44, 69, 255]);
      await capture(page, 144);
      await canvas.click({ position: { x: 100, y: 60 } });
      await expect(page.getByLabel("Test callback")).toHaveText("");
      await unchanged(page, 144);
      await zoomAt(page, [190, 180], 2, 144);
      await capture(page, 144);
      const box = (await canvas.boundingBox())!;
      await page.mouse.move(box.x + 100, box.y + 50);
      await page.mouse.down();
      await page.mouse.move(box.x + 180, box.y + 210, { steps: 4 });
      await page.mouse.up();
      await unchanged(page, 144);
      await page.setViewportSize({ width: 320, height: 1000 });
      await expect.poll(() => canvas.evaluate((c) => c.width)).toBe(316 * dpr);
      expect(await canvas.evaluate((c) => c.height)).toBe(504 * dpr);
      await capture(page, 144);
      await page.getByRole("button", { name: "Toggle test clue" }).click();
      await expect(page.getByLabel("Clue draw status")).toHaveText("absent");
      await unchanged(page, 0);
    } finally {
      await context.close();
    }
  });
}

test("a failed draw does not acknowledge readiness; retry keeps the reserved viewport", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    let first = true;
    CanvasRenderingContext2D.prototype.drawImage = function (
      ...args: Parameters<typeof draw>
    ) {
      if (first) {
        first = false;
        throw new Error("Test draw failure");
      }
      return draw.apply(this, args);
    };
  });
  await page.goto(`${harness}?clue=1`);
  await expect(page.getByLabel("Clue draw status")).toHaveText("failed");
  const canvas = page.locator("canvas");
  const before = await canvas.boundingBox();
  await page.getByRole("button", { name: "Retry test clue" }).click();
  await expect(page.getByLabel("Clue draw status")).toHaveText("painted");
  expect(await canvas.boundingBox()).toEqual(before);
});
