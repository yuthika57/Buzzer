import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { geoNaturalEarth1 } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
import { test, expect, login, userPassword } from "./fixtures";

const shapes = fileURLToPath(
  new URL("../../fixtures/images/shapes.png", import.meta.url),
);

test("host uploads, reuses, reorders and round-trips image attachments through the author UI", async ({
  page,
  world,
}, info) => {
  const game = await world.makeGame("Image editor");
  const host = await world.makeUser("image_host", world.course.id);
  await login(page, "host", host.username, userPassword);
  await page.goto(`/host/games/${game.id}/questions`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page
    .getByRole("button", { name: "Choose or upload prompt image" })
    .click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Upload image", { exact: true }).setInputFiles(shapes);
  await expect(modal).toHaveCount(0);
  await page
    .getByLabel("Alternative text — Prompt image", { exact: true })
    .fill("A red square beside a blue circle");
  const prompt = page.getByRole("region", {
    name: "Prompt image",
    exact: true,
  });
  await expect
    .poll(() =>
      prompt
        .getByRole("img")
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBe(320);
  expect(await prompt.getByRole("img").getAttribute("src")).toMatch(/^blob:/);
  await page
    .getByRole("button", { name: "Choose or upload option 1 image" })
    .click();
  await modal.getByRole("button", { name: "Choose shapes.png" }).click();
  await page
    .getByLabel("Alternative text — Option 1 image")
    .fill("Red square and blue circle");
  await page
    .getByRole("checkbox", { name: "Show option text with image" })
    .uncheck();
  await page.getByRole("button", { name: "Move option 1 down" }).click();
  await expect(page.getByLabel("Option 2", { exact: true })).toHaveValue("Red");
  await page.getByRole("button", { name: "Save Question" }).click();
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toBeVisible();
  const [saved] = await (
    await world.admin.get(`/api/host/games/${game.id}/questions`)
  ).json();
  expect(saved.content_revision).toBe(2);
  expect(saved.config.options).toEqual(["Blue", "Red"]);
  expect(saved.answer_data.answer_points).toEqual([1, 0]);
  expect(saved.media.options["1"].showText).toBe(false);
  expect(saved.media.options["1"].imageId).toBe(saved.media.prompt.imageId);
  await page.getByRole("button", { name: "Images", exact: true }).click();
  await expect(
    modal.getByText("Question 1 · prompt", { exact: true }),
  ).toBeVisible();
  await expect(
    modal.getByText("Question 1 · Option 2", { exact: true }),
  ).toBeVisible();
  await expect(
    modal.getByRole("button", { name: "Delete shapes.png" }),
  ).toBeDisabled();
  await modal.getByRole("button", { name: "Preview shapes.png" }).click();
  await expect
    .poll(() =>
      modal
        .getByRole("img")
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBe(320);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: info.outputPath(`library-os-${colorScheme}.png`),
      fullPage: true,
    });
    expect(await modal.evaluate((el) => getComputedStyle(el).colorScheme)).toBe(
      colorScheme,
    );
    await expect(modal).toHaveCSS("background-color", colorScheme === "dark" ? "rgb(35, 29, 49)" : "rgb(255, 255, 255)");
    await expect(
      modal.getByRole("button", { name: "Close image library" }),
    ).toHaveCSS("border-color", colorScheme === "dark" ? "rgb(238, 232, 255)" : "rgb(44, 36, 64)");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: info.outputPath("library-narrow.png"),
    fullPage: true,
  });
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Images", exact: true }),
  ).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 1000 });

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export JSON" }).click();
  const downloaded = await downloading;
  const bundlePath = info.outputPath("images-v2.json");
  await downloaded.saveAs(bundlePath);
  const bundle = JSON.parse(await readFile(bundlePath, "utf8"));
  expect(bundle.version).toBe(2);
  expect(bundle.images).toHaveLength(1);
  await page.goto("/host/games");
  await page
    .getByLabel("Course to import into")
    .selectOption(String(world.course.id));
  const importing = page.waitForResponse(
    (r) =>
      r.url().includes("/host/games/import?") &&
      r.request().method() === "POST",
  );
  await page.getByLabel("Game bundle").setInputFiles(bundlePath);
  const response = await importing;
  expect(response.request().headers()["content-type"]).toBe("application/json");
  expect(response.status()).toBe(201);
  await expect(page).toHaveURL(/\/host\/games\/\d+\/questions$/);
  const importedId = Number(
    new URL(page.url()).pathname.match(/\/games\/(\d+)\/questions$/)![1],
  );
  expect(importedId).not.toBe(game.id);
  const [copy] = await (
    await world.admin.get(`/api/host/games/${importedId}/questions`)
  ).json();
  expect(copy.media.prompt.imageId).not.toBe(saved.media.prompt.imageId);
  expect(copy.media.options["1"].imageId).toBe(copy.media.prompt.imageId);
  expect(copy.media.options["1"].showText).toBe(false);
  expect(copy.config).toEqual(saved.config);
  expect(copy.answer_data).toEqual(saved.answer_data);
});

