"""Shared question preparation identity and bounded, atomic readiness metadata.

Lifecycle callers hold the session row; all SQL reads here are current reads. The
only in-lock network operation is a single bounded Redis metadata operation (500ms).
No bytes, emits, image decoding, or timer scheduling belongs in this module.
"""

import asyncio
import json
import uuid

from sqlalchemy import select

from ..models.game import Question
from ..models.image import QuestionImage
from ..models.media_presentation import QuestionMediaPresentation as Presentation
from . import map_submission as ledger, state_service as state


def required(question):
    return question.type == "map_selection" or bool(question.image_bindings)


async def current(db, session):
    if session.current_question_id is None:
        return None
    return await ledger.current(
        db, Presentation, session_id=session.id, question_id=session.current_question_id
    )


async def enter(db, session, question, at):
    presentation = Presentation(
        session_id=session.id,
        question_id=question.id,
        preparation_id=str(uuid.uuid4()),
        prepared_at=at,
        started_at=None,
        skipped=False,
    )
    db.add(presentation)
    session.status = "IN_PROGRESS"
    session.question_stage = "PREPARING"
    await db.flush()
    return presentation


def retry(presentation, at):
    presentation.preparation_id = str(uuid.uuid4())
    presentation.prepared_at = at


def precondition(session, presentation, data):
    if (
        data.get("sessionId") != session.id
        or data.get("questionId") != session.current_question_id
    ):
        return "STALE_QUESTION"
    if not presentation or data.get("preparationId") != presentation.preparation_id:
        return "STALE_PREPARATION"
    if (
        type(data.get("expectedMediaRevision")) is not int
        or not ledger.valid_uuid(data.get("requestId"))
        or ("startAnyway" in data and type(data["startAnyway"]) is not bool)
    ):
        return "INVALID_MEDIA_COMMAND"
    if data["expectedMediaRevision"] != session.media_revision:
        return "STALE_MEDIA_REVISION"
    return None


def snapshot(session, presentation, at):
    return {
        "sessionId": session.id,
        "questionId": session.current_question_id,
        "mediaRevision": session.media_revision,
        "questionStage": session.question_stage,
        "preparationId": presentation.preparation_id if presentation else None,
        "startedAt": presentation.started_at.isoformat() + "Z"
        if presentation and presentation.started_at
        else None,
        "serverNowMs": ledger.milliseconds(at),
        "skipped": bool(presentation and presentation.skipped),
        "sessionStatus": session.status,
        "hostConnectionId": session.host_connection_id,
    }


def public(snapshot):
    return {key: value for key, value in snapshot.items() if key != "hostConnectionId"}


def keys(session_id):
    prefix = f"session:{session_id}:media-ready:"
    return [prefix + "identity", prefix + "members", prefix + "revision"]


# Namespace installation also fences the room/current-question projection. A
# delayed publication cannot reopen an earlier preparation or reset a deadline.
async def project(redis, snapshot, room_code, question_state=None, navigation=None):
    async with asyncio.timeout(0.5):
        return await redis.eval(
            """
            local incoming = cjson.decode(ARGV[1])
            local raw = redis.call('GET', KEYS[1])
            local prior = raw and cjson.decode(raw) or nil
            if prior and prior.mediaRevision > incoming.mediaRevision then return 0 end
            local roomRaw = redis.call('GET', KEYS[4])
            if not roomRaw then return 0 end
            local room = cjson.decode(roomRaw)
            if room.session_id ~= incoming.sessionId then return 0 end
            if (room.media_revision or 0) > incoming.mediaRevision then return 0 end
            if not prior or prior.mediaRevision ~= incoming.mediaRevision
              or prior.preparationId ~= incoming.preparationId
              or prior.questionId ~= incoming.questionId then
                redis.call('DEL', KEYS[2])
            elseif prior.hostConnectionId ~= incoming.hostConnectionId then
                redis.call('HDEL', KEYS[2], '@host')
            end
            redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[4])
            local nav = cjson.decode(ARGV[3])
            if (room.media_revision or -1) < incoming.mediaRevision then
                room.status = incoming.sessionStatus
                room.question_phase = incoming.questionStage
                room.media_revision = incoming.mediaRevision
                room.question_locked = false
                room.timer_remaining_seconds = nil
                room.question_locked_by_disconnect = nil
                if nav.question_ids then
                    room.question_ids = nav.question_ids
                    room.question_index = nav.question_index
                end
                if ARGV[2] ~= '' then
                    redis.call('SET', KEYS[5], ARGV[2], 'EX', ARGV[4])
                else redis.call('DEL', KEYS[5]) end
                redis.call('SET', KEYS[4], cjson.encode(room), 'EX', ARGV[4])
            elseif ARGV[2] ~= '' and redis.call('EXISTS', KEYS[5]) == 0 then
                redis.call('SET', KEYS[5], ARGV[2], 'EX', ARGV[4])
            end
            redis.call('EXPIRE', KEYS[2], ARGV[4])
            redis.call('EXPIRE', KEYS[3], ARGV[4])
            return 1
            """,
            5,
            *keys(snapshot["sessionId"]),
            f"room:{room_code}",
            f"session:{snapshot['sessionId']}:question",
            json.dumps(snapshot),
            json.dumps(question_state) if question_state else "",
            json.dumps(navigation or {}),
            state.ROOM_TTL,
        )


_IDENTITY_CHECK = """
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local actual, expected = cjson.decode(raw), cjson.decode(ARGV[1])
if actual.sessionId ~= expected.sessionId or actual.questionId ~= expected.questionId
 or actual.preparationId ~= expected.preparationId
 or actual.mediaRevision ~= expected.mediaRevision
 or actual.hostConnectionId ~= expected.hostConnectionId then return nil end
"""


