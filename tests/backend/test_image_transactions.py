"""Real MySQL/Redis tests. Run only in the disposable browser backend."""

import asyncio
import json
import base64
import html
from datetime import datetime
from io import BytesIO
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from PIL import Image
from redis.asyncio import Redis
from sqlalchemy import delete, select, func, update, text
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from sqlalchemy.pool import NullPool

from app.common.exceptions import ConflictError, NotFoundError, ForbiddenError
from app.config import settings
from app.models.course import Course
from app.models.game import Game, Question
from app.models.image import GameImage, QuestionImage
from app.models.map_submission import MapQuestionPhase
from app.models.session import GameSession, SessionScore
from app.models.media_presentation import QuestionMediaPresentation
from app.models.user import User
from app.schemas.admin import QuestionCreate, QuestionUpdate
from app.services import authoring_service as authoring, image_service as images
from app.services import game_service, state_service


def picture(color):
    output = BytesIO()
    Image.new("RGBA", (8, 8), color).save(output, "PNG")
    return images.normalize(output.getvalue())


@pytest_asyncio.fixture
async def world():
    engine = create_async_engine(settings.DATABASE_URL, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    redis = Redis.from_url(settings.REDIS_URL, decode_responses=True)
    async with factory() as db:
        course = Course(name="T8 transaction tests", semester="Test")
        host = User(role="ADMIN", display_name="T8 transaction tests")
        db.add_all([course, host])
        await db.flush()
        game = Game(title="T8 barriers", course_id=course.id)
        db.add(game)
        await db.flush()
        question = await authoring.create_question(
            db,
            redis,
            game,
            QuestionCreate(
                type="multiple_choice",
                grading_type="ACCURACY",
                prompt="Choose red",
                config={"options": ["Red", "Blue"]},
                answer_data={"answer_points": [10, 0]},
                points_value=10,
                time_limit_seconds=30,
            ),
        )
        await db.commit()
    w = SimpleNamespace(
        db=factory,
        redis=redis,
        course=course,
        host=host,
        game=game,
        question=question,
        published=[],
    )
    try:
        yield w
    finally:
        async with factory() as db:
            sessions = list(
                await db.scalars(
                    select(GameSession).where(GameSession.course_id == course.id)
                )
            )
            for session in sessions:
                await state_service.delete_room_state(
                    redis, session.room_code, session.id
                )
            for code, sid in w.published:
                await state_service.delete_owned_room(redis, code, sid)
            await db.execute(
                delete(GameSession).where(GameSession.course_id == course.id)
            )
            games = select(Game.id).where(Game.course_id == course.id)
            questions = select(Question.id).where(Question.game_id.in_(games))
            await db.execute(
                delete(QuestionImage).where(QuestionImage.question_id.in_(questions))
            )
            await db.execute(delete(GameImage).where(GameImage.game_id.in_(games)))
            await db.execute(delete(Game).where(Game.course_id == course.id))
            await db.execute(delete(Course).where(Course.id == course.id))
            await db.execute(delete(User).where(User.id == host.id))
            await db.commit()
        await redis.aclose()
        await engine.dispose()


async def add_image(w, color="red"):
    async with w.db() as db:
        game = await db.get(Game, w.game.id)
        await authoring.assert_editable(db, w.redis, game)
        image, _ = await images.insert_image(db, game.id, picture(color), color)
        await db.commit()
        return image


async def attach(w, image):
    async with w.db() as db:
        game = await db.get(Game, w.game.id)
        question = await authoring.update_question(
            db,
            w.redis,
            game,
            w.question.id,
            QuestionUpdate(
                expected_revision=1,
                media={"prompt": {"imageId": image.id, "alt": "Red square"}},
            ),
        )
        await db.commit()
        return question


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["insert", "to_map", "from_map", "delete"])
async def test_room_initializes_current_maps_after_waiting_for_game_lock(
    world, monkeypatch, change
):
    w = world
    map_content = {
        "type": "map_selection",
        "grading_type": "ACCURACY",
        "prompt": "Choose Japan",
        "config": {"mapVersion": "world-v1"},
        "answer_data": {"correctCountryId": "JPN"},
    }
    if change in ("from_map", "delete"):
        async with w.db() as setup:
            game = await setup.get(Game, w.game.id)
            await authoring.update_question(
                setup, w.redis, game, w.question.id, QuestionUpdate(**map_content)
            )
            await setup.commit()
    old_ids = {w.question.id} if change in ("from_map", "delete") else set()
    expected_ids = set()
    waiting = asyncio.Event()
    lock_game = authoring.lock_game

    async with w.db() as writer:
        game = await writer.get(Game, w.game.id)
        # Hold an actual content edit uncommitted while create_room establishes its
        # read view, then force the creator to wait on the common game-row boundary.
        if change == "insert":
            added = await authoring.create_question(
                writer, w.redis, game, QuestionCreate(**map_content)
            )
            expected_ids = {added.id}
        elif change == "to_map":
            await authoring.update_question(
                writer, w.redis, game, w.question.id, QuestionUpdate(**map_content)
            )
            expected_ids = {w.question.id}
        elif change == "from_map":
            await authoring.update_question(
                writer,
                w.redis,
                game,
                w.question.id,
                QuestionUpdate(
                    type="multiple_choice",
                    config={"options": ["Red", "Blue"]},
                    answer_data={"answer_points": [10, 0]},
                ),
            )
        else:
            await authoring.delete_question(writer, w.redis, game, w.question.id)

        async def observe_snapshot_then_lock(db, target):
            assert (
                await db.scalar(text("SELECT @@transaction_isolation"))
                == "REPEATABLE-READ"
            )
            snapshot_ids = set(
                await db.scalars(
                    select(Question.id).where(
                        Question.game_id == target.id, Question.type == "map_selection"
                    )
                )
            )
            assert snapshot_ids == old_ids
            waiting.set()
            return await lock_game(db, target)

        monkeypatch.setattr(authoring, "lock_game", observe_snapshot_then_lock)

        async def create():
            async with w.db() as db:
                return await game_service.create_room(
                    db, w.redis, w.host, w.game.id, w.course.id
                )

        creator = asyncio.create_task(create())
        try:
            await asyncio.wait_for(waiting.wait(), 2)
            await asyncio.sleep(0.05)
            assert not creator.done()
            await writer.commit()
            session = await asyncio.wait_for(creator, 2)
        finally:
            if not creator.done():
                creator.cancel()
            await asyncio.gather(creator, return_exceptions=True)

    async with w.db() as observer:
        phases = list(
            await observer.scalars(
                select(MapQuestionPhase).where(
                    MapQuestionPhase.session_id == session.id
                )
            )
        )
        assert {phase.question_id for phase in phases} == expected_ids
        assert all(
            phase.phase == "NOT_STARTED" and phase.phase_revision == 0
            for phase in phases
        )
        found, room = await game_service.get_session_by_code(
            observer, w.redis, session.room_code
        )
        assert found.id == room["session_id"] == session.id


