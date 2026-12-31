from __future__ import annotations

import asyncio
import secrets
import uuid
from datetime import datetime, timezone

import structlog
from fastapi import HTTPException
from ..database import AsyncSessionLocal
from rapidfuzz.distance import Levenshtein
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from sqlalchemy.ext.asyncio import AsyncSession

from ..common.exceptions import ConflictError, ForbiddenError, NotFoundError
from ..models.course import CourseRoster, UserCourseAccess
from ..models.game import Game, Question
from ..models.session import GameSession, SessionScore
from ..models.map_submission import MapQuestionPhase
from ..models.user import User
from ..schemas.game import ScoreResult
from . import ranking, map_selection, map_submission, score_projection
from . import state_service as state

logger = structlog.get_logger()

# Character set from spec: unambiguous alphanumeric (no 0/O/1/I/L)
_ROOM_CHARSET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_MAX_CODE_ATTEMPTS = 5


# ---------------------------------------------------------------------------
# Room code generation
# ---------------------------------------------------------------------------


async def generate_room_code(redis: Redis) -> str:
    for _ in range(_MAX_CODE_ATTEMPTS):
        code = "".join(secrets.choice(_ROOM_CHARSET) for _ in range(6))
        if not await redis.exists(f"room:{code}"):
            return code
    raise ConflictError("Could not generate a unique room code — try again")


# ---------------------------------------------------------------------------
# Access validation helpers
# ---------------------------------------------------------------------------


async def assert_host_can_use_course(
    db: AsyncSession, user: User, course_id: int, *, current: bool = False
) -> None:
    """Admin can use any course; USER must have HOST role in user_course_access."""
    db.info["authoring_user"] = user
    if current:
        user = await db.scalar(
            select(User)
            .where(User.id == user.id)
            .with_for_update(read=True)
            .execution_options(populate_existing=True)
        )
        if user is None:
            raise ForbiddenError("User no longer exists")
    if user.role == "ADMIN":
        from ..models.course import Course

        course = await db.get(Course, course_id)
        if not course:
            raise NotFoundError(f"Course {course_id} not found")
        return

    query = select(UserCourseAccess).where(
        UserCourseAccess.user_id == user.id,
        UserCourseAccess.course_id == course_id,
        UserCourseAccess.role == "HOST",
    )
    result = await db.execute(query.with_for_update(read=True) if current else query)
    if not result.scalar_one_or_none():
        raise ForbiddenError("You do not have HOST access to this course")


async def host_course_ids(db: AsyncSession, user: User) -> list[int] | None:
    """IDs of courses the user can HOST, or None for ADMIN (meaning every course)."""
    if user.role == "ADMIN":
        return None
    result = await db.execute(
        select(UserCourseAccess.course_id).where(
            UserCourseAccess.user_id == user.id,
            UserCourseAccess.role == "HOST",
        )
    )
    return list(result.scalars().all())


async def assert_host_can_use_game(
    db: AsyncSession, user: User, game_id: int, *, current: bool = False
) -> Game:
    """Admin can use any game; USER must have HOST role on the game's course.

    Game access comes from the course (T4 design D1); user_game_access is no longer
    consulted. Unassigned games (course_id NULL) are admin-only. Returns the game.
    """
    db.info["authoring_user"] = user
    game = await db.get(Game, game_id)
    if not game:
        raise NotFoundError(f"Game {game_id} not found")
    if current:
        user = await db.scalar(
            select(User)
            .where(User.id == user.id)
            .with_for_update(read=True)
            .execution_options(populate_existing=True)
        )
        if user is None:
            raise ForbiddenError("User no longer exists")
    if user.role == "ADMIN":
        return game
    if game.course_id is None:
        raise ForbiddenError("You do not have access to this game")
    await assert_host_can_use_course(db, user, game.course_id, current=current)
    return game


async def assert_host_can_view_session(
    db: AsyncSession, user: User, session: GameSession
) -> None:
    """History belongs to the session's course, including legacy cross-course games."""
    await assert_host_can_use_course(db, user, session.course_id)


