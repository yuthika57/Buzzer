# Real-browser tests

Playwright drives the installed Google Chrome against production builds served by Nginx,
with the real FastAPI/Socket.IO backend, MySQL and Redis. No HTTP or socket responses are
mocked. Host/admin use a 1440×1000 viewport; the guest player uses 390×844 in a separate
browser context. This is Chrome coverage, not a cross-browser or full accessibility audit.

## Run from the repository root

Prerequisites: Node 20+, Docker Compose, and Google Chrome installed. The test stack uses
the separate `buzzer-browser-tests` Compose project and binds only `127.0.0.1:18081`. MySQL
uses tmpfs; these are disposable test credentials and data, not the normal dev database.

```sh
npm ci --prefix frontend/host
npm ci --prefix frontend/admin
npm ci --prefix frontend/player
npm run build
npm ci --prefix tests/browser
docker compose -f tests/browser/docker-compose.yml up -d --build
curl --fail --retry 30 --retry-connrefused --retry-delay 1 http://127.0.0.1:18081/api/health
npm test --prefix tests/browser
docker compose -f tests/browser/docker-compose.yml down
```

Run the final `down` command even if tests fail. It removes the disposable stack and its
in-memory database. The backend applies migrations before starting. CORS explicitly allows
the test origin, including its port, so real browser Socket.IO handshakes are accepted.

`BROWSER_BACKEND_IMAGE` can select an existing compatible backend image; use `up -d --no-build`
to reuse it. `BROWSER_CHANNEL=chromium` can select Playwright Chromium instead of Chrome
(install that browser first with Playwright). The runner also accepts `BROWSER_BASE_URL`
and `BROWSER_ADMIN_PASSWORD` for an equivalent isolated stack; SQL fixture setup/cleanup
still uses this Compose project, so do not point it at an unrelated deployment.

## Coverage

Admin map authoring (`npm test --prefix tests/browser -- admin-map-authoring.spec.ts`)
creates and edits Map Selection on the existing Admin Questions page. It checks the
required country picker, search, grading changes and persisted values; seeds two image
attachments through the real API and verifies both survive Admin edits; and creates a
real second-author conflict to check draft retention and explicit reload. It also checks
ranking/other-type entry points and captures light/dark form screenshots. Uses the same
isolated stack and fixture cleanup as the other suites, with no mocked responses.

T8 authoring (`npm test --prefix tests/browser -- t8-images.spec.ts`) covers host image
upload/normalization/reuse and option movement, v2 export/raw import, admin Host-tools
revision conflicts and explicit reload, live/archive read-only previews, cancelled
uploads and unused deletion. It captures desktop and 390-pixel library views under both OS preferences,
checks decoded authenticated Blob images, and exercises dialog Tab/Escape/focus return.
The library checks native color-scheme and app-token surface/border colors under both
OS preferences. Live T8 checks additionally cover slow authenticated image loads, pin reuse through Retry/Start,
missed Retry broadcasts repaired by foreground sync, all six prompt types, host/player readiness,
Start anyway with a failed client, local retry without a new start time, and on-demand recap
images. Prompt visibility checks cover all six types with prompt images or no images,
option-only MC/multi-select, canvas-only maps, loading/retry and map reload/pause. Prompt
text and prompt images stay on the host and player results; live players only see prompt
text for image-free non-map questions. Option image rendering and answer controls remain covered. Canvas-slot clues
and offline image reports are also covered below.

1. Admin login/Users landing, sidebar order, Player app navigation, course editing, direct
   host roster navigation, CSV mapping/import, roster editing and shared-origin logout.
2. Legacy course assignment with a required selection; archive/unarchive; native permanent
   delete warning with session count; cancel preserves the game, confirm deletes it.
3. A real non-admin HOST receives admin-maintenance 403s and cannot view/manage another
   course's roster/questions. Disabled/hidden controls and readable errors are checked.
4. A host and guest play a real quiz through the browser. Sessions and Home were loaded as
   LOBBY before Start: stale deletion returns 409, the session survives, and Home removes
   Delete. Sessions then requires the strong confirmation, exact room code, live warning,
   and supports a score backup. Modal initial focus and Escape are checked. The game still
   finishes; GameOver downloads contain the actual score and report. Played question locks
   survive archive/unarchive. Confirmed game deletion removes its session and score rows.

Fixtures create uniquely named courses/users/games through the API. The tested actions use
the UI. SQL is used only to create a legacy `course_id=NULL` case, verify score cleanup, and
remove test courses (there is no course-delete API). Teardown deletes this test's sessions,
games and users through their APIs before removing its courses. Tests run serially.

## Results and artifacts

```sh
npm run report --prefix tests/browser
```

The HTML report is in `playwright-report/`. `test-results/` holds successful-flow screenshots
and downloaded CSV/HTML files; failures additionally retain screenshots and traces. Both
directories are gitignored. Downloads are checked for actual data, not merely a click event.

On 2026-10-01, all four flows passed in Chrome against the isolated stack (14.7 seconds).
Maintenance, the strong-delete dialog and GameOver screenshots were visually inspected.
The first run required test-selector corrections and allowing the test port in the isolated
stack's Socket.IO origins; no production application change was needed for the passing run.

## T7 map tests