@pytest.mark.asyncio
async def test_room_publication_holds_game_lock_until_sql_commit(world, monkeypatch):
    w = world
    published, release, editing = asyncio.Event(), asyncio.Event(), asyncio.Event()
    original = state_service.publish_room

    async def pause(redis, code, value):
        result = await original(redis, code, value)
        w.published.append((code, value["session_id"]))
        published.set()
        await release.wait()
        return result

    monkeypatch.setattr(state_service, "publish_room", pause)

    async def create():
        async with w.db() as db:
            return await game_service.create_room(
                db, w.redis, w.host, w.game.id, w.course.id
            )

    async def edit():
        async with w.db() as db:
            game = await db.get(Game, w.game.id)
            editing.set()
            await authoring.assert_editable(db, w.redis, game)

    creator = asyncio.create_task(create())
    await asyncio.wait_for(published.wait(), 2)
    code, _ = w.published[-1]
    async with w.db() as observer:
        with pytest.raises(NotFoundError):
            await game_service.get_session_by_code(observer, w.redis, code)
    editor = asyncio.create_task(edit())
    await editing.wait()
    await asyncio.sleep(0.05)
    assert not editor.done()
    release.set()
    session = await asyncio.wait_for(creator, 2)
    with pytest.raises(ConflictError):
        await asyncio.wait_for(editor, 2)
    async with w.db() as db:
        found, room = await game_service.get_session_by_code(db, w.redis, code)
        assert found.id == room["session_id"] == session.id


