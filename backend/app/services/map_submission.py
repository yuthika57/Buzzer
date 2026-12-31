"""SQL-only T7 transactions. Callers commit before emitting or touching Redis.

Every operation locks the session first. All subsequent reads are current locking
reads, including on MySQL's default REPEATABLE READ isolation level.
Initialization instead runs under the caller's game lock before publishing the new
session; its question lookup must also be a current locking read.
"""

import hashlib
import json
import uuid
from datetime import timedelta, timezone

from sqlalchemy import select, text

from ..models.game import Question
from ..models.session import GameSession, SessionScore
from ..models.map_submission import (
    MapQuestionPhase,
    MapSubmissionAttempt,
    MapAcceptedAnswer,
)
from . import map_selection as maps


async def lock_session(db, session_id):
    return (
        await db.execute(
            select(GameSession)
            .where(GameSession.id == session_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


async def current(db, model, **keys):
    query = (
        select(model)
        .filter_by(**keys)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    return (await db.execute(query)).scalar_one_or_none()


async def now(db):
    value = (await db.execute(text("SELECT UTC_TIMESTAMP(3)"))).scalar_one()
    return value.replace(tzinfo=None)


def milliseconds(value):
    return int(value.replace(tzinfo=timezone.utc).timestamp() * 1000) if value else None


def snapshot(phase, question, at):
    deadline = milliseconds(phase.accept_until) if phase.phase == "OPEN" else None
    return {
        "sessionId": phase.session_id,
        "questionId": phase.question_id,
        "phase": phase.phase,
        "phaseRevision": phase.phase_revision,
        "resultsRevealed": phase.results_revealed_at is not None,
        "closeReason": phase.close_reason,
        "timing": {
            "serverNowMs": milliseconds(at),
            "timeLimitMs": question.time_limit_seconds * 1000,
            "graceMs": maps.GRACE_MS,
            "openedAtMs": milliseconds(phase.opened_at),
            "displayDeadlineMs": deadline - maps.GRACE_MS
            if deadline is not None
            else None,
            "acceptUntilMs": deadline,
            "pausedRemainingMs": phase.paused_remaining_ms
            if phase.phase == "LOCKED"
            else None,
        },
    }


async def initialize(db, session_id, game_id):
    # The caller owns the game lock, but its earlier permission/preflight reads may
    # have established an older repeatable-read snapshot. Locking the game does not
    # refresh that snapshot. Read current IDs only; no ORM/attachment state is needed.
    question_ids = await db.scalars(
        select(Question.id)
        .where(Question.game_id == game_id, Question.type == "map_selection")
        .order_by(Question.id)
        .with_for_update()
    )
    for question_id in question_ids:
        db.add(
            MapQuestionPhase(
                session_id=session_id,
                question_id=question_id,
                phase="NOT_STARTED",
                phase_revision=0,
            )
        )
    await db.flush()


def close(phase, at, reason):
    if phase.phase == "CLOSED":
        return False
    phase.phase = "CLOSED"
    phase.closed_at = at
    phase.close_reason = reason
    phase.accept_until = None
    phase.paused_remaining_ms = None
    phase.phase_revision += 1
    return True


def reveal(phase, at):
    if phase.opened_at is None or phase.results_revealed_at is not None:
        return False
    phase.results_revealed_at = at
    phase.phase_revision += 1
    return True


def expire(phase, at):
    return (
        phase.phase == "OPEN"
        and phase.accept_until <= at
        and close(phase, at, "EXPIRED")
    )


def transition(phase, question, action, at):
    """Apply after scope/revision validation. Return (applied, code)."""
    overdue = expire(phase, at)
    if action in ("reveal", "advance", "end"):
        changed = close(phase, at, action.upper())
        changed = reveal(phase, at) or changed
        return changed, "OK" if changed else "ALREADY_IN_STATE"
    if phase.phase == "CLOSED":
        return (
            False,
            "QUESTION_CLOSED" if overdue or action != "skip" else "ALREADY_IN_STATE",
        )
    if action == "skip" and phase.phase == "NOT_STARTED":
        close(phase, at, "SKIPPED")
    elif action == "start" and phase.phase == "NOT_STARTED":
        phase.phase = "OPEN"
        phase.opened_at = at
        phase.accept_until = at + timedelta(
            milliseconds=question.time_limit_seconds * 1000 + maps.GRACE_MS
        )
        phase.phase_revision += 1
    elif action == "pause" and phase.phase == "OPEN":
        phase.paused_remaining_ms = max(
            0, milliseconds(phase.accept_until) - milliseconds(at)
        )
        phase.accept_until = None
        phase.phase = "LOCKED"
        phase.phase_revision += 1
    elif action == "resume" and phase.phase == "LOCKED":
        phase.accept_until = at + timedelta(milliseconds=phase.paused_remaining_ms)
        phase.paused_remaining_ms = None
        phase.phase = "OPEN"
        phase.phase_revision += 1
    else:
        return False, "ALREADY_IN_STATE"
    return True, "OK"


async def end_phases(db, session, reason, reveal_presented):
    # Caller must hold the session lock in the same transaction as terminal status.
    at = await now(db)
    phases = (
        await db.execute(
            select(MapQuestionPhase)
            .where(MapQuestionPhase.session_id == session.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalars()
    for phase in phases:
        close(phase, at, reason)
        if reveal_presented:
            reveal(phase, at)
    from ..models.media_presentation import QuestionMediaPresentation

    pending = await db.scalars(
        select(QuestionMediaPresentation)
        .where(
            QuestionMediaPresentation.session_id == session.id,
            QuestionMediaPresentation.started_at.is_(None),
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    for presentation in pending:
        presentation.skipped = True


def unavailable(
    session_id, question_id, submission_id=None, code="HISTORY_UNAVAILABLE"
):
    return {
        "sessionId": session_id,
        "questionId": question_id,
        "submissionId": submission_id,
        "slotStatus": "unavailable",
        "attemptStatus": None,
        "phase": None,
        "timing": None,
        "code": code,
        "canSubmitNow": False,
    }


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except (ValueError, AttributeError):
        return False


async def read_slot(db, session, phase, question, user_id, submission_id, at, joined):
    keys = dict(session_id=session.id, question_id=question.id, user_id=user_id)
    slot = await current(db, MapAcceptedAnswer, **keys)
    attempt = (
        await current(db, MapSubmissionAttempt, **keys, submission_id=submission_id)
        if submission_id
        else None
    )
    scores = (
        (await db.execute(select(SessionScore).filter_by(**keys).with_for_update()))
        .scalars()
        .all()
    )
    if (slot and (len(scores) != 1 or scores[0].id != slot.score_id)) or (
        not slot and scores
    ):
        return unavailable(session.id, question.id, submission_id)
    result = snapshot(phase, question, at)
    result.update(
        submissionId=submission_id,
        attemptStatus=attempt.status
        if attempt
        else ("unknown" if submission_id else None),
        slotStatus="accepted"
        if slot
        else "unanswered"
        if phase.phase == "CLOSED"
        else "unresolved",
        canSubmitNow=bool(
            not slot
            and joined
            and session.status == "IN_PROGRESS"
            and phase.phase == "OPEN"
            and at < phase.accept_until
        ),
    )
    if attempt:
        result["attemptCode"] = attempt.code
    if slot:
        result.update(
            acceptedSubmissionId=slot.submission_id,
            acceptedCountryId=scores[0].answer_data["countryId"],
            alreadyAnswered=True,
        )
    return result


async def scope(db, user, session_id, question_id):
    """Historical own-receipt reads need no currently open join gate."""
    from .game_service import authorise_player

    session = await lock_session(db, session_id)
    if not session:
        return None
    question = await current(db, Question, id=question_id, game_id=session.game_id)
    phase = await current(
        db, MapQuestionPhase, session_id=session_id, question_id=question_id
    )
    if not question or question.type != "map_selection" or not phase:
        return None
    own = await current(
        db,
        MapAcceptedAnswer,
        session_id=session_id,
        question_id=question_id,
        user_id=user.id,
    )
    receipts = (
        await db.execute(
            select(MapSubmissionAttempt.submission_id)
            .where(
                MapSubmissionAttempt.session_id == session_id,
                MapSubmissionAttempt.question_id == question_id,
                MapSubmissionAttempt.user_id == user.id,
            )
            .limit(1)
            .with_for_update()
        )
    ).first()
    if not own and not receipts:
        await authorise_player(db, user, session)
    return session, phase, question


async def status(db, user, session_id, question_id, submission_id, joined=False):
    found = await scope(db, user, session_id, question_id)
    if not found:
        return unavailable(session_id, question_id, submission_id)
    session, phase, question = found
    return await read_slot(
        db, session, phase, question, user.id, submission_id, await now(db), joined
    )


def envelope_digest(envelope):
    frozen = {
        key: envelope.get(key)
        for key in (
            "session_id",
            "question_id",
            "submission_id",
            "answer_data",
            "answer_time_ms",
        )
    }
    return hashlib.sha256(
        json.dumps(
            frozen, sort_keys=True, separators=(",", ":"), allow_nan=True
        ).encode()
    ).hexdigest()


async def submit(db, user, envelope, joined):
    session_id, question_id, submission_id = (
        envelope.get(k) for k in ("session_id", "question_id", "submission_id")
    )
    if (
        not isinstance(session_id, str)
        or type(question_id) is not int
        or not valid_uuid(submission_id)
    ):
        return unavailable(session_id, question_id, submission_id, "INVALID_ENVELOPE")
    found = await scope(db, user, session_id, question_id)
    if not found:
        return unavailable(session_id, question_id, submission_id)
    session, phase, question = found
    at = await now(db)
    result = await read_slot(
        db, session, phase, question, user.id, submission_id, at, joined
    )
    if result["slotStatus"] in ("accepted", "unavailable"):
        return result
    digest = envelope_digest(envelope)
    keys = dict(session_id=session_id, question_id=question_id, user_id=user.id)
    attempt = await current(
        db, MapSubmissionAttempt, **keys, submission_id=submission_id
    )
    if attempt:
        if attempt.envelope_digest != digest:
            return unavailable(
                session_id, question_id, submission_id, "ENVELOPE_CONFLICT"
            )
        return result
    if not joined:
        return unavailable(
            session_id, question_id, submission_id, "SESSION_CONTEXT_MISMATCH"
        )
    expire(phase, at)
    elapsed = envelope.get("answer_time_ms")
    valid = (
        maps.valid_answer(envelope.get("answer_data"))
        and type(elapsed) is int
        and 0 <= elapsed <= question.time_limit_seconds * 1000 + maps.GRACE_MS
    )
    code = (
        "QUESTION_CLOSED"
        if phase.phase == "CLOSED" or session.status != "IN_PROGRESS"
        else "QUESTION_LOCKED"
        if phase.phase != "OPEN"
        else "INVALID_ANSWER"
        if not valid
        else "OK"
    )
    score_id = None
    if code == "OK":
        scored = maps.score(question, envelope["answer_data"])
        row = SessionScore(
            **keys,
            answer_data=envelope["answer_data"],
            answer_time_ms=elapsed,
            points_awarded=scored.points_awarded,
            is_correct=scored.is_correct,
        )
        db.add(row)
        await db.flush()
        score_id = row.id
        db.add(
            MapAcceptedAnswer(**keys, submission_id=submission_id, score_id=score_id)
        )
        session.score_revision += 1
    db.add(
        MapSubmissionAttempt(
            **keys,
            score_id=score_id,
            submission_id=submission_id,
            envelope_digest=digest,
            status="accepted" if code == "OK" else "rejected",
            code=code,
            created_at=at,
        )
    )
    await db.flush()
    return await read_slot(
        db, session, phase, question, user.id, submission_id, at, joined
    )


async def merge_guest(db, guest_id, target_id=None):
    """Validate before reattribution; both HTTP merge routes share this transaction."""
    from ..common.exceptions import ConflictError
    from sqlalchemy import update

    # Joining as a guest leaves no durable membership row. During a live guest-enabled
    # map session, conservatively defer merges rather than invalidate a pending receipt.
    live = (
        await db.execute(
            select(GameSession.id)
            .join(MapQuestionPhase, MapQuestionPhase.session_id == GameSession.id)
            .where(
                GameSession.status.in_(("LOBBY", "IN_PROGRESS")),
                GameSession.allow_guests.is_(True),
            )
            .limit(1)
        )
    ).first()
    if live:
        raise ConflictError("Finish live map sessions before merging guest accounts")
    attempts = (
        (
            await db.execute(
                select(MapSubmissionAttempt).where(
                    MapSubmissionAttempt.user_id == guest_id
                )
            )
        )
        .scalars()
        .all()
    )
    slots = (
        (
            await db.execute(
                select(MapAcceptedAnswer).where(MapAcceptedAnswer.user_id == guest_id)
            )
        )
        .scalars()
        .all()
    )
    scores = (
        (await db.execute(select(SessionScore).where(SessionScore.user_id == guest_id)))
        .scalars()
        .all()
    )
    ids = sorted({r.session_id for r in [*attempts, *slots, *scores]})
    for session_id in ids:
        session = await lock_session(db, session_id)
        if session and session.status in ("LOBBY", "IN_PROGRESS"):
            maps_in_session = (
                await db.execute(
                    select(MapQuestionPhase)
                    .where(MapQuestionPhase.session_id == session_id)
                    .limit(1)
                    .with_for_update()
                )
            ).first()
            if maps_in_session:
                raise ConflictError(
                    "Finish live map sessions before merging guest accounts"
                )
    if not target_id:
        return
    for slot in slots:
        if await current(
            db,
            MapAcceptedAnswer,
            session_id=slot.session_id,
            question_id=slot.question_id,
            user_id=target_id,
        ):
            raise ConflictError("Guest merge would combine two accepted map answers")
        if (
            await db.execute(
                select(SessionScore.id)
                .where(
                    SessionScore.session_id == slot.session_id,
                    SessionScore.question_id == slot.question_id,
                    SessionScore.user_id == target_id,
                )
                .with_for_update()
            )
        ).first():
            raise ConflictError("Guest merge would combine conflicting map scores")
    for attempt in attempts:
        if await current(
            db,
            MapSubmissionAttempt,
            session_id=attempt.session_id,
            question_id=attempt.question_id,
            user_id=target_id,
            submission_id=attempt.submission_id,
        ):
            raise ConflictError("Guest merge would combine conflicting submission IDs")
    for model in (MapSubmissionAttempt, MapAcceptedAnswer, SessionScore):
        await db.execute(
            update(model).where(model.user_id == guest_id).values(user_id=target_id)
        )
    for session_id in ids:
        session = await lock_session(db, session_id)
        session.score_revision += 1
    await db.flush()
