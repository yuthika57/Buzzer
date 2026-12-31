"""Shared game authoring. All admin and host content mutations pass these guards."""

from __future__ import annotations

import io
import base64
import binascii
import asyncio
import json
from copy import deepcopy
from datetime import datetime, timezone

import bleach
import structlog
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from redis.asyncio import Redis
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer
from ..config import settings

from ..common.exceptions import ConflictError, NotFoundError
from ..models.course import Course
from ..models.game import Game, Question
from ..models.session import GameSession, SessionScore
from ..models.user import User
from ..schemas.admin import (
    GameCreate,
    GameResponse,
    GameUpdate,
    QuestionCreate,
    QuestionUpdate,
    validate_question_structure,
)
from . import game_service, ranking, state_service, image_service
from ..models.image import GameImage, QuestionImage
from ..schemas.images import QuestionMedia

logger = structlog.get_logger()
_PROMPT_TAGS = ["b", "i", "br", "u"]


def _stored_config(q: QuestionCreate) -> tuple[dict, dict]:
    """config/answer_data as stored for a new question (ranking items get shuffled)."""
    if q.type != "ranking":
        return q.config, q.answer_data
    config, answer_data, _ = ranking.prepare_for_storage(
        q.grading_type, q.config["items"], q.answer_data.get("correctOrder")
    )
    return config, answer_data


async def get_game(db: AsyncSession, game_id: int) -> Game:
    game = await db.get(Game, game_id)
    if not game:
        raise NotFoundError(f"Game {game_id} not found")
    return game