@pytest.mark.asyncio
async def test_failed_publication_removes_only_its_own_key_and_rolls_back(
    world, monkeypatch
):
    w = world
    original = state_service.publish_room

    async def fail(redis, code, value):
        await original(redis, code, value)
        w.published.append((code, value["session_id"]))
        raise ConnectionError("lost Redis response")

    monkeypatch.setattr(state_service, "publish_room", fail)
    async with w.db() as db:
        with pytest.raises(HTTPException) as error:
            await game_service.create_room(db, w.redis, w.host, w.game.id, w.course.id)
        assert error.value.status_code == 503
    code, sid = w.published[-1]
    async with w.db() as db:
        assert await db.get(GameSession, sid) is None
    assert await state_service.get_room_state(w.redis, code) is None
    await original(w.redis, code, {"session_id": "replacement"})
    await state_service.delete_owned_room(w.redis, code, sid)
    assert (await state_service.get_room_state(w.redis, code))[
        "session_id"
    ] == "replacement"
    await state_service.delete_owned_room(w.redis, code, "replacement")


@pytest.mark.asyncio
@pytest.mark.parametrize("committed", [True, False])
async def test_ambiguous_sql_commit_reads_primary_before_cleanup(
    world, monkeypatch, committed
):
    w = world
    monkeypatch.setattr(game_service, "AsyncSessionLocal", w.db)
    original_publish = state_service.publish_room

    async def remember(redis, code, value):
        w.published.append((code, value["session_id"]))
        return await original_publish(redis, code, value)

    monkeypatch.setattr(state_service, "publish_room", remember)
    async with w.db() as db:
        original_commit = db.commit

        async def lose_response():
            if committed:
                await original_commit()
            else:
                await db.rollback()
            raise ConnectionError("lost SQL commit response")

        monkeypatch.setattr(db, "commit", lose_response)
        if committed:
            session = await game_service.create_room(
                db, w.redis, w.host, w.game.id, w.course.id
            )
            assert session.id == w.published[-1][1]
        else:
            with pytest.raises(HTTPException) as error:
                await game_service.create_room(
                    db, w.redis, w.host, w.game.id, w.course.id
                )
            assert error.value.status_code == 503
    code, sid = w.published[-1]
    async with w.db() as observer:
        assert (await observer.get(GameSession, sid) is not None) is committed
    assert (await state_service.get_room_state(w.redis, code) is not None) is committed


@pytest.mark.asyncio
@pytest.mark.parametrize("quota", ["count", "bytes"])
async def test_quota_uses_current_rows_after_waiting_with_an_old_snapshot(
    world, monkeypatch, quota
):
    w = world
    monkeypatch.setattr(
        settings,
        "IMAGE_GAME_COUNT" if quota == "count" else "IMAGE_GAME_BYTES",
        1 if quota == "count" else len(picture("red").data),
    )
    async with w.db() as stale:
        game = await stale.get(Game, w.game.id)
        assert not list(
            await stale.scalars(select(GameImage).where(GameImage.game_id == game.id))
        )
        first = await add_image(w)
        await authoring.assert_editable(stale, w.redis, game)
        # A duplicate is reusable even at the quota.
        same, created = await images.insert_image(
            stale, game.id, picture("red"), "again"
        )
        assert same.id == first.id and not created
        with pytest.raises(HTTPException) as error:
            await images.insert_image(stale, game.id, picture("blue"), "second")
        assert error.value.status_code == 413
        await stale.rollback()
    async with w.db() as db:
        assert (
            await db.scalar(
                select(func.count())
                .select_from(GameImage)
                .where(GameImage.game_id == w.game.id)
            )
            == 1
        )


