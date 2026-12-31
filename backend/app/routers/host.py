"""Host-facing management API.

Every endpoint requires a host (ADMIN, or HOST of at least one course) *and* runs the
per-course check listed in the spec, so a non-admin never sees data for a course
where they are not HOST. Game authoring is shared with admin; session reads are
scoped to the session course.
"""

from __future__ import annotations

import io
from typing import Annotated

import structlog
from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..common.dependencies import require_user
from ..common.exceptions import ForbiddenError, NotFoundError
from ..database import get_db
from ..models.course import Course, CourseRoster
from ..models.game import Game, Question
from ..models.session import GameSession, SessionScore
from ..models.user import User
from ..redis_client import get_redis
from ..schemas.admin import (
    GameCreate,
    GameResponse,
    GameUpdate,
    QuestionCreate,
    QuestionReorder,
    QuestionResponse,
    QuestionUpdate,
    RosterEntryPatch,
    RosterEntryResponse,
    RosterImportPayload,
    RosterUploadResult,
)
from ..schemas.game import HostSessionItem
from ..services import authoring_service as authoring, game_service, image_service
from ..services.export_service import build_canvas_csv, build_session_csv
from ..services.report_service import build_session_report
from ..services.roster_service import process_roster_csv, process_roster_rows

router = APIRouter(prefix="/host", tags=["host"])
logger = structlog.get_logger()

# Matches Nginx's default client_max_body_size for /api/; enforced here too for direct hits.
ROSTER_CSV_BYTES = 1024 * 1024


