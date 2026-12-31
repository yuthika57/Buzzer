"""Real MySQL/Redis/Socket.IO T7 contracts; no mocked responses."""

# Pytest discovers the imported fixture and injects it into same-named parameters.
# ruff: noqa: F811

import asyncio
import uuid

import pytest

from .test_t7_ranking import api, Api  # noqa: F401
from .conftest import create_room, create_guest_tokens
from .engine.socket_client import TestSocketClient as Client


def body(**changes):
    return {
        "type": "map_selection",
        "grading_type": "ACCURACY",
        "prompt": "Select the country whose capital is Tokyo.",
        "config": {"mapVersion": "world-v1"},
        "answer_data": {"correctCountryId": "JPN"},
        "time_limit_seconds": 30,
        "points_value": 10,
        **changes,
    }


def command(snapshot, **extra):
    return {
        "sessionId": snapshot["sessionId"],
        "questionId": snapshot["questionId"],
        "expectedPhaseRevision": snapshot["phaseRevision"],
        "preparationId": snapshot["preparationId"],
        "expectedMediaRevision": snapshot["mediaRevision"],
        **({"action": "start"} if snapshot["phase"] == "NOT_STARTED" else {}),
        "requestId": str(uuid.uuid4()),
        **extra,
    }


async def ready(client, snapshot, generation=1, status="ready"):
    report = {
        "sessionId": snapshot["sessionId"],
        "questionId": snapshot["questionId"],
        "preparationId": snapshot["preparationId"],
        "mediaRevision": snapshot["mediaRevision"],
        "mapVersion": "world-v1",
        "connectionId": client.sio.get_sid(),
        "loadGeneration": generation,
    }
    for state in ("loading", status):
        ack = await client.sio.call(
            "map_readiness", {**report, "status": state}, timeout=5
        )
        assert ack["registered"]


async def receipt(player, request_id=None):
    while True:
        r = await player.wait_for("map_answer_status")
        if request_id is None or r.get("requestId") == request_id:
            assert not {
                "pointsAwarded",
                "isCorrect",
                "correctCountryId",
                "answerReveal",
            } & set(r)
            return r


async def status(player, snap, submission_id=None):
    req = str(uuid.uuid4())
    await player.emit(
        "get_map_answer_status",
        {
            "sessionId": snap["sessionId"],
            "questionId": snap["questionId"],
            "requestId": req,
            **({"submissionId": submission_id} if submission_id else {}),
        },
    )
    return await receipt(player, req)


def test_authoring_and_bundle_roundtrip(api):
    game = api.game(api.course_id)
    q = api.add(game, body()).json()
    assert q["config"] == {"mapVersion": "world-v1"}
    for patch in [
        {"config": {"mapVersion": "bad"}},
        {"answer_data": {"correctCountryId": "jpn"}},
        {"grading_type": "COMPLETENESS"},
    ]:
        assert api.update(game, q["id"], patch).status_code == 422
    assert (
        api.update(
            game, q["id"], {"grading_type": "COMPLETENESS", "answer_data": {}}
        ).status_code
        == 200
    )
    assert (
        api.update(
            game,
            q["id"],
            {"grading_type": "ACCURACY", "answer_data": {"correctCountryId": "VAT"}},
        ).status_code
        == 200
    )
    imported = api.import_game(api.course_id, [body()])
    assert api.questions(imported)[0]["answer_data"] == {"correctCountryId": "JPN"}