async def is_session_live(redis: Redis, session: GameSession) -> bool:
    """Stale MySQL rows must neither lock authoring nor offer a dead Rejoin link."""
    if session.status not in ("LOBBY", "IN_PROGRESS"):
        return False
    try:
        async with asyncio.timeout(0.5):
            room = await state.get_room_state(redis, session.room_code)
    except Exception as exc:
        raise HTTPException(503, "Room state unavailable; retry shortly") from exc
    return bool(room and room.get("session_id") == session.id)


def can_delete_session(user: User, session: GameSession) -> bool:
    return user.role == "ADMIN" or (
        session.host_user_id == user.id and session.status in ("LOBBY", "ABANDONED")
    )


# ---------------------------------------------------------------------------
# Session lifecycle
# ---------------------------------------------------------------------------


async def create_room(
    db: AsyncSession,
    redis: Redis,
    host: User,
    game_id: int,
    course_id: int,
    max_rooms: int = 50,
    allow_guests: bool = False,
) -> GameSession:
    from .authoring_service import lock_game

    await assert_host_can_use_course(db, host, course_id)
    game = await assert_host_can_use_game(db, host, game_id)
    # Redis-only publications awaiting SQL commit (or orphaned after rollback) do not count.
    sessions = await db.scalars(
        select(GameSession).where(GameSession.status.in_(("LOBBY", "IN_PROGRESS")))
    )
    room_count = 0
    for existing in sessions:
        if await is_session_live(redis, existing):
            room_count += 1
    if room_count >= max_rooms:
        raise ConflictError(f"Maximum of {max_rooms} concurrent rooms reached")
    room_code = await generate_room_code(redis)
    await lock_game(db, game)
    if game.archived_at is not None:
        raise ConflictError("Game is archived")
    if game.course_id != course_id:
        raise ConflictError("This game belongs to a different course")
    session_id, host_id = str(uuid.uuid4()), host.id
    session = GameSession(
        id=session_id,
        room_code=room_code,
        game_id=game_id,
        course_id=course_id,
        host_user_id=host_id,
        status="LOBBY",
        allow_guests=allow_guests,
    )
    db.add(session)
    await db.flush()
    await map_submission.initialize(db, session_id, game_id)
    try:
        async with asyncio.timeout(0.5):
            published = await state.publish_room(
                redis,
                room_code,
                {
                    "session_id": session_id,
                    "game_id": game_id,
                    "course_id": course_id,
                    "host_user_id": host_id,
                    "status": "LOBBY",
                    "created_at": datetime.now(timezone.utc).isoformat(),
                },
            )
        if not published:
            raise ConflictError("Room code collision; try again")
    except Exception as exc:
        await db.rollback()
        try:
            async with asyncio.timeout(0.5):
                await state.delete_owned_room(redis, room_code, session_id)
        except Exception:
            pass  # an orphan is unusable without its committed SQL identity; TTL cleans it
        if isinstance(exc, ConflictError):
            raise
        raise HTTPException(503, "Room publication failed; retry shortly") from exc
    try:
        await db.commit()  # game reservation ends only AFTER Redis publication
    except Exception as exc:
        # A lost commit acknowledgement is ambiguous; never blindly remove its room.
        await db.rollback()
        try:
            async with asyncio.timeout(2):
                async with AsyncSessionLocal() as recovery:
                    await recovery.scalar(
                        select(Game.id).where(Game.id == game_id).with_for_update()
                    )
                    committed = await recovery.get(GameSession, session_id)
                    if committed:
                        return committed
                    async with asyncio.timeout(0.5):
                        await state.delete_owned_room(redis, room_code, session_id)
        except Exception:
            pass
        raise HTTPException(
            503,
            "Room creation outcome unavailable; refresh active rooms before retrying",
        ) from exc
    logger.info(
        "room_created", room_code=room_code, session_id=session_id, game_id=game_id
    )
    return session


