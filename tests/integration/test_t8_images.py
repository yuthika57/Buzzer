"""T8 over real HTTP, MySQL and Redis; reuses the isolated course/host fixtures."""

import base64
import io
import json
import uuid

from PIL import Image
import pytest

from .test_t4_host_access import MC_QUESTION, World, mysql_exec, world  # noqa: F401
from .test_t4_authoring_sessions import redis_exec, w as authoring_world
from .engine.socket_client import TestSocketClient as SocketClient

w = authoring_world


def png(color="red"):
    data = io.BytesIO()
    Image.new("RGBA", (80, 60), color).save(data, format="PNG")
    return data.getvalue()


def upload(w, gid, color="red", token=None):
    r = w.req(
        "POST",
        f"/host/games/{gid}/images",
        token or w.host_a,
        content=png(color),
        params={"display_name": "Private author name"},
    )
    assert r.status_code in (200, 201), r.text
    return r


def questions(w, gid):
    r = w.req("GET", f"/host/games/{gid}/questions", w.admin)
    assert r.status_code == 200, r.text
    return r.json()


def attach(w, gid, image_id):
    q = questions(w, gid)[0]
    r = w.req(
        "PUT",
        f"/host/games/{gid}/questions/{q['id']}",
        w.host_a,
        json={
            "expected_revision": q["content_revision"],
            "media": {
                "prompt": {"imageId": image_id, "alt": "A red rectangle"},
                "options": {
                    "1": {"imageId": image_id, "alt": "Red choice", "showText": False}
                },
            },
        },
    )
    assert r.status_code == 200, r.text
    return r.json()


def test_upload_dedup_permissions_and_guarded_delete(w: World):
    gid = w.make_game(w.course_a)
    first = upload(w, gid)
    assert first.status_code == 201
    image_id = first.json()["id"]
    second = upload(w, gid)
    assert second.status_code == 200 and second.json()["id"] == image_id
    listing = w.req("GET", f"/host/games/{gid}/images", w.admin).json()
    assert listing["total"] == 1 and listing["items"][0]["usage"] == []
    assert "data" not in listing["items"][0] and "sha256" not in listing["items"][0]
    path = f"/host/games/{gid}/images/{image_id}"
    content = w.req("GET", path + "/content", w.host_a)
    assert content.status_code == 200, content.text
    assert content.headers["cache-control"] == "private, no-store"
    assert Image.open(io.BytesIO(content.content)).format == "WEBP"
    assert w.req("GET", path + "/content", w.host_b).status_code == 403
    assert (
        w.req("POST", f"/host/games/{gid}/images", w.plain, content=png()).status_code
        == 403
    )
    q = attach(w, gid, image_id)
    assert (
        q["content_revision"] == 2 and q["media"]["options"]["1"]["showText"] is False
    )
    assert "displayName" not in q["media"]["prompt"]
    assert w.req("DELETE", path, w.admin).status_code == 409
    cleared = w.req(
        "PUT",
        f"/admin/games/{gid}/questions/{q['id']}",
        w.admin,
        json={"media": {}, "expected_revision": 2},
    )
    assert cleared.status_code == 200 and cleared.json()["media"] == {}, cleared.text
    assert w.req("DELETE", path, w.admin).status_code == 204


def test_stale_revision_merged_validation_and_image_ownership(w: World):
    gid = w.make_game(w.course_a)
    q = attach(w, gid, upload(w, gid).json()["id"])
    path = f"/host/games/{gid}/questions/{q['id']}"
    assert w.req("PUT", path, w.cohost_a, json={"prompt": "Stale"}).status_code == 409
    assert (
        w.req(
            "PUT", path, w.cohost_a, json={"prompt": "Stale", "expected_revision": 1}
        ).status_code
        == 409
    )
    assert (
        w.req(
            "PUT",
            path,
            w.host_a,
            json={"config": {"options": ["A"]}, "expected_revision": 2},
        ).status_code
        == 422
    )
    assert (
        w.req(
            "PUT", path, w.host_a, json={"media": None, "expected_revision": 2}
        ).status_code
        == 422
    )
    other = w.make_game(w.course_b)
    foreign = upload(w, other, token=w.admin).json()["id"]
    assert (
        w.req(
            "PUT",
            path,
            w.host_a,
            json={
                "media": {"prompt": {"imageId": foreign, "alt": "foreign"}},
                "expected_revision": 2,
            },
        ).status_code
        == 422
    )
    still = questions(w, gid)[0]
    assert still["content_revision"] == 2 and still["media"] == q["media"]
    updated = w.req(
        "PUT", path, w.host_a, json={"prompt": "New prompt", "expected_revision": 2}
    )
    assert updated.status_code == 200 and updated.json()["media"] == q["media"], (
        updated.text
    )