test("admin Host tools preserve conflicts, expose live/archive read-only images, and return dialog focus", async ({
  page,
  world,
}, info) => {
  const game = await world.makeGame("Concurrent images");
  const uploaded = await world.admin.post(
    `/api/host/games/${game.id}/images?display_name=shapes.png`,
    {
      data: await readFile(shapes),
      headers: { "Content-Type": "application/octet-stream" },
    },
  );
  expect(uploaded.status()).toBe(201);
  const image = await uploaded.json();
  const [original] = await (
    await world.admin.get(`/api/host/games/${game.id}/questions`)
  ).json();
  const questionPath = `/api/host/games/${game.id}/questions/${original.id}`;
  expect(
    (
      await world.admin.put(questionPath, {
        data: {
          expected_revision: 1,
          media: {
            prompt: { imageId: image.id, alt: "A square and a circle" },
          },
        },
      })
    ).status(),
  ).toBe(200);
  await login(page);
  await page.getByRole("link", { name: "Host tools", exact: true }).click();
  await page.goto(`/host/games/${game.id}/questions`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Prompt", { exact: true }).fill("My local draft");
  await page.getByLabel("Alternative text — Prompt image").fill("My local alt");
  // Another authorized author saves while this form still holds revision 2.
  expect(
    (
      await world.admin.put(questionPath, {
        data: { expected_revision: 2, prompt: "Other author version" },
      })
    ).status(),
  ).toBe(200);
  const conflicting = page.waitForResponse(
    (r) => r.url().endsWith(questionPath) && r.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save Question" }).click();
  expect((await conflicting).status()).toBe(409);
  await expect(page.getByLabel("Prompt", { exact: true })).toHaveValue(
    "My local draft",
  );
  await expect(page.getByLabel("Alternative text — Prompt image")).toHaveValue(
    "My local alt",
  );
  await expect(
    page.getByRole("button", { name: "Save Question" }),
  ).toBeDisabled();
  await page.screenshot({
    path: info.outputPath("conflict-draft.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Reload latest (discard draft)" })
    .click();
  await expect(page.getByLabel("Prompt", { exact: true })).toHaveValue(
    "Other author version",
  );
  await expect(page.getByLabel("Alternative text — Prompt image")).toHaveValue(
    "A square and a circle",
  );
  await page.getByRole("button", { name: "Save Question" }).click();
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toBeVisible();
  expect(
    (
      await (
        await world.admin.get(`/api/host/games/${game.id}/questions`)
      ).json()
    )[0].content_revision,
  ).toBe(4);

  const room = await (
    await world.admin.post("/api/game/rooms", {
      data: { game_id: game.id, course_id: world.course.id },
    })
  ).json();
  await page.reload();
  await expect(
    page.getByText(
      `This game is live in room ${room.room_code} and is read-only. Duplicate it to make changes.`,
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Images", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(
    modal.getByLabel("Upload image", { exact: true }),
  ).toBeDisabled();
  await expect(
    modal.getByRole("button", { name: "Delete shapes.png" }),
  ).toBeDisabled();
  await modal.getByRole("button", { name: "Preview shapes.png" }).click();
  await expect
    .poll(() =>
      modal
        .getByRole("img")
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBe(320);
  await page.keyboard.press("Tab");
  expect(
    await modal.evaluate((el) => el.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Images", exact: true }),
  ).toBeFocused();
  expect(
    (
      await world.admin.delete(
        `/api/game/sessions/${room.session_id}?expected_status=LOBBY`,
      )
    ).status(),
  ).toBe(204);
  expect(
    (await world.admin.post(`/api/host/games/${game.id}/archive`)).ok(),
  ).toBe(true);
  await page.reload();
  await expect(
    page.getByText(/This game is archived and is read-only/),
  ).toBeVisible();
  await page.getByText("View attached images (1)", { exact: true }).click();
  await expect
    .poll(() =>
      page
        .getByRole("img", { name: "A square and a circle", exact: true })
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBe(320);
  await page.screenshot({
    path: info.outputPath("archived-preview.png"),
    fullPage: true,
  });
});

test("cancelled question uploads remain unused and can be explicitly deleted", async ({
  page,
  world,
}) => {
  const game = await world.makeGame("Unused uploads");
  await login(page, "host");
  await page.goto(`/host/games/${game.id}/questions`);
  await page.getByRole("button", { name: "Add Question" }).click();
  await page
    .getByRole("button", { name: "Choose or upload prompt image" })
    .click();
  await page
    .getByRole("dialog")
    .getByLabel("Upload image", { exact: true })
    .setInputFiles(shapes);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    await (
      await world.admin.get(`/api/host/games/${game.id}/questions`)
    ).json(),
  ).toHaveLength(1);
  await page.getByRole("button", { name: "Images", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Unused only").check();
  await expect(modal.getByText("Unused", { exact: true })).toBeVisible();
  await modal.getByRole("button", { name: "Delete shapes.png" }).click();
  await modal.getByRole("button", { name: "Keep image" }).click();
  await expect(modal.getByText("shapes.png", { exact: true })).toBeVisible();
  await modal.getByRole("button", { name: "Delete shapes.png" }).click();
  await modal.getByRole("button", { name: "Delete image permanently" }).click();
  await expect(
    modal.getByText("No unused images.", { exact: true }),
  ).toBeVisible();
  expect(
    (await (await world.admin.get(`/api/host/games/${game.id}/images`)).json())
      .total,
  ).toBe(0);
});

test("live image preparation pins decoded bytes across Start, retries identities, and reviews only presented images", async ({
  page,
  browser,
  world,
}, info) => {
  const game = await world.makeGame("Live images");
  const uploaded = await world.admin.post(
    `/api/host/games/${game.id}/images?display_name=shapes.png`,
    {
      data: await readFile(shapes),
      headers: { "Content-Type": "application/octet-stream" },
    },
  );
  expect(uploaded.status()).toBe(201);
  const image = await uploaded.json();
  const [q] = await (
    await world.admin.get(`/api/host/games/${game.id}/questions`)
  ).json();
  expect(
    (
      await world.admin.put(`/api/host/games/${game.id}/questions/${q.id}`, {
        data: {
          expected_revision: 1,
          media: {
            prompt: {
              imageId: image.id,
              alt: "A red square beside a blue circle",
            },
            options: {
              "1": {
                imageId: image.id,
                alt: "Blue image choice",
                showText: false,
              },
            },
          },
        },
      })
    ).status(),
  ).toBe(200);
  const room = await (
    await world.admin.post("/api/game/rooms", {
      data: {
        game_id: game.id,
        course_id: world.course.id,
        allow_guests: true,
      },
    })
  ).json();
  let hostFetches = 0,
    playerFetches = 0;
  page.on("request", (r) => {
    if (r.url().includes("/images/") && r.url().endsWith("/content"))
      hostFetches++;
  });
  await login(page, "host");
  await page.goto(`/host/game/${room.room_code}/lobby`);
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const player = await mobile.newPage();
  let dropPreparation = false;
  let droppedPreparation = 0;
  await player.routeWebSocket("**/socket.io/**", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const packet = String(message).match(/^42\d*(\[.*)$/);
      if (
        dropPreparation &&
        packet &&
        JSON.parse(packet[1])[0] === "media_preparing"
      ) {
        droppedPreparation++;
        return;
      }
      ws.send(message);
    });
  });
  const errors: string[] = [];
  player.on("pageerror", (e) => errors.push(e.message));
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await player.route("**/images/*/content", async (route) => {
    playerFetches++;
    await held;
    await route.continue();
  });
  try {
    await player.goto(
      new URL(`/player/join?code=${room.room_code}`, page.url()).href,
    );
    await player.getByPlaceholder("Your name").fill("Image player");
    await player
      .getByPlaceholder("you@example.com")
      .fill(`${world.tag}@example.com`);
    await player
      .getByRole("button", { name: "Join Game", exact: true })
      .click();
    await expect(player).toHaveURL(/\/lobby$/);
    await page.getByRole("button", { name: /Start Game/i }).click();
    await expect(
      page.getByRole("heading", { name: "Preparing question" }),
    ).toHaveCount(0);
    await expect(
      page.getByText(/Starts automatically when everyone is ready/),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Pick Blue", exact: true }),
    ).toBeVisible();
    await expect(player.getByText("Pick Blue", { exact: true })).toHaveCount(0);
    await expect(player.locator(".media-prompt")).toHaveCount(0);
    await expect(
      player.getByText("A red square beside a blue circle", { exact: true }),
    ).toHaveCount(0);
    const choice = player.getByRole("button", { name: /B.*Blue/ });
    await expect(choice).toBeDisabled();
    await expect.poll(() => playerFetches).toBe(1);
    // Retry while a player is still loading; a missed preparation broadcast
    // cannot start the question from the previous readiness identity.
    dropPreparation = true;
    await page.getByText("Loading recovery", { exact: true }).click();
    await page
      .getByRole("button", { name: "Retry preparation", exact: true })
      .click();
    await expect.poll(() => droppedPreparation).toBe(1);
    release!();
    await expect(
      player.getByRole("img", { name: "Blue image choice", exact: true }),
    ).toBeVisible();
    const source = await player
      .getByRole("img", { name: "Blue image choice", exact: true })
      .getAttribute("src");
    expect(source).toMatch(/^blob:/);
    await expect(choice).toBeDisabled();
    dropPreparation = false;
    await player.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(choice).toBeEnabled();
    await expect(player.getByText("Pick Blue", { exact: true })).toHaveCount(0);
    await expect(player.locator(".media-prompt")).toHaveCount(0);
    await expect(player.getByText(/Preparing question/)).toHaveCount(0);
    expect(
      await player
        .getByRole("img", { name: "Blue image choice", exact: true })
        .getAttribute("src"),
    ).toBe(source);
    expect(hostFetches).toBe(1);
    expect(playerFetches).toBe(1);
    await player.screenshot({
      path: info.outputPath("live-image-mobile.png"),
      fullPage: true,
    });
    await choice.click();
    await expect(player).toHaveURL(/\/feedback$/);
    await expect(player.locator(".media-prompt")).toHaveCount(0);
    // A foreground sync must retain the answer/feedback and not resubmit.
    await player.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(player).toHaveURL(/\/feedback$/);
    await page
      .getByRole("button", { name: "Show Results", exact: true })
      .click();
    await expect(player).toHaveURL(/\/results$/);
    await expect(
      player.getByRole("img", { name: "Blue image choice", exact: true }),
    ).toBeVisible();
    expect(playerFetches).toBe(1);
    await page
      .getByRole("button", { name: /Final Results|End Game|Finish Game/i })
      .click();
    await expect(player).toHaveURL(/\/gameover$/);
    await expect(player.getByRole("img")).toHaveCount(0);
    await player.getByRole("button", { name: "View question images" }).click();
    await expect(
      player.getByRole("img", { name: "Blue image choice", exact: true }),
    ).toBeVisible();
    expect(playerFetches).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    release!();
    await mobile.close();
  }
});

for (const mediaMode of ["prompt", "options", "none"] as const) {
  test(`live ${mediaMode} images: host/player prompt visibility, controls, and results`, async ({
    page,
    browser,
    world,
  }, info) => {
    const game = await world.makeGame("Every image prompt");
    const image = await (
      await world.admin.post(
        `/api/host/games/${game.id}/images?display_name=shapes.png`,
        {
          data: await readFile(shapes),
          headers: { "Content-Type": "application/octet-stream" },
        },
      )
    ).json();
    const [first] = await (
      await world.admin.get(`/api/host/games/${game.id}/questions`)
    ).json();
    const media =
      mediaMode === "prompt"
        ? { prompt: { imageId: image.id, alt: "Prompt shapes" } }
        : mediaMode === "options"
          ? {
              options: {
                "1": {
                  imageId: image.id,
                  alt: "Image choice",
                  showText: false,
                },
              },
            }
          : { options: {} };
    expect(
      (
        await world.admin.put(
          `/api/host/games/${game.id}/questions/${first.id}`,
          { data: { expected_revision: 1, media } },
        )
      ).status(),
    ).toBe(200);
    const questions = [
      {
        type: "true_false",
        config: {},
        answer_data: { answer_points: { true: 1, false: 0 } },
      },
      {
        type: "fill_in_the_blank",
        config: { maxLength: 80 },
        answer_data: {
          acceptedAnswers: ["blue"],
          answerPoints: [1],
          editDistance: 0,
        },
      },
      {
        type: "multi_select",
        config: { options: ["Red", "Blue"] },
        answer_data: { answer_points: [0, 1] },
      },
      {
        type: "ranking",
        config: { items: ["First", "Second", "Third", "Fourth"] },
        answer_data: { correctOrder: [0, 1, 2, 3] },
      },
      {
        type: "map_selection",
        config: { mapVersion: "world-v1" },
        answer_data: { correctCountryId: "JPN" },
      },
    ].filter(
      (question) => mediaMode !== "options" || question.type === "multi_select",
    );
    for (const question of questions) {
      const response = await world.admin.post(
        `/api/host/games/${game.id}/questions`,
        {
          data: {
            ...question,
            grading_type: "ACCURACY",
            prompt: `Image prompt: ${question.type}`,
            time_limit_seconds: 300,
            points_value: 1,
            media,
          },
        },
      );
      expect(response.status(), await response.text()).toBe(201);
    }
    const room = await (
      await world.admin.post("/api/game/rooms", {
        data: {
          game_id: game.id,
          course_id: world.course.id,
          allow_guests: true,
        },
      })
    ).json();
    await login(page, "host");
    await page.goto(`/host/game/${room.room_code}/lobby`);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const player = await context.newPage();
    const errors: string[] = [];
    player.on("pageerror", (e) => errors.push(e.message));
    try {
      await player.goto(
        new URL(`/player/join?code=${room.room_code}`, page.url()).href,
      );
      await player.getByPlaceholder("Your name").fill("Every prompt");
      await player
        .getByPlaceholder("you@example.com")
        .fill(`${world.tag}@example.com`);
      await player
        .getByRole("button", { name: "Join Game", exact: true })
        .click();
      await expect(player).toHaveURL(/\/lobby$/);
      await page.getByRole("button", { name: /Start Game/i }).click();
      const types = ["multiple_choice", ...questions.map((q) => q.type)];
      for (const [index, type] of types.entries()) {
        const prompt =
          type === "multiple_choice" ? "Pick Blue" : `Image prompt: ${type}`;
        await expect(
          page.getByRole("heading", { name: prompt, exact: true }),
        ).toBeVisible();
        await expect(
          player.getByText(`Question ${index + 1} of ${types.length}`, {
            exact: true,
          }),
        ).toBeVisible();
        await expect(player).toHaveURL(/\/question$/);
        if (mediaMode === "none" && type !== "map_selection") {
          await expect(
            player.getByRole("heading", { name: prompt, exact: true }),
          ).toBeVisible();
        } else {
          await expect(player.getByText(prompt, { exact: true })).toHaveCount(
            0,
          );
          await expect(player.locator(".media-prompt")).toHaveCount(0);
        }
        const imageAlt =
          mediaMode === "prompt" ? "Prompt shapes" : "Image choice";
        if (mediaMode !== "none") {
          if (mediaMode === "options")
            await expect(
              player.getByRole("img", { name: imageAlt, exact: true }),
            ).toBeVisible();
          else await expect(player.locator("img")).toHaveCount(0);
          await expect(
            page.getByRole("img", { name: imageAlt, exact: true }),
          ).toBeVisible();
        } else {
          await expect(player.locator("img")).toHaveCount(0);
        }
        await expect(
          page.getByRole("button", { name: "Show Results", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Start question", exact: true }),
        ).toHaveCount(0);
        for (const scheme of ["light", "dark"] as const) {
          await player.emulateMedia({ colorScheme: scheme });
          await player.screenshot({
            path: info.outputPath(`${type}-${scheme}.png`),
            fullPage: true,
          });
        }

        if (type === "map_selection") {
          await expect(player.locator("canvas")).toBeVisible();
          await expect(player.getByRole("timer")).toHaveText(/^\d+s$/);
          await expect(
            player.getByRole("button", { name: "Submit country" }),
          ).toBeDisabled();
        } else {
          await expect(player.getByText(/Preparing question/)).toHaveCount(0);
          if (type === "multiple_choice" || type === "multi_select")
            await expect(
              player.getByRole("button", { name: /B.*Blue/ }),
            ).toBeEnabled();
          else if (type === "true_false")
            await expect(
              player.getByRole("button", { name: "True", exact: true }),
            ).toBeEnabled();
          else if (type === "fill_in_the_blank")
            await expect(
              player.getByPlaceholder("Type your answer…"),
            ).toBeEnabled();
          else if (type === "ranking")
            await expect(
              player.getByRole("button", { name: "Submit ranking" }),
            ).toBeEnabled();
        }
        if (mediaMode === "prompt") {
          await page
            .getByRole("button", {
              name:
                type === "map_selection" ? "Pause question" : "Lock Question",
              exact: true,
            })
            .click();
          await expect(
            player.getByText(
              type === "map_selection"
                ? "Answers paused."
                : "Answers locked — waiting for results…",
              { exact: true },
            ),
          ).toBeVisible();
          await expect(player.locator(".media-prompt")).toHaveCount(0);
          await expect(player.locator("img")).toHaveCount(0);
        }
        await page
          .getByRole("button", { name: "Show Results", exact: true })
          .click();
        await expect(player).toHaveURL(/\/results$/);
        await expect(
          player.getByRole("heading", { name: prompt, exact: true }),
        ).toBeVisible();
        if (mediaMode !== "none")
          await expect(
            player.getByRole("img", { name: imageAlt, exact: true }),
          ).toBeVisible();
        if (index < types.length - 1)
          await page.getByRole("button", { name: /Next Question/i }).click();
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test("Start anyway keeps failed player controls disabled and local Retry preserves the server start time", async ({
  page,
  browser,
  world,
}) => {
  const game = await world.makeGame("Image failure");
  const image = await (
    await world.admin.post(
      `/api/host/games/${game.id}/images?display_name=shapes.png`,
      {
        data: await readFile(shapes),
        headers: { "Content-Type": "application/octet-stream" },
      },
    )
  ).json();
  const [q] = await (
    await world.admin.get(`/api/host/games/${game.id}/questions`)
  ).json();
  expect(
    (
      await world.admin.put(`/api/host/games/${game.id}/questions/${q.id}`, {
        data: {
          expected_revision: 1,
          media: { prompt: { imageId: image.id, alt: "Retryable clue" } },
        },
      })
    ).status(),
  ).toBe(200);
  const room = await (
    await world.admin.post("/api/game/rooms", {
      data: {
        game_id: game.id,
        course_id: world.course.id,
        allow_guests: true,
      },
    })
  ).json();
  await login(page, "host");
  await page.goto(`/host/game/${room.room_code}/lobby`);
  const context = await browser.newContext();
  const player = await context.newPage();
  let failed = true;
  const starts: string[] = [];
  await player.route("**/images/*/content", (route) =>
    failed ? route.abort() : route.continue(),
  );
  await player.routeWebSocket("**/socket.io/**", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const packet = String(message).match(/^42\d*(\[.*)$/);
      if (packet) {
        const [event, data] = JSON.parse(packet[1]);
        if (event === "new_question") starts.push(data.startedAt);
      }
      ws.send(message);
    });
  });
  try {
    await player.goto(
      new URL(`/player/join?code=${room.room_code}`, page.url()).href,
    );
    await player.getByPlaceholder("Your name").fill("Retry images");
    await player
      .getByPlaceholder("you@example.com")
      .fill(`${world.tag}@example.com`);
    await player
      .getByRole("button", { name: "Join Game", exact: true })
      .click();
    await expect(player).toHaveURL(/\/lobby$/);
    await page.getByRole("button", { name: /Start Game/i }).click();
    await expect(
      page.getByText(/0 ready · 0 loading · 1 failed/),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Pick Blue", exact: true }),
    ).toBeVisible();
    await expect(player.getByText("Pick Blue", { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toHaveCount(0);
    await page.getByText("Loading recovery", { exact: true }).click();
    await page
      .getByRole("button", { name: /Start anyway \(1 players not ready/ })
      .click();
    await expect.poll(() => starts.length).toBeGreaterThan(0);
    const start = starts[0];
    expect(start).toBeTruthy();
    const blue = player.getByRole("button", { name: "B Blue", exact: true });
    await expect(blue).toBeDisabled();
    await expect(
      player.getByText(/Some question content could not be displayed/),
    ).toBeVisible();
    failed = false;
    await player
      .getByRole("button", { name: "Retry content", exact: true })
      .click();
    await expect(blue).toBeEnabled();
    await expect(
      player.getByRole("img", { name: "Retryable clue" }),
    ).toHaveCount(0);
    await expect(player.locator(".media-prompt")).toHaveCount(0);
    await expect(player.getByText("Pick Blue", { exact: true })).toHaveCount(0);
    await player.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => starts.length).toBeGreaterThan(1);
    expect(starts.every((value) => value === start)).toBe(true);
    await expect(blue).toBeEnabled();
  } finally {
    await context.close();
  }
});

test("sample bundle plays consecutive canvas clues, retries a failed draw, and downloads a script-free offline report", async ({
  page,
  browser,
  world,
}, info) => {
  const bundle = JSON.parse(
    await readFile(
      fileURLToPath(
        new URL(
          "../../../sample_games/image-support-demo.json",
          import.meta.url,
        ),
      ),
      "utf8",
    ),
  );
  for (const q of bundle.questions) q.time_limit_seconds = 300;
  bundle.questions.push({
    ...bundle.questions[2],
    prompt: "A different map clue",
    media: { canvas: { imageId: "alpha", alt: "Transparent shapes map clue" } },
  });
  bundle.questions.push({
    ...bundle.questions[2],
    prompt: "Skip this map",
    media: { canvas: { imageId: "flag", alt: "Never presented clue" } },
  });
  const imported = await world.admin.post(
    `/api/host/games/import?course_id=${world.course.id}`,
    {
      data: JSON.stringify(bundle),
      headers: { "Content-Type": "application/json" },
    },
  );
  expect(imported.status(), await imported.text()).toBe(201);
  const game = { id: (await imported.json()).game_id };
  const room = await (
    await world.admin.post("/api/game/rooms", {
      data: {
        game_id: game.id,
        course_id: world.course.id,
        allow_guests: true,
      },
    })
  ).json();
  await login(page, "host");
  await page.goto(`/host/game/${room.room_code}/lobby`);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const player = await context.newPage();
  const fetches: string[] = [],
    errors: string[] = [];
  player.on("pageerror", (e) => errors.push(e.message));
  player.on("request", (r) => {
    if (/\/images\/.*\/content$/.test(r.url())) fetches.push(r.url());
  });
  await player.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    let first = true;
    CanvasRenderingContext2D.prototype.drawImage = function (
      ...args: Parameters<typeof draw>
    ) {
      if (first) {
        first = false;
        throw new Error("Test canvas draw failure");
      }
      return draw.apply(this, args);
    };
  });
  try {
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
    for (let index = 0; index < 4; index++) {
      await expect(
        page.getByRole("heading", {
          name: bundle.questions[index].prompt,
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        player.getByText(
          `Question ${index + 1} of ${bundle.questions.length}`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        player.getByText(bundle.questions[index].prompt, { exact: true }),
      ).toHaveCount(0);
      if (index === 2) {
        await expect(
          player.getByRole("button", { name: "Retry content", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Show Results", exact: true }),
        ).toHaveCount(0);
        const canvas = player.locator("canvas");
        const size = await canvas.evaluate((c) => [c.width, c.height]);
        await player
          .getByRole("button", { name: "Retry content", exact: true })
          .click();
        await expect(
          page.getByRole("button", { name: "Show Results", exact: true }),
        ).toBeVisible();
        expect(await canvas.evaluate((c) => [c.width, c.height])).toEqual(size);
        expect(
          fetches.filter((url) => url === fetches[fetches.length - 1]),
        ).toHaveLength(2);
      }
      await expect(
        page.getByRole("button", { name: "Show Results", exact: true }),
      ).toBeVisible();

      if (index === 0)
        await player.getByRole("button", { name: /B.*Blue circle/ }).click();
      else if (index === 1) {
        await player.getByRole("button", { name: /A.*Blue/ }).click();
        await player.getByRole("button", { name: /B.*Yellow/ }).click();
        await player
          .getByRole("button", { name: "Submit (2 selected)" })
          .click();
      } else {
        const canvas = player.locator("canvas");
        expect(await canvas.evaluate((c) => c.height / devicePixelRatio)).toBe(
          504,
        );
        await expect(canvas).toHaveAccessibleDescription(
          `Map clue: ${bundle.questions[index].media.canvas.alt}`,
        );
        expect(await player.locator("img").count()).toBe(0);
        const submit = player.getByRole("button", { name: "Submit country" });
        await canvas.click({ position: { x: 100, y: 70 } });
        await expect(submit).toBeDisabled();
        const width = await canvas.evaluate((c) => c.width / devicePixelRatio);
        const projected = geoNaturalEarth1().fitExtent(
          [
            [12, 12],
            [width - 12, 348],
          ],
          { type: "Sphere" },
        )([-51.9, -14.2])!;
        const box = (await canvas.boundingBox())!;
        await canvas.click({
          position: {
            x: (projected[0] * (box.width - 4)) / width,
            y: 144 + projected[1],
          },
        });
        await expect(submit).toBeEnabled();
        for (const colorScheme of ["light", "dark"] as const) {
          await player.emulateMedia({ colorScheme });
          await player.screenshot({
            path: info.outputPath(`live-canvas-${index}-${colorScheme}.png`),
            fullPage: true,
          });
        }
        await submit.click();
        await expect(
          player.getByText("Answer recorded — waiting for results.", {
            exact: true,
          }),
        ).toBeVisible();
      }
      await page
        .getByRole("button", { name: "Show Results", exact: true })
        .click();
      await expect(player).toHaveURL(/\/results$/);
      if (index >= 2) {
        await expect(
          player.getByText("Your country: Brazil", { exact: true }),
        ).toBeVisible();
        await expect(
          player.getByRole("img", {
            name: bundle.questions[index].media.canvas.alt,
            exact: true,
          }),
        ).toBeVisible();
      }
      if (index === 3)
        await player.route("**/images/*/content", (route) => route.abort());
      await page.getByRole("button", { name: /Next Question/i }).click();
    }
    await expect(
      page.getByRole("heading", { name: "Skip this map" }),
    ).toBeVisible();
    await expect(
      player.getByText("Question 5 of 5", { exact: true }),
    ).toBeVisible();
    await expect(
      player.getByText("Skip this map", { exact: true }),
    ).toHaveCount(0);
    await page.getByText("Loading recovery", { exact: true }).click();
    await page
      .getByRole("button", { name: "Skip question", exact: true })
      .click();
    await expect(
      player.getByText("Not presented", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: /Final Results|End Game|Finish Game/i })
      .click();
    await expect(player).toHaveURL(/\/gameover$/);
    await player.unroute("**/images/*/content");
    const reviews = player.getByRole("button", {
      name: /^(View|Hide) question images$/,
    });
    await expect(reviews).toHaveCount(4);
    for (let index = 0; index < 4; index++) {
      await reviews.nth(index).click();
      await expect(player.locator(".media-review img").first()).toBeVisible();
      await expect(
        player.getByRole("button", { name: "Hide question images" }),
      ).toHaveCount(1);
    }
    await player.screenshot({
      path: info.outputPath("image-history-mobile.png"),
      fullPage: true,
    });
    const response = await world.admin.get(
      `/api/host/sessions/${room.session_id}/report`,
    );
    expect(response.ok(), await response.text()).toBeTruthy();
    const report = await response.text();
    expect(report.match(/data:image\/webp;base64,/g)).toHaveLength(3);
    expect(report).not.toContain("Never presented clue");
    expect(report).not.toContain("<script");
    const path = info.outputPath("offline-image-report.html");
    await writeFile(path, report);
    const offline = await browser.newContext({
      offline: true,
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 },
    });
    try {
      const reportPage = await offline.newPage();
      const network: string[] = [];
      reportPage.on("request", (r) => {
        if (/^https?:/.test(r.url())) network.push(r.url());
      });
      await reportPage.goto(pathToFileURL(path).href);
      await expect(reportPage.getByRole("img")).toHaveCount(6);
      for (const image of await reportPage.getByRole("img").all()) {
        await expect(image).toBeVisible();
        expect(
          await image
            .locator("use")
            .evaluate((use: SVGGraphicsElement) => use.getBBox().width),
        ).toBeGreaterThan(0);
      }
      await expect(
        reportPage.getByText(
          "Selections per option; players may choose more than one.",
        ),
      ).toBeVisible();
      expect(
        await reportPage.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await reportPage.screenshot({
        path: info.outputPath("offline-report-mobile.png"),
        fullPage: true,
      });
      expect(network).toEqual([]);
    } finally {
      await offline.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