@pytest.mark.asyncio
async def test_start_is_server_guarded_across_reload_and_override_keeps_one_deadline(
    api, base_url, admin_token
):
    game = api.game(api.course_id)
    api.add(game, body(time_limit_seconds=300))
    room = create_room(base_url, admin_token, api.course_id, game)
    token = create_guest_tokens(base_url, room, 1)[0]
    host, old, current, late = (
        Client(base_url, admin_token),
        Client(base_url, token),
        Client(base_url, token),
        Client(base_url, token),
    )
    try:
        for client, role in ((host, "HOST"), (old, "PLAYER")):
            await client.connect()
            await client.emit("join_room", {"room_code": room, "role": role})
            await client.wait_for("sync_state")
        await host.emit("host_advance", {})
        prep = await host.wait_for("map_preparing")

        async def start(**extra):
            request = command(prep, action="start", **extra)
            await host.emit("host_advance", request)
            while True:
                result = await host.wait_for("map_command_result")
                if result.get("requestId") == request["requestId"]:
                    return result

        async def report(client, status, generation=1):
            host.drain("map_readiness")
            await ready(client, prep, generation, status)
            result = await host.wait_for("map_readiness")
            # Loading and terminal reports each publish a fresh count.
            while (status == "ready" and result["ready"] != 1) or (
                status == "failed" and result["failed"] != 1
            ):
                result = await host.wait_for("map_readiness")
            return result

        def rejected(result):
            assert not result["applied"] and result["code"] == "PLAYERS_NOT_READY"
            snap = result["snapshot"]
            assert snap["phase"] == "NOT_STARTED" and snap["phaseRevision"] == 0
            assert (
                snap["timing"]["openedAtMs"] is None
                and snap["timing"]["acceptUntilMs"] is None
            )

        rejected(await start())  # command bypasses the browser's disabled Start button
        assert (await report(old, "ready"))["ready"] == 1
        # A new page supersedes the ready page before sending any load outcome.
        await current.connect()
        await current.emit("join_room", {"room_code": room, "role": "PLAYER"})
        await current.wait_for("map_preparing")
        rejected(await start())
        assert (await report(current, "failed"))["failed"] == 1
        assert (await start(startAnyway="true"))[
            "code"
        ] == "INVALID_MEDIA_COMMAND"  # only an explicit boolean overrides
        opened = await start(startAnyway=True)
        assert opened["applied"] and opened["snapshot"]["phase"] == "OPEN"
        snap = opened["snapshot"]
        assert snap["phaseRevision"] == 1
        # Retrying Start with the original phase cannot restart or extend the deadline.
        duplicate = await start(startAnyway=True)
        assert duplicate["code"] == "ALREADY_IN_STATE"
        assert (
            duplicate["snapshot"]["timing"]["acceptUntilMs"]
            == snap["timing"]["acceptUntilMs"]
        )
        prep = snap
        await report(current, "ready", 2)
        await late.connect()
        await late.emit("join_room", {"room_code": room, "role": "PLAYER"})
        restored = await late.wait_for("new_question")
        for field in ("openedAtMs", "displayDeadlineMs", "acceptUntilMs"):
            assert restored["timing"][field] == snap["timing"][field]
        await host.emit("host_advance", command(snap, action="end"))
        await host.wait_for("game_over")
    finally:
        await asyncio.gather(*(c.disconnect() for c in (host, old, current, late)))


@pytest.mark.asyncio
async def test_receipts_race_rejection_status_reveal_and_stale_commands(
    api, base_url, admin_token
):
    game = api.game(api.course_id)
    api.add(game, body(points_value=0))
    room = create_room(base_url, admin_token, api.course_id, game)
    tokens = create_guest_tokens(base_url, room, 2)
    host = Client(base_url, admin_token)
    player = Client(base_url, tokens[0])
    rival = Client(base_url, tokens[0])
    unanswered = Client(base_url, tokens[1])
    clients = [host, player, rival, unanswered]
    try:
        await asyncio.gather(*(c.connect() for c in clients))
        await host.emit("join_room", {"room_code": room, "role": "HOST"})
        await host.wait_for("sync_state")
        for c in clients[1:]:
            await c.emit("join_room", {"room_code": room, "role": "PLAYER"})
            await c.wait_for("sync_state")
        await host.emit("host_advance", {})
        prep = await host.wait_for("map_preparing")
        assert prep["phase"] == "NOT_STARTED" and prep["phaseRevision"] == 0
        host.drain("map_command_result")
        await host.emit("host_advance", command(prep))
        assert (await host.wait_for("map_command_result"))[
            "code"
        ] == "PLAYERS_NOT_READY"
        await host.emit("host_advance", command(prep, startAnyway=True))
        snap = await host.wait_for("new_question")
        assert snap["phase"] == "OPEN" and snap["phaseRevision"] == 1
        host.drain("map_command_result")
        await host.emit("host_lock_question", command(snap))
        locked = (await host.wait_for("map_command_result"))["snapshot"]
        assert locked["phase"] == "LOCKED" and locked["timing"]["acceptUntilMs"] is None
        envelope = {
            "session_id": snap["sessionId"],
            "question_id": snap["questionId"],
            "submission_id": str(uuid.uuid4()),
            "answer_data": {"countryId": "JPN"},
            "answer_time_ms": 1000,
        }
        await player.emit("submit_answer", envelope)
        rejected = await receipt(player)
        assert (
            rejected["attemptStatus"] == "rejected"
            and rejected["attemptCode"] == "QUESTION_LOCKED"
        )
        await host.emit("host_lock_question", command(snap))
        stale = await host.wait_for("map_command_result")
        assert (
            stale["code"] == "STALE_PHASE_REVISION"
            and stale["snapshot"]["phase"] == "LOCKED"
        )
        await host.emit("host_lock_question", command(locked))
        resumed = (await host.wait_for("map_command_result"))["snapshot"]
        assert resumed["timing"]["openedAtMs"] == snap["timing"]["openedAtMs"]
        await player.emit("submit_answer", envelope)
        assert (await receipt(player))["attemptStatus"] == "rejected"
        original_rejected = envelope["submission_id"]
        envelope = {**envelope, "submission_id": str(uuid.uuid4())}
        other = {
            **envelope,
            "submission_id": str(uuid.uuid4()),
            "answer_data": {"countryId": "ITA"},
        }
        await asyncio.gather(
            player.emit("submit_answer", envelope), rival.emit("submit_answer", other)
        )
        a, b = await asyncio.gather(receipt(player), receipt(rival))
        assert a["slotStatus"] == b["slotStatus"] == "accepted"
        assert a["acceptedSubmissionId"] == b["acceptedSubmissionId"]
        assert a["acceptedCountryId"] == b["acceptedCountryId"]
        await player.emit(
            "submit_answer", {**envelope, "answer_data": {"countryId": "VAT"}}
        )
        assert (await receipt(player))["acceptedCountryId"] == a["acceptedCountryId"]
        old = await status(player, snap, original_rejected)
        assert old["slotStatus"] == "accepted" and old["attemptStatus"] == "rejected"
        assert (await status(unanswered, snap))["slotStatus"] == "unresolved"
        await host.emit("host_advance", command(resumed))
        reveal = (await host.wait_for("map_command_result"))["snapshot"]
        assert reveal["phase"] == "CLOSED" and reveal["resultsRevealed"]
        assert reveal["phaseRevision"] == resumed["phaseRevision"] + 2
        result = await player.wait_for("question_results")
        assert result["yourCountryId"] == a["acceptedCountryId"]
        assert result["yourIsCorrect"] == (a["acceptedCountryId"] == "JPN")
        assert result["yourPoints"] == 0
        assert (await status(unanswered, snap))["slotStatus"] == "unanswered"
        await host.emit("host_advance", command(resumed))
        assert (await host.wait_for("map_command_result"))[
            "code"
        ] == "STALE_MEDIA_REVISION"
        await host.emit("host_advance", command(reveal))
        await host.wait_for("game_over")
        # Retained historical status requires no open join; no-answer recovery needs no UUID.
        await unanswered.disconnect()
        await unanswered.connect()
        closed = await status(unanswered, snap)
        assert closed["slotStatus"] == "unanswered"
        assert (await status(player, snap))["acceptedCountryId"] == a[
            "acceptedCountryId"
        ]
    finally:
        await asyncio.gather(*(c.disconnect() for c in clients))


