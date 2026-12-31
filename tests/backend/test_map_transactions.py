"""Run inside the disposable browser backend: real MySQL, Redis and lock barriers."""

import asyncio
import json
import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
from redis.asyncio import Redis
from sqlalchemy import delete, select, func
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from sqlalchemy.pool import NullPool

from app.config import settings
from app.models.media_presentation import QuestionMediaPresentation
from app.models.course import Course
from app.models.game import Game, Question
from app.models.user import User
from app.models.session import GameSession, SessionScore
from app.models.map_submission import (
    MapQuestionPhase,
    MapAcceptedAnswer,
    MapSubmissionAttempt,
)
from app.services import (
    map_submission as ledger,
    score_projection as projection,
    game_service,
    state_service,
)


@pytest_asyncio.fixture
async def world():
    engine = create_async_engine(settings.DATABASE_URL, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    redis = Redis.from_url(settings.REDIS_URL, decode_responses=True)
    async with factory() as db:
        c = Course(name="T7 transaction test", semester="Test")
        db.add(c)
        await db.flush()
        game = Game(title="T7 barriers", course_id=c.id)
        db.add(game)
        users = [User(role="GUEST", display_name="T7 transaction") for _ in range(3)]
        db.add_all(users)
        await db.flush()
        questions = [
            Question(
                game_id=game.id,
                type="map_selection",
                grading_type="ACCURACY",
                prompt="Map",
                config={"mapVersion": "world-v1"},
                answer_data={"correctCountryId": "JPN"},
                time_limit_seconds=300,
                points_value=10,
                order_index=i,
            )
            for i in range(2)
        ]
        db.add_all(questions)
        await db.flush()
        session = GameSession(
            game_id=game.id,
            course_id=c.id,
            status="IN_PROGRESS",
            allow_guests=True,
            room_code=uuid.uuid4().hex[:6],
            current_question_id=questions[0].id,
            question_stage="QUESTION",
        )
        db.add(session)
        await db.flush()
        await ledger.initialize(db, session.id, game.id)
        phase = await ledger.current(
            db, MapQuestionPhase, session_id=session.id, question_id=questions[0].id
        )
        ledger.transition(phase, questions[0], "start", await ledger.now(db))
        db.add(
            QuestionMediaPresentation(
                session_id=session.id,
                question_id=questions[0].id,
                preparation_id=str(uuid.uuid4()),
                prepared_at=await ledger.now(db),
                started_at=await ledger.now(db),
                skipped=False,
            )
        )
        session.media_revision = 1
        await db.commit()
    w = SimpleNamespace(
        db=factory, redis=redis, session=session, users=users, questions=questions
    )
    await redis.set(f"room:{session.room_code}", json.dumps({"session_id": session.id}))
    for user in users:
        await state_service.add_player(
            redis,
            session.id,
            user.id,
            "Player",
            True,
            room_code=session.room_code,
            score=0,
            score_revision=0,
        )
    try:
        yield w
    finally:
        await redis.delete(f"room:{session.room_code}")
        keys = [key async for key in redis.scan_iter(match=f"session:{session.id}:*")]
        if keys:
            await redis.delete(*keys)
        async with factory() as db:
            await db.execute(delete(GameSession).where(GameSession.id == session.id))
            await db.execute(delete(Game).where(Game.id == game.id))
            await db.execute(delete(Course).where(Course.id == c.id))
            await db.execute(delete(User).where(User.id.in_([u.id for u in users])))
            await db.commit()
        await redis.aclose()
        await engine.dispose()


def envelope(w, user=0, **changes):
    return dict(
        session_id=w.session.id,
        question_id=w.questions[0].id,
        submission_id=str(uuid.uuid4()),
        answer_data={"countryId": "JPN"},
        answer_time_ms=100,
        **changes,
    )


async def submit(w, e, user=0, commit=True):
    async with w.db() as db:
        result = await ledger.submit(db, w.users[user], e, True)
        if commit:
            await db.commit()
        else:
            await db.rollback()
        return result


@pytest.mark.asyncio
async def test_uncommitted_acceptance_is_invisible_and_retry_survives_rollback(world):
    w = world
    e = envelope(w)
    async with w.db() as first:
        await ledger.submit(first, w.users[0], e, True)
        async with w.db() as observer:
            assert (
                await observer.scalar(
                    select(func.count())
                    .select_from(MapAcceptedAnswer)
                    .where(MapAcceptedAnswer.session_id == w.session.id)
                )
                == 0
            )
        started = asyncio.Event()

        async def competing():
            started.set()
            return await submit(
                w,
                {
                    **e,
                    "submission_id": str(uuid.uuid4()),
                    "answer_data": {"countryId": "ITA"},
                },
            )

        task = asyncio.create_task(competing())
        await started.wait()
        await asyncio.sleep(0.05)
        assert not task.done()  # blocked by the first session lock
        await first.rollback()
        winner = await asyncio.wait_for(task, 2)
        assert winner["acceptedCountryId"] == "ITA"
    replay = await submit(w, e)
    assert replay["acceptedCountryId"] == "ITA"
    async with w.db() as db:
        assert (
            await db.scalar(
                select(func.count())
                .select_from(SessionScore)
                .where(SessionScore.session_id == w.session.id)
            )
            == 1
        )
        assert (await db.get(GameSession, w.session.id)).score_revision == 1


@pytest.mark.asyncio
async def test_rollback_leaves_no_attempt_and_status_never_creates_one(world):
    w = world
    e = envelope(w)
    await submit(w, e, commit=False)
    async with w.db() as db:
        for _ in range(2):
            r = await ledger.status(
                db,
                w.users[0],
                w.session.id,
                w.questions[0].id,
                e["submission_id"],
                True,
            )
            assert r["slotStatus"] == "unresolved" and r["attemptStatus"] == "unknown"
            await db.commit()
        assert (
            await db.scalar(
                select(func.count())
                .select_from(MapSubmissionAttempt)
                .where(MapSubmissionAttempt.session_id == w.session.id)
            )
            == 0
        )
    assert (await submit(w, e))["slotStatus"] == "accepted"


@pytest.mark.asyncio
async def test_slow_cache_does_not_hold_sql_lock_or_prevent_closure(world):
    w = world
    await submit(w, envelope(w))
    async with w.db() as db:
        extra = [User(role="GUEST", display_name="Batch player") for _ in range(24)]
        db.add_all(extra)
        await db.commit()
        w.users.extend(extra)
    for user in extra:
        await state_service.add_player(
            w.redis,
            w.session.id,
            user.id,
            "Batch player",
            True,
            room_code=w.session.room_code,
        )
    blocked = asyncio.Event()

    class SlowCache:
        async def eval(self, *args):
            blocked.set()
            await asyncio.Event().wait()

    async with w.db() as db:
        project = asyncio.create_task(
            projection.rebuild(
                db, SlowCache(), w.session.id, w.users[0].id, w.questions[0].id
            )
        )
        await blocked.wait()
        # Real competing transactions must finish while Redis is held at its transport boundary.
        batch = await asyncio.wait_for(
            asyncio.gather(
                *(submit(w, envelope(w), user=i) for i in [1, *range(3, 27)])
            ),
            2,
        )
        assert all(r["slotStatus"] == "accepted" for r in batch)
        async with w.db() as close_db:
            await asyncio.wait_for(ledger.lock_session(close_db, w.session.id), 0.4)
            phase = await ledger.current(
                close_db,
                MapQuestionPhase,
                session_id=w.session.id,
                question_id=w.questions[0].id,
            )
            ledger.close(phase, await ledger.now(close_db), "EXPIRED")
            await close_db.commit()
        snap = await asyncio.wait_for(project, 1)
        assert "totalPlayers" not in snap
    async with w.db() as db:
        assert (
            await ledger.status(db, w.users[0], w.session.id, w.questions[0].id, None)
        )["slotStatus"] == "accepted"
        assert (
            await ledger.status(db, w.users[2], w.session.id, w.questions[0].id, None)
        )["slotStatus"] == "unanswered"
        await db.commit()
        repaired = await projection.rebuild(
            db, w.redis, w.session.id, w.users[1].id, w.questions[0].id
        )
    assert repaired["totalPlayers"] == 27 and len(repaired["answered"]) == 26


@pytest.mark.asyncio
async def test_absolute_projection_is_component_scoped_and_preserves_metadata(world):
    w = world
    await submit(w, envelope(w))
    async with w.db() as db:
        old = await projection.snapshot(
            db, w.session.id, w.users[0].id, w.questions[0].id
        )
    # A non-map writer must share the same lock/revision and cumulative total.
    async with w.db() as db:
        q = await db.get(Question, w.questions[1].id)
        q.type = "multiple_choice"
        q.config = {"options": ["A", "B"]}
        q.answer_data = {"answer_points": [0, 10]}
        await db.commit()
        scored, new = await game_service.record_answer(
            db, w.redis, w.session.id, w.users[0].id, q, {"selectedIndex": 1}, 200
        )
    assert (
        scored.points_awarded == 10 and new["total"] == 20 and new["scoreRevision"] == 2
    )
    key = f"session:{w.session.id}:player:{w.users[0].id}"
    await state_service.set_player_connected(
        w.redis, w.session.id, w.users[0].id, False
    )
    assert await projection.apply(
        w.redis, old
    )  # repairs Q1 even though player already has rev2
    player = json.loads(await w.redis.get(key))
    assert (
        player["score"] == 20
        and player["score_revision"] == 2
        and not player["is_connected"]
    )
    assert (
        await w.redis.scard(f"session:{w.session.id}:answered:{w.questions[0].id}") == 1
    )
    await projection.apply(w.redis, new)
    await projection.apply(w.redis, old)
    assert json.loads(await w.redis.get(key))["score"] == 20
    await w.redis.delete(f"room:{w.session.room_code}")
    assert not await projection.apply(w.redis, new)  # cannot resurrect deleted cache


@pytest.mark.asyncio
@pytest.mark.parametrize("normal", [False, True])
async def test_terminal_policy_closes_unasked_without_revealing_and_cascades(
    world, normal
):
    w = world
    await submit(w, envelope(w))
    async with w.db() as db:
        session = await ledger.lock_session(db, w.session.id)
        await ledger.end_phases(
            db, session, "COMPLETED" if normal else "ABANDONED", normal
        )
        session.status = "COMPLETED" if normal else "ABANDONED"
        await db.commit()
        phases = (
            await db.scalars(
                select(MapQuestionPhase)
                .where(MapQuestionPhase.session_id == session.id)
                .order_by(MapQuestionPhase.question_id)
            )
        ).all()
        assert all(p.phase == "CLOSED" for p in phases)
        assert bool(phases[0].results_revealed_at) == normal
        assert phases[1].results_revealed_at is None and phases[1].opened_at is None
        assert phases[0].phase_revision == (3 if normal else 2)
        summaries = await game_service.get_host_question_summary(db, session.id, 3)
        own = await game_service.get_player_question_summary(
            db, session.id, w.users[0].id
        )
        assert summaries[0]["resultVisibility"] == (
            "revealed" if normal else "unrevealed"
        )
        assert own[1]["resultVisibility"] == "not_presented"
        if not normal:
            assert "answerReveal" not in summaries[0] and "playerAnswer" not in own[0]
        from app.services.report_service import build_session_report

        _, report = await build_session_report(db, session.id)
        text = report.decode()
        assert ("Japan" in text) == normal
        score = await db.scalar(
            select(SessionScore).where(SessionScore.session_id == session.id)
        )
        await db.delete(score)
        await db.commit()
        assert (
            await db.scalar(
                select(func.count())
                .select_from(MapAcceptedAnswer)
                .where(MapAcceptedAnswer.session_id == session.id)
            )
            == 0
        )
        assert (
            await db.scalar(
                select(func.count())
                .select_from(MapSubmissionAttempt)
                .where(MapSubmissionAttempt.session_id == session.id)
            )
            == 0
        )


@pytest.mark.asyncio
async def test_guest_merge_moves_receipts_atomically_and_rejects_collisions(world):
    from app.common.exceptions import ConflictError

    w = world
    e = envelope(w)
    await submit(w, e)
    async with w.db() as db:
        with pytest.raises(ConflictError):
            await ledger.merge_guest(db, w.users[0].id, w.users[1].id)
        await db.rollback()
        session = await ledger.lock_session(db, w.session.id)
        await ledger.end_phases(db, session, "COMPLETED", True)
        session.status = "COMPLETED"
        await db.commit()
        await ledger.merge_guest(db, w.users[0].id, w.users[1].id)
        await db.commit()
        moved = await ledger.status(
            db, w.users[1], w.session.id, w.questions[0].id, e["submission_id"]
        )
        assert (
            moved["slotStatus"] == "accepted" and moved["attemptStatus"] == "accepted"
        )
        assert (
            await ledger.status(db, w.users[0], w.session.id, w.questions[0].id, None)
        )["slotStatus"] == "unanswered"
        await db.commit()
        # A target with its own score in the same slot cannot absorb the winner.
        db.add(
            SessionScore(
                session_id=w.session.id,
                user_id=w.users[2].id,
                question_id=w.questions[0].id,
                points_awarded=0,
                is_correct=False,
            )
        )
        await db.commit()
        with pytest.raises(ConflictError):
            await ledger.merge_guest(db, w.users[1].id, w.users[2].id)
        await db.rollback()
        assert (
            await ledger.status(db, w.users[1], w.session.id, w.questions[0].id, None)
        )["slotStatus"] == "accepted"


@pytest.mark.asyncio
async def test_sql_deadline_checked_after_waiting_for_session_lock(world):
    w = world
    async with w.db() as first:
        await ledger.lock_session(first, w.session.id)
        phase = await ledger.current(
            first,
            MapQuestionPhase,
            session_id=w.session.id,
            question_id=w.questions[0].id,
        )
        phase.accept_until = await ledger.now(first) + timedelta(milliseconds=80)
        await first.flush()
        task = asyncio.create_task(submit(w, envelope(w)))
        await asyncio.sleep(0.12)
        await first.commit()
        result = await asyncio.wait_for(task, 2)
        assert (
            result["slotStatus"] == "unanswered"
            and result["attemptCode"] == "QUESTION_CLOSED"
        )
        assert result["phase"] == "CLOSED" and not result["resultsRevealed"]


@pytest.mark.asyncio
@pytest.mark.parametrize("after_commit", [False, True])
async def test_gateway_rereads_primary_after_commit_failure(
    world, monkeypatch, after_commit
):
    """Inject failure at the real transaction boundary; captured emits are gateway output."""
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.websocket import map_gateway

    w = world
    e = envelope(w)
    calls = 0
    messages = []

    class CommitFault(AsyncSession):
        async def commit(self):
            if self.info.get("inject"):
                if after_commit:
                    await super().commit()
                raise ConnectionError(
                    "Injected lost commit response"
                    if after_commit
                    else "Injected pre-commit failure"
                )
            await super().commit()

    factory = async_sessionmaker(
        w.db.kw["bind"], class_=CommitFault, expire_on_commit=False
    )

    def session_factory():
        nonlocal calls
        calls += 1
        db = factory()
        db.info["inject"] = calls == 2  # first session only dispatches by question type
        return db

    class Transport:
        async def get_session(self, sid):
            return {"user_id": w.users[0].id}

        async def emit(self, event, payload, **kwargs):
            messages.append((event, payload))

    g = SimpleNamespace(
        sio=Transport(),
        _sid_ctx={
            "socket": {
                "role": "PLAYER",
                "session_id": w.session.id,
                "room_code": w.session.room_code,
                "user_id": w.users[0].id,
            }
        },
        _host_room=lambda code: code + ":host",
    )

    async def redis():
        return w.redis

    monkeypatch.setattr(map_gateway, "AsyncSessionLocal", session_factory)
    monkeypatch.setattr(map_gateway, "gateway", lambda: g)
    monkeypatch.setattr(map_gateway, "get_redis", redis)
    assert await map_gateway.maybe_submit("socket", e)
    receipt = next(
        payload for event, payload in messages if event == "map_answer_status"
    )
    assert receipt["slotStatus"] == ("accepted" if after_commit else "unresolved")
    assert receipt["attemptStatus"] == ("accepted" if after_commit else "unknown")
    async with w.db() as db:
        assert await db.scalar(
            select(func.count())
            .select_from(SessionScore)
            .where(SessionScore.session_id == w.session.id)
        ) == int(after_commit)
    assert (await submit(w, e))["acceptedCountryId"] == "JPN"


@pytest.mark.asyncio
async def test_readiness_is_scoped_to_connection_and_load_generation(
    world, monkeypatch
):
    """A reloaded page cannot inherit ready, and old pages/loads cannot restore it."""
    from app.websocket import map_gateway, media_gateway

    w = world
    from app.services import media_preparation as media

    async with w.db() as db:
        session = await ledger.lock_session(db, w.session.id)
        identity = media.public(
            media.snapshot(
                session, await media.current(db, session), await ledger.now(db)
            )
        )
        await media.project(w.redis, identity, session.room_code)
        await db.commit()
    monkeypatch.setattr(media_gateway, "AsyncSessionLocal", w.db)
    monkeypatch.setattr(map_gateway, "AsyncSessionLocal", w.db)
    uid = w.users[0].id
    for user in w.users[1:]:
        await state_service.set_player_connected(w.redis, w.session.id, user.id, False)
    ctx = {
        "role": "PLAYER",
        "session_id": w.session.id,
        "room_code": w.session.room_code,
        "user_id": uid,
    }
    messages = []

    async def emit(event, payload, **kwargs):
        messages.append(payload)

    async def redis():
        return w.redis

    monkeypatch.setattr(map_gateway, "get_redis", redis)
    monkeypatch.setattr(media_gateway, "get_redis", redis)
    monkeypatch.setattr(
        media_gateway,
        "gateway",
        lambda: SimpleNamespace(
            sio=SimpleNamespace(emit=emit),
            _sid_ctx={"old-page": ctx, "new-page": ctx},
            _host_room=lambda code: code + ":host",
            _question_payload=__import__(
                "app.websocket.gateway", fromlist=["_question_payload"]
            )._question_payload,
            logger=__import__("structlog").get_logger(),
        ),
    )

    async def report(sid, generation, status, **extra):
        await map_gateway.readiness(
            sid,
            {
                **identity,
                "mapVersion": "world-v1",
                "connectionId": sid,
                "loadGeneration": generation,
                "status": status,
                **extra,
            },
        )

    async def counts(ready=0, loading=0, failed=0):
        value = await map_gateway.readiness_counts(w.redis, w.session.id)
        assert (
            value["ready"],
            value["loading"],
            value["failed"],
            value["connected"],
        ) == (ready, loading, failed, 1)

    await state_service.set_player_connected(
        w.redis, w.session.id, uid, True, "old-page"
    )
    await report("old-page", 1, "loading")
    await report("old-page", 1, "ready")
    await counts(ready=1)
    # Connection ownership changes before any asset callback from the new page.
    await state_service.set_player_connected(
        w.redis, w.session.id, uid, True, "new-page"
    )
    await counts(loading=1)
    await state_service.set_player_connected(
        w.redis, w.session.id, uid, False, "old-page"
    )
    await counts(loading=1)  # superseded disconnect cannot hide the new loading player
    await report("new-page", 1, "loading")
    await report("new-page", 1, "failed")
    for status in ("loading", "failed", "ready"):
        await report("old-page", 99, status)
    await counts(failed=1)
    # A retry invalidates the failed attempt; reordered older completions are ignored.
    await report("new-page", 2, "loading")
    await counts(loading=1)
    await report("new-page", 2, "ready")
    for generation in (1, 2):
        for status in ("failed", "loading"):
            await report("new-page", generation, status)
    await counts(ready=1)
    # A genuinely newer load failure MUST replace ready.
    await report("new-page", 3, "loading")
    await counts(loading=1)
    await report("new-page", 3, "failed")
    await report("new-page", 2, "ready")
    for generation in (None, True, 0, -1, 9007199254740992):
        await report("new-page", generation, "ready")
    await report("new-page", 4, "ready", connectionId="old-page")
    await counts(failed=1)
    assert messages[-1]["failed"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("unready", ["loading", "failed"])
async def test_disconnect_publishes_current_readiness_only_for_owner(
    world, monkeypatch, unready
):
    """Exercise the actual disconnect handler, including the host notifications."""
    from app.websocket import gateway, map_gateway, media_gateway

    w = world
    from app.services import media_preparation as media

    async with w.db() as db:
        session = await ledger.lock_session(db, w.session.id)
        identity = media.public(
            media.snapshot(
                session, await media.current(db, session), await ledger.now(db)
            )
        )
        await media.project(w.redis, identity, session.room_code)
        await db.commit()
    monkeypatch.setattr(media_gateway, "AsyncSessionLocal", w.db)
    monkeypatch.setattr(map_gateway, "AsyncSessionLocal", w.db)
    messages = []
    ctx = {
        "role": "PLAYER",
        "session_id": w.session.id,
        "room_code": w.session.room_code,
        "user_id": w.users[0].id,
    }
    monkeypatch.setattr(
        gateway,
        "_sid_ctx",
        {
            "old": ctx,
            "current": ctx,
            "ready-player": {**ctx, "user_id": w.users[1].id},
        },
    )

    async def redis():
        return w.redis

    async def emit(event, payload, **kwargs):
        messages.append((event, payload, kwargs))

    monkeypatch.setattr(gateway, "get_redis", redis)
    monkeypatch.setattr(map_gateway, "get_redis", redis)
    monkeypatch.setattr(media_gateway, "get_redis", redis)
    monkeypatch.setattr(gateway, "sio", SimpleNamespace(emit=emit))
    for user, sid in zip(w.users[:2], ("current", "ready-player")):
        await state_service.set_player_connected(
            w.redis, w.session.id, user.id, True, sid
        )
    await state_service.set_player_connected(
        w.redis, w.session.id, w.users[2].id, False
    )
    for sid, status in (("current", unready), ("ready-player", "ready")):
        await map_gateway.readiness(
            sid,
            {
                **identity,
                "mapVersion": "world-v1",
                "connectionId": sid,
                "loadGeneration": 1,
                "status": "loading",
            },
        )
        await map_gateway.readiness(
            sid,
            {
                **identity,
                "mapVersion": "world-v1",
                "connectionId": sid,
                "loadGeneration": 1,
                "status": status,
            },
        )
    messages.clear()
    await gateway.disconnect("old")
    assert not messages  # neither player_left nor readiness may hide the current socket
    assert (await map_gateway.readiness_counts(w.redis, w.session.id))["connected"] == 2

    await gateway.disconnect("current")
    assert [message[0] for message in messages] == ["player_left", "map_readiness"]
    _, counts, target = messages[-1]
    assert target == {"to": gateway._host_room(w.session.room_code)}
    assert (
        counts["ready"],
        counts["loading"],
        counts["failed"],
        counts["connected"],
    ) == (1, 0, 0, 1)

    await gateway.disconnect("ready-player")
    counts = messages[-1][1]
    assert (
        counts["ready"],
        counts["loading"],
        counts["failed"],
        counts["connected"],
    ) == (0, 0, 0, 0)


@pytest.mark.asyncio
async def test_readiness_snapshot_revision_survives_reversed_publication(
    world, monkeypatch
):
    """Delay an actual Redis snapshot at transport while a disconnect publishes a newer one."""
    from app.websocket import gateway, map_gateway, media_gateway

    w = world
    from app.services import media_preparation as media

    async with w.db() as db:
        session = await ledger.lock_session(db, w.session.id)
        identity = media.public(
            media.snapshot(
                session, await media.current(db, session), await ledger.now(db)
            )
        )
        await media.project(w.redis, identity, session.room_code)
        await db.commit()
    monkeypatch.setattr(media_gateway, "AsyncSessionLocal", w.db)
    monkeypatch.setattr(map_gateway, "AsyncSessionLocal", w.db)
    for user in w.users[1:]:
        await state_service.set_player_connected(w.redis, w.session.id, user.id, False)
    await state_service.set_player_connected(
        w.redis, w.session.id, w.users[0].id, True, "player"
    )
    monkeypatch.setattr(
        gateway,
        "_sid_ctx",
        {
            "player": {
                "role": "PLAYER",
                "session_id": w.session.id,
                "room_code": w.session.room_code,
                "user_id": w.users[0].id,
            }
        },
    )
    captured, release = asyncio.Event(), asyncio.Event()
    delivered = []

    async def emit(event, payload, **kwargs):
        if event != "map_readiness":
            return
        if payload["failed"]:
            captured.set()
            await release.wait()
        delivered.append(payload)

    async def redis():
        return w.redis

    monkeypatch.setattr(gateway, "get_redis", redis)
    monkeypatch.setattr(map_gateway, "get_redis", redis)
    monkeypatch.setattr(media_gateway, "get_redis", redis)
    monkeypatch.setattr(gateway, "sio", SimpleNamespace(emit=emit))
    await map_gateway.readiness(
        "player",
        {
            **identity,
            "mapVersion": "world-v1",
            "connectionId": "player",
            "loadGeneration": 1,
            "status": "loading",
        },
    )
    delivered.clear()
    older = asyncio.create_task(
        map_gateway.readiness(
            "player",
            {
                **identity,
                "mapVersion": "world-v1",
                "connectionId": "player",
                "loadGeneration": 1,
                "status": "failed",
            },
        )
    )
    try:
        await asyncio.wait_for(captured.wait(), 2)
        await gateway.disconnect("player")
    finally:
        release.set()
        await older
    assert len(delivered) == 2
    newer, stale = delivered
    assert (newer["connected"], newer["failed"]) == (0, 0)
    assert (stale["connected"], stale["failed"]) == (1, 1)
    assert newer["readinessRevision"] > stale["readinessRevision"]
    for value in delivered:
        assert value["ready"] + value["loading"] + value["failed"] == value["connected"]
