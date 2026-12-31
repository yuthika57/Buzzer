# Buzzer

A Jackbox-inspired real-time party quiz platform for classrooms. A **host** shows the game on a large screen while **players** join and answer from their phones.

| Host | Player |
|---|---|
| ![Host question screen](docs/ui/host-question-ranking-light.png) | ![Player map question](docs/ui/player-question-map-dark.png) |

More screenshots of all three apps, in light and dark, are in [docs/ui/](docs/ui/).

## Features

- Six question types: multiple choice, true/false, fill in the blank, multi-select, ranking, and country selection on a zoomable world map
- Accuracy or participation grading, with live answer distributions and per-player scores
- Images in prompts, answer options, and map clues
- Course rosters imported from CSV or a Canvas gradebook export; scores exported as CSV, and summaries as offline HTML
- Local accounts and optional guest players
- Light and dark themes
- Designed for up to 250 players per room and 50 concurrent rooms

**Stack:** FastAPI, Socket.IO, SQLAlchemy, MySQL and Redis on the backend; React, TypeScript, Vite and Tailwind on the frontend; Docker Compose and Nginx to run it; Pytest, Vitest and Playwright for tests.

## Credits

Built by Yuthika Goel and Ray Wang as a course project at the University of Wisconsin–Madison. The course provided a starter version of the app. Our work on top of it includes the host management tools, the ranking and map question types, image support, and theming.

