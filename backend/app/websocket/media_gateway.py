"""Media transport shared by maps and image-bearing legacy questions."""

import asyncio
from datetime import datetime, timezone

from sqlalchemy import select

from ..database import AsyncSessionLocal
from ..models.game import Question
from ..models.map_submission import MapQuestionPhase
from ..redis_client import get_redis
from ..services import (
    media_preparation as media,
    map_submission as ledger,
    image_service,
)
from . import events as E


def gateway():
    from . import gateway as g

    return g


async def load(db, session):
    questions = list(
        await db.scalars(
            select(Question)
            .where(Question.game_id == session.game_id)
            .order_by(Question.order_index, Question.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    )
    await image_service.load_current_bindings(db, questions)
    question = next((q for q in questions if q.id == session.current_question_id), None)
    presentation = await media.current(db, session)
    at = await ledger.now(db)
    snapshot = media.snapshot(session, presentation, at)
    phase = (
        await ledger.current(
            db, MapQuestionPhase, session_id=session.id, question_id=question.id
        )
        if question and question.type == "map_selection"
        else None
    )
    payload = None
    if question:
        payload = {
            **gateway()._question_payload(
                question, questions.index(question) + 1, len(questions)
            ),
            **media.public(snapshot),
        }
        if phase:
            payload.update(ledger.snapshot(phase, question, at))
        if presentation and presentation.skipped:
            payload["media"] = {}
    return questions, question, presentation, phase, snapshot, payload


async def project(redis, snapshot, payload, room_code, questions):
    question_state = None
    if payload:
        question_state = {
            "question_id": payload["questionId"],
            "started_at": payload.get("startedAt"),
            "time_limit_seconds": payload["timeLimitSeconds"],
            "question_number": payload["questionNumber"],
            "total_questions": payload["totalQuestions"],
        }
    return await media.project(
        redis,
        snapshot,
        room_code,
        question_state,
        {
            "question_ids": [q.id for q in questions],
            "question_index": next(
                (i for i, q in enumerate(questions) if q.id == snapshot["questionId"]),
                -1,
            ),
        },
    )


async def readiness(sid, data):
    g = gateway()
    ctx = g._sid_ctx.get(sid, {})
    if (
        not isinstance(data, dict)
        or ctx.get("role") not in ("PLAYER", "HOST")
        or data.get("sessionId") != ctx.get("session_id")
        or data.get("connectionId") != sid
        or data.get("status") not in ("loading", "ready", "failed")
        or type(data.get("loadGeneration")) is not int
        or not 1 <= data["loadGeneration"] <= 9007199254740991
    ):
        return {"registered": False}
    accepted, counts = False, None
    try:
        redis = await get_redis()
        async with AsyncSessionLocal() as db:
            session = await ledger.lock_session(db, ctx["session_id"])
            if not session or session.status not in ("LOBBY", "IN_PROGRESS"):
                return {"registered": False}
            questions, question, p, phase, snapshot, payload = await load(db, session)
            if (
                not p
                or p.skipped
                or session.question_stage not in ("PREPARING", "QUESTION")
                or data.get("questionId") != session.current_question_id
                or data.get("preparationId") != p.preparation_id
                or data.get("mediaRevision") != session.media_revision
                or (phase and data.get("mapVersion") != "world-v1")
                or (ctx["role"] == "HOST" and session.host_connection_id != sid)
            ):
                return {"registered": False}
            # A lost namespace is rebuilt from SQL while the session lock fences
            # Retry/Start. Fresh records are loading, never restored as ready.
            await project(redis, snapshot, payload, session.room_code, questions)
            accepted = await media.report(
                redis,
                snapshot,
                ctx["user_id"],
                sid,
                ctx["role"],
                data["loadGeneration"],
                data["status"],
            )
            counts = await media.counts(redis, snapshot)
            await db.commit()
        if counts:
            await emit_counts(ctx["room_code"], counts, bool(phase))
    except Exception:
        g.logger.exception("media_readiness_unavailable", session_id=ctx["session_id"])
    return {"registered": accepted}


async def emit_counts(room_code, counts, is_map):
    g = gateway()
    await g.sio.emit(
        E.MAP_READINESS if is_map else E.MEDIA_READINESS,
        counts,
        to=g._host_room(room_code),
    )


async def refresh_counts(session_id, room_code):
    """Membership notification; failures publish unknown, never synthetic all-ready."""
    try:
        async with AsyncSessionLocal() as db:
            session = await ledger.lock_session(db, session_id)
            if not session:
                return
            questions, question, p, phase, snapshot, payload = await load(db, session)
            redis = await get_redis()
            counts = None
            if p and session.question_stage in ("PREPARING", "QUESTION"):
                await project(redis, snapshot, payload, room_code, questions)
                counts = await media.counts(redis, snapshot)
            await db.commit()
        if p:
            await emit_counts(
                room_code,
                counts or {**media.public(snapshot), "unknown": True},
                bool(phase),
            )
    except Exception:
        gateway().logger.exception("media_counts_unavailable", session_id=session_id)
        if "snapshot" in locals():
            await emit_counts(
                room_code, {**media.public(snapshot), "unknown": True}, bool(phase)
            )


async def sync(sid, data=None, *, event=None):
    g = gateway()
    ctx = g._sid_ctx.get(sid, {})
    data = data or {}
    if not ctx or data.get("sessionId", ctx["session_id"]) != ctx["session_id"]:
        return
    counts, projection_ok = None, False
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, ctx["session_id"])
        if not session or (ctx["role"] == "HOST" and session.host_connection_id != sid):
            return
        questions, question, p, phase, snapshot, payload = await load(db, session)
        redis = await get_redis()
        try:
            projection_ok = bool(
                await project(redis, snapshot, payload, session.room_code, questions)
            )
            if p and ctx["role"] == "HOST":
                counts = await media.counts(redis, snapshot)
        except Exception:
            pass
        room_code = session.room_code
        await db.commit()
    # Keep the legacy pause budget after an equal-revision repair; SQL's immutable
    # presentation timestamp is only the fallback when the projection was lost.
    if (
        payload
        and not phase
        and snapshot["questionStage"] == "QUESTION"
        and projection_ok
    ):
        from ..services import state_service as state

        try:
            async with asyncio.timeout(0.5):
                current_q = await state.get_current_question(
                    redis, snapshot["sessionId"]
                )
                room = await state.get_room_state(redis, room_code)
            if current_q and current_q["question_id"] == payload["questionId"]:
                payload["startedAt"] = current_q["started_at"]
                payload["questionLocked"] = bool(room and room.get("question_locked"))
                payload["timerRemainingSeconds"] = (
                    room.get("timer_remaining_seconds") if room else None
                )
        except Exception:
            pass
    if (
        p
        and snapshot["questionStage"] == "QUESTION"
        and projection_ok
        and snapshot["sessionId"] not in g._timer_tasks
    ):
        if phase and payload["phase"] == "OPEN":
            from .map_gateway import expiry

            g._timer_tasks[snapshot["sessionId"]] = asyncio.create_task(
                expiry(snapshot["sessionId"], room_code, question.id, payload)
            )
        elif (
            not phase and payload.get("startedAt") and not payload.get("questionLocked")
        ):
            started = datetime.fromisoformat(payload["startedAt"])
            seconds = max(
                0,
                question.time_limit_seconds
                - (datetime.now(timezone.utc) - started).total_seconds(),
            )
            g._timer_tasks[snapshot["sessionId"]] = asyncio.create_task(
                g._question_timer_task(
                    snapshot["sessionId"], room_code, question.id, seconds
                )
            )
    result = {
        **media.public(snapshot),
        "question": payload,
        "readiness": counts,
        "requestId": data.get("requestId"),
    }
    if phase:
        result.update(
            {
                key: payload[key]
                for key in (
                    "phase",
                    "phaseRevision",
                    "resultsRevealed",
                    "closeReason",
                    "timing",
                )
            }
        )
    await g.sio.emit(
        event or (E.MEDIA_HOST_SYNC if ctx["role"] == "HOST" else E.MEDIA_SYNC),
        result,
        to=sid,
    )
    if snapshot["questionStage"] == "PREPARING" and payload:
        await g.sio.emit(
            E.MAP_PREPARING if phase else E.MEDIA_PREPARING, payload, to=sid
        )
    elif snapshot["questionStage"] in ("QUESTION", "RESULTS") and payload:
        await g.sio.emit(E.NEW_QUESTION, payload, to=sid)
        if snapshot["questionStage"] == "RESULTS":
            from .map_gateway import emit_results

            await emit_results(
                snapshot["sessionId"],
                room_code,
                question.id,
                sid,
                ctx["role"],
                ctx["user_id"],
            )
    if snapshot["sessionStatus"] == "COMPLETED":
        from .map_gateway import emit_game_over

        await emit_game_over(
            snapshot["sessionId"], room_code, sid, ctx["role"], ctx["user_id"]
        )
    if p and ctx["role"] == "PLAYER":
        await refresh_counts(snapshot["sessionId"], room_code)


async def command(sid, data):
    from .map_gateway import drive

    await drive(sid, data, media_event=True)


async def retry_preparation(sid, data):
    await command(sid, {**data, "action": "retry"})
