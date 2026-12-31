"""Absolute SQL score snapshots projected after commit with per-component revisions."""

import asyncio
import json
from collections import Counter

import structlog
from sqlalchemy import select

from ..models.game import Question
from ..models.session import SessionScore
from .map_submission import lock_session
from . import ranking

logger = structlog.get_logger()

# One cache operation, no read/modify/write window and no resurrection of deleted rooms.
_PROJECT = """
local room = redis.call('GET', KEYS[1])
if not room or cjson.decode(room).session_id ~= ARGV[1] then return -1 end
local rev = tonumber(ARGV[2])
local player = redis.call('GET', KEYS[2])
if player then
  local p = cjson.decode(player)
  if tonumber(p.score_revision or -1) < rev then
    p.score = tonumber(ARGV[3]); p.score_revision = rev
    redis.call('SET', KEYS[2], cjson.encode(p))
  end
end
if KEYS[3] ~= '' and tonumber(redis.call('GET', KEYS[5]) or -1) < rev then
  redis.call('DEL', KEYS[3], KEYS[4])
  for _, uid in ipairs(cjson.decode(ARGV[4])) do redis.call('SADD', KEYS[3], uid) end
  for key, count in pairs(cjson.decode(ARGV[5])) do redis.call('HSET', KEYS[4], key, count) end
  redis.call('SET', KEYS[5], rev)
end
return redis.call('SCARD', KEYS[6])
"""


def distribution(question, answers):
    counts = Counter()
    for answer in answers:
        if not answer:
            continue
        if question.type == "map_selection":
            counts[answer["countryId"]] += 1
        elif question.type == "ranking":
            counts.update(ranking.record_keys(answer["order"]))
        elif question.type == "multi_select":
            counts.update(str(i) for i in answer.get("selectedIndices", []))
        elif question.type == "multiple_choice" and "selectedIndex" in answer:
            counts[str(answer["selectedIndex"])] += 1
        elif question.type == "true_false" and "selectedValue" in answer:
            counts["true" if answer["selectedValue"] else "false"] += 1
        elif question.type == "fill_in_the_blank":
            counts[" ".join((answer.get("text") or "").lower().split())] += 1
    return dict(counts)


async def snapshot(db, session_id, user_id, question_id=None):
    session = await lock_session(db, session_id)
    if not session:
        await db.commit()
        return None
    # Locking reads avoid a stale repeatable-read snapshot established before waiting.
    rows = (
        (
            await db.execute(
                select(SessionScore)
                .where(SessionScore.session_id == session_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    total = sum(r.points_awarded for r in rows if r.user_id == user_id)
    qrows = [r for r in rows if r.question_id == question_id]
    question = await db.get(Question, question_id) if question_id else None
    result = dict(
        sessionId=session.id,
        roomCode=session.room_code,
        userId=user_id,
        questionId=question_id,
        scoreRevision=session.score_revision,
        total=total,
        answered=sorted({r.user_id for r in qrows}),
        distribution=distribution(question, [r.answer_data for r in qrows])
        if question
        else {},
    )
    await db.commit()
    return result


async def apply(redis, value):
    if value is None:
        return False
    sid, qid = value["sessionId"], value["questionId"]
    keys = [
        f"room:{value['roomCode']}",
        f"session:{sid}:player:{value['userId']}",
        f"session:{sid}:answered:{qid}" if qid else "",
        f"session:{sid}:dist:{qid}",
        f"session:{sid}:projection:{qid}",
        f"session:{sid}:players",
    ]
    try:
        async with asyncio.timeout(0.5):
            count = await redis.eval(
                _PROJECT,
                len(keys),
                *keys,
                sid,
                value["scoreRevision"],
                value["total"],
                json.dumps(value["answered"]),
                json.dumps(value["distribution"]),
            )
            if count >= 0:
                value["totalPlayers"] = count
            return count >= 0
    except Exception:
        logger.warning("score_projection_deferred", session_id=sid, question_id=qid)
        return False


async def rebuild(db, redis, session_id, user_id, question_id=None):
    value = await snapshot(db, session_id, user_id, question_id)
    await apply(redis, value)
    return value
