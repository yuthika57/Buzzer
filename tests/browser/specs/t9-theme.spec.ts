import { geoNaturalEarth1 } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Page, TestInfo } from "@playwright/test";
import { test, expect, login } from "./fixtures";

const toggle = (page: Page) =>
  page.getByRole("button", { name: /^Switch to (light|dark) theme$/ });
const canvasColor = { light: "rgb(246, 243, 255)", dark: "rgb(23, 19, 33)" };
async function theme(page: Page, value: "light" | "dark") {
  const button = page.getByRole("button", {
    name: `Switch to ${value} theme`,
    exact: true,
  });
  if (await button.count()) await button.click();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    canvasColor[value],
  );
  await expect(toggle(page)).toHaveAccessibleName(
    `Switch to ${value === "light" ? "dark" : "light"} theme`,
  );
}
async function shot(page: Page, name: string, value: string, info: TestInfo) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  const filename = `${name}-${value}.png`;
  const path = process.env.T9_SCREENSHOTS
    ? fileURLToPath(new URL(`../../../docs/ui/${filename}`, import.meta.url))
    : info.outputPath(filename);
  await page.screenshot({ path, fullPage: !(await page.getByRole("dialog").count()), animations: "disabled" });
}
async function pair(page: Page, name: string, info: TestInfo) {
  for (const value of ["light", "dark"] as const) {
    await theme(page, value);
    await expect(toggle(page)).toHaveCount(1);
    await expect(toggle(page)).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await shot(page, name, value, info);
  }
}

for (const app of ["host", "player", "admin"]) {
  const route = `/${app}/${app === "player" ? "join" : "login"}`;
  test(`${app}: OS default, keyboard toggle, persistence, invalid and unavailable storage`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(route);
    await expect(page.locator("html")).not.toHaveAttribute("data-theme");
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.light,
    );
    await expect(toggle(page)).toHaveAccessibleName("Switch to dark theme");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(toggle(page)).toHaveAccessibleName("Switch to light theme");
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.dark,
    );
    expect(
      await page.evaluate(() => localStorage.getItem("buzzer-theme")),
    ).toBeNull();
    // Keyboard activation must retain a visible outline in both themes and forced colors.
    await toggle(page).focus();
    await page.keyboard.press("Enter");
    await expect(toggle(page)).toHaveCSS("outline-width", "2px");
    await expect(toggle(page)).toHaveCSS("outline-offset", "2px");
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.light,
    );
    await page.keyboard.press("Space");
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.dark,
    );
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.dark,
    );
    await page.reload();
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.dark,
    );
    expect(
      await page.evaluate(() => localStorage.getItem("buzzer-theme")),
    ).toBe("dark");
    await page.emulateMedia({ forcedColors: "active" });
    await toggle(page).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(toggle(page)).toHaveCSS("outline-style", "solid");
    await page.emulateMedia({ forcedColors: "none" });
    await page.evaluate(() => localStorage.setItem("buzzer-theme", "invalid"));
    await page.reload();
    await expect(page.locator("html")).not.toHaveAttribute("data-theme");
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      canvasColor.light,
    );
    await page.addInitScript(() => {
      const getItem = Storage.prototype.getItem;
      const setItem = Storage.prototype.setItem;
      Storage.prototype.getItem = function (key) {
        if (key === "buzzer-theme")
          throw new DOMException("Storage denied", "SecurityError");
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (key === "buzzer-theme")
          throw new DOMException("Storage denied", "SecurityError");
        return setItem.call(this, key, value);
      };
    });
    await page.reload();
    await theme(page, "dark");
    await page.emulateMedia({ colorScheme: "dark" });
    await theme(page, "light");
    await theme(page, "dark");
    await theme(page, "light");
  });

  test(`${app}: CSS chooses the first-visit palette without JavaScript`, async ({
    browser,
    baseURL,
  }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        baseURL,
        javaScriptEnabled: false,
        colorScheme,
      });
      const page = await context.newPage();
      try {
        await page.goto(route);
        await expect(page.locator("body")).toHaveCSS(
          "background-color",
          canvasColor[colorScheme],
        );
        await expect(page.locator("html")).toHaveCSS(
          "color-scheme",
          colorScheme,
        );
      } finally {
        await context.close();
      }
    }
  });
}

test("shared-origin choice is picked up on the next app load, without live tab sync", async ({
  page,
  context,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/host/login");
  const other = await context.newPage();
  await other.emulateMedia({ colorScheme: "light" });
  await other.goto("/player/join");
  await theme(page, "dark");
  await expect(other.locator("body")).toHaveCSS(
    "background-color",
    canvasColor.light,
  );
  await other.reload();
  await expect(other.locator("body")).toHaveCSS(
    "background-color",
    canvasColor.dark,
  );
  await other.goto("/admin/login");
  await expect(other.locator("body")).toHaveCSS(
    "background-color",
    canvasColor.dark,
  );
  await theme(other, "light");
  await page.reload();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    canvasColor.light,
  );
  await other.close();
});