async def get_session_by_code(
    db: AsyncSession, redis: Redis, room_code: str
) -> tuple[GameSession, dict | None]:
    """
    Return (session, redis_state). redis_state is None if Redis has no record
    (session may still be in MySQL as COMPLETED/ABANDONED).
    """
    redis_state = await state.get_room_state(redis, room_code)

    result = await db.execute(
        select(GameSession)
        .where(GameSession.room_code == room_code)
        .options(selectinload(GameSession.game))
    )
    session = result.scalar_one_or_none()
    if not session:
        raise NotFoundError(f"Room '{room_code}' not found or has expired")

    if redis_state and redis_state.get("session_id") != session.id:
        redis_state = None
    return session, redis_state


async def start_game(
    db: AsyncSession, redis: Redis, session: GameSession
) -> list[Question]:
    """Transition LOBBY → IN_PROGRESS. Returns ordered question list."""
    if session.status != "LOBBY":
        raise ConflictError(f"Cannot start a game in '{session.status}' state")

    result = await db.execute(
        select(Question)
        .where(Question.game_id == session.game_id)
        .order_by(Question.order_index)
    )
    questions = result.scalars().all()
    if not questions:
        raise ConflictError(
            "This game has no questions — add questions before starting"
        )

    session.status = "IN_PROGRESS"
    # Commit immediately so concurrent on_submit_answer handlers in separate DB
    # sessions see IN_PROGRESS rather than the unflushed LOBBY status.
    await db.commit()

    # Update Redis status
    room_state = await state.get_room_state(redis, session.room_code)
    if room_state:
        room_state["status"] = "IN_PROGRESS"
        await state.set_room_state(redis, session.room_code, room_state)

    logger.info("game_started", session_id=session.id, question_count=len(questions))
    return list(questions)


async def complete_game(db: AsyncSession, redis: Redis, session: GameSession) -> None:
    session = await map_submission.lock_session(db, session.id)
    await map_submission.end_phases(db, session, "COMPLETED", True)
    session.status = "COMPLETED"
    session.question_stage = "COMPLETED"
    session.media_revision += 1
    session.completed_at = datetime.now(timezone.utc)
    # Commit so player join attempts racing with game_over see COMPLETED.
    await db.commit()
    logger.info("game_completed", session_id=session.id)
    # Keep Redis state 10 more minutes for reconnection, then let it expire naturally


async def abandon_game(db: AsyncSession, redis: Redis, session: GameSession) -> None:
    session = await map_submission.lock_session(db, session.id)
    await map_submission.end_phases(db, session, "ABANDONED", False)
    session.status = "ABANDONED"
    session.question_stage = "COMPLETED"
    session.media_revision += 1
    session.completed_at = datetime.now(timezone.utc)
    await db.commit()
    await state.delete_room_state(redis, session.room_code, session.id)
    logger.info("game_abandoned", session_id=session.id)


# ---------------------------------------------------------------------------
# Player authorisation at join time
# ---------------------------------------------------------------------------


async def authorise_player(db: AsyncSession, user: User, session: GameSession) -> str:
    """
    Check whether the player is permitted to join this session.
    Returns the display name to use for the player.
    Raises ForbiddenError / NotFoundError if not authorised.
    """
    if user.role == "GUEST":
        if not session.allow_guests:
            raise ForbiddenError("This room does not allow guests")
        return user.display_name or "Guest"

    if user.role == "ADMIN":
        return user.display_name or user.username or "Admin"

    # OAuth2 user — check course roster
    if user.netid:
        result = await db.execute(
            select(CourseRoster).where(
                CourseRoster.course_id == session.course_id,
                CourseRoster.netid == user.netid,
                CourseRoster.is_active == True,  # noqa: E712
            )
        )
        roster_entry = result.scalar_one_or_none()
        if roster_entry:
            return roster_entry.full_name  # first name from CSV

    # Local account with explicit PLAYER role for this course
    result = await db.execute(
        select(UserCourseAccess).where(
            UserCourseAccess.user_id == user.id,
            UserCourseAccess.course_id == session.course_id,
            UserCourseAccess.role == "PLAYER",
        )
    )
    if result.scalar_one_or_none():
        return user.display_name or user.username or "Player"

    # Local account with HOST role can also join as player
    result = await db.execute(
        select(UserCourseAccess).where(
            UserCourseAccess.user_id == user.id,
            UserCourseAccess.course_id == session.course_id,
            UserCourseAccess.role == "HOST",
        )
    )
    if result.scalar_one_or_none():
        return user.display_name or user.username or "Host"

    raise ForbiddenError("You are not enrolled in the course roster for this game")


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------


