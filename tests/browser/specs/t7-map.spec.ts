import { zoomAt, transform } from "./map-gestures";
import { test, expect, login, sql } from "./fixtures";
import { writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { geoMercator } from "../../../frontend/player/node_modules/d3-geo/src/index.js";
const catalog = JSON.parse(
  readFileSync(
    new URL("../../../scripts/map_data/world-v1.json", import.meta.url),
    "utf8",
  ),
);

test("T7: author, prepare, Canvas answer, reload, pause, reveal, and report", async ({
  page,
  browser,
  world,
}, info) => {
  const hostFrames: string[] = [];
  page.on("websocket", (ws) => {
    ws.on("framesent", (e) => {
      if (String(e.payload).startsWith('42["host_'))
        hostFrames.push(`sent ${e.payload}`);
    });
    ws.on("framereceived", (e) => {
      if (
        /^42\["(map_command_result|map_phase|question_results|new_question)/.test(
          String(e.payload),
        )
      )
        hostFrames.push(`received ${e.payload}`);
    });
  });
  const game = await world.makeGame("Map geography");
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
            prompt: "Select the country whose capital is Tokyo.",
            config: { mapVersion: "world-v1" },
            answer_data: { correctCountryId: "JPN" },
            time_limit_seconds: 300,
            points_value: 0,
          },
        },
      )
    ).status(),
  ).toBe(200);
  await login(page, "host");
  await page.goto(`/host/games/${game.id}/questions`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Question type" }),
  ).toHaveValue("map_selection");
  await expect(
    page.getByRole("combobox", { name: "Correct country" }),
  ).toHaveValue("JPN");
  await page
    .getByRole("combobox", { name: "Grading", exact: true })
    .selectOption("COMPLETENESS");
  await expect(
    page.getByRole("combobox", { name: "Correct country" }),
  ).toHaveCount(0);
  await page
    .getByRole("combobox", { name: "Grading", exact: true })
    .selectOption("ACCURACY");
  await expect(
    page.getByRole("combobox", { name: "Correct country" }),
  ).toHaveValue("");
  await page
    .getByRole("combobox", { name: "Correct country" })
    .selectOption("JPN");
  await page.getByRole("button", { name: /Save/ }).click();
  const room = await (
    await world.admin.post("/api/game/rooms", {
      data: {
        game_id: game.id,
        course_id: world.course.id,
        allow_guests: true,
      },
    })
  ).json();
  await page.goto(`/host/game/${room.room_code}/lobby`);
  const mobile = await browser.newContext({
    viewport: { width: 320, height: 760 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  const player = await mobile.newPage();
  let failAsset = true;
  await player.route("**/countries.geojson-*.json", (route) =>
    failAsset ? route.abort() : route.continue(),
  );
  let holdAccepted = true;
  const envelopes: string[] = [];
  const readinessReports: {
    connectionId: string;
    loadGeneration: number;
    status: string;
  }[] = [];
  await player.routeWebSocket("**/socket.io/**", (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (String(message).startsWith('42["submit_answer",'))
        envelopes.push(String(message));
      const packet = String(message).match(/^42\d*(\[.*)$/);
      if (packet && JSON.parse(packet[1])[0] === "map_readiness")
        readinessReports.push(JSON.parse(packet[1])[1]);
      server.send(message);
    });
    server.onMessage((message) => {
      // Drop actual committed receipts at the transport boundary; never fabricate a result.
      if (
        holdAccepted &&
        String(message).startsWith('42["map_answer_status",') &&
        String(message).includes('"slotStatus":"accepted"')
      )
        return;
      ws.send(message);
    });
  });
  const errors: string[] = [];
  player.on("pageerror", (error) => errors.push(error.message));
  try {
    await player.goto(
      new URL(`/player/join?code=${room.room_code}`, page.url()).href,
    );
    await player.getByPlaceholder("Your name").fill("Map Player");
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
      player.getByRole("button", { name: "Retry map", exact: true }),
    ).toBeVisible();
    const prompt = "Select the country whose capital is Tokyo.";
    await expect(
      page.getByRole("heading", { name: prompt, exact: true }),
    ).toBeVisible();
    await expect(player.getByText(prompt, { exact: true })).toHaveCount(0);
    await expect(player.locator(".media-prompt")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toHaveCount(0);
    expect(
      sql(
        `SELECT phase FROM map_question_phases WHERE session_id='${room.session_id}'`,
      ),
    ).toBe("NOT_STARTED");
    expect(
      sql(
        `SELECT COUNT(*) FROM map_question_phases WHERE session_id='${room.session_id}' AND opened_at IS NOT NULL`,
      ),
    ).toBe("0");
    const beforeReload = readinessReports.at(-1)!;
    await player.reload();
    // Reload briefly disconnects the only unready player: the current connected
    // set is ready, so Start occurs. Rejoining late cannot extend that deadline.
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toBeVisible();
    await expect(
      player.getByRole("button", { name: "Retry map", exact: true }),
    ).toBeVisible();
    await expect.poll(() => readinessReports.at(-1)?.status).toBe("failed");
    const opened = sql(
      `SELECT opened_at FROM map_question_phases WHERE session_id='${room.session_id}'`,
    );
    const failedReload = readinessReports.at(-1)!;
    expect(failedReload.connectionId).not.toBe(beforeReload.connectionId);
    failAsset = false;
    await player
      .getByRole("button", { name: "Retry map", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Show Results", exact: true }),
    ).toBeVisible();
    await expect.poll(() => readinessReports.at(-1)?.status).toBe("ready");
    const successfulRetry = readinessReports.at(-1)!;
    expect(successfulRetry.connectionId).toBe(failedReload.connectionId);
    expect(successfulRetry.loadGeneration).toBeGreaterThan(
      failedReload.loadGeneration,
    );
    expect(successfulRetry.status).toBe("ready");
    expect(
      sql(
        `SELECT opened_at FROM map_question_phases WHERE session_id='${room.session_id}'`,
      ),
    ).toBe(opened);
    await expect(
      page.getByRole("button", { name: "Start question", exact: true }),
    ).toHaveCount(0);
    const storageKey = await player.evaluate(
      ({ sessionId, questionId }) => {
        const token = localStorage.getItem("token")!;
        const user = JSON.parse(
          atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
        ).sub;
        const key = `buzzer:map:${user}:${sessionId}:${questionId}`;
        sessionStorage.setItem(key, "{corrupted");
        return key;
      },
      { sessionId: room.session_id, questionId: questions[0].id },
    );
    await player.reload();
    await expect(
      player.getByRole("button", { name: "Check status", exact: true }),
    ).toBeVisible();
    await expect(
      player.getByRole("button", { name: "Retry same answer", exact: true }),
    ).toBeDisabled();
    await expect(
      player.getByRole("button", { name: "Submit country", exact: true }),
    ).toHaveCount(0);
    // This fixture has never sent an answer; remove the injected corruption to continue.
    await player.evaluate((key) => sessionStorage.removeItem(key), storageKey);
    await player.reload();
    await expect(
      player.getByRole("button", { name: "Submit country" }),
    ).toBeDisabled();
    await player
      .getByRole("combobox", { name: "Map view" })
      .selectOption("Asia");
    await player.screenshot({
      path: info.outputPath("map-asia-mobile.png"),
      fullPage: true,
    });
    await expect(player.getByText("Loading question content…")).toHaveCount(0);
    await expect(player.getByRole("timer")).toHaveText(/^\d+s$/);
    await expect(player.getByText(prompt, { exact: true })).toHaveCount(0);
    const canvas = player.locator("canvas");
    const width = await canvas.evaluate((c) => c.width / devicePixelRatio);
    const preset = catalog.views.Asia;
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
    // Independent central Honshu witness; use the real content-box width.
    const point = p([138, 36])!;
    await zoomAt(player, point, 4);
    const t = await transform(player);
    await canvas.click({
      position: { x: point[0] * t.k + t.x, y: point[1] * t.k + t.y },
    });
    await expect(
      player.getByRole("button", { name: "Submit country" }),
    ).toBeEnabled();
    await expect(player.getByText("Japan", { exact: true })).toHaveCount(0);
    await player.evaluate(() => {
      const set = Storage.prototype.setItem;
      (window as any).restoreStorage = () => {
        Storage.prototype.setItem = set;
      };
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("buzzer:map:"))
          throw new DOMException("Test storage failure", "QuotaExceededError");
        set.call(this, key, value);
      };
    });
    await player.getByRole("button", { name: "Submit country" }).click();
    await expect(
      player.getByText(/Your answer could not be saved/),
    ).toBeVisible();
    expect(envelopes).toHaveLength(0);
    await player.evaluate(() => (window as any).restoreStorage());
    await player.getByRole("button", { name: "Submit country" }).click();
    await expect(
      player.getByRole("button", { name: "Retry same answer" }),
    ).toBeVisible();
    await expect(
      player.getByRole("button", { name: "Clear", exact: true }),
    ).toBeDisabled();
    expect(
      sql(
        `SELECT COUNT(*) FROM session_scores WHERE session_id='${room.session_id}'`,
      ),
    ).toBe("1");
    holdAccepted = false;
    await player.getByRole("button", { name: "Retry same answer" }).click();
    await expect(
      player.getByText("Answer recorded — waiting for results."),
    ).toBeVisible();
    expect(envelopes).toHaveLength(2);
    expect(envelopes[1]).toBe(envelopes[0]);
    expect(
      sql(
        `SELECT JSON_UNQUOTE(JSON_EXTRACT(answer_data,'$.countryId')) FROM session_scores WHERE session_id='${room.session_id}'`,
      ),
    ).toBe("JPN");
    await player.reload();
    await expect(
      player.getByText("Answer recorded — waiting for results."),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Pause question", exact: true })
      .click();
    await expect(player.getByRole("timer")).toContainText("Paused");
    await expect(player.getByText(prompt, { exact: true })).toHaveCount(0);
    await page
      .getByRole("button", { name: "Resume question", exact: true })
      .click();
    await expect(player.getByRole("timer")).not.toContainText("Paused");
    await page
      .getByRole("button", { name: "Show Results", exact: true })
      .click();
    await expect(
      player.getByRole("heading", { name: "Correct", exact: true }),
    ).toBeVisible();
    await expect(
      player.getByText("Your country: Japan", { exact: true }),
    ).toBeVisible();
    await player.screenshot({
      path: info.outputPath("map-results-mobile-dark.png"),
      fullPage: true,
    });
    await mobile.setExtraHTTPHeaders({});
    await player.emulateMedia({ colorScheme: "light" });
    await player.reload();
    await expect(
      player.getByText("Your country: Japan", { exact: true }),
    ).toBeVisible();
    await player.screenshot({
      path: info.outputPath("map-results-mobile-light.png"),
      fullPage: true,
    });
    await page
      .getByRole("button", { name: "Show Final Results", exact: true })
      .click();
    await expect(player.getByText("Game Over!", { exact: true })).toBeVisible();
    expect(
      sql(
        `SELECT COUNT(*) FROM map_accepted_answers WHERE session_id='${room.session_id}'`,
      ),
    ).toBe("1");
    expect(
      sql(
        `SELECT score_revision FROM game_sessions WHERE id='${room.session_id}'`,
      ),
    ).toBe("1");
    const report = await world.admin.get(
      `/api/host/sessions/${room.session_id}/report`,
    );
    expect(report.status()).toBe(200);
    expect(await report.text()).toContain("Japan");
    expect(errors).toEqual([]);
  } finally {
    await writeFile(
      info.outputPath("host-protocol.json"),
      JSON.stringify(hostFrames, null, 2),
    );
    await mobile.close();
  }
});
