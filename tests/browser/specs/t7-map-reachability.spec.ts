import { test, expect } from "@playwright/test";
import { geoMercator } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { zoomAt, transform } from "./map-gestures";
const catalog = JSON.parse(
  readFileSync(
    new URL("../../../scripts/map_data/world-v1.json", import.meta.url),
    "utf8",
  ),
);
const witnesses = JSON.parse(
  readFileSync(new URL("../data/map-witnesses.json", import.meta.url), "utf8"),
);
test.use({ trace: "off" });
const band = process.env.MAP_CLUE === "1" ? 144 : 0;
const harnessURL = `${process.env.MAP_HARNESS_URL ?? "http://127.0.0.1:18082/tests/browser/map-harness.html"}${band ? "?clue=1" : ""}`;

test("all 195 countries have a spatial Canvas path at 320 CSS px", async ({
  browser,
}, info) => {
  test.setTimeout(600000);
  expect(witnesses.countries.map((w: any) => w.countryId).sort()).toEqual(
    catalog.countries.map((c: any) => c.countryId).sort(),
  );
  expect(new Set(witnesses.countries.map((w: any) => w.countryId)).size).toBe(
    195,
  );
  expect(
    createHash("sha256")
      .update(
        readFileSync(
          new URL("../data/ne_50m_populated_places.zip", import.meta.url),
        ),
      )
      .digest("hex"),
  ).toBe(witnesses.sha256);
  const context = await browser.newContext({
    viewport: { width: 320, height: 1000 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const results: object[] = [];
  try {
    await page.goto(harnessURL);
    await expect(page.getByText("Loading map…")).toHaveCount(0);
    page.setDefaultTimeout(5000);
    for (const w of witnesses.countries.filter(
      (w: any) =>
        !process.env.MAP_COUNTRIES ||
        process.env.MAP_COUNTRIES.split(",").includes(w.countryId),
    )) {
      await test.step(`${w.countryId}: ${w.place}`, async () => {
        const canvas = page.locator("canvas");
        await page
          .getByRole("button", { name: "Reset map", exact: true })
          .click();
        const clear = page.getByRole("button", { name: "Clear", exact: true });
        if (await clear.isEnabled()) await clear.click();
        await page
          .getByRole("combobox", { name: "Map view" })
          .selectOption(w.view);
        const preset = catalog.views[w.view as keyof typeof catalog.views];
        const width = 316,
          height = 360,
          zoom = w.zoom ?? 4;
        const [x0, y0, x1, y1] = preset.extent;
        const p = geoMercator()
          .rotate(preset.rotate)
          .fitExtent(
            [
              [18, 18],
              [width - 18, height - 18],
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
        const base = p(w.point)!;
        const magnification = zoom;
        await zoomAt(page, base, magnification, band);
        const t = await transform(page);
        const point = [
          base[0] * t.k + t.x,
          (base[1] + band) * t.k + t.y - band,
        ];
        await canvas.click({ position: { x: point[0], y: band + point[1] } });
        const selected = await page
          .getByRole("status")
          .filter({ hasText: /Country selected/ })
          .count();
        const actual = await page.getByLabel("Test callback").textContent();
        results.push({
          countryId: w.countryId,
          place: w.place,
          actual,
          selected: !!selected,
        });
        await writeFile(
          info.outputPath("country-witness-results.json"),
          JSON.stringify(results, null, 2),
        );
        if (
          actual !== w.countryId ||
          w.referencePoint ||
          ["SGP", "SMR", "LIE"].includes(w.countryId)
        )
          await page.screenshot({
            path: info.outputPath(`polygon-${w.countryId}.png`),
            fullPage: true,
          });
      });
    }
    await writeFile(
      info.outputPath("country-witness-results.json"),
      JSON.stringify(results, null, 2),
    );
    expect(results.filter((r: any) => r.actual !== r.countryId)).toEqual([]);
  } finally {
    await context.close();
  }
});

// DPR and keyboard paths use the same actual Canvas hit testing as pointer selection.
test("keyboard fine movement selects the independent Japan witness and ocean preserves it", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 320, height: 1000 },
    deviceScaleFactor: 3,
  });
  const page = await context.newPage();
  try {
    await page.goto(harnessURL);
    await page.getByRole("combobox", { name: "Map view" }).selectOption("Asia");
    await expect(page.getByText("Loading map…")).toHaveCount(0);
    const preset = catalog.views.Asia;
    const p = geoMercator()
      .rotate(preset.rotate)
      .fitExtent(
        [
          [18, 18],
          [298, 342],
        ],
        {
          type: "MultiPoint",
          coordinates: [
            [35, -12],
            [180, -12],
            [35, 82],
            [180, 82],
          ],
        },
      );
    // Projection uses the frozen preset extent, not an injected selected country.
    const [x0, y0, x1, y1] = preset.extent;
    p.fitExtent(
      [
        [18, 18],
        [298, 342],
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
    const w = witnesses.countries.find((w: any) => w.countryId === "JPN");
    const projected = p(w.point)!;
    await zoomAt(page, projected, 4, band);
    const t = await transform(page);
    const point = [
      projected[0] * t.k + t.x,
      (projected[1] + band) * t.k + t.y - band,
    ];
    const canvas = page.locator("canvas");
    await canvas.focus();
    for (const [axis, origin] of [
      [0, 158],
      [1, 180],
    ] as const) {
      let delta = Math.round(point[axis]) - origin;
      const key =
        axis === 0
          ? delta < 0
            ? "ArrowLeft"
            : "ArrowRight"
          : delta < 0
            ? "ArrowUp"
            : "ArrowDown";
      for (let i = 0; i < Math.floor(Math.abs(delta) / 10); i++)
        await canvas.press(key);
      for (let i = 0; i < Math.abs(delta) % 10; i++)
        await canvas.press(`Shift+${key}`);
    }
    await canvas.press("Enter");
    await expect(page.getByLabel("Test callback")).toHaveText("JPN");
    await page.getByRole("button", { name: "Reset map", exact: true }).click();
    await canvas.click({ position: { x: 20, y: band + 20 } });
    await expect(page.getByLabel("Test callback")).toHaveText("JPN");
    await expect(page.getByText("Japan", { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
