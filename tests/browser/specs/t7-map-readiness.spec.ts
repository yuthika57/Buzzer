import { test, expect, login } from "./fixtures";

test("host recovers a dropped readiness update on foreground and reconnect", async ({
  page,
  browser,
  world,
}, info) => {
  let dropReadiness = false;
  let droppedReady = 0;
  await page.routeWebSocket("**/socket.io/**", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (dropReadiness && String(message).startsWith('42["map_readiness",')) {
        if (JSON.parse(String(message).slice(2))[1].ready === 1) droppedReady++;
        return; // Drop real broadcasts only; correlated host sync still reaches the browser.
      }
      ws.send(message);
    });
  });
  const game = await world.makeGame("Map readiness recovery");
  const questions = await (
    await world.admin.get(`/api/admin/games/${game.id}/questions`)
  ).json();
  expect(
    (
      await world.admin.put(
        `/api/admin/games/${game.id}/questions/${questions[0].id}`,
        {
          data: {
            type: "map_selection",
            grading_type: "ACCURACY",
            prompt: "Select Japan.",
            config: { mapVersion: "world-v1" },
            answer_data: { correctCountryId: "JPN" },
          },
        },
      )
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
  const mobile = await browser.newContext();
  const player = await mobile.newPage();
  let failAsset = true;
  await player.route("**/countries.geojson-*.json", (route) =>
    failAsset ? route.abort() : route.continue(),
  );
  try {
    await player.goto(
      new URL(`/player/join?code=${room.room_code}`, page.url()).href,
    );
    await player.getByPlaceholder("Your name").fill("Readiness player");
    await player
      .getByPlaceholder("you@example.com")
      .fill(`${world.tag}@example.com`);
    await player
      .getByRole("button", { name: "Join Game", exact: true })
      .click();
    await expect(player).toHaveURL(
      new RegExp(`/player/game/${room.room_code}/lobby`),
    );
    await page.getByRole("button", { name: /Start Game/i }).click();
    await expect(
      page.getByText(/0 ready · 0 loading · 1 failed/),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText(/Preparing map|Preparing question/),
    ).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath("background-loading.png"),
      fullPage: true,
    });
    dropReadiness = true;
    failAsset = false;
    await player
      .getByRole("button", { name: "Retry map", exact: true })
      .click();
    await expect.poll(() => droppedReady).toBeGreaterThan(0);
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toHaveCount(0);
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toBeVisible();
    // Reconnect while ordinary readiness broadcasts are still dropped.
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toBeVisible();
    await expect(player.getByRole("timer")).toContainText("s");
  } finally {
    await mobile.close();
  }
});