@pytest.mark.asyncio
async def test_revision_and_omitted_media_use_current_attachment_rows(world):
    w = world
    image = await add_image(w)
    async with w.db() as stale:
        game = await stale.get(Game, w.game.id)
        old = await authoring.get_question(stale, game, w.question.id)
        assert old.media == {} and old.content_revision == 1
        await attach(w, image)
        with pytest.raises(ConflictError):
            await authoring.update_question(
                stale,
                w.redis,
                game,
                old.id,
                QuestionUpdate(expected_revision=1, prompt="Stale edit"),
            )
        await stale.rollback()
    async with w.db() as stale:
        game = await stale.get(Game, w.game.id)
        await authoring.get_question(stale, game, w.question.id)
        # Locking reads reload both the question and its attachments.
        updated = await authoring.update_question(
            stale,
            w.redis,
            game,
            w.question.id,
            QuestionUpdate(expected_revision=2, prompt="Fresh edit"),
        )
        assert updated.media["prompt"]["imageId"] == image.id
        assert updated.content_revision == 3
        await stale.commit()


@pytest.mark.asyncio
async def test_export_detaches_bytes_before_source_is_deleted(world, monkeypatch):
    w = world
    image = await add_image(w)
    await attach(w, image)
    captured, release = asyncio.Event(), asyncio.Event()
    capture = authoring.capture_game

    async def pause(db, game):
        snapshot = await capture(db, game)
        captured.set()
        await release.wait()
        return snapshot

    monkeypatch.setattr(authoring, "capture_game", pause)

    async def export():
        async with w.db() as db:
            return await authoring.export_game(db, await db.get(Game, w.game.id))

    task = asyncio.create_task(export())
    await asyncio.wait_for(captured.wait(), 2)
    async with w.db() as writer:
        game = await writer.get(Game, w.game.id)
        await asyncio.wait_for(
            authoring.delete_question(writer, w.redis, game, w.question.id), 2
        )
        await images.delete_image(writer, game.id, image.id)
        await writer.commit()
    release.set()
    response = await asyncio.wait_for(task, 2)
    bundle = json.loads(b"".join([chunk async for chunk in response.body_iterator]))
    assert bundle["version"] == 2
    assert (
        bundle["questions"][0]["media"]["prompt"]["imageId"]
        == bundle["images"][0]["id"]
    )
    async with w.db() as db:
        imported = await authoring.import_game(
            db, json.dumps(bundle).encode(), w.course.id
        )
        assert (await authoring.list_questions(db, imported))[0].media["prompt"][
            "alt"
        ] == "Red square"
        await db.commit()


@pytest.mark.asyncio
async def test_capture_refreshes_metadata_and_bindings_from_same_locked_version(world):
    w = world
    image = await add_image(w)
    async with w.db() as stale:
        game = await stale.get(Game, w.game.id)
        assert (await authoring.get_question(stale, game, w.question.id)).media == {}
        await attach(w, image)
        snapshot = await authoring.capture_game(stale, game)
        assert snapshot["questions"][0]["media"]["prompt"]["imageId"] == image.id
        assert snapshot["images"][image.id]["data"] == picture("red").data


@pytest.mark.asyncio
async def test_authorization_is_rechecked_after_an_old_snapshot(world):
    w = world
    async with w.db() as stale:
        actor = await stale.get(User, w.host.id)
        game = await game_service.assert_host_can_use_game(stale, actor, w.game.id)
        async with w.db() as revoker:
            await revoker.execute(
                update(User).where(User.id == actor.id).values(role="USER")
            )
            await revoker.commit()
        with pytest.raises(ForbiddenError):
            await authoring.update_question(
                stale,
                w.redis,
                game,
                w.question.id,
                QuestionUpdate(prompt="Unauthorized edit"),
            )
    async with w.db() as db:
        assert (await db.get(Question, w.question.id)).prompt == "Choose red"


