"""
Phase 5 — python-socketio WebSocket gateway.

Handles all real-time game communication between Host and Player clients.

Architecture notes:
- Each game room maps to a socket.io room named by its 6-char room code.
- Host sockets additionally join a "{room_code}:host" room for host-only events.
- Each player's socket joins a "user:{user_id}" room so the server can send
  personalised payloads (e.g. their score/rank) without exposing other players'
  data to the whole room.
- In-memory dicts track per-sid context, question timers, and host-abandon tasks.
  These are per-process; with the Redis manager, socket.io routes events correctly
  across instances while local task bookkeeping stays on the owning process.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

import socketio
import structlog

from ..config import settings
from ..database import AsyncSessionLocal
from ..models.game import Question
from ..models.session import GameSession
from ..redis_client import get_redis
from ..services import (
    game_service,
    ranking,
    map_selection,
    map_submission,
    score_projection,
)
from ..services import state_service as state
from ..services.auth_service import get_user_by_id
from . import events as E
from .middleware import authenticate_socket

logger = structlog.get_logger()

_HOST_GRACE_SECONDS = 300  # 5-minute host-disconnect grace period

# ---------------------------------------------------------------------------
# Server instantiation
# ---------------------------------------------------------------------------

# Use the Redis pubsub manager only in production (multi-instance scaling).
# In development the in-memory manager is simpler and more reliable — the
# AsyncRedisManager's pubsub listener drops connections under idle load, which
# silently breaks room-targeted emits.
_client_manager = (
    None if settings.is_development else socketio.AsyncRedisManager(settings.REDIS_URL)
)

sio = socketio.AsyncServer(
    async_mode="asgi",
    cors_allowed_origins=settings.cors_origins_list,
    client_manager=_client_manager,
    logger=False,
    engineio_logger=False,
)
socket_app = socketio.ASGIApp(sio, socketio_path="socket.io")

# ---------------------------------------------------------------------------
# Per-process in-memory state
# ---------------------------------------------------------------------------

# sid → {user_id, role, room_code, session_id}
_sid_ctx: dict[str, dict[str, Any]] = {}

# session_id → asyncio.Task (host disconnect abandon countdown)
_abandon_tasks: dict[str, asyncio.Task] = {}  # type: ignore[type-arg]

# session_id → asyncio.Task (question time-limit countdown)
_timer_tasks: dict[str, asyncio.Task] = {}  # type: ignore[type-arg]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


@asynccontextmanager
async def _db():
    """Async DB session with auto-commit / auto-rollback."""
    async with AsyncSessionLocal() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


def _host_room(room_code: str) -> str:
    return f"{room_code}:host"


def _user_room(user_id: str) -> str:
    return f"user:{user_id}"


def _question_payload(q: Question, number: int, total: int) -> dict:
    """Build the client-safe NEW_QUESTION payload (no answer_data)."""
    payload: dict = {
        "questionId": q.id,
        "type": q.type,
        "gradingType": q.grading_type,
        "prompt": q.prompt,
        "config": q.config,
        "timeLimitSeconds": q.time_limit_seconds,
        "pointsValue": q.points_value,
        "orderIndex": q.order_index,
        "questionNumber": number,
        "totalQuestions": total,
        "media": q.media,
    }
    if q.type == "fill_in_the_blank":
        payload["editDistance"] = q.answer_data.get("editDistance", 0)
    return payload


async def _host_question_payload(db, current_q: dict | None) -> dict | None:
    """Convert the compact Redis current-question record into a full client payload."""
    if not current_q:
        return None
    question = await db.get(Question, current_q["question_id"])
    if not question:
        return None
    from ..services.media_preparation import required

    if required(question):
        return None  # durable media sync supplies exposure-checked full payloads
    payload = _question_payload(
        question, current_q["question_number"], current_q["total_questions"]
    )
    payload["startedAt"] = current_q[
        "started_at"
    ]  # ISO timestamp so client can compute remaining time
    return payload


def _answer_reveal(q: Question) -> dict:
    """
    Derive a client-safe correct-answer reveal from answer_data.
    answer_data is NEVER forwarded directly — only derived facts are sent.
    """
    if q.type == "map_selection":
        return map_selection.reveal(q.grading_type, q.answer_data)
    if q.grading_type == "COMPLETENESS":
        return {"type": "completeness"}
    if q.type == "multiple_choice":
        pts: list[int] = q.answer_data.get("answer_points", [])
        correct = [i for i, p in enumerate(pts) if p >= q.points_value]
        return {"type": "multiple_choice", "correctIndices": correct}
    if q.type == "true_false":
        pts_map: dict = q.answer_data.get("answer_points", {})
        correct_true = pts_map.get("true", 0) >= q.points_value
        return {"type": "true_false", "correctValue": correct_true}
    if q.type == "fill_in_the_blank":
        return {
            "type": "fill_in_the_blank",
            "acceptedAnswers": q.answer_data.get("acceptedAnswers", []),
            "editDistance": q.answer_data.get("editDistance", 0),
        }
    if q.type == "multi_select":
        return {
            "type": "multi_select",
            "answerPoints": q.answer_data.get("answer_points", []),
        }
    if q.type == "ranking":
        return ranking.reveal(q.answer_data)
    return {}


async def _emit_error(sid: str, message: str) -> None:
    await sio.emit(E.ERROR, {"message": message}, to=sid)


# ---------------------------------------------------------------------------
# Background tasks
# ---------------------------------------------------------------------------


async def _question_timer_task(
    session_id: str,
    room_code: str,
    question_id: int,
    seconds: float,
) -> None:
    """Fire ANSWER_PHASE_ENDED to the host when the question time limit expires,
    then auto-lock the question after a short pause."""
    try:
        await asyncio.sleep(seconds)
        redis = await get_redis()
        answered = await state.get_answered_count(redis, session_id, question_id)
        total = await state.get_player_count(redis, session_id)
        await sio.emit(
            E.ANSWER_PHASE_ENDED,
            {
                "questionId": question_id,
                "answeredCount": answered,
                "totalPlayers": total,
            },
            to=_host_room(room_code),
        )
        logger.info(
            "question_timer_expired", session_id=session_id, question_id=question_id
        )

        # Brief pause so any in-flight answers can land, then auto-lock
        await asyncio.sleep(0.5)
        room_state = await state.get_room_state(redis, room_code)
        if (
            room_state
            and room_state.get("question_phase") == "QUESTION"
            and not room_state.get("question_locked")
        ):
            current_q = await state.get_current_question(redis, session_id)
            if current_q and current_q["question_id"] == question_id:
                room_state["question_locked"] = True
                room_state["timer_remaining_seconds"] = 0.0
                await state.set_room_state(redis, room_code, room_state)
                await sio.emit(
                    E.QUESTION_LOCKED,
                    {"questionId": question_id, "remainingSeconds": 0.0},
                    to=room_code,
                )
                logger.info(
                    "question_auto_locked",
                    session_id=session_id,
                    question_id=question_id,
                )
    except asyncio.CancelledError:
        pass
    except Exception:
        logger.exception(
            "question_timer_task_error", session_id=session_id, question_id=question_id
        )
    finally:
        # Only remove our own entry. task.cancel() is async — the CancelledError
        # is delivered at the next yield, which may be after a replacement task has
        # already been stored under the same session_id. A blind pop() here would
        # evict the new task, making it impossible to cancel later and allowing
        # this timer to fire ANSWER_PHASE_ENDED for the wrong question.
        if _timer_tasks.get(session_id) is asyncio.current_task():
            _timer_tasks.pop(session_id, None)


async def _auto_unlock_for_host(
    redis, session_id: str, room_code: str, room_state: dict
) -> None:
    """Unlock a question that was auto-locked because the host disconnected.
    Only fires when room_state carries question_locked_by_disconnect=True.
    Mutates room_state in-place and persists it."""
    if not room_state.get("question_locked_by_disconnect"):
        return

    remaining: float = room_state.pop("timer_remaining_seconds", 0.0)
    room_state.pop("question_locked_by_disconnect", None)
    room_state["question_locked"] = False

    current_q = await state.get_current_question(redis, session_id)

    if current_q and remaining > 0:
        virtual_start = datetime.now(timezone.utc) - timedelta(
            seconds=current_q["time_limit_seconds"] - remaining
        )
        await state.set_current_question(
            redis,
            session_id,
            current_q["question_id"],
            virtual_start,
            current_q["time_limit_seconds"],
            current_q["question_number"],
            current_q["total_questions"],
        )
        task = asyncio.ensure_future(
            _question_timer_task(
                session_id, room_code, current_q["question_id"], remaining
            )
        )
        _timer_tasks[session_id] = task

    await state.set_room_state(redis, room_code, room_state)

    if current_q:
        await sio.emit(
            E.QUESTION_UNLOCKED,
            {"questionId": current_q["question_id"], "remainingSeconds": remaining},
            to=room_code,
        )
        logger.info(
            "question_auto_unlocked_host_reconnect",
            session_id=session_id,
            remaining_seconds=remaining,
        )


async def _host_abandon_task(session_id: str, room_code: str) -> None:
    """Abandon the game if the host does not reconnect within the grace period."""
    try:
        await asyncio.sleep(_HOST_GRACE_SECONDS)
        async with _db() as db:
            redis = await get_redis()
            session = await db.get(GameSession, session_id)
            session = await map_submission.lock_session(db, session_id)
            if (
                session
                and session.status == "IN_PROGRESS"
                and session.host_connection_id is None
            ):
                await game_service.abandon_game(db, redis, session)
                await sio.emit(E.GAME_ABANDONED, {}, to=room_code)
                logger.warning("game_abandoned_host_timeout", session_id=session_id)
    except asyncio.CancelledError:
        pass
    finally:
        _abandon_tasks.pop(session_id, None)


# ---------------------------------------------------------------------------
# connect / disconnect
# ---------------------------------------------------------------------------


def _client_ip(environ: dict) -> str:
    """Extract real client IP from the environ python-socketio passes to connect handlers.

    python-socketio uses a WSGI-style environ dict (HTTP_* headers, REMOTE_ADDR)
    even in ASGI mode. Fall back to ASGI scope fields in case that changes.
    """
    # WSGI-style: nginx sets X-Real-IP which becomes HTTP_X_REAL_IP
    for key in ("HTTP_X_FORWARDED_FOR", "HTTP_X_REAL_IP"):
        val = environ.get(key, "")
        if val:
            return val.split(",")[0].strip()
    # WSGI-style direct address
    remote = environ.get("REMOTE_ADDR", "")
    if remote:
        return remote
    # ASGI scope fallback: headers as list of (bytes, bytes)
    for name, value in environ.get("headers", []):
        name_b = name if isinstance(name, bytes) else name.encode()
        if name_b.lower() in (b"x-forwarded-for", b"x-real-ip"):
            val = value.decode() if isinstance(value, bytes) else value
            return val.split(",")[0].strip()
    # ASGI scope fallback: client tuple
    client = environ.get("client")
    if client:
        return client[0]
    return "unknown"


_WS_RATE_LIMIT = 10  # max connections per window
_WS_RATE_WINDOW = 10  # seconds


@sio.event
async def connect(sid: str, _environ: dict, auth: dict | None) -> bool | None:
    """
    Authenticate the connecting socket.  The client must pass a valid JWT:
        const socket = io({ auth: { token: accessToken } });
    Returns False to reject the connection.
    """
    # Rate-limit WebSocket connections per IP using Redis (production only —
    # in dev all traffic shares a Docker-internal IP, which would trip the limit).
    # Bypass: if STRESS_TEST_KEY is set and the auth dict carries a matching
    # stress_key, skip rate limiting for this connection.
    if not settings.is_development:
        _stress_bypass = (
            bool(settings.STRESS_TEST_KEY)
            and isinstance(auth, dict)
            and auth.get("stress_key") == settings.STRESS_TEST_KEY
        )
        if not _stress_bypass:
            try:
                ip = _client_ip(_environ)
                redis = await get_redis()
                rate_key = f"ws_rate:{ip}"
                count = await redis.incr(rate_key)
                if count == 1:
                    await redis.expire(rate_key, _WS_RATE_WINDOW)
                if count > _WS_RATE_LIMIT:
                    logger.warning("socket_rate_limited", ip=ip, count=count)
                    return False
            except Exception:
                # Redis unavailable — skip rate limit and let JWT auth decide.
                logger.warning(
                    "ws_rate_limit_redis_error",
                    reason="Redis unavailable, skipping rate limit",
                )

    async with _db() as db:
        try:
            user = await authenticate_socket(auth, db)
        except ValueError as exc:
            logger.warning("socket_auth_failed", reason=str(exc))
            return False

    await sio.save_session(sid, {"user_id": user.id})
    logger.info("socket_connected", sid=sid, user_id=user.id)


@sio.event
async def disconnect(sid: str) -> None:
    ctx = _sid_ctx.pop(sid, None)
    if not ctx:
        return

    room_code = ctx["room_code"]
    session_id = ctx["session_id"]
    user_id = ctx["user_id"]
    role = ctx["role"]

    redis = await get_redis()

    if role == "HOST":
        if await _map_host_disconnected(sid, ctx):
            return
        room_state = await state.get_room_state(redis, room_code)
        if room_state and room_state.get("status") == "IN_PROGRESS":
            # Auto-lock the active question so the timer pauses while the host is away
            if room_state.get("question_phase") == "QUESTION" and not room_state.get(
                "question_locked"
            ):
                current_q = await state.get_current_question(redis, session_id)
                if current_q:
                    async with _db() as map_db:
                        map_question = await map_db.get(
                            Question, current_q["question_id"]
                        )
                    if map_question and map_question.type == "map_selection":
                        current_q = None
                if current_q:
                    started_at = datetime.fromisoformat(current_q["started_at"])
                    if started_at.tzinfo is None:
                        started_at = started_at.replace(tzinfo=timezone.utc)
                    elapsed = (datetime.now(timezone.utc) - started_at).total_seconds()
                    remaining = max(0.0, current_q["time_limit_seconds"] - elapsed)

                    timer = _timer_tasks.pop(session_id, None)
                    if timer:
                        timer.cancel()

                    room_state["question_locked"] = True
                    room_state["timer_remaining_seconds"] = remaining
                    room_state["question_locked_by_disconnect"] = True
                    await state.set_room_state(redis, room_code, room_state)

                    await sio.emit(
                        E.QUESTION_LOCKED,
                        {
                            "questionId": current_q["question_id"],
                            "remainingSeconds": remaining,
                        },
                        to=room_code,
                    )
                    logger.info(
                        "question_auto_locked_host_disconnect",
                        session_id=session_id,
                        remaining_seconds=remaining,
                    )

            abandon_at = (
                datetime.now(timezone.utc) + timedelta(seconds=_HOST_GRACE_SECONDS)
            ).isoformat()
            await sio.emit(E.HOST_DISCONNECTED, {"abandonAt": abandon_at}, to=room_code)
            task = asyncio.create_task(_host_abandon_task(session_id, room_code))
            _abandon_tasks[session_id] = task
            logger.warning("host_disconnected_grace_started", session_id=session_id)
    else:
        updated = await state.set_player_connected(
            redis, session_id, user_id, False, connection_id=sid
        )
        if not updated:
            return  # A superseded socket must not remove the current player from the UI.
        player_count = await state.get_player_count(redis, session_id)
        await sio.emit(
            E.PLAYER_LEFT,
            {"userId": user_id, "playerCount": player_count},
            to=_host_room(room_code),
        )
        from .media_gateway import refresh_counts

        await refresh_counts(session_id, room_code)
        logger.info("player_disconnected", user_id=user_id, room=room_code)


# ---------------------------------------------------------------------------
# JOIN_ROOM — initial join
# ---------------------------------------------------------------------------


@sio.on(E.JOIN_ROOM)
async def on_join_room(sid: str, data: dict) -> None:
    """
    data = {"room_code": str, "role": "HOST" | "PLAYER"}
    Validates access, registers the socket in the appropriate rooms, and
    emits SYNC_STATE back to the joining client.
    """
    session_data = await sio.get_session(sid)
    user_id: str = session_data.get("user_id", "")

    room_code = str(data.get("room_code", "")).upper().strip()
    role = str(data.get("role", "")).upper()

    if not room_code or role not in ("HOST", "PLAYER"):
        await _emit_error(sid, "Invalid join_room payload")
        return

    async with _db() as db:
        redis = await get_redis()
        user = await get_user_by_id(db, user_id)
        if not user:
            await _emit_error(sid, "User not found")
            return

        try:
            session, room_state = await game_service.get_session_by_code(
                db, redis, room_code
            )
        except Exception as exc:
            await _emit_error(sid, str(exc))
            return

        if role == "HOST":
            if user.id != session.host_user_id and user.role != "ADMIN":
                await _emit_error(sid, "Not authorised as host for this session")
                return

            # Cancel any pending abandon grace period
            task = _abandon_tasks.pop(session.id, None)
            if task:
                task.cancel()

            await sio.enter_room(sid, room_code)
            await sio.enter_room(sid, _host_room(room_code))
            _sid_ctx[sid] = {
                "user_id": user.id,
                "role": "HOST",
                "room_code": room_code,
                "session_id": session.id,
            }

            await _map_host_connected(sid, session.id, room_code, room_state)
            if room_state:
                room_state["host_sid"] = sid
                await state.set_room_state(redis, room_code, room_state)
                await _auto_unlock_for_host(redis, session.id, room_code, room_state)

            players = await state.get_all_players(redis, session.id)
            current_q = await state.get_current_question(redis, session.id)
            current_q_payload = await _host_question_payload(db, current_q)
            if current_q_payload:
                current_q_payload["sessionId"] = session.id
            question_locked = (
                room_state.get("question_locked", False) if room_state else False
            )
            timer_remaining = (
                room_state.get("timer_remaining_seconds") if room_state else None
            )

            await sio.emit(
                E.SYNC_STATE,
                {
                    "role": "HOST",
                    "status": session.status,
                    "questionPhase": room_state.get("question_phase")
                    if room_state
                    else None,
                    "questionIndex": room_state.get("question_index", -1)
                    if room_state
                    else -1,
                    "players": players,
                    "playerCount": len(players),
                    "currentQuestion": current_q_payload,
                    "questionLocked": question_locked,
                    "timerRemainingSeconds": timer_remaining,
                },
                to=sid,
            )
            logger.info("host_joined", sid=sid, room=room_code, session_id=session.id)

        else:  # PLAYER
            if session.status not in ("LOBBY", "IN_PROGRESS"):
                await _emit_error(sid, "This game is not accepting players")
                return

            try:
                display_name = await game_service.authorise_player(db, user, session)
            except Exception as exc:
                await _emit_error(sid, str(exc))
                return

            existing = await state.get_player(redis, session.id, user.id)
            if existing:
                await state.set_player_connected(
                    redis, session.id, user.id, True, connection_id=sid
                )
            else:
                initial_score = await score_projection.snapshot(db, session.id, user.id)
                await state.add_player(
                    redis,
                    session.id,
                    user.id,
                    display_name,
                    is_guest=(user.role == "GUEST"),
                    room_code=room_code,
                    score=initial_score["total"],
                    score_revision=initial_score["scoreRevision"],
                    connection_id=sid,
                )

            await sio.enter_room(sid, room_code)
            await sio.enter_room(sid, _user_room(user.id))
            _sid_ctx[sid] = {
                "user_id": user.id,
                "role": "PLAYER",
                "room_code": room_code,
                "session_id": session.id,
            }

            player_count = await state.get_player_count(redis, session.id)
            player_data = await state.get_player(redis, session.id, user.id)
            current_q = await state.get_current_question(redis, session.id)

            # Notify host of the new player
            await sio.emit(
                E.PLAYER_JOINED,
                {
                    "userId": user.id,
                    "displayName": display_name,
                    "playerCount": player_count,
                },
                to=_host_room(room_code),
            )

            has_answered = False
            if current_q:
                has_answered = await state.has_answered(
                    redis, session.id, current_q["question_id"], user.id
                )

            question_phase = room_state.get("question_phase") if room_state else None
            question_locked = (
                room_state.get("question_locked", False) if room_state else False
            )

            await sio.emit(
                E.SYNC_STATE,
                {
                    "role": "PLAYER",
                    "questionPhase": session.question_stage,
                    "status": session.status,
                    "playerCount": player_count,
                    "yourScore": player_data.get("score", 0) if player_data else 0,
                    "currentQuestion": current_q,
                    "hasAnswered": has_answered,
                    "questionLocked": question_locked,
                },
                to=sid,
            )

            # Late-join: if a question is actively open and not locked, push it to
            # this player with the remaining time so they can answer immediately.
            if (
                session.status == "IN_PROGRESS"
                and question_phase == "QUESTION"
                and not question_locked
                and current_q
                and not has_answered
            ):
                question = await db.get(Question, current_q["question_id"])
                if (
                    question
                    and question.type != "map_selection"
                    and not question.image_bindings
                ):
                    started_at = datetime.fromisoformat(current_q["started_at"])
                    if started_at.tzinfo is None:
                        started_at = started_at.replace(tzinfo=timezone.utc)
                    elapsed = int(
                        (datetime.now(timezone.utc) - started_at).total_seconds()
                    )
                    remaining = max(5, current_q["time_limit_seconds"] - elapsed)
                    payload = _question_payload(
                        question,
                        current_q["question_number"],
                        current_q["total_questions"],
                    )
                    payload["timeLimitSeconds"] = remaining
                    await sio.emit(E.NEW_QUESTION, payload, to=sid)

            await state.refresh_room_ttl(redis, room_code)
            logger.info("player_joined", sid=sid, room=room_code, user_id=user.id)

    await _sync_map(sid)


# ---------------------------------------------------------------------------
# REJOIN_ROOM — reconnection after network interruption
# ---------------------------------------------------------------------------


@sio.on(E.REJOIN_ROOM)
async def on_rejoin_room(sid: str, data: dict) -> None:
    """
    data = {"room_code": str}
    Re-establishes room membership using the JWT already validated at connect time.
    Role is inferred from the session (host_user_id comparison).
    """
    session_data = await sio.get_session(sid)
    user_id: str = session_data.get("user_id", "")

    room_code = str(data.get("room_code", "")).upper().strip()
    if not room_code or not user_id:
        await _emit_error(sid, "Invalid rejoin_room payload")
        return

    async with _db() as db:
        redis = await get_redis()
        user = await get_user_by_id(db, user_id)
        if not user:
            await _emit_error(sid, "User not found")
            return

        try:
            session, room_state = await game_service.get_session_by_code(
                db, redis, room_code
            )
        except Exception as exc:
            await _emit_error(sid, str(exc))
            return

        is_host = user.id == session.host_user_id or user.role == "ADMIN"

        if is_host:
            task = _abandon_tasks.pop(session.id, None)
            if task:
                task.cancel()
                logger.info("host_reconnected_abandon_cancelled", session_id=session.id)

            await sio.enter_room(sid, room_code)
            await sio.enter_room(sid, _host_room(room_code))
            _sid_ctx[sid] = {
                "user_id": user.id,
                "role": "HOST",
                "room_code": room_code,
                "session_id": session.id,
            }

            await _map_host_connected(sid, session.id, room_code, room_state)
            if room_state:
                room_state["host_sid"] = sid
                await state.set_room_state(redis, room_code, room_state)
                await _auto_unlock_for_host(redis, session.id, room_code, room_state)

            players = await state.get_all_players(redis, session.id)
            current_q = await state.get_current_question(redis, session.id)
            current_q_payload = await _host_question_payload(db, current_q)
            if current_q_payload:
                current_q_payload["sessionId"] = session.id
            question_locked = (
                room_state.get("question_locked", False) if room_state else False
            )
            timer_remaining = (
                room_state.get("timer_remaining_seconds") if room_state else None
            )

            await sio.emit(
                E.SYNC_STATE,
                {
                    "role": "HOST",
                    "status": session.status,
                    "questionPhase": room_state.get("question_phase")
                    if room_state
                    else None,
                    "questionIndex": room_state.get("question_index", -1)
                    if room_state
                    else -1,
                    "players": players,
                    "playerCount": len(players),
                    "currentQuestion": current_q_payload,
                    "questionLocked": question_locked,
                    "timerRemainingSeconds": timer_remaining,
                },
                to=sid,
            )
            logger.info("host_rejoined", sid=sid, room=room_code, session_id=session.id)

        else:
            player_data = await state.get_player(redis, session.id, user.id)
            if not player_data:
                # Redis was flushed — re-authorise and re-add the player
                try:
                    display_name = await game_service.authorise_player(
                        db, user, session
                    )
                except Exception as exc:
                    await _emit_error(sid, str(exc))
                    return
                initial_score = await score_projection.snapshot(db, session.id, user.id)
                await state.add_player(
                    redis,
                    session.id,
                    user.id,
                    display_name,
                    is_guest=(user.role == "GUEST"),
                    room_code=room_code,
                    score=initial_score["total"],
                    score_revision=initial_score["scoreRevision"],
                    connection_id=sid,
                )
                player_data = await state.get_player(redis, session.id, user.id)
            else:
                await state.set_player_connected(
                    redis, session.id, user.id, True, connection_id=sid
                )

            await sio.enter_room(sid, room_code)
            await sio.enter_room(sid, _user_room(user.id))
            _sid_ctx[sid] = {
                "user_id": user.id,
                "role": "PLAYER",
                "room_code": room_code,
                "session_id": session.id,
            }

            current_q = await state.get_current_question(redis, session.id)
            has_answered = False
            if current_q:
                has_answered = await state.has_answered(
                    redis, session.id, current_q["question_id"], user.id
                )

            player_count = await state.get_player_count(redis, session.id)
            question_locked = (
                room_state.get("question_locked", False) if room_state else False
            )

            await sio.emit(
                E.SYNC_STATE,
                {
                    "role": "PLAYER",
                    "questionPhase": session.question_stage,
                    "status": session.status,
                    "playerCount": player_count,
                    "yourScore": player_data.get("score", 0) if player_data else 0,
                    "currentQuestion": current_q,
                    "hasAnswered": has_answered,
                    "questionLocked": question_locked,
                },
                to=sid,
            )

        await state.refresh_room_ttl(redis, room_code)
        logger.info(
            "client_rejoined", sid=sid, room=room_code, user_id=user_id, is_host=is_host
        )

    await _sync_map(sid)


# ---------------------------------------------------------------------------
# HOST_ADVANCE — host drives all phase transitions
# ---------------------------------------------------------------------------


@sio.on(E.HOST_ADVANCE)
async def on_host_advance(sid: str, _data: dict) -> None:
    """
    The host sends HOST_ADVANCE to move the game forward.

    State machine:
      question_phase == None (LOBBY)  →  start game, emit NEW_QUESTION (phase → QUESTION)
      question_phase == "QUESTION"    →  show results, emit QUESTION_RESULTS (phase → RESULTS)
      question_phase == "RESULTS"     →  next question or end game (phase → QUESTION | COMPLETED)
    """
    try:
        await _on_host_advance_impl(sid, _data)
    except Exception:
        logger.exception("host_advance_unhandled_error", sid=sid)


async def _on_host_advance_impl(sid: str, data: dict) -> None:
    await _drive_session(sid, data)


# ---------------------------------------------------------------------------
# SUBMIT_ANSWER — player submits their answer
# ---------------------------------------------------------------------------


@sio.on(E.SUBMIT_ANSWER)
async def on_submit_answer(sid: str, data: dict) -> None:
    """
    data = {"question_id": int, "answer_data": dict, "answer_time_ms": int | None}
    Scores the answer, persists to MySQL, updates Redis, and notifies client + host.
    """
    if await _maybe_map_submit(sid, data):
        return

    ctx = _sid_ctx.get(sid)
    if not ctx or ctx["role"] != "PLAYER":
        return

    user_id = ctx["user_id"]
    room_code = ctx["room_code"]
    session_id = ctx["session_id"]

    question_id = data.get("question_id")
    answer_data = data.get("answer_data") or {}
    answer_time_ms = data.get("answer_time_ms")

    if not isinstance(question_id, int):
        await _emit_error(sid, "question_id must be an integer")
        return

    async with _db() as db:
        redis = await get_redis()

        room_state = await state.get_room_state(redis, room_code)
        if not room_state or room_state.get("question_phase") != "QUESTION":
            if settings.is_stress_test_mode:
                logger.warning(
                    "submit_answer_no_active_question",
                    sid=sid,
                    session_id=session_id,
                    phase=room_state.get("question_phase") if room_state else None,
                )
            await _emit_error(sid, "No active question")
            return

        if room_state.get("question_locked"):
            await _emit_error(sid, "Question is locked")
            return

        current_q_state = await state.get_current_question(redis, session_id)
        if not current_q_state or current_q_state["question_id"] != question_id:
            if settings.is_stress_test_mode:
                logger.warning(
                    "submit_answer_question_mismatch",
                    sid=sid,
                    session_id=session_id,
                    expected=current_q_state["question_id"]
                    if current_q_state
                    else None,
                    received=question_id,
                )
            await _emit_error(sid, "Question ID does not match the active question")
            return

        # Idempotent: acknowledge but don't double-score
        if await state.has_answered(redis, session_id, question_id, user_id):
            await sio.emit(
                E.ANSWER_RECEIVED,
                {"questionId": question_id, "alreadyAnswered": True},
                to=sid,
            )
            return

        session = await db.get(GameSession, session_id)
        if not session or session.status != "IN_PROGRESS":
            await _emit_error(sid, "Session is not in progress")
            return

        question = await db.get(Question, question_id)
        if not question:
            await _emit_error(sid, "Question not found")
            return

        if question.type == "multi_select":
            indices = answer_data.get("selectedIndices")
            if not isinstance(indices, list) or not all(
                isinstance(i, int) for i in indices
            ):
                await _emit_error(
                    sid,
                    "multi_select answer must include selectedIndices as a list of integers",
                )
                return
            num_opts = len(question.config.get("options", []))
            if any(not (0 <= i < num_opts) for i in indices):
                await _emit_error(
                    sid, "selectedIndices contains an out-of-bounds index"
                )
                return

        if question.type == "ranking" and not ranking.is_valid_order(
            answer_data.get("order"), len(question.config.get("items", []))
        ):
            await _emit_error(
                sid,
                "ranking answer must include order as a permutation of the item indices",
            )
            return

        try:
            result, projection = await game_service.record_answer(
                db, redis, session_id, user_id, question, answer_data, answer_time_ms
            )
        except ValueError as exc:
            await _emit_error(sid, str(exc))
            return

        total_score = projection["total"]

        # Notify the answering player
        await sio.emit(
            E.ANSWER_RECEIVED,
            {
                "questionId": question_id,
                "isCorrect": result.is_correct,
                "pointsAwarded": result.points_awarded,
                "totalScore": total_score,
            },
            to=sid,
        )

        # Notify host of updated answer count
        if "totalPlayers" not in projection:
            return  # SQL is committed; a later reconnect/results repairs the cache.
        answered_count = len(projection["answered"])
        player_count = projection["totalPlayers"]
        await sio.emit(
            E.ANSWER_STATUS,
            {
                "userId": user_id,
                "sessionId": session_id,
                "questionId": question_id,
                "scoreRevision": projection["scoreRevision"],
                "answeredCount": answered_count,
                "totalPlayers": player_count,
            },
            to=_host_room(room_code),
        )

        # If all players have answered, notify host immediately (cancel timer)
        if player_count > 0 and answered_count >= player_count:
            timer = _timer_tasks.pop(session_id, None)
            if timer:
                timer.cancel()
            await sio.emit(
                E.ANSWER_PHASE_ENDED,
                {
                    "questionId": question_id,
                    "answeredCount": answered_count,
                    "totalPlayers": player_count,
                    "allAnswered": True,
                },
                to=_host_room(room_code),
            )

        await state.refresh_room_ttl(redis, room_code)
        _ans_log: dict = {
            "session_id": session_id,
            "user_id": user_id,
            "question_id": question_id,
            "is_correct": result.is_correct,
        }
        if settings.is_stress_test_mode:
            _ans_log["points_awarded"] = result.points_awarded
            _ans_log["answer_time_ms"] = answer_time_ms
        logger.info("answer_recorded", **_ans_log)


# ---------------------------------------------------------------------------
# HOST_LOCK_QUESTION — host closes answer submission for the current question
# ---------------------------------------------------------------------------


@sio.on(E.HOST_LOCK_QUESTION)
async def on_lock_question(sid: str, _data: dict) -> None:
    """
    Toggles question_locked in room state. Also pauses/resumes the server-side
    timer task so that locking stops the countdown and unlocking resumes it.
    """
    try:
        await _on_lock_question_impl(sid, _data)
    except Exception:
        logger.exception("lock_question_unhandled_error", sid=sid)


async def _on_lock_question_impl(sid: str, data: dict) -> None:
    if await _map_lock_command(sid, data):
        return
    ctx = _sid_ctx.get(sid)
    if not ctx or ctx["role"] != "HOST":
        return

    room_code = ctx["room_code"]
    session_id = ctx["session_id"]

    redis = await get_redis()
    room_state = await state.get_room_state(redis, room_code)

    if not room_state or room_state.get("question_phase") != "QUESTION":
        return

    current_q = await state.get_current_question(redis, session_id)
    if not current_q:
        return

    new_locked = not room_state.get("question_locked", False)
    room_state["question_locked"] = new_locked

    if new_locked:
        started_at = datetime.fromisoformat(current_q["started_at"])
        if started_at.tzinfo is None:
            started_at = started_at.replace(tzinfo=timezone.utc)
        elapsed = (datetime.now(timezone.utc) - started_at).total_seconds()
        remaining = max(0.0, current_q["time_limit_seconds"] - elapsed)
        room_state["timer_remaining_seconds"] = remaining

        timer = _timer_tasks.pop(session_id, None)
        if timer:
            timer.cancel()

        await state.set_room_state(redis, room_code, room_state)
        await sio.emit(
            E.QUESTION_LOCKED,
            {"questionId": current_q["question_id"], "remainingSeconds": remaining},
            to=room_code,
        )
        logger.info(
            "question_locked_by_host",
            session_id=session_id,
            question_id=current_q["question_id"],
            remaining_seconds=remaining,
        )
    else:
        remaining = room_state.pop("timer_remaining_seconds", 0.0)

        if remaining > 0:
            # Shift started_at forward so that the next lock recomputes remaining
            # correctly, regardless of how long this question has been paused.
            # Invariant: now - started_at == time_limit - remaining (active elapsed).
            virtual_start = datetime.now(timezone.utc) - timedelta(
                seconds=current_q["time_limit_seconds"] - remaining
            )
            await state.set_current_question(
                redis,
                session_id,
                current_q["question_id"],
                virtual_start,
                current_q["time_limit_seconds"],
                current_q["question_number"],
                current_q["total_questions"],
            )

        await state.set_room_state(redis, room_code, room_state)

        if remaining > 0:
            task = asyncio.ensure_future(
                _question_timer_task(
                    session_id, room_code, current_q["question_id"], remaining
                )
            )
            _timer_tasks[session_id] = task

        await sio.emit(
            E.QUESTION_UNLOCKED,
            {"questionId": current_q["question_id"], "remainingSeconds": remaining},
            to=room_code,
        )
        logger.info(
            "question_unlocked_by_host",
            session_id=session_id,
            question_id=current_q["question_id"],
            remaining_seconds=remaining,
        )


# Map handlers share the authenticated socket context, but keep ledger transactions SQL-only.
from .map_gateway import (  # noqa: E402
    maybe_submit as _maybe_map_submit,
    drive as _drive_session,
    lock_command as _map_lock_command,
    answer_status as _map_answer_status,
    readiness as _map_readiness,
    sync_map as _sync_map,
    host_sync as _map_host_sync,
    host_connected as _map_host_connected,
    host_disconnected as _map_host_disconnected,
)

sio.on(E.GET_MAP_ANSWER_STATUS)(_map_answer_status)
sio.on(E.MAP_READINESS)(_map_readiness)
sio.on(E.GET_MAP_HOST_SYNC)(_map_host_sync)
from .map_gateway import retry_preparation as _map_retry_preparation  # noqa: E402

sio.on(E.MAP_RETRY_PREPARATION)(_map_retry_preparation)

from . import media_gateway as _media  # noqa: E402

sio.on(E.MEDIA_READINESS)(_media.readiness)
sio.on(E.GET_MEDIA_HOST_SYNC)(_media.sync)
sio.on(E.GET_MEDIA_SYNC)(_media.sync)
sio.on(E.MEDIA_COMMAND)(_media.command)
sio.on(E.MEDIA_RETRY_PREPARATION)(_media.retry_preparation)