def test_export_import_duplicate_and_rollback(w: World):
    gid = w.make_game(w.course_a)
    image_id = upload(w, gid).json()["id"]
    upload(w, gid, "blue")  # unused assets must not travel
    attach(w, gid, image_id)
    r = w.req("GET", f"/host/games/{gid}/export", w.host_a)
    assert r.status_code == 200, r.text
    bundle = r.json()
    assert bundle["version"] == 2 and len(bundle["images"]) == 1
    assert (
        image_id not in r.text
        and "content_revision" not in r.text
        and "course_id" not in r.text
    )
    imported = w.req(
        "POST", f"/host/games/import?course_id={w.course_a}", w.host_a, json=bundle
    )
    assert imported.status_code == 201, imported.text
    copy_id = w.track(imported.json()["game_id"])
    copy_q = questions(w, copy_id)[0]
    assert copy_q["media"]["prompt"]["imageId"] != image_id
    assert (
        copy_q["media"]["prompt"]["imageId"]
        == copy_q["media"]["options"]["1"]["imageId"]
    )
    pixels = w.req(
        "GET",
        f"/host/games/{copy_id}/images/{copy_q['media']['prompt']['imageId']}/content",
        w.admin,
    ).content
    assert (
        Image.open(io.BytesIO(pixels)).convert("RGBA").tobytes()
        == Image.open(io.BytesIO(base64.b64decode(bundle["images"][0]["dataBase64"])))
        .convert("RGBA")
        .tobytes()
    )
    duplicate = w.req("POST", f"/host/games/{gid}/duplicate", w.host_a)
    assert duplicate.status_code == 201, duplicate.text
    dup_id = w.track(duplicate.json()["id"])
    assert w.req("GET", f"/host/games/{dup_id}/images", w.admin).json()["total"] == 1
    before = mysql_exec("SELECT COUNT(*) FROM games")
    bundle["images"][0]["dataBase64"] = "not base64"
    bad = w.req(
        "POST", f"/admin/games/import?course_id={w.course_a}", w.admin, json=bundle
    )
    assert bad.status_code == 422, bad.text
    assert mysql_exec("SELECT COUNT(*) FROM games") == before


def test_v1_compatibility_and_multipart(w: World):
    bundle = {
        "format": "buzzer/game",
        "version": 1,
        "game": {"title": "Legacy"},
        "questions": [MC_QUESTION],
    }
    imported = w.req(
        "POST",
        "/admin/games/import",
        w.admin,
        data={"course_id": str(w.course_a)},
        files={"file": ("legacy.json", json.dumps(bundle), "application/json")},
    )
    assert imported.status_code == 201, imported.text
    gid = w.track(imported.json()["game_id"])
    assert w.req("GET", f"/host/games/{gid}/export", w.host_a).json()["version"] == 1
    bundle["questions"] = [{**MC_QUESTION, "media": {}}]
    assert (
        w.req(
            "POST", f"/host/games/import?course_id={w.course_a}", w.host_a, json=bundle
        ).status_code
        == 422
    )