async def require_host(
    user: Annotated[User, Depends(require_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> User:
    """ADMIN, or a USER with HOST access to at least one course (GUEST rejected)."""
    if user.role != "ADMIN" and not await game_service.host_course_ids(db, user):
        raise ForbiddenError("You do not have HOST access to any course")
    return user


HostUser = Annotated[User, Depends(require_host)]
DB = Annotated[AsyncSession, Depends(get_db)]


# ---------------------------------------------------------------------------
# Roster
# ---------------------------------------------------------------------------


@router.get("/courses/{course_id}/roster", response_model=list[RosterEntryResponse])
async def list_roster(course_id: int, user: HostUser, db: DB) -> list[CourseRoster]:
    await game_service.assert_host_can_use_course(db, user, course_id)
    result = await db.execute(
        select(CourseRoster)
        .where(CourseRoster.course_id == course_id)
        .order_by(CourseRoster.full_name)
    )
    return result.scalars().all()


@router.post("/courses/{course_id}/roster", response_model=RosterUploadResult)
async def upload_roster_csv(
    course_id: int,
    file: Annotated[UploadFile, File(description="Canvas gradebook CSV export")],
    user: HostUser,
    db: DB,
) -> RosterUploadResult:
    """Raw Canvas gradebook CSV, parsed server-side. Full replace, like `roster/import`."""
    await game_service.assert_host_can_use_course(db, user, course_id)
    content = await file.read(ROSTER_CSV_BYTES + 1)
    if len(content) > ROSTER_CSV_BYTES:
        raise HTTPException(413, "Roster CSV exceeds the 1 MB upload limit")
    result = await process_roster_csv(db, course_id, content)
    logger.info("roster_uploaded_by_host", course_id=course_id, host_id=user.id)
    return result


@router.post("/courses/{course_id}/roster/import", response_model=RosterUploadResult)
async def import_roster_rows(
    course_id: int, payload: RosterImportPayload, user: HostUser, db: DB
) -> RosterUploadResult:
    """Full replace: active entries missing from the upload are deactivated."""
    await game_service.assert_host_can_use_course(db, user, course_id)
    rows = [
        {"netid": r.netid, "full_name": r.full_name, "email": r.email}
        for r in payload.rows
    ]
    result = await process_roster_rows(db, course_id, rows)
    logger.info("roster_imported_by_host", course_id=course_id, host_id=user.id)
    return result


@router.patch(
    "/courses/{course_id}/roster/{roster_id}", response_model=RosterEntryResponse
)
async def patch_roster_entry(
    course_id: int, roster_id: int, body: RosterEntryPatch, user: HostUser, db: DB
) -> CourseRoster:
    await game_service.assert_host_can_use_course(db, user, course_id)
    result = await db.execute(
        select(CourseRoster).where(
            CourseRoster.id == roster_id,
            CourseRoster.course_id == course_id,
        )
    )
    entry = result.scalar_one_or_none()
    if not entry:
        raise NotFoundError(f"Roster entry {roster_id} not found in course {course_id}")
    if body.is_active is not None:
        entry.is_active = body.is_active
    if body.netid is not None:
        entry.netid = body.netid.strip().lower()
    if body.full_name is not None:
        entry.full_name = body.full_name.strip()
    if body.email is not None:
        entry.email = str(body.email).lower()
    return entry


# ---------------------------------------------------------------------------
# Games and questions
# ---------------------------------------------------------------------------


@router.get("/games", response_model=list[GameResponse])
async def list_games(
    user: HostUser, db: DB, course_id: int | None = None, include_archived: bool = False
) -> list[GameResponse]:
    if course_id is not None:
        await game_service.assert_host_can_use_course(db, user, course_id)
        course_ids = [course_id]
    else:
        course_ids = await game_service.host_course_ids(db, user)
    games = await authoring.list_games(
        db, course_ids=course_ids, include_archived=include_archived, assigned_only=True
    )
    return [await authoring.game_response(db, game) for game in games]


@router.post("/games", response_model=GameResponse, status_code=201)
async def create_game(body: GameCreate, user: HostUser, db: DB) -> GameResponse:
    await game_service.assert_host_can_use_course(db, user, body.course_id)
    game = await authoring.create_game(db, body)
    return await authoring.game_response(db, game)


@router.post("/games/import", status_code=201)
async def import_game(request: Request, user: HostUser, db: DB) -> dict:
    raw, course_id = await image_service.read_bundle_request(request)
    await game_service.assert_host_can_use_course(db, user, course_id)
    game = await authoring.import_game(db, raw, course_id)
    return {"game_id": game.id}


@router.get("/games/{game_id}", response_model=GameResponse)
async def get_game(game_id: int, user: HostUser, db: DB) -> GameResponse:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    return await authoring.game_response(db, game)


@router.put("/games/{game_id}", response_model=GameResponse)
async def update_game(
    game_id: int, body: GameUpdate, user: HostUser, db: DB, redis=Depends(get_redis)
) -> GameResponse:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.update_game(db, redis, game, body)
    return await authoring.game_response(db, game)


@router.delete("/games/{game_id}", status_code=204)
async def delete_game(
    game_id: int, user: HostUser, db: DB, redis=Depends(get_redis)
) -> None:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.delete_game(db, redis, game, actor=user)


@router.get("/games/{game_id}/questions", response_model=list[QuestionResponse])
async def list_questions(game_id: int, user: HostUser, db: DB) -> list[Question]:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    return await authoring.list_questions(db, game)


@router.post(
    "/games/{game_id}/questions", response_model=QuestionResponse, status_code=201
)
async def create_question(
    game_id: int, body: QuestionCreate, user: HostUser, db: DB, redis=Depends(get_redis)
) -> Question:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    return await authoring.create_question(db, redis, game, body)


@router.put("/games/{game_id}/questions/{question_id}", response_model=QuestionResponse)
async def update_question(
    game_id: int,
    question_id: int,
    body: QuestionUpdate,
    user: HostUser,
    db: DB,
    redis=Depends(get_redis),
) -> Question:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    return await authoring.update_question(db, redis, game, question_id, body)


@router.delete("/games/{game_id}/questions/{question_id}", status_code=204)
async def delete_question(
    game_id: int, question_id: int, user: HostUser, db: DB, redis=Depends(get_redis)
) -> None:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.delete_question(db, redis, game, question_id)


@router.post("/games/{game_id}/questions/reorder", status_code=204)
async def reorder_questions(
    game_id: int,
    body: QuestionReorder,
    user: HostUser,
    db: DB,
    redis=Depends(get_redis),
) -> None:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.reorder_questions(db, redis, game, body.order)


@router.get("/games/{game_id}/export")
async def export_game(game_id: int, user: HostUser, db: DB) -> StreamingResponse:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    return await authoring.export_game(db, game)


@router.post("/games/{game_id}/archive", response_model=GameResponse)
async def archive_game(
    game_id: int, user: HostUser, db: DB, redis=Depends(get_redis)
) -> GameResponse:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.archive_game(db, redis, game)
    return await authoring.game_response(db, game)


@router.post("/games/{game_id}/duplicate", response_model=GameResponse, status_code=201)
async def duplicate_game(game_id: int, user: HostUser, db: DB) -> GameResponse:
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    copy = await authoring.duplicate_game(db, game)
    return await authoring.game_response(db, copy)


# ---------------------------------------------------------------------------
# Session history and downloads (any HOST of the session's course)
# ---------------------------------------------------------------------------


@router.get("/games/{game_id}/images")
async def list_images(
    game_id: int,
    user: HostUser,
    db: DB,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
):
    await game_service.assert_host_can_use_game(db, user, game_id)
    return await image_service.library(db, game_id, offset, limit)


@router.post("/games/{game_id}/images")
async def upload_image(
    game_id: int,
    request: Request,
    response: Response,
    user: HostUser,
    db: DB,
    display_name: str = Query("Image", max_length=255),
    redis=Depends(get_redis),
):
    from ..config import settings

    await game_service.assert_host_can_use_game(db, user, game_id)
    raw = await image_service.read_body(request, settings.IMAGE_UPLOAD_BYTES)
    normalized = await image_service.normalize_upload(raw)
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.assert_editable(db, redis, game)
    image, created = await image_service.insert_image(
        db, game.id, normalized, display_name
    )
    response.status_code = 201 if created else 200
    return image_service.metadata(image)


@router.get("/games/{game_id}/images/{image_id}/content")
async def image_content(game_id: int, image_id: str, user: HostUser, db: DB):
    await game_service.assert_host_can_use_game(db, user, game_id)
    return await image_service.content(db, game_id, image_id)


@router.delete("/games/{game_id}/images/{image_id}", status_code=204)
async def delete_image(
    game_id: int, image_id: str, user: HostUser, db: DB, redis=Depends(get_redis)
):
    game = await game_service.assert_host_can_use_game(db, user, game_id)
    await authoring.assert_editable(db, redis, game)
    await image_service.delete_image(db, game.id, image_id)


@router.get("/sessions", response_model=list[HostSessionItem])
async def list_sessions(
    user: HostUser,
    db: DB,
    course_id: int | None = None,
    status: str | None = Query(
        None, description="Filter by status (LOBBY, IN_PROGRESS, COMPLETED, ABANDONED)"
    ),
) -> list[dict]:
    """List sessions in the caller's HOST courses, newest first."""
    if course_id is not None:
        await game_service.assert_host_can_use_course(db, user, course_id)
        course_ids = [course_id]
    else:
        course_ids = await game_service.host_course_ids(db, user)
    query = select(GameSession).order_by(GameSession.created_at.desc())
    if course_ids is not None:
        query = query.where(GameSession.course_id.in_(course_ids))
    if status:
        query = query.where(GameSession.status == status)
    result = await db.execute(query)
    sessions = result.scalars().all()

    rows = []
    for s in sessions:
        game = await db.get(Game, s.game_id)
        course = await db.get(Course, s.course_id)
        host = await db.get(User, s.host_user_id) if s.host_user_id else None

        count_result = await db.execute(
            select(func.count(SessionScore.user_id.distinct())).where(
                SessionScore.session_id == s.id
            )
        )
        player_count = count_result.scalar_one() or 0

        rows.append(
            {
                "session_id": s.id,
                "room_code": s.room_code,
                "status": s.status,
                "game_id": s.game_id,
                "game_title": game.title if game else "Unknown",
                "course_id": s.course_id,
                "course_name": course.name if course else "Unknown",
                "course_semester": course.semester if course else "",
                "host_display_name": (host.display_name or host.username or host.netid)
                if host
                else None,
                "created_at": s.created_at,
                "completed_at": s.completed_at,
                "player_count": player_count,
                "can_delete": game_service.can_delete_session(user, s),
            }
        )
    return rows


@router.get("/sessions/{session_id}/export")
async def export_session(
    session_id: str,
    user: HostUser,
    db: DB,
    format: str = Query("canvas", description="'canvas' or 'raw'"),
    title: str | None = Query(
        None, description="Assignment column title (Canvas format)"
    ),
    sis_domain: str = Query(
        "", description="Domain appended to netid for SIS Login ID (e.g. wisc.edu)"
    ),
    roster_only: bool = Query(
        True, description="Exclude players without a netid (guests, local accounts)"
    ),
    per_question: bool = Query(
        False, description="One column per question instead of total"
    ),
) -> StreamingResponse:
    """Download session scores as CSV. Supports Canvas gradebook import format."""
    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")
    await game_service.assert_host_can_view_session(db, user, session)

    if format == "canvas":
        filename, content = await build_canvas_csv(
            db,
            session_id,
            assignment_title=title,
            sis_domain=sis_domain,
            roster_only=roster_only,
            per_question=per_question,
        )
    else:
        filename, content = await build_session_csv(db, session_id)

    return StreamingResponse(
        io.BytesIO(content),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/sessions/{session_id}/report")
async def session_report(
    session_id: str,
    user: HostUser,
    db: DB,
) -> Response:
    """Download a standalone HTML report for a session (aggregate stats, no PII)."""
    session = await db.get(GameSession, session_id)
    if not session:
        raise NotFoundError(f"Session {session_id} not found")
    await game_service.assert_host_can_view_session(db, user, session)
    filename, content = await build_session_report(db, session_id)
    return Response(
        content=content,
        media_type="text/html",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