test("admin question authoring switches themes; capture T9 evidence", async ({
  page,
  world,
}, info) => {
  const game = await world.makeGame("Admin authoring themes");
  const questionsPath = `/api/admin/games/${game.id}/questions`;
  for (const data of [
    {
      type: "ranking", grading_type: "ACCURACY",
      prompt: "Order the planets from closest to farthest from the Sun.",
      config: { items: ["Mercury", "Venus", "Earth", "Mars"] },
      answer_data: { correctOrder: [0, 1, 2, 3] },
      time_limit_seconds: 45, points_value: 1,
    },
    {
      type: "map_selection", grading_type: "ACCURACY",
      prompt: "Select Japan.", config: { mapVersion: "world-v1" },
      answer_data: { correctCountryId: "JPN" },
      time_limit_seconds: 45, points_value: 1,
    },
  ]) {
    expect((await world.admin.post(questionsPath, { data })).status()).toBe(201);
  }
  await login(page);
  await page.goto(`/admin/questions?game=${game.id}`);
  await expect(page.getByRole("listitem", { name: "Question 3", exact: true })).toBeVisible();
  await pair(page, "admin-questions", info);
  for (const [index, name] of [[2, "ranking"], [3, "map"]] as const) {
    await page.getByRole("button", { name: `Edit question ${index}`, exact: true }).click();
    const form = page.getByRole("form", { name: `Edit question ${index}`, exact: true });
    await expect(form).toBeVisible();
    await pair(page, `admin-question-${name}-editor`, info);
    await form.getByRole("button", { name: "Cancel" }).click();
  }
});

