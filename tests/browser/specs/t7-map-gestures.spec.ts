import { test, expect } from "@playwright/test";
import { geoMercator } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
import { readFileSync } from "node:fs";
import { transform, zoomAt } from "./map-gestures";
const harness =
  process.env.MAP_HARNESS_URL ??
  "http://127.0.0.1:18082/tests/browser/map-harness.html";
const catalog = JSON.parse(
  readFileSync(
    new URL("../../../scripts/map_data/world-v1.json", import.meta.url),
    "utf8",
  ),
);

for (const band of [0, 144]) {
  test(`cursor wheel, pixel trackpad/pinch events, drag, bounds and hit alignment with ${band}px clue`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 1100 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        (window as any).mapArcs = 0;
        const arc = CanvasRenderingContext2D.prototype.arc;
        CanvasRenderingContext2D.prototype.arc = function (
          ...args: Parameters<typeof arc>
        ) {
          (window as any).mapArcs++;
          return arc.apply(this, args);
        };
      });
      await page.goto(`${harness}${band ? "?clue=1" : ""}`);
      await expect(page.getByLabel("Geometry draw status")).toHaveText(
        "painted",
      );
      if (band)
        await expect(page.getByLabel("Clue draw status")).toHaveText("painted");
      const canvas = page.locator("canvas");
      await expect(
        page.getByRole("button", {
          name: /Zoom in|Zoom out|Pan left|Pan right|Pan up|Pan down|Scroll page|Move mode|Choose region/,
        }),
      ).toHaveCount(0);
      expect(await page.evaluate(() => (window as any).mapArcs)).toBe(0);
      await zoomAt(page, [225, 190], 4, band);
      let t = await transform(page);
      expect(t.x).toBeCloseTo(225 * (1 - t.k));
      expect(t.y).toBeCloseTo((190 + band) * (1 - t.k));
      const box = (await canvas.boundingBox())!;
      await page.mouse.move(box.x + 227, box.y + 2 + band + 190);
      // Fractional pixel wheel deltas exercise the Mac trackpad scroll path.
      const oldK = t.k;
      for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -1.5);
      await expect
        .poll(async () => (await transform(page)).k)
        .toBeGreaterThan(oldK);
      t = await transform(page);
      expect(t.k).toBeLessThan(oldK * 1.05);
      await page.waitForTimeout(180);
      const beforePinch = t.k;
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -20); // Chromium's ctrl+wheel trackpad pinch convention.
      await page.keyboard.up("Control");
      await expect
        .poll(async () => (await transform(page)).k)
        .toBeCloseTo(beforePinch * 2 ** 0.2, 4);
      await page.waitForTimeout(180);
      t = await transform(page);
      await page.mouse.move(box.x + 150, box.y + band + 180);
      await page.mouse.down();
      await page.mouse.move(box.x + 215, box.y + band + 215, { steps: 5 });
      await page.mouse.up();
      await expect
        .poll(async () => (await transform(page)).x)
        .toBeCloseTo(t.x + 65);
      await expect(page.getByLabel("Test callback")).toHaveText("");
      // Zoom and pan preserve the independent Honshu target under the painted map.
      await page
        .getByRole("combobox", { name: "Map view" })
        .selectOption("Asia");
      const preset = catalog.views.Asia,
        width = 386;
      const [x0, y0, x1, y1] = preset.extent;
      const p = geoMercator()
        .rotate(preset.rotate)
        .fitExtent(
          [
            [18, 18],
            [width - 18, 342],
          ],
          {
            type: "MultiPoint",
            coordinates: [
              [x0, y0],
              [x1, y0],
              [x0, y1],
              [x1, y1],
            ].map(([x, y]) => [x - preset.rotate[0], y]),
          },
        );
      const base = p([138, 36])!;
      await zoomAt(page, base, 8, band);
      await canvas.focus();
      await canvas.press("Alt+ArrowRight");
      t = await transform(page);
      await canvas.click({
        position: { x: base[0] * t.k + t.x, y: (base[1] + band) * t.k + t.y },
      });
      await expect(page.getByLabel("Test callback")).toHaveText("JPN");
      await expect(page.getByText("Japan", { exact: true })).toHaveCount(0);
      await page.screenshot({
        path: info.outputPath(`map-zoom-clue-${band}.png`),
        fullPage: true,
      });
      await zoomAt(page, [193, 180], 1e6, band);
      expect((await transform(page)).k).toBe(4096);
      await zoomAt(page, [193, 180], 1e-9, band);
      expect(await transform(page)).toEqual({ k: 1, x: 0, y: 0 });
      // At the lower limit a map wheel stays on-map; outside it the page scrolls.
      await page.evaluate(() => {
        document.body.style.minHeight = "2300px";
        window.scrollTo(0, 0);
      });
      const current = (await canvas.boundingBox())!;
      await page.mouse.move(current.x + 100, current.y + band + 100);
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(180);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      await page.mouse.move(20, 1000);
      await page.mouse.wheel(0, 250);
      await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });
}

