"""T7 transport and SQL-ordered lifecycle; network work starts after commit."""

import asyncio

from sqlalchemy import select, func

from ..database import AsyncSessionLocal
from ..models.game import Question
from ..models.session import GameSession
from ..models.map_submission import MapQuestionPhase
from ..redis_client import get_redis
from ..services import (
    map_submission as ledger,
    score_projection,
    game_service,
)
from ..services import state_service as state
from ..services.auth_service import get_user_by_id
from . import events as E


def gateway():
    from . import gateway as g

    return g


async def public_phase(db, session_id, question):
    session = await ledger.lock_session(db, session_id)
    phase = await ledger.current(
        db, MapQuestionPhase, session_id=session_id, question_id=question.id
    )
    result = (
        ledger.snapshot(phase, question, await ledger.now(db))
        if session and phase
        else None
    )
    await db.commit()
    return result


async def maybe_submit(sid, data):
    g = gateway()
    if not isinstance(data, dict):
        return False
    async with AsyncSessionLocal() as db:
        qid = data.get("question_id")
        question = await db.get(Question, qid) if type(qid) is int else None
        if "submission_id" not in data and not (
            question and question.type == "map_selection"
        ):
            return False
    ctx = g._sid_ctx.get(sid, {})
    auth = await g.sio.get_session(sid)
    user_id = auth.get("user_id")
    session_id, submission_id = data.get("session_id"), data.get("submission_id")
    joined = ctx.get("role") == "PLAYER" and ctx.get("session_id") == session_id
    result = ledger.unavailable(
        session_id, qid, submission_id, "SESSION_CONTEXT_MISMATCH"
    )
    try:
        async with AsyncSessionLocal() as db:
            user = await get_user_by_id(db, user_id)
            if user and ctx.get("role") != "HOST":
                result = await ledger.submit(db, user, data, joined)
                await db.commit()
    except Exception:
        # A lost commit response is not proof of rejection. Read the primary afresh.
        try:
            async with AsyncSessionLocal() as db:
                user = await get_user_by_id(db, user_id)
                result = await ledger.status(
                    db, user, session_id, qid, submission_id, joined
                )
                await db.commit()
        except Exception:
            result = ledger.unavailable(
                session_id, qid, submission_id, "DATABASE_UNAVAILABLE"
            )
    await g.sio.emit(E.MAP_ANSWER_STATUS, result, to=sid)
    if result["slotStatus"] == "accepted":
        redis = await get_redis()
        try:
            async with AsyncSessionLocal() as db:
                projection = await score_projection.rebuild(
                    db, redis, session_id, user_id, qid
                )
            if projection and "totalPlayers" in projection:
                total = projection["totalPlayers"]
                await g.sio.emit(
                    E.ANSWER_STATUS,
                    {
                        "sessionId": session_id,
                        "questionId": qid,
                        "scoreRevision": projection["scoreRevision"],
                        "answeredCount": len(projection["answered"]),
                        "totalPlayers": total,
                    },
                    to=g._host_room(projection["roomCode"]),
                )
                if total and len(projection["answered"]) >= total:
                    await g.sio.emit(
                        E.ANSWER_PHASE_ENDED,
                        {
                            "questionId": qid,
                            "sessionId": session_id,
                            "answeredCount": len(projection["answered"]),
                            "totalPlayers": total,
                            "allAnswered": True,
                        },
                        to=g._host_room(projection["roomCode"]),
                    )
        except Exception:
            g.logger.exception("map_projection_failed", session_id=session_id)
    return True