test("all layouts and live map/image questions switch themes; capture T9 evidence", async ({
  page,
  browser,
  baseURL,
  world,
}, info) => {
  test.setTimeout(180_000);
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
  const travel = JSON.parse(
    await readFile(
      fileURLToPath(
        new URL(
          "../../../sample_games/travel_party.json",
          import.meta.url,
        ),
      ),
      "utf8",
    ),
  );
  bundle.game.title = "Visual geography and travel";
  bundle.questions.push(
    travel.questions.find((q: any) => q.type === "ranking"),
  );
  for (const question of bundle.questions) question.time_limit_seconds = 300;
  const imported = await world.admin.post(
    `/api/host/games/import?course_id=${world.course.id}`,
    { data: bundle },
  );
  expect(imported.status()).toBe(201);
  const { game_id: gameId } = await imported.json();
  world.gameIds.add(gameId);
  const archived = await world.makeGame("Archived quiz");
  expect(
    (await world.admin.post(`/api/host/games/${archived.id}/archive`)).ok(),
  ).toBe(true);
  const user = await world.makeUser("theme_student");
  await page.goto("/admin/login");
  await pair(page, "admin-login", info);
  await login(page);
  for (const [route, name, ready] of [
    ["/admin/users", "admin-users", "Users"],
    ["/admin/courses", "admin-courses", "Courses"],
    ["/admin/games", "admin-games", "Games (maintenance)"],
    ["/admin/guests", "admin-guests", "Guest Users"],
  ]) {
    await page.goto(route);
    await expect(
      page.getByRole("heading", { name: ready, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
    await pair(page, name, info);
  }
  await page.goto(`/admin/users/${user.id}`);
  await expect(toggle(page)).toHaveCount(1);
  await page.goto("/host/login");
  await pair(page, "host-login", info);
  for (const [route, name] of [
    ["/host/home", "host-home"],
    ["/host/courses", "host-courses"],
    ["/host/games", "host-games"],
    [`/host/courses/${world.course.id}/roster`, "host-roster"],
  ]) {
    await page.goto(route);
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
    await pair(page, name, info);
  }
  await page.goto(`/host/games/${gameId}/questions`);
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(4);
  await pair(page, "host-question-editor", info);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await expect(
    page
      .getByRole("region", { name: "Prompt image", exact: true })
      .getByRole("img"),
  ).toBeVisible();
  await pair(page, "host-question-image-editor", info);
  for (const value of ["light", "dark"] as const) {
    await theme(page, value);
    await page
      .getByRole("button", { name: "Replace prompt image", exact: true })
      .click();
    const modal = page.getByRole("dialog");
    await modal
      .getByRole("button", { name: /^Preview / })
      .first()
      .click();
    await expect(modal.getByRole("img")).toBeVisible();
    await shot(page, "host-image-picker", value, info);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Images", exact: true }).click();
    await modal
      .getByRole("button", { name: /^Preview / })
      .first()
      .click();
    await expect(modal.getByRole("img")).toBeVisible();
    await expect(modal).toHaveCSS("color-scheme", value);
    await shot(page, "host-image-library", value, info);
    await page.keyboard.press("Escape");
  }
  const roomResponse = await world.admin.post("/api/game/rooms", {
    data: { game_id: gameId, course_id: world.course.id, allow_guests: true },
  });
  expect(roomResponse.status()).toBe(201);
  const { room_code: code } = await roomResponse.json();
  await page.goto(`/host/game/${code}/lobby`);
  const mobile = await browser.newContext({
    baseURL,
    viewport: { width: 375, height: 844 },
    deviceScaleFactor: 1,
  });
  const player = await mobile.newPage();
  const errors: string[] = [];
  player.on("pageerror", (error) => errors.push(error.message));
  try {
    await player.goto("/player/join");
    await pair(player, "player-join", info);
    await player.goto("/player/login?from=oauth2&error=Sign-in%20cancelled");
    await expect(player.getByText("Sign-in cancelled", { exact: true })).toBeVisible();
    await pair(player, "player-login", info);
    await player.goto(`/player/join?code=${code}`);
    await expect(player.getByPlaceholder("Your name")).toBeVisible();
    await pair(player, "player-name", info);
    await player.getByPlaceholder("Your name").fill("Theme player");
    await player
      .getByPlaceholder("you@example.com")
      .fill(`${world.tag}@example.com`);
    await player
      .getByRole("button", { name: "Join Game", exact: true })
      .click();
    await expect(player).toHaveURL(/\/lobby$/);
    await expect(
      page.getByText("1 player joined", { exact: true }),
    ).toBeVisible();
    await pair(page, "host-lobby", info);
    await pair(player, "player-lobby", info);
    await page.getByRole("button", { name: "Start Game", exact: true }).click();
    for (const [index, kind] of [
      "mc",
      "multiselect",
      "map",
      "ranking",
    ].entries()) {
      await expect(
        page.getByRole("button", { name: "Show Results", exact: true }),
      ).toBeVisible();
      await expect(
        player.getByText(`Question ${index + 1} of 4`, { exact: true }),
      ).toBeVisible();
      await pair(page, `host-question-${kind}`, info);
      await pair(player, `player-question-${kind}`, info);
      if (kind === "mc") {
        const option = player.getByRole("button", { name: /B.*Blue circle/ });
        expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(48);
        await option.click();
        await expect(
          player.getByText("Answer locked in!", { exact: true }),
        ).toBeVisible();
        await pair(player, "player-feedback", info);
      } else if (kind === "multiselect") {
        await player.getByRole("button", { name: /A.*Blue/ }).click();
        await player.getByRole("button", { name: /B.*Yellow/ }).click();
        for (const value of ["light", "dark"] as const) {
          await theme(player, value);
          await expect(
            player.getByRole("button", { name: /✓.*Blue/ }),
          ).toBeVisible();
          await shot(player, "player-multiselect-selected", value, info);
        }
        await player
          .getByRole("button", { name: "Submit (2 selected)" })
          .click();
      } else if (kind === "map") {
        const canvas = player.locator("canvas");
        const pixel = () =>
          canvas.evaluate((c: HTMLCanvasElement) => [
            ...c.getContext("2d")!.getImageData(2, 170, 1, 1).data,
          ]);
        await theme(player, "light");
        await expect.poll(pixel).toEqual([224, 242, 254, 255]);
        await theme(player, "dark");
        await expect.poll(pixel).toEqual([16, 36, 59, 255]);
        const width = await canvas.evaluate(
          (c: HTMLCanvasElement) => c.width / devicePixelRatio,
        );
        const point = geoNaturalEarth1().fitExtent(
          [
            [12, 12],
            [width - 12, 348],
          ],
          { type: "Sphere" },
        )([-51.9, -14.2])!;
        await canvas.click({
          position: { x: point[0] + 2, y: 144 + point[1] + 2 },
        });
        await expect(
          player.getByRole("button", { name: "Submit country" }),
        ).toBeEnabled();
        await pair(player, "player-map-question", info);
        await player.getByRole("button", { name: "Submit country" }).click();
      } else {
        await player.getByRole("button", { name: /Submit ranking/i }).click();
      }
      await page
        .getByRole("button", { name: "Show Results", exact: true })
        .click();
      await expect(player).toHaveURL(/\/results$/);
      await pair(page, `host-results-${kind}`, info);
      await pair(player, `player-results-${kind}`, info);
      await page
        .getByRole("button", {
          name: index === 3 ? /Show Final Results/ : /Next Question/,
        })
        .click();
    }
    await expect(player).toHaveURL(/\/gameover$/);
    await pair(page, "host-gameover", info);
    await pair(player, "player-gameover", info);
    expect(errors).toEqual([]);
  } finally {
    await mobile.close();
  }
  await page.goto("/host/sessions");
  await expect(page.getByText(code, { exact: true })).toBeVisible();
  await pair(page, "host-sessions", info);
  await page.goto("/host/game/ZZZZZZ/lobby");
  await expect(
    page.getByRole("button", { name: "Back to Home", exact: true }),
  ).toBeVisible();
  await pair(page, "host-game-error", info);
});