test("touch pinch and one-finger drag navigate without selection; tap and keyboard still select", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 1000 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 3,
  });
  const page = await context.newPage();
  try {
    await page.goto(harness);
    await expect(page.getByLabel("Geometry draw status")).toHaveText("painted");
    const canvas = page.locator("canvas");
    const box = (await canvas.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const y = box.y + 182;
    const touch = async (type: string, points: number[][]) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map(([x, y], id) => ({ x, y, id })),
      } as any);
    await touch("touchStart", [
      [box.x + 150, y],
      [box.x + 230, y],
    ]);
    for (let d = 0; d <= 50; d += 10)
      await touch("touchMove", [
        [box.x + 150 - d, y],
        [box.x + 230 + d, y],
      ]);
    await touch("touchEnd", []);
    await expect.poll(async () => (await transform(page)).k).toBeGreaterThan(2);
    const before = await transform(page);
    await touch("touchStart", [[box.x + 150, y]]);
    await touch("touchMove", [[box.x + 190, y + 30]]);
    await touch("touchEnd", []);
    await expect
      .poll(async () => (await transform(page)).x)
      .toBeCloseTo(before.x + 40);
    await expect(page.getByLabel("Test callback")).toHaveText("");
    await touch("touchStart", [[box.x + 100, y]]);
    await touch("touchCancel", []);
    await expect(page.getByLabel("Test callback")).toHaveText("");
    await canvas.focus();
    await canvas.press("Home");
    expect(await transform(page)).toEqual({ k: 1, x: 0, y: 0 });
    await canvas.press("+");
    expect((await transform(page)).k).toBe(2);
    for (let i = 0; i < 30; i++) await canvas.press("Alt+ArrowRight");
    expect((await transform(page)).x).toBe(-386);
    for (let i = 0; i < 30; i++) await canvas.press("Alt+ArrowLeft");
    expect((await transform(page)).x).toBe(0);
    await canvas.press("-");
    expect((await transform(page)).k).toBe(1);
    await canvas.press("Tab");
    await expect(canvas).not.toBeFocused();
    // Independent point in Brazil, selected through actual touch pointer events.
    await page
      .getByRole("combobox", { name: "Map view" })
      .selectOption("South America");
    const preset = catalog.views["South America"];
    const [x0, y0, x1, y1] = preset.extent;
    const p = geoMercator()
      .rotate(preset.rotate)
      .fitExtent(
        [
          [18, 18],
          [368, 342],
        ],
        {
          type: "MultiPoint",
          coordinates: [
            [x0, y0],
            [x1, y0],
            [x0, y1],
            [x1, y1],
          ].map(([x, y]) => [x - preset.rotate[0], y]),
        },
      );
    const point = p([-47.9, -15.8])!;
    const frame = (await canvas.boundingBox())!;
    await page.touchscreen.tap(frame.x + 2 + point[0], frame.y + 2 + point[1]);
    await expect(page.getByLabel("Test callback")).toHaveText("BRA");
    await page.evaluate(() => {
      document.body.style.minHeight = "2300px";
      window.scrollTo(0, 0);
    });
    await touch("touchStart", [[200, 900]]);
    for (let y = 880; y >= 740; y -= 20) await touch("touchMove", [[200, y]]);
    await touch("touchEnd", []);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  } finally {
    await context.close();
  }
});
