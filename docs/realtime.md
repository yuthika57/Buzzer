# How Real-Time Works in Buzzer

Lecture covered REST: the client sends a request, the server sends one response, the connection is done. A live quiz game can't work that way — when the host advances to the next question, the server must push that fact to every player *immediately*, without any player asking for it. Buzzer does this with **Socket.io** (WebSockets): each browser holds one persistent, two-way connection to the backend for the duration of a game.

This document traces **one player answering one question**, end to end, so you can see every moving part. Read it before you modify anything in the game loop — new question types, scoring changes, and host-screen features all flow through this path.

## The cast

| Piece | Where it lives | Role |
|---|---|---|
| Event name constants | `backend/app/websocket/events.py` | The complete vocabulary — every event the client and server can send. Start here. |
| Gateway | `backend/app/websocket/gateway.py` | The server-side handlers: one `@sio.on(...)` function per client→server event. |
| JWT middleware | `backend/app/websocket/middleware.py` | Authenticates the socket connection using the same JWT you get from `/api/auth/login`. |
| State service | `backend/app/services/state_service.py` | Live game state in **Redis** (current question, who has answered, scores) — fast, per-room, expires with the room. |
| Game service | `backend/app/services/game_service.py` | Scoring logic (`record_answer` and the per-type scoring branches) and **MySQL** persistence — every answer is written to the database immediately. |
| Player client | `frontend/player/src/pages/game/GameLayout.tsx` | Opens the socket, listens for server events, sends answers. |

Note the division of labor: **Redis holds the ephemeral live state; MySQL holds the permanent record.** The gateway orchestrates both on every answer.

## Trace: one answer, end to end

Assume the host has started a question, so every player has already received a `new_question` event (see payload shape in `_question_payload()` in the gateway — it deliberately includes `config` but **never** `answer_data`, so the correct answer is never in the browser).

**1. Player taps an option.** The player app emits one event over its existing socket:

```js
socket.emit("submit_answer", {
  question_id: 42,
  answer_data: { selectedIndex: 2 },   // shape depends on question type
  answer_time_ms: 4180,
});
```

`answer_data` is a type-specific dict: `{selectedIndex}` for multiple choice, `{selectedValue}` for true/false, `{text}` for fill-in-the-blank, `{selectedIndices}` for multi-select. If you add a question type, you are defining a new `answer_data` shape.

**2. The gateway validates before it scores** (`on_submit_answer` in `gateway.py`). In order, it checks: the sender is an authenticated PLAYER in a room; a question is actually open (`question_phase == "QUESTION"` in Redis) and not locked; the submitted `question_id` matches the live question; and the player hasn't already answered (idempotent — a duplicate gets an `answer_received` reply with `alreadyAnswered: true` and is *not* re-scored). Any failure emits an `error` event **to that player only**, and nothing is recorded.

**3. Scoring and persistence.** The gateway calls `game_service.record_answer(...)`, which dispatches on `question.type` to compute correctness and points, writes the answer to **MySQL**, and updates the player's running score in **Redis**.

**4. The server fans out three different notifications** — this is the part REST can't do:

- To **the answering player** only: `answer_received` — `{questionId, isCorrect, pointsAwarded, totalScore}`.
- To **the host screen** only: `answer_status` — `{userId, answeredCount, totalPlayers}` (this is how the host's live "12/30 answered" counter works).
- If that was the **last** unanswered player: `answer_phase_ended` to the host, and the server cancels the question countdown timer.

Meanwhile every player who *didn't* answer receives nothing — their screens change only when the host advances and the server broadcasts `question_results` and then the next `new_question` to the whole room.

## The full event vocabulary

Client → server: `join_room`, `rejoin_room`, `submit_answer`, and host-only `host_advance`, `host_lock_question`.
Server → client: room-wide broadcasts (`new_question`, `question_results`, `game_over`, `player_joined`, `player_left`, `question_locked`/`question_unlocked`, `host_disconnected`, `game_abandoned`), player-targeted replies (`answer_received`, `sync_state`, `error`), and host-only status (`answer_status`, `answer_phase_ended`).

All names are defined once in `events.py` and imported everywhere — if you add an event, add it there.

## Seeing it live

Two ways to watch this trace happen without hand-driving 30 browser tabs:

```bash
# Scripted end-to-end game that asserts on every event payload:
python scripts/smoke_test_websocket.py

# Fill a real room with simulated players (create a room in the Host app first):
python scripts/simulate_players.py --room <CODE>
```

Both scripts speak the socket protocol directly (no browser), so reading them is also the fastest way to learn the client side of the contract. The integration tests in `tests/integration/engine/socket_client.py` do the same thing under pytest.

## Rules of thumb when you extend the game loop

- **Server is the referee.** Never trust the client: validate the answer shape in the gateway (see the `multi_select` bounds-check for the pattern), score in `game_service`, and never send `answer_data` to the browser.
- **Redis for live state, MySQL for the record.** If it must survive the room ending, it goes in MySQL. If it's "what is happening right now," it goes through `state_service`.
- **Pick the right audience for every emit:** the room, the host room (`_host_room(...)`), or one `sid`. Broadcasting a player's score to the whole room is a bug; so is telling only one player the question changed.

## T7 map selection

`map_selection` uses `map_gateway.py`, `map_submission.py` and migration 006. Its SQL
phase/receipt protocol differs from the legacy answer trace above:

1. Prepare the immutable `world-v1` asset and draw it before timing; host sees readiness
   counts. The host adapter sends guarded Start automatically once its display and all
   connected players are ready. Explicit Start anyway remains under Loading recovery.
   Players receive no answer key.
   `map_readiness` carries `{sessionId, questionId, preparationId, mediaRevision, mapVersion, connectionId, loadGeneration, status}`.
   The connection ID must match both the sending socket and the player's current Redis
   connection. A new connection counts as loading until it reports; increasing load
   generations replace prior status, while old connections/generations are ignored.
   Within one generation, ready cannot regress to delayed loading/failed. Client callbacks
   capture their load identity and are discarded after a retry or disconnect.
   Disconnecting the current player connection publishes fresh readiness counts to the
   host, allowing Start when no connected player remains unready. A superseded socket's
   disconnect emits neither player-left nor readiness notifications.
   Host count snapshots include `readinessRevision`, allocated with the counts in one
   Redis Lua operation. The host ignores older/equal revisions and other sessions/versions.
   Correlated `map_host_sync` responses include current readiness as well as the SQL phase,
   repairing missed broadcasts on foreground/reconnect. A failed readiness lookup leaves
   readiness unknown and ordinary Start disabled; server Start still checks readiness
   independently and requires the boolean `startAnyway: true` to override unready players.
2. Save a frozen `{session_id, question_id, submission_id, answer_data: {countryId},
   answer_time_ms}` envelope in sessionStorage before sending. A disconnected client
   does not enqueue it. Pending/uncertain choices stay frozen; retry sends identical data.
3. Lock the session in MySQL, use database time for phase/deadline checks, and atomically
   commit the score, accepted slot, attempt receipt and shared score revision. Emit the
   player-only `map_answer_status` receipt before attempting cache projection. A lost
   receipt is recovered with `get_map_answer_status`, optionally without a submission UUID.
4. Every score writer now commits before a bounded, absolute Redis projection. Per-player
   and per-question revision guards prevent stale updates; Redis errors cannot undo SQL
   acceptance. Host count snapshots carry session/question/score revision. Results use SQL.
5. Host commands targeting a map phase carry `sessionId`, `questionId`,
   `preparationId`, `expectedMediaRevision`, `expectedPhaseRevision` and `requestId`. Stale commands cannot change a later phase.
   `map_phase`/status/sync include authoritative timing, anchored to `performance.now()`
   using a correlated round trip. Pauses freeze the remaining budget, including the
   existing 500 ms grace; resuming never adds fresh grace.
6. Closure is irreversible; first authorized reveal increments the revision again.
   Explicit reveal, advance and normal completion reveal presented maps. Abandonment
   preserves earlier reveals; unasked/skipped questions stay unrevealed. Country names,
   keys, score details and distributions appear only on authorized result surfaces.

See `events.py` for all map event names. The durable current-question/stage and host-connection columns
make mixed-question navigation and superseded host disconnects safe under the session lock.
Process-local timer ownership is still not a general multi-worker failover system; SQL
checks preserve acceptance safety, and host interaction/reconnect can refresh displays.


## T8 media preparation (steps 6–7)

Image-bearing questions and all maps enter SQL PREPARING without a timer. The host display
and every connected player must report decoded **and rendered** content before normal Start.
Non-map events use `media_preparing`, `media_readiness`, `media_command`/`media_command_result`,
`media_skipped`, `get_media_host_sync`/`media_host_sync`, and `get_media_sync`/`media_sync`.
Maps keep their event names but use the same server/client readiness engine and current
question/preparation/media revision identity. A local loading generation is registered by
socket acknowledgement before its terminal report. Both count values and revision come
from one Redis Lua operation; a fresh namespace restores loading, not previous readiness.

Prepared commands name session/question/preparation, expected media revision, request UUID,
and action. Under the SQL session lock the server validates the controlling connection,
then takes one atomic Redis readiness decision (bounded to 500 ms). Changes before that
snapshot participate; connections/retries after it are late arrivals. Ordinary Start also
requires host readiness. `startAnyway: true` is an explicit boolean override; generic
advance and automatic advance cannot bypass preparation. The lobby still requires players.
Retry changes preparation identity, Skip denies unstarted bytes on SQL commit, and End
withholds unstarted media from summaries. Repeated Start preserves its timestamp.

Publication follows commit and rejects older media revisions. Foreground/reconnect sync
rebuilds current state and matching counts; it can restore a prepared question's missed
Start timer using the existing remaining budget. This is not general multi-worker timer
failover. Non-map image answers also validate SQL current question/stage/presentation,
so an obsolete Redis QUESTION cannot admit a prepared/skipped/closed answer.

Layouts pin current authenticated resources across Start, reuse decoded bytes and disable
controls while local content is unavailable, including after Start anyway. Retry after Start
never grants a new deadline. Hosts display prompt text/images for all six types. Live
players hide prompt images and show prompt text only for image-free non-map questions;
option images retain labels and map canvas clues remain visible. Hidden prompt resources
still decode in the current scope, but player readiness excludes their DOM render slot.
Results reuse the current scope, while recaps fetch one expanded question on demand.
Canvas clues draw in a fixed 144 CSS-pixel band above the 360-pixel geography viewport;
readiness requires the actual draw, and input rejects the band before translating map
coordinates. Downloaded HTML reports embed visible images as deduplicated WebP data URLs
with local SVG references, after checking presentation/reveal visibility. These paths are
implemented.