@pytest.mark.asyncio
async def test_revision_guards_skip_direct_advance_and_normal_end(
    api, base_url, admin_token
):
    game = api.game(api.course_id)
    for _ in range(3):
        api.add(game, body())
    room = create_room(base_url, admin_token, api.course_id, game)
    host = Client(base_url, admin_token)
    player = Client(base_url, create_guest_tokens(base_url, room, 1)[0])
    try:
        await host.connect()
        await host.emit("join_room", {"room_code": room, "role": "HOST"})
        await host.wait_for("sync_state")
        await player.connect()
        await player.emit("join_room", {"room_code": room, "role": "PLAYER"})
        await player.wait_for("sync_state")
        await host.emit("host_advance", {})
        prep = await host.wait_for("map_preparing")
        host.drain("map_command_result")
        for revision in [None, True, -1, "0", 2]:
            data = command(prep)
            if revision is None:
                data.pop("expectedPhaseRevision")
            else:
                data["expectedPhaseRevision"] = revision
            await host.emit("host_advance", data)
            rejected = await host.wait_for("map_command_result")
            assert (
                not rejected["applied"] and rejected["snapshot"]["phaseRevision"] == 0
            )
        await host.emit("host_advance", command(prep, action="skip"))
        skipped = (await host.wait_for("map_command_result"))["snapshot"]
        assert skipped["phase"] == "CLOSED" and not skipped["resultsRevealed"]
        await host.emit("host_advance", command(skipped))
        second = await host.wait_for("map_preparing")
        host.drain("map_command_result")
        await ready(host, second)
        await ready(player, second)
        await host.emit("host_advance", command(second, action="start"))
        opened = (await host.wait_for("map_command_result"))["snapshot"]
        assert opened["phase"] == "OPEN"
        await host.emit("host_advance", command(opened, action="advance"))
        third = await host.wait_for("map_preparing")
        host.drain("map_command_result")
        await host.emit("host_advance", command(opened, action="end"))
        stale = await host.wait_for("map_command_result")
        assert not stale["applied"] and stale["code"] == "STALE_QUESTION"
        await host.emit("host_advance", command(third, action="end"))
        await host.wait_for("map_command_result")
        final = await host.wait_for("game_over")
        rows = final["questionSummary"]
        assert [r["resultVisibility"] for r in rows] == [
            "not_presented",
            "revealed",
            "not_presented",
        ]
        for row in [rows[0], rows[2]]:
            assert not {
                "answerReveal",
                "answerDistribution",
                "correctCount",
                "avgPoints",
            } & set(row)
    finally:
        await asyncio.gather(host.disconnect(), player.disconnect())