Country shapes come from [Natural Earth](https://www.naturalearthdata.com/). The photo of Oscar Piastri in the Formula 1 sample quiz is by Liauzh, CC BY 4.0, via Wikimedia Commons.

## Prerequisites

| Tool | Minimum version | Purpose |
|---|---|---|
| Docker Engine / Docker Desktop | 25 / 4.x | Running the full stack |
| Node.js | 20 | Frontend development servers |
| Python | 3.12 | Integration tests (optional if using Docker only) |

---

## First-time setup

### 1. Copy and configure environment

```bash
cp .env.template .env
```

Open `.env` and set:

| Variable | What to do |
|---|---|
| `MYSQL_ROOT_PASSWORD` | Choose a strong password |
| `MYSQL_PASSWORD` | Choose a strong password (used by the app) |
| `DATABASE_URL` | Update `change_me_app` to match `MYSQL_PASSWORD` |
| `ADMIN_USERNAME` | Username for the first admin account |
| `ADMIN_PASSWORD` | Password for the first admin account |
| `JWT_PRIVATE_KEY` | See step 2 |
| `JWT_PUBLIC_KEY` | See step 2 |

### 2. Create the Python virtual environment

Run the included setup script once after cloning. It creates `.venv`, installs all dependencies, and patches the activate script so your `.env` variables load automatically whenever the environment is activated:

```bash
bash scripts/setup_venv.sh
```

Then activate the environment (do this at the start of every terminal session):

```bash
source .venv/bin/activate        # macOS / Linux
```

Your shell prompt will show `(.venv)` when the environment is active, and variables like `ADMIN_USERNAME` and `ADMIN_PASSWORD` will already be set from your `.env`. All `python`, `pip`, `pytest`, and `alembic` commands below assume the environment is active.

> **Tip:** Most IDEs (VS Code, PyCharm) can detect `.venv` automatically and activate it for you in integrated terminals. In VS Code, open the Command Palette → *Python: Select Interpreter* and choose the `.venv` entry.

> **Windows:** The setup script targets bash (macOS/Linux). On Windows, create the venv manually (`python3.12 -m venv .venv`), install dependencies (`pip install -r backend/requirements.txt -r tests/integration/requirements.txt`), and load `.env` variables in your shell before running any scripts.

### 3. Generate JWT signing keys

The backend signs tokens with RS256. Run the included helper to generate a key pair and print the values ready to paste into `.env`:

```bash
# With the virtual environment active (cryptography is already installed):
python backend/scripts/generate_keys.py

# Or via Docker (no local Python required):
docker run --rm python:3.12-slim \
  sh -c "pip install cryptography -q && python" \
  < backend/scripts/generate_keys.py
```

Paste the two `JWT_*` lines into `.env`.

### 4. Install frontend dependencies and build

A root-level `package.json` manages a `concurrently` dev tool and provides convenience scripts:

```bash
npm install            # installs concurrently (root dev tool)
npm run install:all    # installs dependencies in all three frontend apps
```

> **Note:** Running `npm run build` is only needed if you want the pre-built apps to be served by Nginx at `http://localhost:8080`. If you plan to use the Vite dev servers (the typical workflow), you can skip the build step entirely.

> **Note:** If the build fails with `EACCES: permission denied` on the `dist` directory, Docker likely created it as root before the build ran. Fix with: `sudo chown -R $(id -u):$(id -g) frontend/*/dist`

### 5. Start the Docker stack

```bash
docker compose up
```

On first run, Docker builds the backend image and pulls MySQL, Redis, and Nginx. MySQL takes ~30 seconds to become healthy before the backend starts.

Use `--build` any time you change `requirements.txt` or the `Dockerfile`:

```bash
docker compose up --build
```

> **First run note:** On initial startup, MySQL takes 30–45 seconds to initialize the database user, and the backend will **wait — logging `admin_bootstrap_waiting_for_schema` every few seconds — until you run the migrations in the next step**, because its startup needs the database schema, which doesn't exist yet. Both behaviors are normal.

### 6. Run database migrations

Apply the Alembic schema migrations (this runs in its own one-off container, so it works while the backend is still waiting):

```bash
docker compose run --rm backend alembic upgrade head
```

This creates all tables, including migration `005` for game archiving. Existing databases must also run `alembic upgrade head` after pulling new migrations. Within a few seconds the waiting backend picks up the new schema, finishes starting, and bootstraps the admin account from `ADMIN_USERNAME`/`ADMIN_PASSWORD` — no manual step needed.

---

## Accessing the application

| Interface | URL | Notes |
|---|---|---|
| Player app | http://localhost:8080/player/ | Mobile-optimised |
| Host app | http://localhost:8080/host/ | Large-screen display |
| Admin app | http://localhost:8080/admin/ | Course/game/user management |
| API (direct) | http://localhost:8000 | Bypasses Nginx |
| Interactive API docs | http://localhost:8000/api/docs | Swagger UI (dev only) |
| Health check | http://localhost:8000/api/health | Service status |

Log in to the Host or Admin app with the `ADMIN_USERNAME` / `ADMIN_PASSWORD` you set in `.env`.

---

## Development workflow

### Starting a session

Run these commands at the beginning of every development session.

**1. Activate the Python virtual environment** in any terminal where you will run Python tools (tests, migrations, scripts):

```bash
source .venv/bin/activate
```

If you ran `scripts/setup_venv.sh` during first-time setup, this also loads all your `.env` variables automatically (e.g. `ADMIN_PASSWORD`). This is not needed for the Docker stack itself — the backend runs inside its own container. It is needed whenever you run `pytest`, `alembic`, or any Python script directly in your terminal.

**2. Start the Docker stack** (backend, MySQL, Redis, Nginx):

```bash
docker compose up
```

The backend mounts `./backend` and runs with `--reload`, so any Python change takes effect immediately — no restart needed. Logs stream to the terminal.

**3. Start all frontend dev servers** in a single terminal from the repo root:

```bash
npm run dev
```

This starts all three Vite dev servers concurrently with color-coded, labeled output. **Check the terminal output for the exact URLs** — Vite picks the next available port if the default is already in use, so the numbers may differ from the typical defaults shown below:

```
[host]   VITE ready  →  http://localhost:5173
[player] VITE ready  →  http://localhost:5174
[admin]  VITE ready  →  http://localhost:5175
```

Press `Ctrl+C` once to stop all three.

To start a single app instead:

```bash
npm run dev:host    # typically http://localhost:5173
npm run dev:player  # typically http://localhost:5174
npm run dev:admin   # typically http://localhost:5175
```

In each case, check the terminal output for the actual URL Vite is listening on.

The Vite dev servers watch your source files and hot-reload the browser instantly on every save — no manual rebuild step. They proxy `/api` traffic to the Docker backend, so the full stack works at these ports during development.

> **Backend only?** If you are only changing Python code, you can skip the frontend dev servers and use the pre-built apps at `http://localhost:8080/host/`, `http://localhost:8080/player/`, and `http://localhost:8080/admin/` instead.

### During a session

- **Backend changes** — saved automatically; uvicorn reloads the process within a second.
- **Frontend changes** — saved automatically; the browser hot-reloads via the Vite dev server.
- **Database model changes** — generate and apply a migration:

```bash
docker compose exec backend alembic revision --autogenerate -m "describe change"
docker compose exec backend alembic upgrade head
```

### Ending a session

When you are done, stop all running processes:

- Press `Ctrl+C` in each terminal running a Vite dev server.
- Stop the Docker stack:

```bash
docker compose down
```

If you made frontend changes during the session and want `localhost:8080` to reflect them (e.g. for integration testing), run a final build before stopping:

```bash
npm run build
```

### Other migration commands

```bash
# Apply all pending migrations
docker compose exec backend alembic upgrade head

# Revert the last migration
docker compose exec backend alembic downgrade -1
```

---

## Testing

### Integration test suite

Tests run against the live Docker stack (start it first). Dependencies are already installed if you followed the virtual environment setup above. Activate the environment, then run:

```bash
python -m pytest tests/integration/ -q
```

Include timer-expiry edge cases (sets `time_limit_seconds=2` so tests finish quickly):

```bash
python -m pytest tests/integration/ -q --fast
```

### Host and admin frontend tests

```bash
npm ci --prefix frontend/host
npm test --prefix frontend/host
npm run build --prefix frontend/host
npm ci --prefix frontend/admin
npm test --prefix frontend/admin
npm run build --prefix frontend/admin
```

Vitest/jsdom tests exercise permissions, locked editors, session-delete confirmations,
roster/game uploads, downloads, navigation and API error handling with controlled API responses.
Admin tests also cover app links, course assignment, unarchive, permanent-delete warnings,
conflict/denial recovery, and retained course management/grants.
The live integration suite above verifies the backend against MySQL and Redis.

### Real-browser flows

[`tests/browser/README.md`](tests/browser/README.md) describes the Playwright/Chrome suite
against an isolated Nginx + backend + MySQL + Redis stack. It covers cross-app navigation,
rosters, game maintenance, real permission denials, and a full host/player game with stale
session deletion, downloads and played-content locks. No API responses are mocked.
Setup uses the built apps; run `npm test --prefix tests/browser` once that stack is ready.

### WebSocket smoke test

A quick end-to-end script that creates seed data, plays through a full game, and verifies every event payload (dependencies are included in `backend/requirements.txt`):

```bash
python scripts/smoke_test_websocket.py
```

Override credentials or the target URL with environment variables:

```bash
ADMIN_USERNAME=admin ADMIN_PASSWORD=changeme123 BASE_URL=http://localhost:8000 \
  python scripts/smoke_test_websocket.py
```

### Simulate players

`scripts/simulate_players.py` populates a live room with realistic fake players so you can test the full game loop without real students. It creates temporary local accounts via the Admin API, connects them over WebSocket, and has them answer automatically. All dependencies are already installed by `scripts/setup_venv.sh`.

**Workflow:**

1. Start the Docker stack and open the Host app.
2. Create a room and note the room code shown in the lobby.
3. In a separate terminal (with the virtual environment active), run:

```bash
python scripts/simulate_players.py --room ABCDE1
```

4. Press **Start** / **Next** on the host screen to advance through questions. Players answer automatically. Late players join after their randomised delay and print a message when they arrive.
5. When the game ends, temporary accounts are deleted automatically.

**Player profiles** and default mix:

| Profile | Default % | Behaviour |
|---------|-----------|-----------|
| `fast` | 25 % | Answers in 0.5–3 s; rarely skips |
| `normal` | 35 % | Answers in 3–8 s; occasionally skips |
| `slow` | 20 % | Answers in 8–18 s; more likely to skip |
| `absent` | 10 % | Never submits an answer |
| `late` | 10 % | Waits 25–70 s before joining, then answers at a normal pace |

**Common options:**

```bash
# 40 players with a custom profile mix (remainder becomes "normal")
python scripts/simulate_players.py --room ABCDE1 --players 40 \
    --fast-pct 20 --slow-pct 20 --absent-pct 10 --late-pct 10

# Pass the exported game JSON so fast/normal players lean toward correct answers
python scripts/simulate_players.py --room ABCDE1 --players 30 \
    --game-json sample_games/my_quiz.json

# Custom fill-in-the-blank word pool (repeat a word to weight it higher)
python scripts/simulate_players.py --room ABCDE1 --players 25 \
    --fitb-words "spring,spring,summer,summer,summer,autumn,winter"

# Leave temporary accounts in the DB after the run (useful for inspecting scores)
python scripts/simulate_players.py --room ABCDE1 --keep
```

Admin credentials default to the `ADMIN_USERNAME` / `ADMIN_PASSWORD` environment variables loaded automatically by the virtual environment. Override them with `--admin-user` and `--admin-pass`, or point at a different backend with `--base-url http://localhost:8000`.

---

## Common operations

### Load the demo quiz

After running migrations, seed the database with a demo game that covers every question type and grading mode:

```bash
python scripts/seed_demo.py
```

This creates a **Demo Course** and a **Buzzer Demo** game with 9 questions (1 point each):

| # | Type | Grading | Question |
|---|------|---------|---------|
| 1 | Multiple choice | Accuracy | Which planet has the most moons? |
| 2 | True/False | Accuracy | A group of flamingos is called a 'flamboyance'. |
| 3 | Multiple choice | Completeness | What is your go-to comfort food? |
| 4 | Multiple choice | Accuracy | What is the largest land animal on Earth? |
| 5 | True/False | Accuracy | The Great Wall of China is visible from space. |
| 6 | True/False | Completeness | Do you prefer coffee over tea? |
| 7 | Fill in the blank | Accuracy (exact) | Chemical symbol for Gold? |
| 8 | Fill in the blank | Accuracy (fuzzy) | Who wrote 'Romeo and Juliet'? |
| 9 | Fill in the blank | Completeness | What country would you visit? |

### Host interface

The Host app (`http://localhost:8080/host/`) has a shared Home · Courses · Games · Sessions
navigation for management; live games retain their display layout. Admins can use all host tools.

| Section | What you can do |
|---|---|
| **Home** | Pick a course then one of its games, choose whether guests may join (off by default), create/rejoin rooms; delete only lobby rooms here |
| **Courses / Roster** | View your HOST courses, import a mapped CSV roster, edit or activate/deactivate entries; imports deactivate students missing from the file |
| **Games** | Create/import into a required course; edit/delete unplayed games, archive played games; duplicate or export; archived games are in a collapsed read-only section |
| **Questions** | Create/edit/reorder/delete questions; played or archived games are read-only, with Duplicate to create an editable copy |
| **Sessions** | Filter course/status, download Canvas/raw scores and HTML summaries; delete only when the server permits it |
| **Game Over** | Download scores (CSV) or summary (HTML), open Sessions, or start a new game |

Completed/in-progress session deletion requires the exact room code, shows the affected
session and irreversible-score warning, and offers a CSV backup. In-progress deletion also
warns that it does not notify players or stop their running game. Co-hosts may view/download
but cannot delete another host's sessions. If a session changes status after loading, deletion
is rejected and the page refreshes; a new confirmation is required.

### Admin interface

The Admin app (`http://localhost:8080/admin/`) opens on **Users** after login. Its sidebar
puts administration first, followed by a separate section for the other apps.

| Section | What you can do |
|---|---|
| **Users** | Create/edit accounts and manage course HOST/PLAYER grants; HOST grants cover all games in that course |
| **Courses** | Create/edit courses; open their rosters directly in Host tools |
| **Guests** | Merge guest accounts into netid accounts or delete guests |
| **Games (maintenance)** | Assign an unassigned legacy game to a course once; unarchive archived games or permanently delete them after confirming their session count and score loss |
| **Questions** | Create and edit ranking and Map Selection questions for a selected game; existing map prompt/canvas images are preserved. Manage images, question order and other types in Host tools |
| **Host tools** | Open `/host/` for roster management, game/question authoring, running games, and session history/downloads |
| **Player app** | Open `/player/join` to join a game |

Unarchiving preserves sessions and scores; played content remains locked. Permanent deletion
refreshes the session count before confirmation and is still blocked by a live room.
`/admin/questions?game={id}` authors ranking and map questions with the same live/played/archived
locks and explicit reload after revision conflicts. Roster and session screens, and the old
`/admin/games/{id}/questions` route, fall back to Users; `/admin/games` is maintenance.
Built apps share the saved token. Development links use
ports 5173 (host) and 5174 (player), where you must sign in separately.

### Host management API

The host management screens use the current backend APIs. `/api/host` requires ADMIN or HOST access and scopes each
resource to its course:

| Resource | Operations |
|---|---|
| `/host/courses/{course_id}/roster` | List, mapped row import (`/import`), patch an entry |
| `/host/games` | List (optional `course_id`, `include_archived`), create, multipart import (`/import`) |
| `/host/games/{id}` | Read, update, delete; `/questions` CRUD/reorder; `/export`, `/duplicate`, `/archive` |
| `/host/sessions` | List (optional `course_id`, `status`), with server-computed `can_delete` |
| `/host/sessions/{id}/export` and `/report` | Canvas/raw CSV and standalone HTML report; co-hosts may download |

Game access comes from HOST access to the game's course. The course is fixed on creation;
admins may assign legacy unassigned games once via `PUT /admin/games/{id}/course`.
Unassigned games never appear in host game lists and cannot run or be duplicated.
Guests are disabled by default; room creation accepts `allow_guests: true` to opt in.

Any recorded answer locks game metadata and questions for everyone, including admins.
Duplicate the game to edit an independent copy in the same course. Hosts may delete only
unplayed games and archive played games; admins may hard-delete either, including all
sessions and scores. Only admins may unarchive (`POST /admin/games/{id}/unarchive`).
Archived games cannot run or be edited. Admin game lists accept `unassigned=true` and
`archived=true`; game responses include `is_played`, `archived_at` and `session_count`.

A LOBBY/IN_PROGRESS session with a Redis room blocks editing, archiving and game deletion.
Expired rooms no longer lock games or appear in `/game/my-active-sessions`; their history
remains available. `DELETE /game/sessions/{id}` allows the runner only for LOBBY/ABANDONED,
and admins for any status. The required `expected_status` query parameter must match the
current status under a database row lock (missing/invalid → 422, stale → 409 without deletion).
Co-hosts cannot delete. Deleting a live session does not notify
connected players or cancel socket timers (a known limitation).

Run the access/state integration coverage against the local Docker stack:

```bash
python -m pytest tests/integration/test_t4_host_access.py tests/integration/test_t4_authoring_sessions.py -q
```

### Quiz import and export

Games (metadata + all questions including answer data) can be exported and re-imported as JSON files.

**Export** — from Host tools, open a game's question editor and click **Export JSON**. Or via the API:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:8000/api/admin/games/{game_id}/export" \
  -o my_quiz.json
```

**Import** — from Host tools, choose the course to import into, click **Import JSON** on the Games page and pick a `.json` file. This always creates a *new* game in that course — it never overwrites an existing one. Or via the API (`course_id` is required):

```bash
curl -X POST "http://localhost:8000/api/admin/games/import" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@my_quiz.json" \
  -F "course_id=1"
```

Every game belongs to exactly one course, chosen when it is created or imported; exported files carry no course, so the same file can be imported into any course.

The file format is:

```json
{
  "format": "buzzer/game",
  "version": 1,
  "game": { "title": "...", "description": "...", "max_players": 150 },
  "questions": [
    {
      "type": "multiple_choice",
      "grading_type": "ACCURACY",
      "prompt": "...",
      "time_limit_seconds": 30,
      "points_value": 1000,
      "config": { "options": ["A", "B", "C", "D"] },
      "answer_data": { "answer_points": [1000, 0, 0, 0] }
    }
  ]
}
```

Question order is determined by array position; `order_index` is assigned automatically on import.

### Export session scores

Any HOST of the session's course, or an admin, can download its scores and summary:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:8000/api/host/sessions/{session_id}/export?format=raw" \
  -o scores.csv
```

Raw columns: `Player, Q1, Q2, …, Qn, Total`. Omit `format=raw` for Canvas CSV; options are `title`, `sis_domain`, `roster_only` and `per_question`. Use `/api/host/sessions/{session_id}/report` for HTML. The existing `/game/sessions/{id}/export` remains runner/admin only.

### Import a course roster

Roster uploads expect either a minimal CSV roster or a **Canvas gradebook export CSV**. When importing, the user can match columns to necessary fields for the players.

See `sample_rosters/*sample_roster_from_gradebook*.csv` for a working examples. Upload via Host tools (Courses → Manage roster → Upload CSV), or via the API:

```bash
TOKEN=$(curl -s -X POST http://localhost:8000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"changeme123"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")

curl -X POST "http://localhost:8000/api/admin/courses/{course_id}/roster" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@sample_rosters/sample_roster_from_gradebook.csv"
```

### View structured logs

```bash
docker compose logs -f backend       # stream backend logs
```

### Reset the database (destructive)

```bash
docker compose down -v               # removes the MySQL volume
docker compose up --build
docker compose run --rm backend alembic upgrade head   # the waiting backend finishes startup on its own
```

---

## Project structure

```
buzzer/
├── backend/
│   ├── app/
│   │   ├── routers/        HTTP endpoints  (auth, game, host, admin, health)
│   │   ├── services/       Business logic  (auth, game, authoring, state, roster, export, report)
│   │   ├── websocket/      Socket.io gateway and JWT middleware
│   │   ├── models/         SQLAlchemy ORM models
│   │   ├── schemas/        Pydantic request/response schemas
│   │   └── migrations/     Alembic schema migrations
│   ├── scripts/
│   │   └── generate_keys.py   RS256 key-pair generator
│   └── requirements.txt
├── frontend/
│   ├── host/               React app — host/display screen  (typically port 5173 in dev)
│   ├── player/             React app — player mobile browser (typically port 5174 in dev)
│   └── admin/              React app — admin management UI   (typically port 5175 in dev)
├── nginx/
│   └── nginx.dev.conf      Reverse-proxy config
├── mysql-init/             SQL scripts run by MySQL on first startup
├── scripts/
│   ├── smoke_test_websocket.py   End-to-end WebSocket smoke test
│   ├── simulate_players.py       Multi-profile async player simulator
│   └── seed_demo.py              Seeds a demo course and game
├── tests/
│   └── integration/        Pytest integration test suite
├── sample_games/           Example game JSON files for import
├── sample_rosters/         Example Canvas gradebook CSV files for roster import
├── docker-compose.yml
└── .env.template           Copy to .env and fill in before first run
```

---

## Architecture overview

```
Browser (HTTP)
      │
      ▼
   Nginx :8080
   ├── /api/*      → FastAPI backend :8000
   ├── /socket.io/ → FastAPI backend :8000  (WebSocket upgrade)
   ├── /host/      → Host React app   (static)
   ├── /player/    → Player React app (static)
   └── /admin/     → Admin React app  (static)
                          │
                     FastAPI :8000
                     ├── SQLAlchemy → MySQL :3306
                     └── redis-py   → Redis :6379
```

Real-time communication uses **Socket.io** (python-socketio on the server, socket.io-client in the browser). Game state is stored in Redis for low-latency reads; every player answer is immediately persisted to MySQL.