async def answer_status(sid, data):
    g = gateway()
    auth = await g.sio.get_session(sid)
    ctx = g._sid_ctx.get(sid, {})
    session_id, qid, submission_id = (
        data.get("sessionId"),
        data.get("questionId"),
        data.get("submissionId"),
    )
    result = ledger.unavailable(session_id, qid, submission_id)
    try:
        if (
            ctx.get("role") != "HOST"
            and isinstance(session_id, str)
            and type(qid) is int
            and (submission_id is None or ledger.valid_uuid(submission_id))
        ):
            async with AsyncSessionLocal() as db:
                user = await get_user_by_id(db, auth.get("user_id"))
                if user:
                    result = await ledger.status(
                        db,
                        user,
                        session_id,
                        qid,
                        submission_id,
                        ctx.get("role") == "PLAYER"
                        and ctx.get("session_id") == session_id,
                    )
                await db.commit()
    except Exception:
        result = ledger.unavailable(
            session_id, qid, submission_id, "DATABASE_UNAVAILABLE"
        )
    result["requestId"] = data.get("requestId")
    await g.sio.emit(E.MAP_ANSWER_STATUS, result, to=sid)


async def readiness_counts(redis, session_id):
    # Compatibility adapter; current-question identity is shared with non-maps.
    from ..services import media_preparation as media

    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, session_id)
        if not session:
            return None
        p = await media.current(db, session)
        snap = media.snapshot(session, p, await ledger.now(db))
        result = await media.counts(redis, snap)
        await db.commit()
        return result


async def readiness(sid, data):
    from .media_gateway import readiness as shared_readiness

    return await shared_readiness(sid, data)


def precondition(session, phase, data):
    if (
        data.get("sessionId") != session.id
        or data.get("questionId") != phase.question_id
    ):
        return "STALE_QUESTION"
    revision = data.get("expectedPhaseRevision")
    if (
        type(revision) is not int
        or revision < 0
        or not isinstance(data.get("requestId"), str)
        or not data["requestId"]
    ):
        return "INVALID_PHASE_REVISION"
    if phase.phase_revision != revision:
        return "STALE_PHASE_REVISION"
    return None


