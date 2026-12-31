import { writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { geoNaturalEarth1 } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
import { test, expect, login, userPassword } from "./fixtures";

const shapes = fileURLToPath(
  new URL("../../fixtures/images/shapes.png", import.meta.url),
);
const alt = "A red square beside a blue circle, above the answering map.";
const prompt = "Select Brazil below the geometric image clue.";

test("host-authored canvas clue survives reload, scores a live answer, and renders in the same session's offline report", async ({
  page,
  browser,
  world,
}, info) => {
  const game = await world.makeGame("Canvas authoring");
  const host = await world.makeUser("canvas_author", world.course.id);

  await test.step("course host uploads and saves a canvas clue through the editor", async () => {
    await login(page, "host", host.username, userPassword);
    await page.goto(`/host/games/${game.id}/questions`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page
      .getByLabel("Question type", { exact: true })
      .selectOption("map_selection");
    await page.getByLabel("Prompt", { exact: true }).fill(prompt);
    await page
      .getByLabel("Correct country", { exact: true })
      .selectOption("BRA");
    await page.getByLabel("Time limit (seconds)", { exact: true }).fill("300");
    await page.getByLabel("Points value", { exact: true }).fill("1");
    await page
      .getByRole("button", {
        name: "Choose or upload canvas clue image",
        exact: true,
      })
      .click();
    const modal = page.getByRole("dialog");
    const uploading = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/host/games/${game.id}/images?`) &&
        response.request().method() === "POST",
    );
    await modal
      .getByLabel("Upload image", { exact: true })
      .setInputFiles(shapes);
    expect((await uploading).status()).toBe(201);
    await expect(modal).toHaveCount(0);
    const libraryResponse = await world.admin.get(
      `/api/host/games/${game.id}/images?offset=0&limit=100`,
    );
    expect(libraryResponse.ok()).toBeTruthy();
    const library = await libraryResponse.json();
    expect(library.items).toHaveLength(1);
    const [uploaded] = library.items;
    const altField = page.getByRole("textbox", {
      name: "Alternative text — Canvas clue image",
      exact: true,
    });
    await altField.fill(alt);
    const authorImage = page
      .getByRole("region", { name: "Canvas clue image", exact: true })
      .getByRole("img");
    await expect
      .poll(() =>
        authorImage.evaluate(
          (img: HTMLImageElement) => img.complete && img.naturalWidth,
        ),
      )
      .toBe(320);
    await page
      .getByRole("button", { name: "Save Question", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Edit", exact: true }),
    ).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByLabel("Question type", { exact: true })).toHaveValue(
      "map_selection",
    );
    await expect(altField).toHaveValue(alt);
    await expect(
      page.getByLabel("Correct country", { exact: true }),
    ).toHaveValue("BRA");
    await expect
      .poll(() =>
        authorImage.evaluate(
          (img: HTMLImageElement) => img.complete && img.naturalWidth,
        ),
      )
      .toBe(320);
    const questionsResponse = await world.admin.get(
      `/api/host/games/${game.id}/questions`,
    );
    expect(questionsResponse.ok()).toBeTruthy();
    const [saved] = await questionsResponse.json();
    expect(saved.type).toBe("map_selection");
    expect(saved.media.canvas).toMatchObject({
      imageId: uploaded.id,
      alt,
      width: 320,
      height: 180,
      byteSize: uploaded.byteSize,
    });
    expect(saved.media.prompt).toBeUndefined();
    expect(saved.answer_data.correctCountryId).toBe("BRA");
    expect(saved.grading_type).toBe("ACCURACY");
    expect(saved.points_value).toBe(1);
    expect(saved.content_revision).toBe(2);
    await page.screenshot({
      path: info.outputPath("host-canvas-authoring.png"),
      fullPage: true,
    });
  });

  const room =
    await test.step("the same host creates a room through the UI", async () => {
      await page.goto("/host/home");
      await page
        .getByLabel("Course", { exact: true })
        .selectOption(String(world.course.id));
      await page
        .getByLabel("Quiz", { exact: true })
        .selectOption(String(game.id));
      await page.getByRole("checkbox", { name: /Allow guest/i }).check();
      const creatingRoom = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/game/rooms") &&
          response.request().method() === "POST",
      );
      await page
        .getByRole("button", { name: "Create Room", exact: true })
        .click();
      expect((await creatingRoom).status()).toBe(201);
      await expect(page).toHaveURL(/\/host\/game\/[^/]+\/lobby$/);
      const roomCode = new URL(page.url()).pathname.split("/")[3];
      const sessionsResponse = await world.admin.get("/api/host/sessions");
      expect(sessionsResponse.ok()).toBeTruthy();
      const sessions = (await sessionsResponse.json()).filter(
        (session: { game_id: number }) => session.game_id === game.id,
      );
      expect(sessions).toHaveLength(1);
      expect(sessions[0].room_code).toBe(roomCode);
      return sessions[0];
    });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const player = await context.newPage();
  const playerErrors: string[] = [];
  player.on("pageerror", (error) => playerErrors.push(error.message));
  try {
    await test.step("player sees painted clue pixels and earns points from the real geography", async () => {
      await player.goto(
        new URL(`/player/join?code=${room.room_code}`, page.url()).href,
      );
      await player.getByPlaceholder("Your name").fill("Canvas player");
      await player
        .getByPlaceholder("you@example.com")
        .fill(`${world.tag}@example.com`);
      await player
        .getByRole("button", { name: "Join Game", exact: true })
        .click();
      await expect(player).toHaveURL(/\/lobby$/);
      await page.getByRole("button", { name: /Start Game/i }).click();
      await expect(
        page.getByRole("button", { name: "Show Results", exact: true }),
      ).toBeVisible();
      const canvas = player.locator("canvas");
      await expect(canvas).toHaveAccessibleDescription(`Map clue: ${alt}`);
      await expect(player.locator("img")).toHaveCount(0);
      await expect
        .poll(() =>
          canvas.evaluate((element: HTMLCanvasElement) => {
            const pixels = element
              .getContext("2d")!
              .getImageData(
                0,
                0,
                element.width,
                Math.round(144 * devicePixelRatio),
              ).data;
            let red = 0;
            let blue = 0;
            for (let offset = 0; offset < pixels.length; offset += 4) {
              const [r, g, b, a] = pixels.subarray(offset, offset + 4);
              if (a > 240 && r > 150 && r > g * 1.5 && r > b * 1.5) red++;
              if (a > 240 && b > 150 && b > r * 1.5 && b > g * 1.15) blue++;
            }
            return { redDrawn: red > 100, blueDrawn: blue > 100 };
          }),
        )
        .toEqual({ redDrawn: true, blueDrawn: true });
      const size = await canvas.evaluate((element: HTMLCanvasElement) => ({
        width: element.width / devicePixelRatio,
        height: element.height / devicePixelRatio,
      }));
      expect(size.height).toBe(504);
      const submit = player.getByRole("button", {
        name: "Submit country",
        exact: true,
      });
      await canvas.click({ position: { x: 100, y: 70 } });
      await expect(submit).toBeDisabled();
      // Project an interior Brazil coordinate into the actual 360px map below the clue.
      const projected = geoNaturalEarth1().fitExtent(
        [
          [12, 12],
          [size.width - 12, 348],
        ],
        { type: "Sphere" },
      )([-51.9, -14.2])!;
      const box = (await canvas.boundingBox())!;
      await canvas.click({
        position: {
          x: (projected[0] * (box.width - 4)) / size.width,
          y: 144 + projected[1],
        },
      });
      await expect(submit).toBeEnabled();
      await player.screenshot({
        path: info.outputPath("player-canvas-authored-clue.png"),
        fullPage: true,
      });
      await submit.click();
      await expect(
        player.getByText("Answer recorded — waiting for results.", {
          exact: true,
        }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Show Results", exact: true })
        .click();
      await expect(player).toHaveURL(/\/results$/);
      await expect(
        player.getByText("Your country: Brazil", { exact: true }),
      ).toBeVisible();
      await expect(
        player.getByRole("heading", { name: "Correct", exact: true }),
      ).toBeVisible();
      await expect(player.getByText("+1 pts", { exact: true })).toBeVisible();
      await expect(
        player.getByText("Total: 1 pts · Rank #1 of 1", { exact: true }),
      ).toBeVisible();
      await expect(
        player.getByRole("img", { name: alt, exact: true }),
      ).toBeVisible();
      await player.screenshot({
        path: info.outputPath("player-canvas-authored-results.png"),
        fullPage: true,
      });
    });

    await test.step("same-session report renders the clue offline with JavaScript disabled", async () => {
      const reportResponse = await world.admin.get(
        `/api/host/sessions/${room.session_id}/report`,
      );
      expect(reportResponse.ok()).toBeTruthy();
      const report = await reportResponse.text();
      expect(report.match(/data:image\/webp;base64,/g)).toHaveLength(1);
      expect(report).not.toContain("<script");
      expect(report).not.toContain("/api/");
      const reportPath = info.outputPath("authored-canvas-offline-report.html");
      await writeFile(reportPath, report);
      const offline = await browser.newContext({
        offline: true,
        javaScriptEnabled: false,
        viewport: { width: 390, height: 844 },
      });
      try {
        const reportPage = await offline.newPage();
        const network: string[] = [];
        reportPage.on("request", (request) => {
          if (/^https?:/.test(request.url())) network.push(request.url());
        });
        await reportPage.goto(pathToFileURL(reportPath).href);
        const image = reportPage.getByRole("img", { name: alt, exact: true });
        await expect(image).toBeVisible();
        await expect(reportPage.getByRole("img")).toHaveCount(1);
        expect(
          await image
            .locator("use")
            .evaluate((use: SVGGraphicsElement) => use.getBBox().width),
        ).toBeGreaterThan(0);
        await expect(
          reportPage.getByText("Correct country: Brazil", { exact: true }),
        ).toBeVisible();
        expect(
          await reportPage.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await reportPage.screenshot({
          path: info.outputPath("authored-canvas-offline-report.png"),
          fullPage: true,
        });
        expect(network).toEqual([]);
      } finally {
        await offline.close();
      }
    });
    expect(playerErrors).toEqual([]);
  } finally {
    await context.close();
  }
});