def calculate_score(question: Question, answer_data: dict) -> ScoreResult:
    """
    Calculate points for a player's answer.
    COMPLETENESS: any answer = full points, no answer = 0
    ACCURACY:     points come from answer_data.answer_points per selected option
    """
    if question.type == "map_selection":
        return map_selection.score(question, answer_data)

    if not answer_data:
        return ScoreResult(points_awarded=0, is_correct=False)

    if question.grading_type == "COMPLETENESS":
        return ScoreResult(points_awarded=question.points_value, is_correct=True)

    # ACCURACY
    if question.type == "multiple_choice":
        selected = answer_data.get("selectedIndex")
        if selected is None:
            return ScoreResult(points_awarded=0, is_correct=False)
        pts_list: list[float] = question.answer_data.get("answer_points", [])
        if not (0 <= selected < len(pts_list)):
            return ScoreResult(points_awarded=0, is_correct=False)
        points = pts_list[selected]
        return ScoreResult(
            points_awarded=points,
            is_correct=(points == question.points_value),
        )

    if question.type == "true_false":
        selected = answer_data.get("selectedValue")
        if selected is None:
            return ScoreResult(points_awarded=0, is_correct=False)
        pts_map: dict = question.answer_data.get("answer_points", {})
        key = "true" if selected else "false"
        points = pts_map.get(key, 0)
        return ScoreResult(
            points_awarded=points,
            is_correct=(points == question.points_value),
        )

    if question.type == "fill_in_the_blank":
        text = " ".join((answer_data.get("text") or "").lower().split())
        if not text:
            return ScoreResult(points_awarded=0, is_correct=False)
        accepted = [
            " ".join(a.lower().split())
            for a in question.answer_data.get("acceptedAnswers", [])
        ]
        answer_pts: list[float] = question.answer_data.get("answerPoints", [])
        max_dist = int(question.answer_data.get("editDistance", 0))
        best: float = 0.0
        for i, a in enumerate(accepted):
            if Levenshtein.distance(text, a) <= max_dist:
                pts = answer_pts[i] if i < len(answer_pts) else question.points_value
                best = max(best, pts)
        return ScoreResult(
            points_awarded=best,
            is_correct=(best >= question.points_value),
        )

    if question.type == "multi_select":
        selected = answer_data.get("selectedIndices")
        if not isinstance(selected, list):
            return ScoreResult(points_awarded=0, is_correct=False)
        pts_list: list[float] = question.answer_data.get("answer_points", [])
        raw = sum(
            pts_list[i]
            for i in selected
            if isinstance(i, int) and 0 <= i < len(pts_list)
        )
        score = max(0.0, raw)
        return ScoreResult(
            points_awarded=score,
            is_correct=(score >= question.points_value and question.points_value > 0),
        )

    if question.type == "ranking":
        order = answer_data.get("order")
        correct = question.answer_data.get("correctOrder")
        if not ranking.is_valid_order(order, len(question.config.get("items", []))):
            return ScoreResult(points_awarded=0, is_correct=False)
        points, is_correct, _ = ranking.score(question.points_value, order, correct)
        return ScoreResult(points_awarded=points, is_correct=is_correct)

    return ScoreResult(points_awarded=0, is_correct=False)