async def counts(redis, snapshot):
    """One membership/readiness decision; called AFTER the SQL command lock/checks."""
    async with asyncio.timeout(0.5):
        raw = await redis.eval(
            _IDENTITY_CHECK
            + """
            local ready, failed, connected = 0, 0, 0
            for _, uid in ipairs(redis.call('SMEMBERS', KEYS[4])) do
                local playerRaw = redis.call('GET', ARGV[2] .. uid)
                if playerRaw then
                    local player = cjson.decode(playerRaw)
                    if player.is_connected then
                        connected = connected + 1
                        local record = redis.call('HGET', KEYS[2], uid)
                        local value = record and cjson.decode(record) or nil
                        if value and value.connectionId == player.connection_id then
                            if value.status == 'ready' then ready = ready + 1 end
                            if value.status == 'failed' then failed = failed + 1 end
                        end
                    end
                end
            end
            local hostRaw = redis.call('HGET', KEYS[2], '@host')
            local host = hostRaw and cjson.decode(hostRaw) or nil
            local hostStatus = 'loading'
            if host and host.connectionId == actual.hostConnectionId then hostStatus = host.status end
            local now = redis.call('TIME')
            local stamp = tonumber(now[1]) * 1000000 + tonumber(now[2])
            local revision = math.max(tonumber(redis.call('GET', KEYS[3]) or '0') + 1, stamp)
            redis.call('SET', KEYS[3], string.format('%.0f', revision))
            redis.call('EXPIRE', KEYS[3], ARGV[3])
            actual.hostConnectionId = nil
            actual.readinessRevision, actual.ready, actual.failed = string.format('%.0f', revision), ready, failed
            actual.connected, actual.loading, actual.hostStatus = connected, connected-ready-failed, hostStatus
            return cjson.encode(actual)
            """,
            4,
            *keys(snapshot["sessionId"]),
            f"session:{snapshot['sessionId']}:players",
            json.dumps(snapshot),
            f"session:{snapshot['sessionId']}:player:",
            state.ROOM_TTL,
        )
    if not raw:
        return None
    result = json.loads(raw)
    result["readinessRevision"] = int(result["readinessRevision"])
    return result


async def report(redis, snapshot, user_id, connection_id, role, generation, status):
    async with asyncio.timeout(0.5):
        return bool(
            await redis.eval(
                _IDENTITY_CHECK
                + """
            if actual.questionStage ~= 'PREPARING' and actual.questionStage ~= 'QUESTION' then return 0 end
            if ARGV[3] == 'HOST' then
                if actual.hostConnectionId ~= ARGV[4] then return 0 end
            else
                local playerRaw = redis.call('GET', KEYS[4])
                if not playerRaw then return 0 end
                local player = cjson.decode(playerRaw)
                if not player.is_connected or player.connection_id ~= ARGV[4] then return 0 end
            end
            local generation = tonumber(ARGV[5])
            local priorRaw = redis.call('HGET', KEYS[2], ARGV[2])
            local prior = priorRaw and cjson.decode(priorRaw) or nil
            if prior and prior.connectionId == ARGV[4] then
                if prior.loadGeneration > generation then return 0 end
                if prior.loadGeneration == generation then
                    if prior.status == 'ready' then return 1 end
                    if prior.status == 'failed' and ARGV[6] == 'loading' then return 1 end
                elseif ARGV[6] ~= 'loading' then return 0 end
            elseif ARGV[6] ~= 'loading' then return 0 end
            redis.call('HSET', KEYS[2], ARGV[2], cjson.encode({
                connectionId=ARGV[4], loadGeneration=generation, status=ARGV[6]
            }))
            redis.call('EXPIRE', KEYS[2], ARGV[7])
            return 1
            """,
                4,
                *keys(snapshot["sessionId"]),
                f"session:{snapshot['sessionId']}:player:{user_id}",
                json.dumps(snapshot),
                "@host" if role == "HOST" else user_id,
                role,
                connection_id,
                generation,
                status,
                state.ROOM_TTL,
            )
        )


async def assert_answer_open(db, session, question):
    has_images = await db.scalar(
        select(QuestionImage.question_id)
        .where(QuestionImage.question_id == question.id)
        .limit(1)
        .with_for_update()
    )
    if not has_images:
        return
    presentation = await ledger.current(
        db, Presentation, session_id=session.id, question_id=question.id
    )
    if (
        session.status != "IN_PROGRESS"
        or session.question_stage != "QUESTION"
        or session.current_question_id != question.id
        or not presentation
        or presentation.skipped
        or presentation.started_at is None
    ):
        raise ValueError("This image question is not open for answers")


async def add_summary_media(db, session_id, rows):
    """Batch descriptors, withhold unstarted media and answer keys in both recaps."""
    if not rows:
        return rows
    questions = list(
        await db.scalars(
            select(Question).where(Question.id.in_([r["questionId"] for r in rows]))
        )
    )
    presentations = {
        p.question_id: p
        for p in await db.scalars(
            select(Presentation).where(Presentation.session_id == session_id)
        )
    }
    by_id = {q.id: q for q in questions}
    for row in rows:
        q = by_id[row["questionId"]]
        p = presentations.get(q.id)
        row["sessionId"] = session_id
        row["media"] = q.media if p and p.started_at and not p.skipped else {}
        if q.image_bindings and (not p or not p.started_at or p.skipped):
            row["resultVisibility"] = "not_presented"
            for key in (
                "answerReveal",
                "answerDistribution",
                "playerAnswer",
                "pointsAwarded",
                "answerTimeMs",
                "correctCount",
                "avgAnswerTimeMs",
                "totalAnswered",
                "rankingStats",
                "swaps",
            ):
                row.pop(key, None)
    return rows