@pytest.mark.asyncio
async def test_import_rolls_back_images_and_game_on_midwrite_failure(
    world, monkeypatch
):
    w = world
    image = await add_image(w)
    await attach(w, image)
    async with w.db() as db:
        response = await authoring.export_game(db, await db.get(Game, w.game.id))
        raw = b"".join([chunk async for chunk in response.body_iterator])

    async def fail_after_asset_insert(*args):
        raise RuntimeError("simulated SQL failure after image insert")

    monkeypatch.setattr(images, "replace_bindings", fail_after_asset_insert)
    async with w.db() as db:
        before = await db.scalar(
            select(func.count())
            .select_from(GameImage)
            .where(GameImage.game_id == w.game.id)
        )
        with pytest.raises(RuntimeError):
            async with db.begin_nested():
                await authoring.import_game(db, raw, w.course.id)
        await db.rollback()
    async with w.db() as db:
        games = list(
            await db.scalars(select(Game.id).where(Game.course_id == w.course.id))
        )
        assert games == [w.game.id]
        assert (
            await db.scalar(
                select(func.count())
                .select_from(GameImage)
                .where(GameImage.game_id.in_(games))
            )
            == before
        )


async def prepared_gateway(w, monkeypatch):
    """Use the real command, SQL and Redis with captured transport output only."""
    from app.services import media_preparation as media, map_submission as ledger
    from app.websocket import gateway, media_gateway, map_gateway

    await attach(w, await add_image(w))
    async with w.db() as db:
        session = await game_service.create_room(
            db, w.redis, w.host, w.game.id, w.course.id
        )
        session = await ledger.lock_session(db, session.id)
        session.host_connection_id = "host"
        session.current_question_id = w.question.id
        await media.enter(
            db, session, await db.get(Question, w.question.id), await ledger.now(db)
        )
        session.media_revision = 1
        questions, _, _, _, snapshot, payload = await media_gateway.load(db, session)
        await db.commit()
    await state_service.add_player(
        w.redis,
        session.id,
        w.host.id,
        "Player",
        False,
        room_code=session.room_code,
        connection_id="player",
    )
    await media_gateway.project(
        w.redis, snapshot, payload, session.room_code, questions
    )
    for role, sid in (("HOST", "host"), ("PLAYER", "player")):
        assert await media.report(w.redis, snapshot, w.host.id, sid, role, 1, "loading")
        assert await media.report(w.redis, snapshot, w.host.id, sid, role, 1, "ready")
    messages = []

    async def emit(event, data, **kwargs):
        messages.append((event, data, kwargs))

    async def redis():
        return w.redis

    for module in (gateway, media_gateway, map_gateway):
        monkeypatch.setattr(module, "AsyncSessionLocal", w.db)
        monkeypatch.setattr(module, "get_redis", redis)
    monkeypatch.setattr(
        gateway,
        "_sid_ctx",
        {
            "host": {
                "role": "HOST",
                "user_id": w.host.id,
                "session_id": session.id,
                "room_code": session.room_code,
            }
        },
    )
    monkeypatch.setattr(gateway, "sio", SimpleNamespace(emit=emit))
    monkeypatch.setattr(gateway, "_timer_tasks", {})
    return session, snapshot, payload, messages


def prepared_command(snapshot, action="start"):
    import uuid

    return {
        "sessionId": snapshot["sessionId"],
        "questionId": snapshot["questionId"],
        "preparationId": snapshot["preparationId"],
        "expectedMediaRevision": snapshot["mediaRevision"],
        "requestId": str(uuid.uuid4()),
        "action": action,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["connection", "retry", "join"])
async def test_start_reads_membership_and_readiness_only_after_sql_lock(
    world, monkeypatch, change
):
    from app.services import media_preparation as media, map_submission as ledger
    from app.websocket import media_gateway

    w = world
    session, snapshot, _, messages = await prepared_gateway(w, monkeypatch)
    requested = asyncio.Event()
    original_lock = ledger.lock_session

    async def locking(db, sid):
        requested.set()
        return await original_lock(db, sid)

    original_counts = media.counts
    decisions = []

    async def counts(redis, snap):
        decisions.append(snap)
        return await original_counts(redis, snap)

    async with w.db() as blocker:
        await original_lock(blocker, session.id)
        monkeypatch.setattr(ledger, "lock_session", locking)
        monkeypatch.setattr(media, "counts", counts)
        task = asyncio.create_task(
            media_gateway.command("host", prepared_command(snapshot))
        )
        await asyncio.wait_for(requested.wait(), 2)
        assert not decisions  # It has attempted the SQL lock, not the Redis decision.
        if change == "connection":
            await state_service.set_player_connected(
                w.redis, session.id, w.host.id, True, "new-player"
            )
        elif change == "retry":
            assert await media.report(
                w.redis, snapshot, w.host.id, "player", "PLAYER", 2, "loading"
            )
        else:
            await state_service.add_player(
                w.redis,
                session.id,
                "late",
                "Late",
                True,
                room_code=session.room_code,
                connection_id="late",
            )
        await blocker.commit()
    await asyncio.wait_for(task, 3)
    result = next(
        data for event, data, _ in messages if event == "media_command_result"
    )
    assert result["code"] == "PLAYERS_NOT_READY" and not result["applied"]
    async with w.db() as db:
        current = await ledger.lock_session(db, session.id)
        assert (
            current.question_stage == "PREPARING"
            and (await media.current(db, current)).started_at is None
        )