async def record_answer(
    db: AsyncSession,
    redis: Redis,
    session_id: str,
    user_id: str,
    question: Question,
    answer_data: dict,
    answer_time_ms: int | None,
) -> tuple[ScoreResult, dict]:
    """
    Score an answer, write it to MySQL immediately, and update Redis score.
    Returns the score result and committed absolute SQL snapshot.
    """
    session = await map_submission.lock_session(db, session_id)
    if question.type == "map_selection":
        raise ValueError("Map answers require the durable submission ledger")
    from .media_preparation import assert_answer_open

    await assert_answer_open(db, session, question)
    existing = (
        (
            await db.execute(
                select(SessionScore)
                .where(
                    SessionScore.session_id == session_id,
                    SessionScore.user_id == user_id,
                    SessionScore.question_id == question.id,
                )
                .with_for_update()
            )
        )
        .scalars()
        .first()
    )
    if existing:
        result = ScoreResult(
            points_awarded=existing.points_awarded, is_correct=existing.is_correct
        )
    else:
        result = calculate_score(question, answer_data)
        db.add(
            SessionScore(
                session_id=session_id,
                user_id=user_id,
                question_id=question.id,
                points_awarded=result.points_awarded,
                answer_time_ms=answer_time_ms,
                is_correct=result.is_correct,
                answer_data=answer_data or None,
            )
        )
        session.score_revision += 1
    await db.commit()
    projection = await score_projection.rebuild(
        db, redis, session_id, user_id, question.id
    )
    return result, projection


# ---------------------------------------------------------------------------
# Leaderboard
# ---------------------------------------------------------------------------


async def get_leaderboard(db: AsyncSession, session_id: str) -> list[dict]:
    """
    Aggregate session_scores from MySQL to produce a leaderboard.
    Used for QUESTION_RESULTS and GAME_OVER broadcasts.
    """
    from sqlalchemy import func as sqlfunc

    rows = await db.execute(
        select(
            SessionScore.user_id,
            sqlfunc.sum(SessionScore.points_awarded).label("total_score"),
        )
        .where(SessionScore.session_id == session_id)
        .group_by(SessionScore.user_id)
        .order_by(sqlfunc.sum(SessionScore.points_awarded).desc())
    )
    return [{"user_id": r.user_id, "score": float(r.total_score or 0)} for r in rows]