The same isolated stack serves `t7-map.spec.ts`. It uses a 320-pixel, DPR-3 mobile
context and the real Canvas, sockets and database. Fault injection aborts the asset
request, rejects sessionStorage writes, and drops actual accepted receipts; it never
fabricates a server response. Exact retry payloads and one persisted answer are checked.
Readiness coverage includes failed reloads and newer local retry generations. Failed or
unknown clients hold the untimed barrier; recovery automatically starts the question without
a Start click. Foreground/reconnect synchronization repairs lost readiness broadcasts.
The real Redis transaction suite retains stale-report and superseded-connection checks.
Run browser, integration and backend transaction suites sequentially on this stack: their
global live-room checks and host Home assertions require isolation from other live tests.

The complete-roster Canvas test also needs this test-only Vite server in another terminal:

```sh
node frontend/player/node_modules/vite/bin/vite.js --config tests/browser/map-vite.config.mjs
npm test --prefix tests/browser -- t7-map-reachability.spec.ts
```

Its standalone harness imports the production component and observes its real `onSelect`
callback. There is no production test route or injected React state. It uses independent
populated-place coordinates, reviewed inland offsets for generalized coastlines, and
actual tiny-country polygons without marker offsets or letter choosers. World reset, continent
view, zoom, drag pan and hit testing run at 320 CSS pixels. `MAP_COUNTRIES=JPN,VAT` can
narrow a diagnostic run; release evidence must use the full roster. Tests save each
witness result and unresolved screenshots, plus keyboard/DPR checks. The
fixtures' names/IDs appear only in the harness output, never in the answering UI.

To run the HTTP/Socket regression suite against this same disposable stack, install
`tests/integration/requirements.txt` in a virtual environment, then set
`COMPOSE_FILE=tests/browser/docker-compose.yml`, `ADMIN_PASSWORD=browser-admin-local`
and `MYSQL_PASSWORD=browser-local`, and run
`pytest tests/integration --base-url http://127.0.0.1:18081 --fast`.
Environment credentials take precedence over the normal development `.env`.

Database barrier tests live in `tests/backend/test_map_transactions.py`; copy that file
into the disposable backend and run `PYTHONPATH=/app pytest <copied-file>`. They need the
backend's real MySQL/Redis, not SQLite. The release-baseline test in
`tests/backend/test_map_release.py` instead runs locally with map-data requirements.


## T8 canvas, history and offline reports

`t8-canvas-authoring.spec.ts` covers the combined R8 workflow with a non-admin course
host: upload through the Canvas clue picker, set alt text and the country answer, save,
reload and verify the persisted binding, then create a room and play with a guest.
It reads actual clue pixels from the player's Canvas, rejects clue-band selection,
submits Brazil through geography hit testing and checks scoring. The same session's
HTML report must render the authored clue offline with JavaScript disabled and no HTTP
requests. It uses the shared fixture cleanup and standard artifact paths; no temporary
script or separate configuration is needed. Run it through the normal suite or alone:

```sh
npm test --prefix tests/browser -- t8-canvas-authoring.spec.ts
```

`t8-map-canvas.spec.ts` uses the production Canvas harness (including the player's app tokens)
to compare geography pixels before/after adding the clue band at DPR 1 and 2,
reject clue taps/drags, check resize and
live OS/explicit theme repainting, verify associated alt text, and inject an
actual drawImage failure. Explicit choices override the OS and uploaded pixels stay unchanged.
Small, sparse Chromium antialiasing differences at polygon edges are allowed; geometry
movement is not. `t8-images.spec.ts` imports the portable sample, plays consecutive different
clues through real readiness/answer/reveal sockets, retries a failed draw, skips an unstarted
map, expands one historical question at a time, and opens the downloaded report offline
with JavaScript disabled. It asserts deduplicated embedded assets and no HTTP requests.

Repeat the existing independent 195-country witnesses with the clue band too:

```sh
MAP_CLUE=1 npm test --prefix tests/browser -- t7-map-reachability.spec.ts
npm test --prefix tests/browser -- t8-map-canvas.spec.ts
```

If 18082 is occupied, pass `--port 18083` to the Vite command and set
`MAP_HARNESS_URL=http://127.0.0.1:18083/tests/browser/map-harness.html` for these tests.
The harness disables file watching; restart Vite after component/harness edits. Copy
backend tests with `cp tests/backend/. backend:/tmp/t8-backend-tests` so subsequent copies
replace files rather than nesting another directory. Stop the disposable stack after checks.

`t7-map-gestures.spec.ts` covers cursor anchoring, fractional wheel events and ctrl-wheel
trackpad pinch on macOS Chrome, mouse/touch dragging, multi-touch/cancel suppression,
keyboard navigation, bounds, outside scrolling and transformed selection with both clue
heights. This is browser event verification, not a claim of physical trackpad or Safari
validation. `map-gestures.ts` uses public input events; it reads D3 transforms for assertions
but never injects a transform or selected country. Tiny-country witnesses use successive
cursor zooms so native pointer rounding does not push the target out of the viewport.

## T9 theme switch and screenshots

`t9-theme.spec.ts` checks all three apps' OS defaults (also with JavaScript disabled),
keyboard toggles/focus in forced colors, invalid/denied storage, reload persistence and
shared-origin preference on subsequent app loads without live tab sync. A real four-question
image/map/ranking game verifies all layouts and both palettes, including 375px player
screens, map pixel repaint and selected multi-select marks. Native image dialogs are opened
after choosing the theme; no extra toggle is added inside dialogs.

```sh
npm test --prefix tests/browser -- t9-theme.spec.ts
# Refresh the reviewed deliverable PNGs in docs/ui/ (otherwise captures stay in test-results):
T9_SCREENSHOTS=1 npm test --prefix tests/browser -- t9-theme.spec.ts
```

Run live suites sequentially against the disposable stack.