@pytest.mark.asyncio
async def test_membership_after_readiness_decision_is_late_and_keeps_deadline(
    world, monkeypatch
):
    from app.services import media_preparation as media, map_submission as ledger
    from app.websocket import media_gateway, gateway

    w = world
    session, snapshot, _, messages = await prepared_gateway(w, monkeypatch)
    decided, release = asyncio.Event(), asyncio.Event()
    original = media.counts

    async def counts(redis, snap):
        result = await original(redis, snap)
        decided.set()
        await release.wait()
        return result

    monkeypatch.setattr(media, "counts", counts)
    task = asyncio.create_task(
        media_gateway.command("host", prepared_command(snapshot))
    )
    try:
        await asyncio.wait_for(decided.wait(), 2)
        await state_service.add_player(
            w.redis,
            session.id,
            "late",
            "Late",
            True,
            room_code=session.room_code,
            connection_id="late",
        )
        release.set()
        await asyncio.wait_for(task, 3)
        result = next(
            data for event, data, _ in messages if event == "media_command_result"
        )
        assert result["applied"] and result["snapshot"]["questionStage"] == "QUESTION"
        async with w.db() as db:
            current = await ledger.lock_session(db, session.id)
            original_start = (await media.current(db, current)).started_at
        await media_gateway.command("host", prepared_command(snapshot))
        assert messages[-1][1]["code"] == "ALREADY_IN_STATE"
        async with w.db() as db:
            current = await ledger.lock_session(db, session.id)
            assert (await media.current(db, current)).started_at == original_start
    finally:
        release.set()
        for timer in gateway._timer_tasks.values():
            timer.cancel()


@pytest.mark.asyncio
async def test_retry_and_skip_fence_old_ready_projection_and_sql_answers(
    world, monkeypatch
):
    from app.services import media_preparation as media, map_submission as ledger
    from app.websocket import media_gateway

    w = world
    session, old, payload, messages = await prepared_gateway(w, monkeypatch)
    await media_gateway.command("host", prepared_command(old, "retry"))
    retried = next(
        data for event, data, _ in messages if event == "media_command_result"
    )["snapshot"]
    await media_gateway.command("host", prepared_command(old))
    assert messages[-1][1]["code"] == "STALE_PREPARATION"
    assert not await media.project(w.redis, old, session.room_code)
    assert not await media.report(
        w.redis, old, w.host.id, "player", "PLAYER", 99, "ready"
    )
    # Drop post-commit projection. SQL alone must reject skipped/prepared answers.
    original_project = media_gateway.project

    async def unavailable(*args):
        raise TimeoutError("lost publication")

    monkeypatch.setattr(media_gateway, "project", unavailable)
    await media_gateway.command("host", prepared_command(retried, "skip"))
    async with w.db() as db:
        current = await ledger.lock_session(db, session.id)
        with pytest.raises(ValueError, match="not open"):
            await media.assert_answer_open(
                db, current, await db.get(Question, w.question.id)
            )
        assert (await media.current(db, current)).skipped
    monkeypatch.setattr(media_gateway, "project", original_project)
    await media_gateway.sync("host", {"sessionId": session.id})
    synced = next(
        data for event, data, _ in reversed(messages) if event == "media_host_sync"
    )
    assert synced["question"]["skipped"] and synced["question"]["media"] == {}
    assert (await state_service.get_room_state(w.redis, session.room_code))[
        "question_phase"
    ] == "RESULTS"