async def get_player_question_summary(
    db: AsyncSession, session_id: str, user_id: str
) -> list[dict]:
    """
    Per-question breakdown for a single player — used in GAME_OVER payload.
    """
    rows = await db.execute(
        select(
            Question.id.label("question_id"),
            Question.prompt,
            Question.points_value,
            Question.type.label("q_type"),
            Question.grading_type,
            Question.config,
            Question.answer_data.label("q_answer_data"),
            SessionScore.points_awarded,
            SessionScore.answer_time_ms,
            SessionScore.is_correct,
            SessionScore.answer_data.label("player_answer"),
        )
        .join(GameSession, GameSession.game_id == Question.game_id)
        .outerjoin(
            SessionScore,
            (SessionScore.question_id == Question.id)
            & (SessionScore.session_id == session_id)
            & (SessionScore.user_id == user_id),
        )
        .where(GameSession.id == session_id)
        .order_by(Question.order_index)
    )

    result = []
    for r in rows:
        q_type = r.q_type
        grading_type = r.grading_type
        q_ans = r.q_answer_data or {}
        pts_val = r.points_value

        if q_type == "map_selection":
            reveal = map_selection.reveal(grading_type, q_ans)
        elif grading_type == "COMPLETENESS":
            reveal: dict = {"type": "completeness"}
        elif q_type == "multiple_choice":
            pts = q_ans.get("answer_points", [])
            correct_indices = [i for i, p in enumerate(pts) if p >= pts_val]
            reveal = {"type": "multiple_choice", "correctIndices": correct_indices}
        elif q_type == "true_false":
            pts_map = q_ans.get("answer_points", {})
            correct_true = pts_map.get("true", 0) >= pts_val
            reveal = {"type": "true_false", "correctValue": correct_true}
        elif q_type == "fill_in_the_blank":
            reveal = {
                "type": "fill_in_the_blank",
                "acceptedAnswers": q_ans.get("acceptedAnswers", []),
                "editDistance": q_ans.get("editDistance", 0),
            }
        elif q_type == "multi_select":
            reveal = {
                "type": "multi_select",
                "answerPoints": q_ans.get("answer_points", []),
            }
        elif q_type == "ranking":
            reveal = ranking.reveal(q_ans)
        else:
            reveal = {}

        row = {
            "questionId": r.question_id,
            "prompt": r.prompt,
            "type": q_type,
            "gradingType": grading_type,
            "config": r.config or {},
            "pointsAwarded": r.points_awarded or 0,
            "maxPoints": pts_val,
            "answerTimeMs": r.answer_time_ms,
            "playerAnswer": r.player_answer,
            "answerReveal": reveal,
        }
        if q_type == "map_selection":
            phase = await db.get(MapQuestionPhase, (session_id, r.question_id))
            row["resultVisibility"] = map_selection.visibility(phase)
            if row["resultVisibility"] == "revealed":
                row["isCorrect"] = bool(r.is_correct) if r.player_answer else None
            else:
                for key in (
                    "pointsAwarded",
                    "answerTimeMs",
                    "playerAnswer",
                    "answerReveal",
                ):
                    row.pop(key, None)
        if q_type == "ranking" and grading_type == "ACCURACY":
            row["swaps"] = ranking.swaps_for(r.player_answer, r.config or {}, q_ans)
        result.append(row)

    from .media_preparation import add_summary_media

    return await add_summary_media(db, session_id, result)