def test_live_room_freezes_media_and_hides_unpresented_images(w: World):
    gid = w.make_game(w.course_a)
    image_id = upload(w, gid).json()["id"]
    q = attach(w, gid, image_id)
    before = w.req("GET", f"/host/games/{gid}", w.host_a).json()
    assert before["is_live"] is False and before["live_room_code"] is None
    room = w.make_room(w.host_a, w.course_a, gid)
    for token in (w.host_a, w.cohost_a, w.admin):
        current = w.req("GET", f"/host/games/{gid}", token).json()
        assert current["is_live"] is True
        assert current["live_room_code"] == room["room_code"]
        listed = next(
            g for g in w.req("GET", "/host/games", token).json() if g["id"] == gid
        )
        assert listed["is_live"] is True
    assert (
        w.req(
            "POST", f"/host/games/{gid}/images", w.host_a, content=png("blue")
        ).status_code
        == 409
    )
    assert (
        w.req(
            "PUT",
            f"/host/games/{gid}/questions/{q['id']}",
            w.host_a,
            json={"media": {}, "expected_revision": 2},
        ).status_code
        == 409
    )
    assert (
        w.req(
            "GET",
            f"/game/sessions/{room['session_id']}/questions/{q['id']}/images/{image_id}/content",
            w.host_a,
        ).status_code
        == 404
    )
    # A stranded SQL lobby is history, not a live edit lock.
    assert redis_exec("DEL", f"room:{room['room_code']}") == "1"
    stale = w.req("GET", f"/host/games/{gid}", w.host_a).json()
    assert stale["is_live"] is False and stale["live_room_code"] is None


@pytest.mark.parametrize(
    "body,status",
    [(b"", 422), (b"<svg/>", 415), (b"x" * (5 * 1024 * 1024 + 1), 413)],
    ids=["empty", "svg", "over-limit"],
)
def test_invalid_upload_leaves_no_rows(w: World, body, status):
    gid = w.make_game(w.course_a)
    result = w.req("POST", f"/host/games/{gid}/images", w.admin, content=body)
    assert result.status_code == status, result.text
    assert w.req("GET", f"/host/games/{gid}/images", w.admin).json()["total"] == 0


def media_command(snapshot, action, **extra):
    return {
        "sessionId": snapshot["sessionId"],
        "questionId": snapshot["questionId"],
        "preparationId": snapshot["preparationId"],
        "expectedMediaRevision": snapshot["mediaRevision"],
        "requestId": str(uuid.uuid4()),
        "action": action,
        **(
            {"expectedPhaseRevision": snapshot["phaseRevision"]}
            if "phaseRevision" in snapshot
            else {}
        ),
        **extra,
    }


async def media_ready(client, snapshot, status="ready", generation=1):
    data = {
        "sessionId": snapshot["sessionId"],
        "questionId": snapshot["questionId"],
        "preparationId": snapshot["preparationId"],
        "mediaRevision": snapshot["mediaRevision"],
        "connectionId": client.sio.get_sid(),
        "loadGeneration": generation,
        **(
            {"mapVersion": "world-v1"}
            if snapshot.get("type") == "map_selection"
            else {}
        ),
    }
    event = (
        "map_readiness"
        if snapshot.get("type") == "map_selection"
        else "media_readiness"
    )
    assert (await client.sio.call(event, {**data, "status": "loading"}, timeout=5))[
        "registered"
    ]
    assert (await client.sio.call(event, {**data, "status": status}, timeout=5))[
        "registered"
    ]


async def command_result(client, snapshot, action, **extra):
    event = (
        "host_advance" if snapshot.get("type") == "map_selection" else "media_command"
    )
    payload = media_command(snapshot, action, **extra)
    await client.emit(event, payload)
    while True:
        result = await client.wait_for(
            "map_command_result" if event == "host_advance" else "media_command_result"
        )
        if result.get("requestId") == payload["requestId"]:
            return result