@pytest.mark.asyncio
async def test_readiness_rebuild_is_loading_and_counter_is_strictly_monotonic(
    world, monkeypatch
):
    from app.services import media_preparation as media

    w = world
    session, snapshot, _, _ = await prepared_gateway(w, monkeypatch)
    revisions = [
        (await media.counts(w.redis, snapshot))["readinessRevision"] for _ in range(20)
    ]
    assert all(b > a for a, b in zip(revisions, revisions[1:]))
    await w.redis.delete(*media.keys(session.id))
    assert await media.counts(w.redis, snapshot) is None
    assert await media.project(w.redis, snapshot, session.room_code)
    counts = await media.counts(w.redis, snapshot)
    assert counts["readinessRevision"] > revisions[-1]
    assert (
        counts["ready"] == 0
        and counts["loading"] == 1
        and counts["hostStatus"] == "loading"
    )


@pytest.mark.asyncio
async def test_sync_repairs_lost_start_publication_without_resetting_started_at(
    world, monkeypatch
):
    from app.services import media_preparation as media, map_submission as ledger
    from app.websocket import media_gateway, gateway

    w = world
    session, snapshot, _, messages = await prepared_gateway(w, monkeypatch)
    project = media_gateway.project

    async def unavailable_on_start(redis, snap, *args):
        if snap["questionStage"] == "QUESTION":
            raise TimeoutError("lost start publication")
        return await project(redis, snap, *args)

    monkeypatch.setattr(media_gateway, "project", unavailable_on_start)
    await media_gateway.command("host", prepared_command(snapshot))
    accepted = next(
        data for event, data, _ in messages if event == "media_command_result"
    )
    assert accepted["applied"] and accepted["snapshot"]["startedAt"]
    assert (await state_service.get_room_state(w.redis, session.room_code))[
        "question_phase"
    ] == "PREPARING"
    assert session.id not in gateway._timer_tasks
    monkeypatch.setattr(media_gateway, "project", project)
    try:
        await media_gateway.sync("host", {"sessionId": session.id})
        restored = next(
            data for event, data, _ in reversed(messages) if event == "media_host_sync"
        )
        assert restored["question"]["startedAt"] == accepted["snapshot"]["startedAt"]
        timer = gateway._timer_tasks[session.id]
        await media_gateway.sync("host", {"sessionId": session.id})
        assert gateway._timer_tasks[session.id] is timer
        async with w.db() as db:
            current = await ledger.lock_session(db, session.id)
            await media.assert_answer_open(
                db, current, await db.get(Question, w.question.id)
            )
    finally:
        for timer in gateway._timer_tasks.values():
            timer.cancel()