async def get_host_question_summary(
    db: AsyncSession, session_id: str, total_players: int
) -> list[dict]:
    """Per-question breakdown for the host game-over screen.
    Returns prompt, answer reveal, distribution, and correct/answered counts."""
    from collections import defaultdict

    rows = await db.execute(
        select(
            Question.id.label("question_id"),
            Question.order_index,
            Question.prompt,
            Question.type.label("q_type"),
            Question.grading_type,
            Question.config,
            Question.answer_data.label("q_answer_data"),
            Question.points_value,
            SessionScore.user_id,
            SessionScore.points_awarded,
            SessionScore.answer_data.label("player_answer"),
            SessionScore.answer_time_ms,
            SessionScore.is_correct,
        )
        .join(GameSession, GameSession.game_id == Question.game_id)
        .outerjoin(
            SessionScore,
            (SessionScore.question_id == Question.id)
            & (SessionScore.session_id == session_id),
        )
        .where(GameSession.id == session_id)
        .order_by(Question.order_index)
    )

    questions_meta: dict[int, dict] = {}
    questions_order: list[int] = []
    scores_by_q: dict[int, list[dict]] = defaultdict(list)

    for r in rows:
        qid = r.question_id
        if qid not in questions_meta:
            questions_meta[qid] = {
                "order_index": r.order_index,
                "prompt": r.prompt,
                "type": r.q_type,
                "grading_type": r.grading_type,
                "config": r.config or {},
                "answer_data": r.q_answer_data or {},
                "points_value": r.points_value,
            }
            questions_order.append(qid)
        if r.user_id is not None:
            scores_by_q[qid].append(
                {
                    "player_answer": r.player_answer,
                    "is_correct": bool(r.is_correct),
                    "points_awarded": r.points_awarded or 0,
                    "answer_time_ms": r.answer_time_ms,
                }
            )

    result = []
    for qnum, qid in enumerate(questions_order, start=1):
        q = questions_meta[qid]
        scores = scores_by_q[qid]
        q_type = q["type"]
        q_ans = q["answer_data"]
        pts_val = q["points_value"]
        grading_type = q["grading_type"]

        if q_type == "map_selection":
            reveal = map_selection.reveal(grading_type, q_ans)
        elif grading_type == "COMPLETENESS":
            reveal: dict = {"type": "completeness"}
        elif q_type == "multiple_choice":
            pts_list = q_ans.get("answer_points", [])
            reveal = {
                "type": "multiple_choice",
                "correctIndices": [i for i, p in enumerate(pts_list) if p >= pts_val],
            }
        elif q_type == "true_false":
            pts_map = q_ans.get("answer_points", {})
            reveal = {
                "type": "true_false",
                "correctValue": pts_map.get("true", 0) >= pts_val,
            }
        elif q_type == "fill_in_the_blank":
            reveal = {
                "type": "fill_in_the_blank",
                "acceptedAnswers": q_ans.get("acceptedAnswers", []),
                "editDistance": q_ans.get("editDistance", 0),
            }
        elif q_type == "multi_select":
            reveal = {
                "type": "multi_select",
                "answerPoints": q_ans.get("answer_points", []),
            }
        elif q_type == "ranking":
            reveal = ranking.reveal(q_ans)
        else:
            reveal = {}

        dist: dict[str, int] = {}
        correct_count = 0
        total_time = 0
        time_count = 0
        for s in scores:
            ans = s["player_answer"]
            if ans:
                if q_type == "map_selection":
                    k = ans["countryId"]
                    dist[k] = dist.get(k, 0) + 1
                elif q_type == "multiple_choice":
                    idx = ans.get("selectedIndex")
                    if idx is not None:
                        k = str(idx)
                        dist[k] = dist.get(k, 0) + 1
                elif q_type == "true_false":
                    val = ans.get("selectedValue")
                    if val is not None:
                        k = "true" if val else "false"
                        dist[k] = dist.get(k, 0) + 1
                elif q_type == "fill_in_the_blank":
                    text = (ans.get("text") or "").strip().lower()
                    if text:
                        dist[text] = dist.get(text, 0) + 1
                elif q_type == "multi_select":
                    indices = ans.get("selectedIndices")
                    if isinstance(indices, list):
                        for idx in indices:
                            if isinstance(idx, int):
                                k = str(idx)
                                dist[k] = dist.get(k, 0) + 1
                elif q_type == "ranking":
                    order = ans.get("order")
                    if ranking.is_valid_order(order, len(q["config"].get("items", []))):
                        for k in ranking.record_keys(order):
                            dist[k] = dist.get(k, 0) + 1
            if s["is_correct"]:
                correct_count += 1
            if s["answer_time_ms"] is not None:
                total_time += s["answer_time_ms"]
                time_count += 1

        row = {
            "questionId": qid,
            "questionNumber": qnum,
            "prompt": q["prompt"],
            "type": q_type,
            "gradingType": grading_type,
            "config": q["config"],
            "pointsValue": pts_val,
            "answerReveal": reveal,
            "answerDistribution": dist,
            "totalAnswered": len(scores),
            "totalPlayers": total_players,
            "correctCount": correct_count,
            "avgAnswerTimeMs": round(total_time / time_count) if time_count else None,
        }
        if q_type == "map_selection":
            phase = await db.get(MapQuestionPhase, (session_id, qid))
            row["resultVisibility"] = map_selection.visibility(phase)
            if row["resultVisibility"] != "revealed":
                for key in (
                    "answerReveal",
                    "answerDistribution",
                    "correctCount",
                    "avgAnswerTimeMs",
                    "totalAnswered",
                ):
                    row.pop(key, None)
        if q_type == "ranking":
            row["rankingStats"] = ranking.stats(
                grading_type,
                q["config"],
                q_ans,
                dist,
                [(s["points_awarded"], s["is_correct"]) for s in scores],
            )
        result.append(row)

    from .media_preparation import add_summary_media

    return await add_summary_media(db, session_id, result)