async def drive(sid, data, *, media_event=False):
    """One SQL navigation boundary for text, image and map questions."""
    from ..services import media_preparation as media
    from . import media_gateway as transport

    g = gateway()
    ctx = g._sid_ctx.get(sid, {})
    if ctx.get("role") != "HOST" or not isinstance(data, dict):
        return
    redis = await get_redis()
    outcome, applied, code = None, False, "OK"
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, ctx["session_id"])
        if not session:
            return
        (
            questions,
            question,
            presentation,
            phase,
            before,
            payload,
        ) = await transport.load(db, session)
        action, stage = data.get("action"), session.question_stage
        index = questions.index(question) if question else -1
        at = await ledger.now(db)
        if session.host_connection_id != sid:
            code = "SUPERSEDED_HOST"
        elif session.status not in ("LOBBY", "IN_PROGRESS"):
            code = "SESSION_CLOSED"
        elif not questions:
            code = "NO_QUESTIONS"
        elif (
            presentation
            and action == "start"
            and stage == "QUESTION"
            and data.get("preparationId") == presentation.preparation_id
            and data.get("sessionId") == session.id
            and data.get("questionId") == question.id
            and data.get("expectedMediaRevision") == session.media_revision - 1
        ):
            code = "ALREADY_IN_STATE"
        elif presentation:
            code = media.precondition(session, presentation, data) or "OK"
            if code == "OK" and phase:
                code = precondition(session, phase, data) or "OK"
        elif (
            media_event
            or "expectedPhaseRevision" in data
            or "expectedMediaRevision" in data
        ):
            code = "STALE_QUESTION"
        if code == "OK" and action not in (
            None,
            "start",
            "skip",
            "retry",
            "reveal",
            "advance",
            "end",
        ):
            code = "INVALID_ACTION"
        if (
            code == "OK"
            and stage == "PREPARING"
            and action not in ("start", "skip", "retry", "end")
        ):
            code = "PREPARATION_REQUIRED"
        if (
            code == "OK"
            and action in ("start", "skip", "retry")
            and stage != "PREPARING"
        ):
            code = "INVALID_ACTION"
        if (
            code == "OK"
            and stage in (None, "RESULTS")
            and action not in (None, "advance", "end")
        ):
            code = "INVALID_ACTION"
        if code == "OK" and index == -1 and action != "end":
            try:
                await transport.project(
                    redis, before, payload, session.room_code, questions
                )
                lobby_counts = await media.counts(redis, before)
                if not lobby_counts or lobby_counts["connected"] == 0:
                    code = "NO_PLAYERS"
            except Exception:
                code = "READINESS_UNAVAILABLE"
        if (
            code == "OK"
            and stage == "PREPARING"
            and action == "start"
            and data.get("startAnyway") is not True
        ):
            try:
                # The decision is AFTER the lock and durable identity checks.
                # Repairing a missing namespace yields unknown/loading records.
                await transport.project(
                    redis, before, payload, session.room_code, questions
                )
                ready = await media.counts(redis, before)
                if (
                    not ready
                    or ready["ready"] != ready["connected"]
                    or ready["hostStatus"] != "ready"
                ):
                    code = "PLAYERS_NOT_READY"
                elif session.status == "LOBBY" and ready["connected"] == 0:
                    code = "NO_PLAYERS"
            except Exception:
                code = "READINESS_UNAVAILABLE"
        if code == "OK":
            if action == "end":
                if presentation and not presentation.started_at:
                    presentation.skipped = True
                await ledger.end_phases(db, session, "COMPLETED", True)
                session.status = session.question_stage = "COMPLETED"
                session.completed_at, outcome = at, "completed"
            elif stage == "PREPARING":
                if action == "retry":
                    media.retry(presentation, at)
                    outcome = "preparing"
                elif action == "skip":
                    if phase:
                        ledger.transition(phase, question, "skip", at)
                    presentation.skipped = True
                    session.question_stage, outcome = "RESULTS", "skipped"
                else:
                    if phase:
                        ledger.transition(phase, question, "start", at)
                    presentation.started_at = at
                    session.status, session.question_stage, outcome = (
                        "IN_PROGRESS",
                        "QUESTION",
                        "question",
                    )
            elif stage == "QUESTION":
                if phase:
                    ledger.transition(phase, question, "reveal", at)
                session.question_stage, outcome = "RESULTS", "results"
            if outcome is None or (action == "advance" and outcome == "results"):
                index += 1
                if index == len(questions):
                    await ledger.end_phases(db, session, "COMPLETED", True)
                    session.status = session.question_stage = "COMPLETED"
                    session.completed_at, outcome = at, "completed"
                else:
                    question = questions[index]
                    session.current_question_id = question.id
                    if media.required(question):
                        await media.enter(db, session, question, at)
                        outcome = "preparing"
                    else:
                        session.status, session.question_stage, outcome = (
                            "IN_PROGRESS",
                            "QUESTION",
                            "question",
                        )
            session.media_revision += 1
            applied = True
        (
            questions,
            question,
            presentation,
            phase,
            snapshot,
            payload,
        ) = await transport.load(db, session)
        if outcome == "question" and not presentation:
            payload["startedAt"] = at.isoformat() + "Z"
        session_id, room_code = session.id, session.room_code
        await db.commit()
    response = {
        "requestId": data.get("requestId"),
        "applied": applied,
        "code": code,
        "snapshot": payload,
        "mediaSnapshot": media.public(snapshot),
    }
    await g.sio.emit(
        E.MEDIA_COMMAND_RESULT if media_event else E.MAP_COMMAND_RESULT,
        response,
        to=sid,
    )
    if not outcome:
        return
    timer = g._timer_tasks.pop(session_id, None)
    if timer:
        timer.cancel()
    try:
        projected = await transport.project(
            redis, snapshot, payload, room_code, questions
        )
    except Exception:
        projected = False
        g.logger.exception("media_projection_failed", session_id=session_id)
    # SQL already controls visibility and answering. Reconnect/foreground sync
    # repairs failed publication; never emit a misleading cache-derived outcome.
    if not projected:
        return
    if outcome == "completed":
        await emit_game_over(session_id, room_code)
    elif outcome == "results":
        await emit_results(session_id, room_code, question.id)
    elif outcome == "skipped":
        await g.sio.emit(
            E.MAP_SKIPPED if phase else E.MEDIA_SKIPPED, payload, to=room_code
        )
    else:
        await g.sio.emit(
            (E.MAP_PREPARING if phase else E.MEDIA_PREPARING)
            if outcome == "preparing"
            else E.NEW_QUESTION,
            payload,
            to=room_code,
        )
        if outcome == "preparing":
            await transport.refresh_counts(session_id, room_code)
        elif phase:
            g._timer_tasks[session_id] = asyncio.create_task(
                expiry(session_id, room_code, question.id, payload)
            )
        else:
            g._timer_tasks[session_id] = asyncio.create_task(
                g._question_timer_task(
                    session_id, room_code, question.id, question.time_limit_seconds
                )
            )