@pytest.mark.asyncio
async def test_report_embeds_only_presented_assets_escapes_text_and_keeps_csv_numeric(
    world,
):
    from app.services.report_service import build_session_report
    from app.services.export_service import build_session_csv, build_canvas_csv
    from uuid import uuid4

    w = world
    shown = await add_image(w, "red")
    hidden = await add_image(w, "blue")
    unsafe = '<img src=x onerror="alert(1)"> & "clue"'
    now = datetime.now()
    definitions = [
        (
            "multiple_choice",
            {"options": [unsafe, "Blue"]},
            {"answer_points": [10, 0]},
            "started",
        ),
        ("true_false", {}, {"answer_points": {"true": 10, "false": 0}}, "started"),
        ("fill_in_the_blank", {}, {"acceptedAnswers": ["square"]}, "started"),
        (
            "multi_select",
            {"options": [unsafe, "Blue"]},
            {"answer_points": [5, 5]},
            "started",
        ),
        (
            "ranking",
            {"items": ["A", "B", "C", "D"]},
            {"correctOrder": [0, 1, 2, 3]},
            "started",
        ),
        (
            "map_selection",
            {"mapVersion": "world-v1"},
            {"correctCountryId": "JPN"},
            "revealed",
        ),
        (
            "map_selection",
            {"mapVersion": "world-v1"},
            {"correctCountryId": "FRA"},
            "unrevealed",
        ),
        (
            "map_selection",
            {"mapVersion": "world-v1"},
            {"correctCountryId": "CAN"},
            "never",
        ),
        (
            "multiple_choice",
            {"options": ["secret option", "Other"]},
            {"answer_points": [10, 0]},
            "preparing",
        ),
        (
            "multiple_choice",
            {"options": ["secret option", "Other"]},
            {"answer_points": [10, 0]},
            "skipped",
        ),
        (
            "multiple_choice",
            {"options": ["secret option", "Other"]},
            {"answer_points": [10, 0]},
            "never",
        ),
    ]
    async with w.db() as db:
        session = GameSession(
            game_id=w.game.id,
            course_id=w.course.id,
            host_user_id=w.host.id,
            room_code=uuid4().hex[:6],
            status="COMPLETED",
        )
        db.add(session)
        await db.flush()
        bindings = []
        for index, (kind, config, answer, state) in enumerate(definitions, 1):
            q = Question(
                game_id=w.game.id,
                order_index=index,
                type=kind,
                grading_type="ACCURACY",
                prompt=unsafe if index == 1 else f"Report question {index}",
                config=config,
                answer_data=answer,
                points_value=10.0,
                time_limit_seconds=30,
            )
            db.add(q)
            await db.flush()
            visible = state in ("started", "revealed")
            bindings.append(
                QuestionImage(
                    question_id=q.id,
                    slot="canvas" if kind == "map_selection" else "prompt",
                    image_id=shown.id if visible else hidden.id,
                    alt=unsafe if visible else "hidden image alt",
                )
            )
            if kind in ("multiple_choice", "multi_select") and visible:
                bindings.append(
                    QuestionImage(
                        question_id=q.id,
                        slot="option:0",
                        image_id=shown.id,
                        alt=unsafe,
                        show_text=False,
                    )
                )
            if state != "never":
                db.add(
                    QuestionMediaPresentation(
                        session_id=session.id,
                        question_id=q.id,
                        preparation_id=str(uuid4()),
                        prepared_at=now,
                        started_at=now if visible or state == "unrevealed" else None,
                        skipped=state == "skipped",
                    )
                )
            if kind == "map_selection":
                db.add(
                    MapQuestionPhase(
                        session_id=session.id,
                        question_id=q.id,
                        phase="CLOSED"
                        if state == "revealed"
                        else "OPEN"
                        if state == "unrevealed"
                        else "NOT_STARTED",
                        opened_at=now if state != "never" else None,
                        results_revealed_at=now if state == "revealed" else None,
                    )
                )
            if visible:
                db.add(
                    SessionScore(
                        session_id=session.id,
                        question_id=q.id,
                        user_id=w.host.id,
                        points_awarded=10,
                        is_correct=True,
                        answer_data={"selectedIndices": [0, 1]}
                        if kind == "multi_select"
                        else {},
                    )
                )
        await db.commit()
    async with w.db() as db:
        csv_before = await build_session_csv(db, session.id)
        canvas_before = await build_canvas_csv(
            db, session.id, roster_only=False, per_question=True
        )
        db.add_all(bindings)
        await db.commit()
    async with w.db() as db:
        _, content = await build_session_report(db, session.id)
        report = content.decode()
        assert (
            report.count("data:image/webp;base64,") == 1
        )  # all eight uses share one payload
        assert report.count('class="report-image"') == 8
        assert base64.b64encode(picture("red").data).decode() in report
        assert base64.b64encode(picture("blue").data).decode() not in report
        assert "hidden image alt" not in report and "secret option" not in report
        assert "France" not in report and "Canada" not in report and "Japan" in report
        assert "Results not revealed" in report and "Not presented" in report
        assert unsafe not in report and html.escape(unsafe) in report
        assert (
            "<script" not in report and "/api/" not in report and "blob:" not in report
        )
        assert "Multi-select" in report and "Selections per option" in report
        multi = report.split("Report question 4</p>")[1].split(
            '</div><div class="q-card">'
        )[0]
        assert multi.count('class="bar-count">1</span>') == 2
        assert await build_session_csv(db, session.id) == csv_before
        assert (
            await build_canvas_csv(db, session.id, roster_only=False, per_question=True)
            == canvas_before
        )