async def lock_game(db: AsyncSession, game: Game) -> Game:
    """The common game-row boundary precedes guards, questions, sessions and images."""
    locked = await db.scalar(
        select(Game)
        .where(Game.id == game.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not locked:
        raise NotFoundError("Game not found")
    actor = db.info.get("authoring_user")
    if actor is not None:
        await game_service.assert_host_can_use_game(db, actor, locked.id, current=True)
    return locked


async def is_played(db: AsyncSession, game_id: int, *, current: bool = False) -> bool:
    query = (
        select(SessionScore.id)
        .join(GameSession, SessionScore.session_id == GameSession.id)
        .where(GameSession.game_id == game_id)
        .limit(1)
    )
    return await db.scalar(query.with_for_update() if current else query) is not None


async def game_response(db: AsyncSession, game: Game) -> GameResponse:
    # Advisory author controls use committed session + Redis identity, just like
    # write guards. Listing metadata must not acquire the mutation/session locks.
    from ..redis_client import get_redis

    active = await db.scalars(
        select(GameSession)
        .where(
            GameSession.game_id == game.id,
            GameSession.status.in_(("LOBBY", "IN_PROGRESS")),
        )
        .order_by(GameSession.created_at, GameSession.id)
    )
    live_room_code = None
    for session in active:
        if await game_service.is_session_live(await get_redis(), session):
            live_room_code = session.room_code
            break
    return GameResponse(
        id=game.id,
        title=game.title,
        description=game.description,
        max_players=game.max_players,
        course_id=game.course_id,
        archived_at=game.archived_at,
        created_at=game.created_at,
        is_played=await is_played(db, game.id),
        is_live=live_room_code is not None,
        live_room_code=live_room_code,
        session_count=await db.scalar(
            select(func.count())
            .select_from(GameSession)
            .where(GameSession.game_id == game.id)
        ),
    )


async def list_games(
    db: AsyncSession,
    *,
    course_ids: list[int] | None = None,
    include_archived: bool = False,
    archived_only: bool = False,
    unassigned_only: bool = False,
    assigned_only: bool = False,
) -> list[Game]:
    query = select(Game).order_by(Game.title, Game.id)
    if course_ids is not None:
        query = query.where(Game.course_id.in_(course_ids))
    if archived_only:
        query = query.where(Game.archived_at.is_not(None))
    elif not include_archived:
        query = query.where(Game.archived_at.is_(None))
    if unassigned_only:
        query = query.where(Game.course_id.is_(None))
    if assigned_only:
        query = query.where(Game.course_id.is_not(None))
    return list((await db.scalars(query)).all())


async def live_session(
    db: AsyncSession, redis: Redis, game_id: int
) -> GameSession | None:
    sessions = await db.scalars(
        select(GameSession)
        .where(
            GameSession.game_id == game_id,
            GameSession.status.in_(("LOBBY", "IN_PROGRESS")),
        )
        .order_by(GameSession.created_at, GameSession.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    for session in sessions:
        if await game_service.is_session_live(redis, session):
            return session
    return None


async def assert_not_live(db: AsyncSession, redis: Redis, game: Game) -> None:
    await lock_game(db, game)
    session = await live_session(db, redis, game.id)
    if session:
        raise ConflictError(
            f"Game is in use by room {session.room_code} ({session.status})"
        )


async def assert_editable(db: AsyncSession, redis: Redis, game: Game) -> None:
    await lock_game(db, game)
    if game.archived_at is not None:
        raise ConflictError("Game is archived")
    await assert_not_live(db, redis, game)
    if await is_played(db, game.id, current=True):
        raise ConflictError(
            "This game has been played and is locked. Duplicate it to make changes."
        )


async def create_game(db: AsyncSession, data: GameCreate) -> Game:
    if not await db.get(Course, data.course_id):
        raise NotFoundError(f"Course {data.course_id} not found")
    game = Game(**data.model_dump())
    db.add(game)
    await db.flush()
    await db.refresh(game)
    return game


async def update_game(
    db: AsyncSession, redis: Redis, game: Game, data: GameUpdate
) -> Game:
    await assert_editable(db, redis, game)
    for name, value in data.model_dump(exclude_none=True).items():
        setattr(game, name, value)
    await db.flush()
    return game


async def delete_game(
    db: AsyncSession, redis: Redis, game: Game, *, actor: User
) -> None:
    await assert_not_live(db, redis, game)
    if actor.role != "ADMIN" and await is_played(db, game.id, current=True):
        raise ConflictError("Archive this game instead")
    sessions = list(
        (
            await db.scalars(select(GameSession).where(GameSession.game_id == game.id))
        ).all()
    )
    for session in sessions:
        await state_service.delete_room_state(redis, session.room_code, session.id)
    session_ids = [session.id for session in sessions]
    if session_ids:
        await db.execute(
            delete(SessionScore).where(SessionScore.session_id.in_(session_ids))
        )
        await db.execute(delete(GameSession).where(GameSession.id.in_(session_ids)))
    question_ids = select(Question.id).where(Question.game_id == game.id)
    await db.execute(
        delete(QuestionImage).where(QuestionImage.question_id.in_(question_ids))
    )
    await db.execute(delete(GameImage).where(GameImage.game_id == game.id))
    await db.delete(game)
    await db.flush()


async def archive_game(db: AsyncSession, redis: Redis, game: Game) -> Game:
    await assert_not_live(db, redis, game)
    if game.archived_at is None:
        game.archived_at = datetime.now(timezone.utc)
    await db.flush()
    # Return MySQL's timestamp precision/timezone representation on the first call
    # too, so repeated archive requests have an identical response.
    await db.refresh(game)
    return game


async def unarchive_game(db: AsyncSession, game: Game) -> Game:
    await lock_game(db, game)
    game.archived_at = None
    await db.flush()
    return game


async def assign_course(db: AsyncSession, game: Game, course_id: int) -> Game:
    await lock_game(db, game)
    # The one permitted change to played legacy games; it does not change content.
    if game.course_id is not None:
        raise ConflictError("This game already belongs to a course")
    if not await db.get(Course, course_id):
        raise NotFoundError(f"Course {course_id} not found")
    game.course_id = course_id
    await db.flush()
    return game


async def list_questions(
    db: AsyncSession, game: Game, *, locked: bool = False
) -> list[Question]:
    query = (
        select(Question)
        .where(Question.game_id == game.id)
        .order_by(Question.order_index, Question.id)
    )
    if locked:
        query = query.with_for_update().execution_options(populate_existing=True)
    questions = list(await db.scalars(query))
    if locked:
        await image_service.load_current_bindings(db, questions)
    return questions


async def get_question(
    db: AsyncSession, game: Game, question_id: int, *, locked: bool = False
) -> Question:
    query = select(Question).where(
        Question.id == question_id, Question.game_id == game.id
    )
    if locked:
        query = query.with_for_update().execution_options(populate_existing=True)
    question = await db.scalar(query)
    if not question:
        raise NotFoundError(f"Question {question_id} not found in game {game.id}")
    if locked:
        await image_service.load_current_bindings(db, [question])
    return question


async def create_question(
    db: AsyncSession, redis: Redis, game: Game, data: QuestionCreate
) -> Question:
    await assert_editable(db, redis, game)
    await image_service.validate_media(db, game.id, data.media, data.type, data.config)
    values = data.model_dump(exclude={"media"})
    values["prompt"] = bleach.clean(
        data.prompt, tags=_PROMPT_TAGS, attributes={}, strip=True
    )
    values["config"], values["answer_data"] = _stored_config(data)
    if data.order_index is None:
        max_idx = await db.scalar(
            select(Question.order_index)
            .where(Question.game_id == game.id)
            .order_by(Question.order_index.desc())
            .limit(1)
            .with_for_update()
        )
        values["order_index"] = max_idx + 1 if max_idx is not None else 0
    question = Question(game_id=game.id, **values)
    db.add(question)
    await db.flush()
    await db.refresh(question)
    await image_service.replace_bindings(db, question, data.media)
    return question


async def update_question(
    db: AsyncSession, redis: Redis, game: Game, question_id: int, data: QuestionUpdate
) -> Question:
    await assert_editable(db, redis, game)
    question = await get_question(db, game, question_id, locked=True)
    old_media = image_service.author_media(question)
    media = data.media if "media" in data.model_fields_set else old_media
    if old_media.bindings() or media.bindings() or data.expected_revision is not None:
        if data.expected_revision != question.content_revision:
            raise ConflictError(
                "Question changed; reload the latest revision before saving"
            )
    changes = data.model_dump(exclude_none=True, exclude={"media", "expected_revision"})

    # Merge the patch onto the stored question and validate it *before* touching the row.
    new_type = changes.get("type", question.type)
    new_grading = changes.get("grading_type", question.grading_type)
    new_config = changes.get("config", question.config)
    new_answer = changes.get("answer_data", question.answer_data)
    if new_type == "ranking" and (data.config is None) != (data.answer_data is None):
        # New items paired with the old correctOrder would be a valid but wrong answer key.
        raise HTTPException(
            status_code=422,
            detail="ranking updates must send config and answer_data together",
        )
    try:
        validate_question_structure(new_type, new_grading, new_config, new_answer)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await image_service.validate_media(db, game.id, media, new_type, new_config)
    if new_type == "ranking":
        existing = (
            (question.grading_type, question.config, question.answer_data)
            if question.type == "ranking"
            else None
        )
        changes["config"], changes["answer_data"], _ = ranking.prepare_for_storage(
            new_grading,
            new_config["items"],
            new_answer.get("correctOrder"),
            existing,
        )

    question.content_revision += 1
    for name, value in changes.items():
        if name == "prompt":
            value = bleach.clean(value, tags=_PROMPT_TAGS, attributes={}, strip=True)
        setattr(question, name, value)
    await image_service.replace_bindings(db, question, media)
    await db.flush()
    return question


async def delete_question(
    db: AsyncSession, redis: Redis, game: Game, question_id: int
) -> None:
    await assert_editable(db, redis, game)
    question = await get_question(db, game, question_id, locked=True)
    await db.delete(question)
    await db.flush()


async def reorder_questions(
    db: AsyncSession, redis: Redis, game: Game, order: list[int]
) -> None:
    await assert_editable(db, redis, game)
    questions = {q.id: q for q in await list_questions(db, game, locked=True)}
    if len(order) != len(questions) or set(order) != set(questions):
        raise ConflictError(
            "order list must contain exactly the IDs of all questions in this game"
        )
    for idx, qid in enumerate(order):
        questions[qid].order_index = idx
    await db.flush()


_QUESTION_FIELDS = (
    "type",
    "grading_type",
    "prompt",
    "config",
    "answer_data",
    "time_limit_seconds",
    "points_value",
    "order_index",
)
_snapshot_workers = asyncio.Semaphore(settings.IMAGE_WORKERS)


def snapshot_cost(value) -> int:
    """Bound retained scalar content without serializing an entire bundle under lock."""
    if isinstance(value, str):
        return len(value.encode("utf-8")) + 2
    if isinstance(value, dict):
        return 2 + sum(
            snapshot_cost(k) + snapshot_cost(v) + 2 for k, v in value.items()
        )
    if isinstance(value, list):
        return 2 + sum(snapshot_cost(v) + 1 for v in value)
    return 32


async def capture_game(db: AsyncSession, game: Game) -> dict:
    """Detach references AND bytes while holding the source game lock (GF4)."""
    async with _snapshot_workers:
        await lock_game(db, game)
        snapshot = {
            "game": {
                key: deepcopy(getattr(game, key))
                for key in ("title", "description", "max_players", "course_id")
            },
            "questions": [],
            "images": {},
        }
        image_ids = set()
        size = 0
        # Bound each DB batch as well as retained metadata; do not materialize an
        # arbitrarily large authoring game before discovering its bundle is too large.
        last_id = 0
        ordered = []
        while True:
            questions = list(
                await db.scalars(
                    select(Question)
                    .where(Question.game_id == game.id, Question.id > last_id)
                    .order_by(Question.id)
                    .limit(25)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            )
            if not questions:
                break
            await image_service.load_current_bindings(db, questions)
            for q in questions:
                item = {key: deepcopy(getattr(q, key)) for key in _QUESTION_FIELDS}
                item["media"] = image_service.author_media(q).model_dump(
                    exclude_none=True
                )
                image_ids.update(binding.image_id for binding in q.image_bindings)
                size += snapshot_cost(item)
                if size > settings.IMAGE_BUNDLE_BYTES:
                    raise HTTPException(413, "Game content exceeds snapshot limit")
                ordered.append((q.order_index, q.id, item))
            last_id = questions[-1].id
        snapshot["questions"] = [item for _, _, item in sorted(ordered)]
        if len(image_ids) > settings.IMAGE_GAME_COUNT:
            raise ConflictError("Game contains excessive image references")
        sizes = list(
            await db.scalars(
                select(GameImage.byte_size)
                .where(GameImage.game_id == game.id, GameImage.id.in_(image_ids))
                .with_for_update()
            )
        )
        if (
            sum(sizes) > settings.IMAGE_GAME_BYTES
            or size + sum(sizes) > settings.IMAGE_BUNDLE_BYTES
        ):
            raise HTTPException(413, "Game images exceed snapshot limit")
        images = await db.scalars(
            select(GameImage)
            .where(GameImage.game_id == game.id, GameImage.id.in_(image_ids))
            .options(undefer(GameImage.data))
            .with_for_update()
        )
        image_size = 0
        for image in images:
            image_size += image.byte_size
            if (
                image_size > settings.IMAGE_GAME_BYTES
                or size + image_size > settings.IMAGE_BUNDLE_BYTES
            ):
                raise HTTPException(413, "Game images exceed snapshot limit")
            snapshot["images"][image.id] = {
                key: getattr(image, key)
                for key in ("display_name", "width", "height", "sha256", "data")
            }
        if (
            set(snapshot["images"]) != image_ids
            or len(image_ids) > settings.IMAGE_GAME_COUNT
        ):
            raise ConflictError("Game contains missing or excessive image references")
        await db.commit()  # releases source before encoding or creating the target
        return snapshot


def remap_media(media: dict, ids: dict[str, str]) -> QuestionMedia:
    model = QuestionMedia.model_validate(media)
    for binding in model.bindings().values():
        binding.imageId = ids[binding.imageId]
    return model


async def duplicate_game(db: AsyncSession, game: Game) -> Game:
    snap = await capture_game(db, game)
    meta = snap["game"]
    if meta["course_id"] is None:
        raise ConflictError("Assign a course before duplicating this game")
    actor = db.info.get("authoring_user")
    if actor:
        await game_service.assert_host_can_use_course(
            db, actor, meta["course_id"], current=True
        )
    meta["title"] = f"{meta['title'][:248]} (copy)"
    copy = await create_game(db, GameCreate(**meta))
    ids = {}
    for old_id, values in snap["images"].items():
        normalized = image_service.NormalizedImage(
            values["data"], values["width"], values["height"], values["sha256"]
        )
        image, _ = await image_service.insert_image(
            db, copy.id, normalized, values["display_name"]
        )
        ids[old_id] = image.id
    for item in snap["questions"]:
        media = remap_media(item.pop("media"), ids)
        question = Question(game_id=copy.id, **item)
        db.add(question)
        await db.flush()
        await image_service.replace_bindings(db, question, media)
    await db.flush()
    return copy


async def export_game(db: AsyncSession, game: Game) -> StreamingResponse:
    snap = await capture_game(db, game)
    ids = {
        image_id: f"img-{index + 1}"
        for index, image_id in enumerate(sorted(snap["images"]))
    }
    bundle = {
        "format": "buzzer/game",
        "version": 2 if ids else 1,
        "game": {
            key: value for key, value in snap["game"].items() if key != "course_id"
        },
        "questions": [],
    }
    for item in snap["questions"]:
        media = remap_media(item.pop("media"), ids)
        item.pop("order_index")
        if media.bindings():
            item["media"] = media.model_dump(exclude_none=True)
        bundle["questions"].append(item)
    if ids:
        bundle["images"] = [
            {
                "id": ids[image_id],
                "mimeType": "image/webp",
                "dataBase64": base64.b64encode(snap["images"][image_id]["data"]).decode(
                    "ascii"
                ),
            }
            for image_id in sorted(ids)
        ]
    content = json.dumps(bundle, indent=2, ensure_ascii=False).encode()
    if len(content) > settings.IMAGE_BUNDLE_BYTES:
        raise HTTPException(413, "Export exceeds the 32 MiB import limit")
    safe_title = "".join(
        c if c.isascii() and (c.isalnum() or c in " _-") else "_"
        for c in snap["game"]["title"]
    )
    return StreamingResponse(
        io.BytesIO(content),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{safe_title}.json"'},
    )


async def import_game(db: AsyncSession, raw: bytes, course_id: int) -> Game:
    if len(raw) > settings.IMAGE_BUNDLE_BYTES:
        raise HTTPException(413, "Game bundle exceeds 32 MiB")
    try:
        bundle = json.loads(raw)
        if not isinstance(bundle, dict) or bundle.get("format") != "buzzer/game":
            raise ValueError("Invalid buzzer/game bundle")
        version = bundle.get("version")
        if type(version) is not int or version not in (1, 2):
            raise ValueError("Unsupported bundle version; expected 1 or 2")
        if set(bundle) - {"format", "version", "game", "questions", "images"}:
            raise ValueError("Unknown bundle fields")
        if version == 1 and "images" in bundle:
            raise ValueError("Image bundles require version 2")
        game_meta = GameCreate(**{**bundle["game"], "course_id": course_id})
        if not isinstance(bundle.get("questions"), list):
            raise ValueError("Invalid questions list")
        validated = []
        for item in bundle["questions"]:
            if not isinstance(item, dict):
                raise ValueError("Invalid question")
            if version == 1 and "media" in item:
                raise ValueError("Question media requires version 2")
            validated.append(QuestionCreate(**item))
        entries = bundle.get("images", [])
        if not isinstance(entries, list) or len(entries) > settings.IMAGE_GAME_COUNT:
            raise ValueError("Invalid image list (maximum 100)")
        images = {}
        normalized_by_hash = {}
        decoded_bytes = 0
        for entry in entries:
            if not isinstance(entry, dict) or set(entry) != {
                "id",
                "mimeType",
                "dataBase64",
            }:
                raise ValueError("Invalid image entry")
            key = entry["id"]
            if not isinstance(key, str) or not key or len(key) > 100 or key in images:
                raise ValueError(
                    "Image IDs must be unique nonempty local strings up to 100 characters"
                )
            if entry["mimeType"] != "image/webp" or not isinstance(
                entry["dataBase64"], str
            ):
                raise ValueError("Bundle images require image/webp and base64 text")
            encoded = entry["dataBase64"]
            if len(encoded) > ((settings.IMAGE_UPLOAD_BYTES + 2) // 3) * 4:
                raise HTTPException(413, "Bundle image exceeds upload limit")
            normalized = await image_service.normalize_upload(
                base64.b64decode(encoded, validate=True)
            )
            if normalized.sha256 not in normalized_by_hash:
                decoded_bytes += len(normalized.data)
                if decoded_bytes > settings.IMAGE_GAME_BYTES:
                    raise HTTPException(413, "Bundle images exceed 20 MiB")
                normalized_by_hash[normalized.sha256] = normalized
            images[key] = normalized_by_hash[normalized.sha256]
        used = {b.imageId for q in validated for b in q.media.bindings().values()}
        if set(images) != used:
            raise ValueError("Bundle has missing references or unused images")
        for q in validated:
            sizes = {
                images[b.imageId].sha256: len(images[b.imageId].data)
                for b in q.media.bindings().values()
            }
            if sum(sizes.values()) > settings.IMAGE_QUESTION_BYTES:
                raise HTTPException(413, "Question images exceed 6 MiB")
    except (ValueError, TypeError, KeyError, binascii.Error) as exc:
        raise HTTPException(422, f"Invalid game bundle: {exc}") from exc
    # No row is created until the entire bundle has validated and decoded.
    actor = db.info.get("authoring_user")
    if actor:
        await game_service.assert_host_can_use_course(
            db, actor, course_id, current=True
        )
    game = await create_game(db, game_meta)
    ids = {}
    for key, normalized in images.items():
        image, _ = await image_service.insert_image(db, game.id, normalized, key)
        ids[key] = image.id
    for index, data in enumerate(validated):
        config, answer = _stored_config(data)
        question = Question(
            game_id=game.id,
            type=data.type,
            grading_type=data.grading_type,
            prompt=bleach.clean(
                data.prompt, tags=_PROMPT_TAGS, attributes={}, strip=True
            ),
            config=config,
            answer_data=answer,
            time_limit_seconds=data.time_limit_seconds,
            points_value=data.points_value,
            order_index=index,
        )
        db.add(question)
        await db.flush()
        await image_service.replace_bindings(
            db, question, remap_media(data.media.model_dump(exclude_none=True), ids)
        )
    return game
