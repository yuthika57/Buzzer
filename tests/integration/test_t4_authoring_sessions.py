"""Live MySQL/Redis + HTTP/Socket.IO coverage for the remaining T4 backend.

Run with the existing integration fixtures. SQL/Redis writes below simulate legacy
and expired room states that the public API intentionally cannot create.
"""

from __future__ import annotations

import csv
import io
import json
import subprocess

import pytest

from .conftest import _REPO_ROOT
from .engine.socket_client import TestSocketClient as SocketClient
from .test_t4_host_access import MC_QUESTION, World, message, mysql_exec, world  # noqa: F401


def redis_exec(*args: str) -> str:
    return subprocess.run(
        ["docker", "compose", "exec", "-T", "redis", "redis-cli", "--raw", *args],
        cwd=_REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


@pytest.fixture
def w(world: World):  # noqa: F811 - imported pytest fixture
    """Release every test's rooms before deleting games (even after a failure)."""
    games_start, sessions_start = len(world.game_ids), len(world.session_ids)
    previous_guests = set(world.guest_ids)
    yield world
    errors = []
    for sid in world.session_ids[sessions_start:]:
        status = (
            mysql_exec(f"SELECT status FROM game_sessions WHERE id = '{sid}'")
            or "LOBBY"
        )
        r = world.req(
            "DELETE",
            f"/game/sessions/{sid}",
            world.admin,
            params={"expected_status": status},
        )
        if r.status_code not in (204, 404):
            errors.append(r.text)
        assert redis_exec("KEYS", f"session:{sid}:*") == ""
    for gid in world.game_ids[games_start:]:
        r = world.req("DELETE", f"/admin/games/{gid}", world.admin)
        if r.status_code not in (204, 404):
            errors.append(r.text)
    for guest_id in world.guest_ids - previous_guests:
        r = world.req("DELETE", f"/admin/users/{guest_id}", world.admin)
        if r.status_code not in (204, 404):
            errors.append(r.text)
    world.guest_ids.intersection_update(previous_guests)
    del world.session_ids[sessions_start:]
    del world.game_ids[games_start:]
    assert not errors, errors


def question_ids(w: World, game: int) -> list[int]:
    r = w.req("GET", f"/host/games/{game}/questions", w.admin)
    assert r.status_code == 200, r.text
    return [q["id"] for q in r.json()]


def session_rows(w: World, token: str, **params) -> dict:
    r = w.req("GET", "/host/sessions", token, params=params)
    assert r.status_code == 200, r.text
    rows = r.json()
    assert [s["created_at"] for s in rows] == sorted(
        [s["created_at"] for s in rows], reverse=True
    )
    return {s["session_id"]: s for s in rows}


def content_mutations(prefix: str, game: int, qid: int):
    base = f"/{prefix}/games/{game}"
    return [
        ("PUT", base, {"title": "Must not change"}),
        ("POST", f"{base}/questions", MC_QUESTION),
        ("PUT", f"{base}/questions/{qid}", {"prompt": "Must not change"}),
        ("DELETE", f"{base}/questions/{qid}", None),
        ("POST", f"{base}/questions/reorder", {"order": [qid]}),
    ]


async def play_one_answer(w: World, game: int) -> dict:
    """Record a real answer, then finish so the played lock is independent of liveness."""
    room = w.make_room(w.host_a, w.course_a, game)
    host = SocketClient(w.base, w.host_a, "host")
    player = SocketClient(w.base, w.cohost_a, "player")
    await host.connect()
    await player.connect()
    try:
        await host.emit("join_room", {"room_code": room["room_code"], "role": "HOST"})
        await host.wait_for("sync_state")
        await player.emit(
            "join_room", {"room_code": room["room_code"], "role": "PLAYER"}
        )
        await player.wait_for("sync_state")
        await host.emit("host_advance", {})
        await player.wait_for("new_question")
        await player.emit(
            "submit_answer",
            {
                "question_id": question_ids(w, game)[0],
                "answer_data": {"selectedIndex": 1},
                "answer_time_ms": 500,
            },
        )
        answer = await player.wait_for("answer_received")
        assert answer["pointsAwarded"] == 1, answer
        await host.emit("host_advance", {})
        await host.wait_for("question_results")
        await host.emit("host_advance", {})
        await host.wait_for("game_over")
    finally:
        await player.disconnect()
        await host.disconnect()
    assert session_rows(w, w.host_a)[room["session_id"]]["status"] == "COMPLETED"
    return room


def test_host_authoring_roundtrip_and_question_membership(w: World):
    r = w.req(
        "POST",
        "/host/games",
        w.host_a,
        json={
            "title": "Host authored",
            "course_id": w.course_a,
            "description": "Roundtrip",
            "max_players": 25,
        },
    )
    assert r.status_code == 201, r.text
    game = w.track(r.json()["id"])
    assert r.json()["is_played"] is False and r.json()["session_count"] == 0
    assert r.json()["archived_at"] is None
    r = w.req("PUT", f"/host/games/{game}", w.cohost_a, json={"title": "Co-host edit"})
    assert r.status_code == 200 and r.json()["title"] == "Co-host edit"
    assert (
        w.req(
            "PUT", f"/host/games/{game}", w.host_a, json={"course_id": w.course_b}
        ).status_code
        == 422
    )
    questions = []
    for i in range(2):
        q = w.req(
            "POST",
            f"/host/games/{game}/questions",
            w.host_a,
            json={**MC_QUESTION, "prompt": f"<b>Question {i}</b><img src=x>"},
        )
        assert q.status_code == 201, q.text
        assert q.json()["prompt"] == f"<b>Question {i}</b>"
        assert q.json()["order_index"] == i
        questions.append(q.json()["id"])
    r = w.req(
        "PUT",
        f"/host/games/{game}/questions/{questions[0]}",
        w.cohost_a,
        json={"points_value": 2.5, "prompt": "<i>Edited</i><img src=x>"},
    )
    assert r.status_code == 200 and r.json()["prompt"] == "<i>Edited</i>"
    assert r.json()["points_value"] == 2.5
    assert (
        w.req(
            "POST",
            f"/host/games/{game}/questions/reorder",
            w.host_a,
            json={"order": questions[::-1]},
        ).status_code
        == 204
    )
    assert question_ids(w, game) == questions[::-1]
    assert (
        w.req(
            "POST",
            f"/host/games/{game}/questions/reorder",
            w.host_a,
            json={"order": questions + [questions[0]]},
        ).status_code
        == 409
    )
    other = w.make_game(w.course_a)
    foreign_qid = question_ids(w, other)[0]
    for prefix, token in (("host", w.host_a), ("admin", w.admin)):
        for method, kw in (("PUT", {"json": {"prompt": "Wrong game"}}), ("DELETE", {})):
            assert (
                w.req(
                    method,
                    f"/{prefix}/games/{game}/questions/{foreign_qid}",
                    token,
                    **kw,
                ).status_code
                == 404
            )
    assert question_ids(w, other) == [foreign_qid]
    assert (
        w.req(
            "DELETE", f"/host/games/{game}/questions/{questions[0]}", w.host_a
        ).status_code
        == 204
    )
    assert question_ids(w, game) == questions[1:]
    assert w.req("DELETE", f"/host/games/{game}", w.cohost_a).status_code == 204
    assert w.req("GET", f"/host/games/{game}", w.host_a).status_code == 404


def test_host_import_export_duplicate_and_atomic_invalid_import(w: World):
    game = w.make_game(w.course_a)
    bundle = w.req("GET", f"/host/games/{game}/export", w.host_a)
    assert bundle.status_code == 200
    assert "attachment;" in bundle.headers["content-disposition"]
    assert bundle.json()["format"] == "buzzer/game"
    assert "course_id" not in bundle.json()["game"]
    for prefix in ("host", "admin"):
        token = w.host_a if prefix == "host" else w.admin
        r = w.req(
            "POST",
            f"/{prefix}/games/import",
            token,
            files={"file": ("game.json", bundle.content, "application/json")},
            data={"course_id": str(w.course_a)},
        )
        assert r.status_code == 201, r.text
        imported = w.track(r.json()["game_id"])
        assert (
            w.req("GET", f"/host/games/{imported}/export", w.host_a).json()
            == bundle.json()
        )
        assert (
            w.req("GET", f"/host/games/{imported}", w.host_a).json()["course_id"]
            == w.course_a
        )
    r = w.req("POST", f"/host/games/{game}/duplicate", w.cohost_a)
    assert r.status_code == 201, r.text
    copy = w.track(r.json()["id"])
    assert r.json()["title"] == bundle.json()["game"]["title"] + " (copy)"
    assert r.json()["course_id"] == w.course_a and r.json()["session_count"] == 0
    assert set(question_ids(w, copy)).isdisjoint(question_ids(w, game))
    assert (
        w.req("GET", f"/host/games/{copy}/export", w.host_a).json()["questions"]
        == bundle.json()["questions"]
    )
    before = w.req("GET", "/host/games", w.host_a).json()
    invalid_question = {
        **bundle.json(),
        "questions": [MC_QUESTION, {"type": "invalid"}],
    }
    for invalid in ([], {**bundle.json(), "questions": None}, invalid_question):
        r = w.req(
            "POST",
            "/host/games/import",
            w.host_a,
            files={"file": ("bad.json", json.dumps(invalid), "application/json")},
            data={"course_id": str(w.course_a)},
        )
        assert r.status_code == 422, r.text
    assert w.req("GET", "/host/games", w.host_a).json() == before


@pytest.mark.parametrize("actor", ["host_b", "plain", "player", "guest"])
def test_every_host_endpoint_denies_unauthorized_access(w: World, actor: str):
    game = w.make_game(w.course_a)
    room = w.make_room(w.host_a, w.course_a, game)
    qid = question_ids(w, game)[0]
    if actor == "guest":
        token = w.guest_token(room["room_code"]).json()["access_token"]
    elif actor == "player":
        plain_id = next(
            u["id"]
            for u in w.req("GET", "/admin/users", w.admin).json()
            if u["display_name"] == "plain"
        )
        assert (
            w.req(
                "POST",
                f"/admin/users/{plain_id}/course-access",
                w.admin,
                json={"course_id": w.course_a, "role": "PLAYER"},
            ).status_code
            == 204
        )
        token = w.plain
    else:
        token = getattr(w, actor)
    requests = [
        ("GET", f"/host/games?course_id={w.course_a}", None),
        ("POST", "/host/games", {"title": "Denied", "course_id": w.course_a}),
        ("GET", f"/host/games/{game}", None),
        ("DELETE", f"/host/games/{game}", None),
        ("POST", f"/host/games/{game}/archive", None),
        ("POST", f"/host/games/{game}/duplicate", None),
        ("GET", f"/host/games/{game}/questions", None),
        ("GET", f"/host/games/{game}/export", None),
        ("GET", f"/host/sessions?course_id={w.course_a}", None),
        ("GET", f"/host/sessions/{room['session_id']}/export", None),
        ("GET", f"/host/sessions/{room['session_id']}/report", None),
        ("GET", f"/host/courses/{w.course_a}/roster", None),
        (
            "POST",
            f"/host/courses/{w.course_a}/roster/import",
            {
                "rows": [
                    {"netid": "denied", "full_name": "Denied", "email": "d@example.com"}
                ]
            },
        ),
        ("PATCH", f"/host/courses/{w.course_a}/roster/999999", {"is_active": False}),
    ] + content_mutations("host", game, qid)
    for method, path, body in requests:
        r = w.req(method, path, token, **({"json": body} if body is not None else {}))
        assert r.status_code == 403, (actor, method, path, r.text)
    bundle = w.req("GET", f"/admin/games/{game}/export", w.admin).content
    r = w.req(
        "POST",
        "/host/games/import",
        token,
        files={"file": ("g.json", bundle)},
        data={"course_id": str(w.course_a)},
    )
    assert r.status_code == 403
    r = w.req(
        "POST",
        f"/host/courses/{w.course_a}/roster",
        token,
        files={
            "file": ("r.csv", b'Student,SIS Login ID\n"Denied, D",DENIED@WISC.EDU\n')
        },
    )
    assert r.status_code == 403, (actor, r.text)
    for path in ("/host/games", "/host/sessions"):
        r = w.req("GET", path, token)
        if actor == "host_b":
            assert r.status_code == 200 and r.json() == []
        else:
            assert r.status_code == 403
    for method, path, body in content_mutations("admin", game, qid) + [
        ("GET", f"/admin/games/{game}", None),
        ("DELETE", f"/admin/games/{game}", None),
        ("POST", f"/admin/games/{game}/unarchive", None),
        ("PUT", f"/admin/games/{game}/course", {"course_id": w.course_a}),
    ]:
        assert (
            w.req(method, path, token, **({"json": body} if body else {})).status_code
            == 403
        )
    assert w.req("GET", f"/admin/games/{game}", w.admin).json()["archived_at"] is None
    assert question_ids(w, game) == [qid]


@pytest.mark.parametrize("status", ["LOBBY", "IN_PROGRESS"])
def test_live_guard_and_expired_sessions(w: World, status: str):
    game = w.make_game(w.course_a)
    qid = question_ids(w, game)[0]
    room = w.make_room(w.host_a, w.course_a, game)
    sid, code = room["session_id"], room["room_code"]
    mysql_exec(f"UPDATE game_sessions SET status = '{status}' WHERE id = '{sid}'")
    for prefix, token in (("host", w.host_a), ("admin", w.admin)):
        for method, path, body in content_mutations(prefix, game, qid) + [
            ("DELETE", f"/{prefix}/games/{game}", None)
        ]:
            r = w.req(method, path, token, **({"json": body} if body else {}))
            assert (
                r.status_code == 409 and code in message(r) and status in message(r)
            ), r.text
    r = w.req("POST", f"/host/games/{game}/archive", w.host_a)
    assert r.status_code == 409 and code in message(r)
    copy = w.req("POST", f"/host/games/{game}/duplicate", w.host_a)
    assert copy.status_code == 201
    w.track(copy.json()["id"])
    assert sid in {
        s["session_id"]
        for s in w.req("GET", "/game/my-active-sessions", w.host_a).json()
    }
    assert redis_exec("DEL", f"room:{code}") == "1"
    assert sid not in {
        s["session_id"]
        for s in w.req("GET", "/game/my-active-sessions", w.host_a).json()
    }
    assert session_rows(w, w.host_a)[sid]["status"] == status
    r = w.req(
        "PUT", f"/host/games/{game}", w.host_a, json={"title": "Editable after expiry"}
    )
    assert r.status_code == 200 and r.json()["is_played"] is False
    assert r.json()["session_count"] == 1
    assert w.req("POST", f"/host/games/{game}/archive", w.host_a).status_code == 200
    # Unplayed games with only stale sessions can be removed by a course host.
    assert w.req("DELETE", f"/host/games/{game}", w.cohost_a).status_code == 204
    assert w.req("GET", f"/game/rooms/{code}", w.admin).status_code == 404


async def test_played_lock_duplicate_archive_and_admin_cascade(w: World):
    game = w.make_game(w.course_a)
    qid = question_ids(w, game)[0]
    room = await play_one_answer(w, game)
    sid, code = room["session_id"], room["room_code"]
    original = w.req("GET", f"/host/games/{game}/export", w.host_a).json()
    raw_before = w.req(
        "GET", f"/host/sessions/{sid}/export?format=raw", w.host_a
    ).content
    for prefix, token in (("host", w.cohost_a), ("admin", w.admin)):
        for method, path, body in content_mutations(prefix, game, qid):
            r = w.req(method, path, token, **({"json": body} if body else {}))
            assert r.status_code == 409 and "played" in message(r), r.text
    assert w.req("GET", f"/host/games/{game}/export", w.host_a).json() == original
    assert (
        w.req("GET", f"/host/sessions/{sid}/export?format=raw", w.host_a).content
        == raw_before
    )
    r = w.req("DELETE", f"/host/games/{game}", w.host_a)
    assert r.status_code == 409 and "Archive" in message(r)
    for archive_first in (False, True):
        if archive_first:
            archived = w.req("POST", f"/host/games/{game}/archive", w.cohost_a)
            assert archived.status_code == 200 and archived.json()["archived_at"]
            assert (
                w.req("POST", f"/host/games/{game}/archive", w.host_a).json()[
                    "archived_at"
                ]
                == archived.json()["archived_at"]
            )
        duplicate = w.req("POST", f"/host/games/{game}/duplicate", w.host_a)
        assert duplicate.status_code == 201, duplicate.text
        copy = w.track(duplicate.json()["id"])
        assert (
            duplicate.json()["is_played"] is False
            and duplicate.json()["archived_at"] is None
        )
        assert (
            w.req("GET", f"/host/games/{copy}/export", w.host_a).json()["questions"]
            == original["questions"]
        )
        cqid = question_ids(w, copy)[0]
        assert (
            w.req(
                "PUT",
                f"/host/games/{copy}/questions/{cqid}",
                w.host_a,
                json={"prompt": "Editable copy"},
            ).status_code
            == 200
        )
    for token in (w.host_a, w.admin):
        assert game not in [
            g["id"] for g in w.req("GET", "/game/my-games", token).json()
        ]
    assert game not in [g["id"] for g in w.req("GET", "/host/games", w.host_a).json()]
    assert game in [
        g["id"]
        for g in w.req("GET", "/host/games?include_archived=true", w.host_a).json()
    ]
    assert game in [
        g["id"] for g in w.req("GET", "/admin/games?archived=true", w.admin).json()
    ]
    assert w.room_or_error(w.host_a, w.course_a, game).status_code == 409
    assert w.req("POST", f"/admin/games/{game}/unarchive", w.host_a).status_code == 403
    assert w.req("POST", f"/admin/games/{game}/unarchive", w.admin).status_code == 200
    assert (
        w.req(
            "PUT", f"/admin/games/{game}", w.admin, json={"title": "Still played"}
        ).status_code
        == 409
    )
    # Complete-game keys survive until cleanup; admin game deletion must remove all of them.
    assert redis_exec("EXISTS", f"room:{code}") == "1"
    assert redis_exec("KEYS", f"session:{sid}:*")
    assert (
        int(
            mysql_exec(
                f"SELECT COUNT(*) FROM session_scores WHERE session_id = '{sid}'"
            )
        )
        == 1
    )
    assert w.req("DELETE", f"/admin/games/{game}", w.admin).status_code == 204
    assert redis_exec("EXISTS", f"room:{code}") == "0"
    assert redis_exec("KEYS", f"session:{sid}:*") == ""
    for table, where in (
        ("game_sessions", f"id = '{sid}'"),
        ("session_scores", f"session_id = '{sid}'"),
        ("questions", f"game_id = {game}"),
    ):
        assert mysql_exec(f"SELECT COUNT(*) FROM {table} WHERE {where}") == "0"


def test_archived_unplayed_game_blocks_all_content_mutations(w: World):
    game = w.make_game(w.course_a)
    qid = question_ids(w, game)[0]
    assert w.req("POST", f"/host/games/{game}/archive", w.host_a).status_code == 200
    for prefix, token in (("host", w.host_a), ("admin", w.admin)):
        for method, path, body in content_mutations(prefix, game, qid):
            r = w.req(method, path, token, **({"json": body} if body else {}))
            assert r.status_code == 409 and "archived" in message(r), r.text
    assert w.room_or_error(w.admin, w.course_a, game).status_code == 409
    assert (
        w.req("POST", f"/admin/games/{game}/unarchive", w.admin).json()["archived_at"]
        is None
    )
    assert (
        w.req(
            "PUT", f"/host/games/{game}", w.host_a, json={"title": "Editable again"}
        ).status_code
        == 200
    )


@pytest.mark.parametrize("status", ["LOBBY", "ABANDONED", "IN_PROGRESS", "COMPLETED"])
def test_session_delete_permissions_match_can_delete(w: World, status: str):
    game = w.make_game(w.course_a)
    room = w.make_room(w.host_a, w.course_a, game)
    sid, code = room["session_id"], room["room_code"]
    mysql_exec(f"UPDATE game_sessions SET status = '{status}' WHERE id = '{sid}'")
    # Populate a session key to verify owner and admin cleanup beyond just the room.
    redis_exec("SET", f"session:{sid}:player:test", "{}")
    owner_can_delete = status in ("LOBBY", "ABANDONED")
    for token, expected in (
        (w.host_a, owner_can_delete),
        (w.cohost_a, False),
        (w.admin, True),
    ):
        row = session_rows(w, token, course_id=w.course_a, status=status)[sid]
        assert row["can_delete"] is expected and row["game_id"] == game
    assert sid not in session_rows(w, w.host_b)
    for token in (w.cohost_a, w.host_b):
        assert (
            w.req(
                "DELETE",
                f"/game/sessions/{sid}",
                token,
                params={"expected_status": status},
            ).status_code
            == 403
        )
    r = w.req(
        "DELETE", f"/game/sessions/{sid}", w.host_a, params={"expected_status": status}
    )
    assert r.status_code == (204 if owner_can_delete else 403), r.text
    if not owner_can_delete:
        assert redis_exec("EXISTS", f"room:{code}") == "1"
        assert sid in session_rows(w, w.admin)
        assert (
            w.req(
                "DELETE",
                f"/game/sessions/{sid}",
                w.admin,
                params={"expected_status": status},
            ).status_code
            == 204
        )
    assert sid not in session_rows(w, w.admin)
    assert redis_exec("EXISTS", f"room:{code}") == "0"
    assert redis_exec("KEYS", f"session:{sid}:*") == ""


@pytest.mark.parametrize("expected_status", [None, "", "RUNNING", "lobby"])
def test_session_delete_requires_a_valid_state_precondition(w: World, expected_status):
    game = w.make_game(w.course_a)
    room = w.make_room(w.host_a, w.course_a, game)
    sid, code = room["session_id"], room["room_code"]
    params = {} if expected_status is None else {"expected_status": expected_status}
    r = w.req("DELETE", f"/game/sessions/{sid}", w.admin, params=params)
    assert r.status_code == 422, r.text
    assert session_rows(w, w.admin)[sid]["status"] == "LOBBY"
    assert redis_exec("EXISTS", f"room:{code}") == "1"


async def test_stale_lobby_delete_preserves_a_started_game_and_scores(w: World):
    game = w.make_game(w.course_a)
    room = w.make_room(w.host_a, w.course_a, game)
    sid, code = room["session_id"], room["room_code"]
    # Admin history and the runner's Home page both loaded the lobby.
    assert session_rows(w, w.admin)[sid]["status"] == "LOBBY"
    active = w.req("GET", "/game/my-active-sessions", w.host_a).json()
    assert next(s for s in active if s["session_id"] == sid)["status"] == "LOBBY"
    host = SocketClient(w.base, w.host_a, "host")
    player = SocketClient(w.base, w.cohost_a, "player")
    await host.connect()
    await player.connect()
    try:
        await host.emit("join_room", {"room_code": code, "role": "HOST"})
        await host.wait_for("sync_state")
        await player.emit("join_room", {"room_code": code, "role": "PLAYER"})
        await player.wait_for("sync_state")
        await host.emit("host_advance", {})
        await player.wait_for("new_question")
        await player.emit(
            "submit_answer",
            {
                "question_id": question_ids(w, game)[0],
                "answer_data": {"selectedIndex": 1},
                "answer_time_ms": 500,
            },
        )
        assert (await player.wait_for("answer_received"))["pointsAwarded"] == 1
        before = w.req(
            "GET", f"/host/sessions/{sid}/export?format=raw", w.admin
        ).content
        # Both the old frontend request (no status) and stale lobby confirmation fail closed.
        assert w.req("DELETE", f"/game/sessions/{sid}", w.admin).status_code == 422
        r = w.req(
            "DELETE",
            f"/game/sessions/{sid}",
            w.admin,
            params={"expected_status": "LOBBY"},
        )
        assert r.status_code == 409 and "IN_PROGRESS" in message(r), r.text
        assert "Nothing was deleted" in message(r)
        assert (
            w.req(
                "DELETE",
                f"/game/sessions/{sid}",
                w.host_a,
                params={"expected_status": "LOBBY"},
            ).status_code
            == 403
        )
        assert session_rows(w, w.admin)[sid]["status"] == "IN_PROGRESS"
        assert redis_exec("EXISTS", f"room:{code}") == "1"
        assert redis_exec("KEYS", f"session:{sid}:*")
        assert (
            w.req("GET", f"/host/sessions/{sid}/export?format=raw", w.admin).content
            == before
        )
        # Rejected deletion leaves the live game usable, with scores intact.
        await host.emit("host_advance", {})
        await host.wait_for("question_results")
        await host.emit("host_advance", {})
        await host.wait_for("game_over")
    finally:
        await player.disconnect()
        await host.disconnect()

    # A confirmation obtained while running is stale again after completion.
    r = w.req(
        "DELETE",
        f"/game/sessions/{sid}",
        w.admin,
        params={"expected_status": "IN_PROGRESS"},
    )
    assert r.status_code == 409 and "COMPLETED" in message(r), r.text
    assert (
        w.req("GET", f"/host/sessions/{sid}/export?format=raw", w.admin).content
        == before
    )
    assert (
        w.req(
            "DELETE",
            f"/game/sessions/{sid}",
            w.admin,
            params={"expected_status": "COMPLETED"},
        ).status_code
        == 204
    )
    assert sid not in session_rows(w, w.admin)
    assert (
        mysql_exec(f"SELECT COUNT(*) FROM session_scores WHERE session_id = '{sid}'")
        == "0"
    )
    assert redis_exec("EXISTS", f"room:{code}") == "0"
    assert redis_exec("KEYS", f"session:{sid}:*") == ""


async def test_session_downloads_follow_session_course_and_legacy_assignment(w: World):
    game = w.make_game(w.course_a)
    room = await play_one_answer(w, game)
    sid = room["session_id"]
    for token in (w.host_a, w.cohost_a, w.admin):
        raw = w.req("GET", f"/host/sessions/{sid}/export?format=raw", token)
        assert raw.status_code == 200 and raw.headers["content-type"].startswith(
            "text/csv"
        )
        assert list(csv.reader(io.StringIO(raw.text))) == [
            ["Player", "Q1", "Total"],
            ["cohost_a", "1.0", "1.0"],
        ]
        canvas = w.req(
            "GET",
            f"/host/sessions/{sid}/export",
            token,
            params={
                "title": "T4 total",
                "sis_domain": "example.edu",
                "roster_only": "false",
            },
        )
        assert (
            canvas.status_code == 200
            and "T4 total" in canvas.text
            and "cohost_a" in canvas.text
        )
        per_question = w.req(
            "GET",
            f"/host/sessions/{sid}/export",
            token,
            params={"per_question": "true", "roster_only": "false"},
        )
        assert "Q1: Pick B" in per_question.text
        roster_only = w.req("GET", f"/host/sessions/{sid}/export", token)
        assert "cohost_a" not in roster_only.text  # local account has no netid
        report = w.req("GET", f"/host/sessions/{sid}/report", token)
        assert report.status_code == 200 and report.headers["content-type"].startswith(
            "text/html"
        )
        assert (
            "Pick B" in report.text
            and "attachment;" in report.headers["content-disposition"]
        )
    for endpoint in ("export", "report"):
        assert (
            w.req("GET", f"/host/sessions/{sid}/{endpoint}", w.host_b).status_code
            == 403
        )
    # Keep old owner-only download behavior intact.
    assert w.req("GET", f"/game/sessions/{sid}/export", w.cohost_a).status_code == 403
    mysql_exec(f"UPDATE games SET course_id = NULL WHERE id = {game}")
    assert game not in [
        g["id"]
        for g in w.req("GET", "/host/games?include_archived=true", w.admin).json()
    ]
    assert w.req("POST", f"/host/games/{game}/duplicate", w.admin).status_code == 409
    assigned = w.req(
        "PUT", f"/admin/games/{game}/course", w.admin, json={"course_id": w.course_b}
    )
    assert assigned.status_code == 200 and assigned.json()["is_played"] is True
    assert (
        w.req(
            "PUT",
            f"/admin/games/{game}/course",
            w.admin,
            json={"course_id": w.course_a},
        ).status_code
        == 409
    )
    # Assignment must neither move historical sessions nor grant their reads to B.
    assert sid in session_rows(w, w.cohost_a) and sid not in session_rows(w, w.host_b)
    for endpoint in ("export", "report"):
        assert (
            w.req("GET", f"/host/sessions/{sid}/{endpoint}", w.cohost_a).status_code
            == 200
        )
        assert (
            w.req("GET", f"/host/sessions/{sid}/{endpoint}", w.host_b).status_code
            == 403
        )
    assert w.req("GET", f"/host/games/{game}", w.host_a).status_code == 403
    assert w.req("GET", f"/host/games/{game}", w.host_b).status_code == 200
    assert session_rows(w, w.cohost_a)[sid]["player_count"] == 1
    # An admin may remove a scored completed session, including scores and Redis keys.
    assert (
        w.req(
            "DELETE",
            f"/game/sessions/{sid}",
            w.admin,
            params={"expected_status": "COMPLETED"},
        ).status_code
        == 204
    )
    assert (
        mysql_exec(f"SELECT COUNT(*) FROM session_scores WHERE session_id = '{sid}'")
        == "0"
    )
    assert redis_exec("EXISTS", f"room:{room['room_code']}") == "0"
    assert redis_exec("KEYS", f"session:{sid}:*") == ""


def test_course_and_status_filters_and_all_status_session_count(w: World):
    game_a = w.make_game(w.course_a)
    game_b = w.make_game(w.course_b)
    statuses = ("LOBBY", "IN_PROGRESS", "COMPLETED", "ABANDONED")
    expected = {}
    for status in statuses:
        room = w.make_room(w.host_a, w.course_a, game_a)
        sid = room["session_id"]
        mysql_exec(f"UPDATE game_sessions SET status = '{status}' WHERE id = '{sid}'")
        expected[status] = sid
    room_b = w.make_room(w.host_b, w.course_b, game_b)
    for token in (w.host_a, w.cohost_a, w.admin):
        games = w.req("GET", "/host/games", token, params={"course_id": w.course_a})
        assert games.status_code == 200
        assert [g["id"] for g in games.json()] == [game_a]
        assert games.json()[0]["session_count"] == 4
        assert (
            games.json()[0]["is_played"] is False
        )  # status alone does not lock content
        rows = session_rows(w, token, course_id=w.course_a)
        assert set(rows) == set(expected.values())
        for status, sid in expected.items():
            assert set(session_rows(w, token, course_id=w.course_a, status=status)) == {
                sid
            }
    admin_games = w.req("GET", "/host/games", w.admin).json()
    assert {game_a, game_b} <= {g["id"] for g in admin_games}
    assert room_b["session_id"] in session_rows(w, w.admin)
    assert room_b["session_id"] not in session_rows(w, w.cohost_a)