async def lock_command(sid, data):
    g = gateway()
    ctx = g._sid_ctx.get(sid, {})
    if ctx.get("role") != "HOST":
        return True
    snap, applied, code = None, False, "STALE_QUESTION"
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, ctx["session_id"])
        if not session or session.host_connection_id != sid:
            return True
        question = (
            await db.get(Question, session.current_question_id)
            if session and session.current_question_id
            else None
        )
        if not question or question.type != "map_selection":
            await db.commit()
            return "expectedPhaseRevision" in data
        phase = await ledger.current(
            db, MapQuestionPhase, session_id=session.id, question_id=question.id
        )
        code = precondition(session, phase, data)
        from ..services import media_preparation as media

        presentation = await media.current(db, session)
        code = code or media.precondition(session, presentation, data)
        at = await ledger.now(db)
        if not code:
            if session.question_stage != "QUESTION" or session.status != "IN_PROGRESS":
                code = "QUESTION_CLOSED"
            else:
                action = data.get("action") or (
                    "resume" if phase.phase == "LOCKED" else "pause"
                )
                if action not in ("pause", "resume"):
                    code = "INVALID_ACTION"
                else:
                    applied, code = ledger.transition(phase, question, action, at)
        snap = ledger.snapshot(phase, question, at)
        snap.update(media.public(media.snapshot(session, presentation, at)))
        await db.commit()
    await g.sio.emit(
        E.MAP_COMMAND_RESULT,
        {
            "requestId": data.get("requestId"),
            "applied": applied,
            "code": code,
            "snapshot": snap,
        },
        to=sid,
    )
    await publish_phase(ctx["room_code"], snap)
    return True


async def publish_phase(room_code, snap):
    g = gateway()
    timer = g._timer_tasks.pop(snap["sessionId"], None)
    if timer and timer is not asyncio.current_task():
        timer.cancel()
    await g.sio.emit(E.MAP_PHASE, snap, to=room_code)
    if snap["phase"] == "OPEN":
        g._timer_tasks[snap["sessionId"]] = asyncio.create_task(
            expiry(snap["sessionId"], room_code, snap["questionId"], snap)
        )


async def expiry(session_id, room_code, qid, scheduled):
    g = gateway()
    try:
        delay = (
            max(
                0,
                scheduled["timing"]["acceptUntilMs"]
                - scheduled["timing"]["serverNowMs"],
            )
            / 1000
        )
        await asyncio.sleep(delay)
        async with AsyncSessionLocal() as db:
            session = await ledger.lock_session(db, session_id)
            phase = (
                await ledger.current(
                    db, MapQuestionPhase, session_id=session_id, question_id=qid
                )
                if session
                else None
            )
            if (
                not phase
                or phase.phase_revision != scheduled["phaseRevision"]
                or phase.phase != "OPEN"
            ):
                return
            at = await ledger.now(db)
            if not ledger.expire(phase, at):
                return
            question = await db.get(Question, qid)
            snap = ledger.snapshot(phase, question, at)
            await db.commit()
        await g.sio.emit(E.MAP_PHASE, snap, to=room_code)
        redis = await get_redis()
        await g.sio.emit(
            E.ANSWER_PHASE_ENDED,
            {
                "sessionId": session_id,
                "questionId": qid,
                "answeredCount": await state.get_answered_count(redis, session_id, qid),
                "totalPlayers": await state.get_player_count(redis, session_id),
            },
            to=g._host_room(room_code),
        )
    except asyncio.CancelledError:
        pass
    except Exception:
        g.logger.exception("map_expiry_failed", session_id=session_id)
    finally:
        if g._timer_tasks.get(session_id) is asyncio.current_task():
            g._timer_tasks.pop(session_id, None)


