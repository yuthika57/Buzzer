from __future__ import annotations

from typing import Annotated, Literal

import structlog
from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..common.dependencies import get_current_user, require_user
from ..common.exceptions import ConflictError, ForbiddenError, NotFoundError
from ..config import settings
from ..database import get_db
from ..models.course import Course, UserCourseAccess
from ..models.game import Game, Question
from ..models.session import GameSession, SessionScore
from ..models.user import User
from ..redis_client import get_redis
from ..schemas.game import (
    ActiveSessionItem,
    MyCourseItem,
    MyGameItem,
    RoomCreateRequest,
    RoomCreateResponse,
    RoomInfoResponse,
)
from ..services import authoring_service, game_service
from ..services import state_service as state

router = APIRouter(prefix="/game", tags=["game"])
logger = structlog.get_logger()


# ---------------------------------------------------------------------------
# Host resource discovery
# ---------------------------------------------------------------------------


@router.get("/my-courses", response_model=list[MyCourseItem])
async def my_courses(
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> list[dict]:
    """
    Returns courses the authenticated user can host.
    ADMIN sees all courses; USER sees courses with HOST role in user_course_access.
    """
    if user.role == "ADMIN":
        result = await db.execute(
            select(Course).order_by(Course.semester.desc(), Course.name)
        )
        return [
            {"id": c.id, "name": c.name, "semester": c.semester, "role": "HOST"}
            for c in result.scalars().all()
        ]

    result = await db.execute(
        select(Course, UserCourseAccess)
        .join(UserCourseAccess, UserCourseAccess.course_id == Course.id)
        .where(
            UserCourseAccess.user_id == user.id,
            UserCourseAccess.role == "HOST",
        )
        .order_by(Course.semester.desc(), Course.name)
    )
    return [
        {"id": c.id, "name": c.name, "semester": c.semester, "role": uca.role}
        for c, uca in result.all()
    ]


@router.get("/my-games", response_model=list[MyGameItem])
async def my_games(
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> list[Game]:
    """
    Returns games the authenticated user can run.
    ADMIN sees every game that has a course; USER sees games in courses where they
    have HOST access. Unassigned legacy games are not runnable, so never listed.
    """
    course_ids = await game_service.host_course_ids(db, user)
    return await authoring_service.list_games(
        db, course_ids=course_ids, assigned_only=True
    )


@router.get("/my-active-sessions", response_model=list[ActiveSessionItem])
async def my_active_sessions(
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    redis=Depends(get_redis),
) -> list[dict]:
    """Returns the caller's LOBBY/IN_PROGRESS sessions whose Redis rooms still exist."""
    result = await db.execute(
        select(GameSession)
        .where(
            GameSession.host_user_id == user.id,
            GameSession.status.in_(["LOBBY", "IN_PROGRESS"]),
        )
        .order_by(GameSession.created_at.desc())
    )
    sessions = result.scalars().all()

    rows = []
    for s in sessions:
        if not await game_service.is_session_live(redis, s):
            continue
        game = await db.get(Game, s.game_id)
        course = await db.get(Course, s.course_id)
        rows.append(
            {
                "session_id": s.id,
                "room_code": s.room_code,
                "status": s.status,
                "game_title": game.title if game else "Unknown",
                "course_name": course.name if course else "Unknown",
                "course_semester": course.semester if course else "",
            }
        )
    return rows


@router.delete("/sessions/{session_id}", status_code=204)
async def delete_session(
    session_id: str,
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    expected_status: Annotated[
        Literal["LOBBY", "IN_PROGRESS", "COMPLETED", "ABANDONED"], Query()
    ],
    redis=Depends(get_redis),
) -> None:
    """Delete only the state the caller confirmed; retain runner/admin permissions."""
    # A locking read sees the latest committed status even under MySQL's default
    # REPEATABLE READ. Hold this row lock through deletion so a concurrent start/
    # complete/abandon cannot change the state between checking and deleting.
    session = await db.get(GameSession, session_id, with_for_update=True)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")

    if user.role != "ADMIN" and session.host_user_id != user.id:
        raise ForbiddenError("Only the session host can delete this session")
    if not game_service.can_delete_session(user, session):
        raise ForbiddenError(
            "Only an admin can delete a completed or in-progress session"
        )

    if session.status != expected_status:
        raise ConflictError(
            f"Session status changed from {expected_status} to {session.status}. "
            "Nothing was deleted. Review the updated session before confirming again."
        )

    # Wipe Redis state (room key, player keys, question key, answered sets, dist hashes)
    await state.delete_room_state(redis, session.room_code, session_id)

    # Delete from MySQL — cascade="all, delete-orphan" removes session_scores automatically
    await db.delete(session)
    await db.commit()

    logger.info("session_deleted", session_id=session_id, deleted_by=user.id)


# ---------------------------------------------------------------------------
# Room management
# ---------------------------------------------------------------------------


@router.post("/rooms", response_model=RoomCreateResponse, status_code=201)
async def create_room(
    body: RoomCreateRequest,
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    redis=Depends(get_redis),
) -> dict:
    session = await game_service.create_room(
        db=db,
        redis=redis,
        host=user,
        game_id=body.game_id,
        course_id=body.course_id,
        max_rooms=settings.MAX_ROOMS,
        allow_guests=body.allow_guests,
    )
    return {"room_code": session.room_code, "session_id": session.id}


@router.get("/rooms/{room_code}/ping")
async def ping_room(
    room_code: str,
    db: Annotated[AsyncSession, Depends(get_db)],
    redis=Depends(get_redis),
) -> dict:
    session, room = await game_service.get_session_by_code(db, redis, room_code.upper())
    if not room:
        raise NotFoundError("Room not found or temporarily unavailable")
    if session.status not in ("LOBBY", "IN_PROGRESS"):
        raise ConflictError("This game has already ended")
    return {"status": session.status}


@router.get("/rooms/{room_code}", response_model=RoomInfoResponse)
async def get_room(
    room_code: str,
    _: Annotated[User, Depends(get_current_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    redis=Depends(get_redis),
) -> dict:
    """Get session metadata for reconnection. Any authenticated user can call this."""
    session, _ = await game_service.get_session_by_code(db, redis, room_code.upper())

    # Fetch related records for the response
    game = await db.get(Game, session.game_id)
    course = await db.get(Course, session.course_id)

    q_count_result = await db.execute(
        select(Question).where(Question.game_id == session.game_id)
    )
    question_count = len(q_count_result.scalars().all())

    return {
        "session_id": session.id,
        "room_code": session.room_code,
        "status": session.status,
        "game_title": game.title if game else "Unknown",
        "course_id": session.course_id,
        "course_name": course.name if course else "Unknown",
        "course_semester": course.semester if course else "",
        "question_count": question_count,
    }


# ---------------------------------------------------------------------------
# Post-game guest reconciliation (host-facing)
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/questions/{question_id}/images/{image_id}/content")
async def session_image_content(
    session_id: str,
    question_id: int,
    image_id: str,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    redis=Depends(get_redis),
):
    import asyncio
    from fastapi import HTTPException
    from ..models.image import QuestionImage
    from ..models.media_presentation import QuestionMediaPresentation
    from ..services import image_service

    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError("Session not found")
    if user.role != "ADMIN" and session.host_user_id != user.id:
        await game_service.authorise_player(db, user, session)
        score = await db.scalar(
            select(SessionScore.id)
            .where(
                SessionScore.session_id == session_id, SessionScore.user_id == user.id
            )
            .limit(1)
        )
        if score is None:
            try:
                async with asyncio.timeout(0.5):
                    member = await redis.sismember(
                        f"session:{session_id}:players", user.id
                    )
            except Exception as exc:
                raise HTTPException(
                    503, "Session membership unavailable; retry shortly"
                ) from exc
            if not member:
                raise ForbiddenError("Session membership is required")
    question = await db.get(Question, question_id)
    presentation = await db.get(QuestionMediaPresentation, (session_id, question_id))
    visible = (
        presentation
        and not presentation.skipped
        and (
            presentation.started_at is not None
            or (
                session.status in ("LOBBY", "IN_PROGRESS")
                and session.current_question_id == question_id
                and session.question_stage == "PREPARING"
            )
        )
    )
    if not question or question.game_id != session.game_id or not visible:
        raise NotFoundError("Question image is not exposed")
    attached = await db.scalar(
        select(QuestionImage.question_id)
        .where(
            QuestionImage.question_id == question_id, QuestionImage.image_id == image_id
        )
        .limit(1)
    )
    if attached is None:
        raise NotFoundError("Image is not attached to this question")
    return await image_service.content(db, session.game_id, image_id)


@router.get("/sessions/{session_id}/guests")
async def list_session_guests(
    session_id: str,
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> list[dict]:
    """List unmerged guest players from a completed session."""
    from ..models.user import User as UserModel

    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")

    # Only the session host or an admin can see this
    if user.role != "ADMIN" and session.host_user_id != user.id:
        from ..common.exceptions import ForbiddenError

        raise ForbiddenError("Only the session host can view guest players")

    result = await db.execute(
        select(UserModel)
        .join(SessionScore, SessionScore.user_id == UserModel.id)
        .where(
            SessionScore.session_id == session_id,
            UserModel.role == "GUEST",
        )
        .distinct()
    )
    guests = result.scalars().all()
    return [
        {
            "id": g.id,
            "display_name": g.display_name,
            "email": g.email,
        }
        for g in guests
    ]


@router.post("/sessions/{session_id}/merge-guest", status_code=204)
async def merge_guest_for_session(
    session_id: str,
    body: dict,
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> None:
    """Host-initiated guest merge. Delegates to the same logic as the admin endpoint."""
    from ..models.user import User as UserModel

    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")
    if user.role != "ADMIN" and session.host_user_id != user.id:
        from ..common.exceptions import ForbiddenError

        raise ForbiddenError("Only the session host can merge guest players")

    guest_user_id: str = body.get("guest_user_id", "")
    target_netid: str = body.get("target_netid", "")

    if not guest_user_id or not target_netid:
        from ..common.exceptions import ConflictError

        raise ConflictError("guest_user_id and target_netid are required")

    guest = await db.get(UserModel, guest_user_id)
    if not guest or guest.role != "GUEST":
        raise NotFoundError(f"Guest user {guest_user_id} not found")

    real_result = await db.execute(
        select(UserModel).where(UserModel.netid == target_netid.lower())
    )
    real_user = real_result.scalar_one_or_none()
    if not real_user:
        raise NotFoundError(f"No user with netid '{target_netid}' found")

    from ..services.map_submission import merge_guest

    await merge_guest(db, guest_user_id, real_user.id)

    await db.delete(guest)
    logger.info(
        "guest_merged_by_host",
        guest_id=guest_user_id,
        real_user_id=real_user.id,
        session_id=session_id,
    )


# ---------------------------------------------------------------------------
# Session score export
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/export")
async def export_session_scores(
    session_id: str,
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> StreamingResponse:
    """Download session scores as a CSV. Accessible by the session host or an admin."""
    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")

    if user.role != "ADMIN" and session.host_user_id != user.id:
        from ..common.exceptions import ForbiddenError

        raise ForbiddenError("Only the session host can export scores")

    from ..services.export_service import build_session_csv

    filename, content = await build_session_csv(db, session_id)

    return StreamingResponse(
        iter([content]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