@pytest.mark.asyncio
async def test_preparation_requires_host_and_player_readiness_and_fences_retry(
    w: World,
):
    gid = w.make_game(w.course_a)
    image_id = upload(w, gid).json()["id"]
    q = attach(w, gid, image_id)
    room = w.make_room(w.host_a, w.course_a, gid)
    host, player = SocketClient(w.base, w.host_a), SocketClient(w.base, w.cohost_a)
    try:
        for client, role in ((host, "HOST"), (player, "PLAYER")):
            await client.connect()
            await client.emit(
                "join_room", {"room_code": room["room_code"], "role": role}
            )
            await client.wait_for("sync_state")
        await host.emit("host_advance", {})
        prep = await host.wait_for("media_preparing")
        assert prep["questionStage"] == "PREPARING" and prep["startedAt"] is None
        assert prep["media"]["prompt"]["imageId"] == image_id
        path = f"/game/sessions/{room['session_id']}/questions/{q['id']}/images/{image_id}/content"
        assert w.req("GET", path, w.cohost_a).status_code == 200
        await media_ready(player, prep)
        assert (await command_result(host, prep, "start"))[
            "code"
        ] == "PLAYERS_NOT_READY"
        await media_ready(host, prep)
        retried = await command_result(host, prep, "retry")
        fresh = retried["snapshot"]
        assert retried["applied"] and fresh["preparationId"] != prep["preparationId"]
        assert (await command_result(host, prep, "start"))[
            "code"
        ] == "STALE_PREPARATION"
        assert (await command_result(host, fresh, "start"))[
            "code"
        ] == "PLAYERS_NOT_READY"
        await media_ready(host, fresh, generation=2)
        await media_ready(player, fresh, generation=2)
        opened = await command_result(host, fresh, "start")
        assert opened["applied"]
        active = opened["snapshot"]
        assert active["questionStage"] == "QUESTION" and active["startedAt"]
        duplicate = await command_result(host, fresh, "start")
        assert (
            not duplicate["applied"]
            and duplicate["snapshot"]["startedAt"] == active["startedAt"]
        )
        await player.emit(
            "submit_answer",
            {
                "question_id": q["id"],
                "answer_data": {"selectedIndex": 1},
                "answer_time_ms": 100,
            },
        )
        await player.wait_for("answer_received")
        assert (await command_result(host, active, "end"))["applied"]
        recap = await player.wait_for("game_over")
        assert recap["questionSummary"][0]["media"]["prompt"]["imageId"] == image_id
        assert w.req("GET", path, w.cohost_a).status_code == 200
    finally:
        await host.disconnect()
        await player.disconnect()


@pytest.mark.asyncio
async def test_preparation_skip_denies_bytes_and_sync_repairs_lost_namespace(w: World):
    gid = w.make_game(w.course_a)
    image_id = upload(w, gid).json()["id"]
    q = attach(w, gid, image_id)
    room = w.make_room(w.host_a, w.course_a, gid)
    host, player = SocketClient(w.base, w.host_a), SocketClient(w.base, w.cohost_a)
    try:
        for client, role in ((host, "HOST"), (player, "PLAYER")):
            await client.connect()
            await client.emit(
                "join_room", {"room_code": room["room_code"], "role": role}
            )
            await client.wait_for("sync_state")
        await host.emit("host_advance", {})
        prep = await host.wait_for("media_preparing")
        await media_ready(host, prep)
        await media_ready(player, prep)
        redis_exec(
            "DEL",
            *(
                f"session:{room['session_id']}:media-ready:{key}"
                for key in ("identity", "members", "revision")
            ),
        )
        host.drain("media_host_sync")
        await host.emit(
            "get_media_host_sync",
            {"sessionId": room["session_id"], "requestId": "repair"},
        )
        repair = await host.wait_for("media_host_sync")
        assert repair["preparationId"] == prep["preparationId"]
        assert (
            repair["readiness"]["ready"] == 0
            and repair["readiness"]["hostStatus"] == "loading"
        )
        assert (await command_result(host, prep, "start"))[
            "code"
        ] == "PLAYERS_NOT_READY"
        skipped = await command_result(host, prep, "skip")
        assert skipped["applied"] and skipped["snapshot"]["media"] == {}
        path = f"/game/sessions/{room['session_id']}/questions/{q['id']}/images/{image_id}/content"
        assert w.req("GET", path, w.cohost_a).status_code == 404
        await host.emit("media_command", media_command(skipped["snapshot"], "advance"))
        recap = await player.wait_for("game_over")
        row = recap["questionSummary"][0]
        assert row["media"] == {} and row["resultVisibility"] == "not_presented"
        assert "answerReveal" not in row
    finally:
        await host.disconnect()
        await player.disconnect()