async def result_players(redis, session_id):
    try:
        async with asyncio.timeout(0.5):
            return await state.get_all_players(redis, session_id)
    except Exception:
        # Scores plus locally connected unanswered players suffice for a degraded
        # display. Durable scores/results do not depend on cache availability.
        from ..models.session import SessionScore

        async with AsyncSessionLocal() as db:
            ids = set(
                (
                    await db.scalars(
                        select(SessionScore.user_id)
                        .where(SessionScore.session_id == session_id)
                        .distinct()
                    )
                ).all()
            )
        ids.update(
            ctx["user_id"]
            for ctx in gateway()._sid_ctx.values()
            if ctx.get("session_id") == session_id and ctx.get("role") == "PLAYER"
        )
        return [{"user_id": uid} for uid in sorted(ids)]


async def emit_results(
    session_id, room_code, question_id, only_sid=None, role=None, user_id=None
):
    g = gateway()
    redis = await get_redis()
    players = await result_players(redis, session_id)
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, session_id)
        if (
            not session
            or session.current_question_id != question_id
            or session.question_stage != "RESULTS"
        ):
            return  # A delayed result publication cannot borrow a newer question identity.
        question = await db.get(Question, question_id)
        snap = (
            await public_phase(db, session_id, question)
            if question.type == "map_selection"
            else None
        )
        summaries = await game_service.get_host_question_summary(
            db, session_id, len(players)
        )
        summary = next(x for x in summaries if x["questionId"] == question_id)
        from ..services import media_preparation as media

        presentation = await media.current(db, session)
        meta = media.public(media.snapshot(session, presentation, await ledger.now(db)))
        await db.commit()
        leaderboard = await game_service.get_leaderboard(db, session_id)
        totals = {r["user_id"]: r["score"] for r in leaderboard}
        ranks = {r["user_id"]: i + 1 for i, r in enumerate(leaderboard)}
        if not only_sid or role == "HOST":
            await g.sio.emit(
                E.QUESTION_RESULTS,
                {**summary, **(snap or {}), **meta},
                to=only_sid or g._host_room(room_code),
            )
        if role == "HOST":
            return
        for player in [{"user_id": user_id}] if only_sid else players:
            uid = player["user_id"]
            rows = await game_service.get_player_question_summary(db, session_id, uid)
            row = next(x for x in rows if x["questionId"] == question_id)
            payload = {
                **meta,
                "questionId": question_id,
                "media": row.get("media", {}),
                "prompt": row.get("prompt", ""),
                "config": row.get("config", {}),
                "type": row.get("type"),
                "resultVisibility": row.get("resultVisibility"),
                "answerReveal": row.get("answerReveal", {}),
                "yourScore": totals.get(uid, 0),
                "yourRank": ranks.get(uid, len(players)),
                "playerCount": len(players),
            }
            if "pointsAwarded" in row:
                payload["yourPoints"] = row["pointsAwarded"]
            if "swaps" in row:
                payload["yourSwaps"] = row["swaps"]
            if snap:
                payload.update(snap, resultVisibility=row["resultVisibility"])
                if row["resultVisibility"] == "revealed":
                    payload["yourCountryId"] = (row["playerAnswer"] or {}).get(
                        "countryId"
                    )
                    payload["yourIsCorrect"] = row["isCorrect"]
            await g.sio.emit(
                E.QUESTION_RESULTS, payload, to=only_sid or g._user_room(uid)
            )


async def emit_game_over(session_id, room_code, only_sid=None, role=None, user_id=None):
    g = gateway()
    redis = await get_redis()
    players = await result_players(redis, session_id)
    async with AsyncSessionLocal() as db:
        session = await db.get(GameSession, session_id)
        leaderboard = await game_service.get_leaderboard(db, session_id)
        totals = {r["user_id"]: r["score"] for r in leaderboard}
        ranks = {r["user_id"]: i + 1 for i, r in enumerate(leaderboard)}
        maximum = (
            await db.execute(
                select(func.sum(Question.points_value)).where(
                    Question.game_id == session.game_id
                )
            )
        ).scalar() or 0
        if not only_sid or role == "HOST":
            await g.sio.emit(
                E.GAME_OVER,
                {
                    "sessionId": session_id,
                    "mediaRevision": session.media_revision,
                    "scores": list(totals.values()),
                    "playerCount": len(players),
                    "maxPossibleScore": maximum,
                    "questionSummary": await game_service.get_host_question_summary(
                        db, session_id, len(players)
                    ),
                },
                to=only_sid or g._host_room(room_code),
            )
        if role == "HOST":
            return
        for player in [{"user_id": user_id}] if only_sid else players:
            uid = player["user_id"]
            await g.sio.emit(
                E.GAME_OVER,
                {
                    "sessionId": session_id,
                    "mediaRevision": session.media_revision,
                    "yourFinalScore": totals.get(uid, 0),
                    "yourFinalRank": ranks.get(uid, len(players)),
                    "playerCount": len(players),
                    "questionSummary": await game_service.get_player_question_summary(
                        db, session_id, uid
                    ),
                },
                to=only_sid or g._user_room(uid),
            )


async def sync_map(sid):
    from .media_gateway import sync

    await sync(sid)


async def host_sync(sid, data):
    from .media_gateway import sync

    await sync(sid, data, event=E.MAP_HOST_SYNC)


async def host_connected(sid, session_id, room_code, room):
    snap = None
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, session_id)
        if not session:
            return
        old_connection = session.host_connection_id
        session.host_connection_id = sid
        question = (
            await db.get(Question, session.current_question_id)
            if session.current_question_id
            else None
        )
        if question and question.type == "map_selection":
            phase = await ledger.current(
                db, MapQuestionPhase, session_id=session_id, question_id=question.id
            )
            # A delayed cache flag cannot resume a later manually paused revision.
            if (
                old_connection is None
                and room
                and room.get("map_disconnect_revision") == phase.phase_revision
                and phase.phase == "LOCKED"
            ):
                at = await ledger.now(db)
                ledger.transition(phase, question, "resume", at)
                snap = ledger.snapshot(phase, question, at)
            if room:
                room.pop("question_locked_by_disconnect", None)
        await db.commit()
    if snap:
        await publish_phase(room_code, snap)


async def host_disconnected(sid, ctx):
    """Returns True if the originating host was superseded (ignore old disconnect)."""
    snap = None
    async with AsyncSessionLocal() as db:
        session = await ledger.lock_session(db, ctx["session_id"])
        if not session or session.host_connection_id != sid:
            return True
        session.host_connection_id = None
        question = (
            await db.get(Question, session.current_question_id)
            if session.current_question_id
            else None
        )
        if (
            question
            and question.type == "map_selection"
            and session.question_stage == "QUESTION"
        ):
            phase = await ledger.current(
                db, MapQuestionPhase, session_id=session.id, question_id=question.id
            )
            if phase.phase == "OPEN":
                at = await ledger.now(db)
                ledger.transition(phase, question, "pause", at)
                snap = ledger.snapshot(phase, question, at)
        await db.commit()
    if snap:
        redis = await get_redis()
        room = await state.get_room_state(redis, ctx["room_code"])
        if room and room.get("host_sid") == sid:
            room["map_disconnect_revision"] = snap["phaseRevision"]
            room["question_locked"] = True
            await state.set_room_state(redis, ctx["room_code"], room)
        await publish_phase(ctx["room_code"], snap)
    return False


async def retry_preparation(sid, data):
    await drive(sid, {**data, "action": "retry"})
