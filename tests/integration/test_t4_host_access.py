"""
Integration tests for T4: course-specific games, roster management, and the shared
permission rules.

Covers: games belong to one course (required at creation, immutable, legacy
assignment), game access coming from course HOST access (D1), create-room course
checks, course-scoped game lists, per-room guest access (D6), host roster management,
and cross-course access control. Every test runs against the live stack.

Teardown deletes every game this module created through the admin API (which also
removes their sessions and scores) and then the test users. Games must go first:
game_sessions.host_user_id references users with no ON DELETE rule.
"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import uuid
from dataclasses import dataclass, field

import httpx
import pytest

from .conftest import _REPO_ROOT
from .engine import socket_client

_TIMEOUT = 10.0
_PASSWORD = "T4TestPass123!"

MC_QUESTION = {
    "type": "multiple_choice",
    "grading_type": "ACCURACY",
    "prompt": "Pick B",
    "config": {"options": ["A", "B"]},
    "answer_data": {"answer_points": [0, 1]},
    "time_limit_seconds": 30,
    "points_value": 1,
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _h(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def _env() -> dict[str, str]:
    values: dict[str, str] = {}
    env_path = _REPO_ROOT / ".env"
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, _, v = line.partition("=")
                values[k.strip()] = v.strip().strip('"').strip("'")
    return values


def mysql_exec(sql: str) -> str:
    """Run SQL in the stack's MySQL container (used to simulate legacy rows)."""
    password = os.environ.get("MYSQL_PASSWORD") or _env().get("MYSQL_PASSWORD", "")
    result = subprocess.run(
        [
            "docker",
            "compose",
            "exec",
            "-T",
            "-e",
            f"MYSQL_PWD={password}",
            "mysql",
            "mysql",
            "-u",
            "app_user",
            "buzzer",
            "--batch",
            "--skip-column-names",
            "-e",
            sql,
        ],
        cwd=_REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )

    return result.stdout.strip()


def message(r: httpx.Response) -> str:
    body = r.json()
    return str(body.get("message") or body.get("detail") or "")


@dataclass
class World:
    base: str
    admin: str
    course_a: int
    course_b: int
    host_a: str  # HOST on course A
    cohost_a: str  # second HOST on course A
    host_b: str  # HOST on course B
    plain: str  # USER with no course access
    host_a_id: str
    game_ids: list[int] = field(default_factory=list)
    session_ids: list[str] = field(default_factory=list)
    guest_ids: set[str] = field(default_factory=set)

    def req(self, method: str, path: str, token: str, **kw) -> httpx.Response:
        return httpx.request(
            method, f"{self.base}/api{path}", headers=_h(token), timeout=_TIMEOUT, **kw
        )

    def make_game(self, course_id: int) -> int:
        """Create a one-question game in course_id through the admin API."""
        r = self.req(
            "POST",
            "/admin/games",
            self.admin,
            json={"title": f"T4 game {uuid.uuid4().hex[:6]}", "course_id": course_id},
        )
        assert r.status_code == 201, r.text
        game_id = self.track(r.json()["id"])
        q = self.req(
            "POST", f"/admin/games/{game_id}/questions", self.admin, json=MC_QUESTION
        )
        assert q.status_code == 201, q.text
        return game_id

    def make_room(
        self, token: str, course_id: int, game_id: int, *, allow_guests: bool = True
    ) -> dict:
        r = self.req(
            "POST",
            "/game/rooms",
            token,
            json={
                "course_id": course_id,
                "game_id": game_id,
                "allow_guests": allow_guests,
            },
        )
        assert r.status_code == 201, r.text
        self.session_ids.append(r.json()["session_id"])
        return r.json()

    def room_or_error(self, token: str, course_id: int, game_id: int) -> httpx.Response:
        """POST /game/rooms, tracking the session for cleanup if one is created."""
        r = self.req(
            "POST",
            "/game/rooms",
            token,
            json={"course_id": course_id, "game_id": game_id},
        )
        if r.status_code == 201:
            self.session_ids.append(r.json()["session_id"])
        return r

    def guest_token(self, room_code: str) -> httpx.Response:
        uid = uuid.uuid4().hex[:6]
        response = httpx.post(
            f"{self.base}/api/auth/guest",
            json={
                "display_name": f"T4Guest_{uid}",
                "email": f"t4guest.{uid}@example.com",
                "room_code": room_code,
            },
            timeout=_TIMEOUT,
        )

        if response.status_code == 200:
            # Decode only to track this test account for teardown, not for auth.
            payload = response.json()["access_token"].split(".")[1]
            self.guest_ids.add(
                json.loads(
                    base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
                )["sub"]
            )
        return response

    def track(self, game_id: int) -> int:
        self.game_ids.append(game_id)
        return game_id


# ---------------------------------------------------------------------------
# Fixture: two courses, three hosts, one plain user
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def world(docker_stack, base_url: str, admin_token: str):
    tag = uuid.uuid4().hex[:6]

    def admin(method: str, path: str, **kw) -> httpx.Response:
        return httpx.request(
            method,
            f"{base_url}/api{path}",
            headers=_h(admin_token),
            timeout=_TIMEOUT,
            **kw,
        )

    course_ids = []
    for name in ("A", "B"):
        r = admin(
            "POST",
            "/admin/courses",
            json={"name": f"T4 {name} {tag}", "semester": "Test"},
        )
        assert r.status_code == 201, r.text
        course_ids.append(r.json()["id"])
    course_a, course_b = course_ids

    users: dict[str, tuple[str, str]] = {}  # name -> (id, token)
    for name, grants in {
        "host_a": [(course_a, "HOST")],
        "cohost_a": [(course_a, "HOST")],
        "host_b": [(course_b, "HOST")],
        "plain": [],
    }.items():
        username = f"t4_{name}_{tag}"
        r = admin(
            "POST",
            "/admin/users",
            json={"username": username, "display_name": name, "password": _PASSWORD},
        )
        assert r.status_code == 201, r.text
        user_id = r.json()["id"]
        for cid, role in grants:
            g = admin(
                "POST",
                f"/admin/users/{user_id}/course-access",
                json={"course_id": cid, "role": role},
            )
            assert g.status_code == 204, g.text
        login = httpx.post(
            f"{base_url}/api/auth/login",
            json={"username": username, "password": _PASSWORD},
            timeout=_TIMEOUT,
        )
        assert login.status_code == 200, login.text
        users[name] = (user_id, login.json()["access_token"])

    w = World(
        base=base_url,
        admin=admin_token,
        course_a=course_a,
        course_b=course_b,
        host_a=users["host_a"][1],
        cohost_a=users["cohost_a"][1],
        host_b=users["host_b"][1],
        plain=users["plain"][1],
        host_a_id=users["host_a"][0],
    )
    yield w

    # Release live rooms before deleting games; T4 blocks live-game deletion.
    for session_id in w.session_ids:
        status = (
            mysql_exec(f"SELECT status FROM game_sessions WHERE id = '{session_id}'")
            or "LOBBY"
        )
        response = admin(
            "DELETE", f"/game/sessions/{session_id}", params={"expected_status": status}
        )
        assert response.status_code in (204, 404), response.text
    for game_id in w.game_ids:
        admin("DELETE", f"/admin/games/{game_id}")
    for user_id in w.guest_ids | {uid for uid, _ in users.values()}:
        response = admin("DELETE", f"/admin/users/{user_id}")
        assert response.status_code in (204, 404), response.text
    # The public API has no course deletion; remove only this fixture's courses.
    ids = ",".join(str(cid) for cid in course_ids)
    mysql_exec(
        f"DELETE FROM course_rosters WHERE course_id IN ({ids}); DELETE FROM courses WHERE id IN ({ids})"
    )


# ---------------------------------------------------------------------------
# Course-specific games
# ---------------------------------------------------------------------------


def test_game_create_requires_course_and_course_is_immutable(world: World):
    w = world
    r = w.req("POST", "/admin/games", w.admin, json={"title": "no course"})
    assert r.status_code == 422
    r = w.req(
        "POST",
        "/admin/games",
        w.admin,
        json={"title": "bad course", "course_id": 999999},
    )
    assert r.status_code == 404

    game = w.make_game(w.course_a)
    r = w.req("PUT", f"/admin/games/{game}", w.admin, json={"course_id": w.course_b})
    assert r.status_code == 422
    assert (
        w.req("GET", f"/admin/games/{game}", w.admin).json()["course_id"] == w.course_a
    )


def test_course_host_access_grants_game_access_without_game_grant(world: World):
    """D1: HOST on the game's course is enough to run it; no per-game grant exists."""
    w = world
    game = w.make_game(w.course_a)
    for token in (w.host_a, w.cohost_a):
        room = w.make_room(token, w.course_a, game)
        assert len(room["room_code"]) == 6

    # A HOST of another course can't run it, even by naming their own course.
    r = w.room_or_error(w.host_b, w.course_a, game)
    assert r.status_code == 403
    r = w.room_or_error(w.host_b, w.course_b, game)
    assert r.status_code == 403

    # The per-game grant endpoints and data are gone.
    r = w.req(
        "POST",
        f"/admin/users/{w.host_a_id}/game-access",
        w.admin,
        json={"game_id": game},
    )
    assert r.status_code in (404, 405)
    detail = w.req("GET", f"/admin/users/{w.host_a_id}", w.admin).json()
    assert "game_access" not in detail
    assert {"course_id": w.course_a, "role": "HOST"} in detail["course_access"]


def test_create_room_rejects_game_from_other_course(world: World):
    w = world
    game = w.make_game(w.course_a)
    r = w.room_or_error(w.admin, w.course_b, game)
    assert r.status_code == 409
    assert "different course" in message(r)


def test_my_games_is_course_scoped(world: World):
    w = world
    game_a = w.make_game(w.course_a)
    game_b = w.make_game(w.course_b)

    mine = {g["id"]: g for g in w.req("GET", "/game/my-games", w.host_a).json()}
    assert game_a in mine and mine[game_a]["course_id"] == w.course_a
    assert game_b not in mine

    admin_games = {g["id"] for g in w.req("GET", "/game/my-games", w.admin).json()}
    assert {game_a, game_b} <= admin_games

    assert w.req("GET", "/game/my-games", w.plain).json() == []


def test_import_requires_course(world: World):
    w = world
    game = w.make_game(w.course_a)
    exported = w.req("GET", f"/admin/games/{game}/export", w.admin)
    assert exported.status_code == 200
    assert "course_id" not in exported.json()["game"]
    files = {"file": ("g.json", exported.content, "application/json")}

    r = w.req("POST", "/admin/games/import", w.admin, files=files)
    assert r.status_code == 422

    r = w.req(
        "POST",
        "/admin/games/import",
        w.admin,
        files=files,
        data={"course_id": str(w.course_b)},
    )
    assert r.status_code == 201, r.text
    new_id = w.track(r.json()["game_id"])
    assert (
        w.req("GET", f"/admin/games/{new_id}", w.admin).json()["course_id"]
        == w.course_b
    )


def test_unassigned_legacy_games_are_admin_only_until_assigned(world: World):
    w = world
    game = w.make_game(w.course_a)
    # The API can no longer create a course-less game; simulate a legacy row that the
    # 004 migration could not attribute to a single course.
    mysql_exec(f"UPDATE games SET course_id = NULL WHERE id = {int(game)}")

    assert game not in [
        g["id"] for g in w.req("GET", "/game/my-games", w.host_a).json()
    ]
    assert game not in [g["id"] for g in w.req("GET", "/game/my-games", w.admin).json()]
    unassigned = w.req(
        "GET", "/admin/games", w.admin, params={"unassigned": "true"}
    ).json()
    assert game in [g["id"] for g in unassigned]

    # Not runnable by anyone while unassigned.
    r = w.room_or_error(w.host_a, w.course_a, game)
    assert r.status_code == 403
    r = w.room_or_error(w.admin, w.course_a, game)
    assert r.status_code == 409

    # Hosts can't assign; an admin can, exactly once.
    r = w.req(
        "PUT", f"/admin/games/{game}/course", w.host_a, json={"course_id": w.course_a}
    )
    assert r.status_code == 403
    r = w.req(
        "PUT", f"/admin/games/{game}/course", w.admin, json={"course_id": w.course_a}
    )
    assert r.status_code == 200 and r.json()["course_id"] == w.course_a
    r = w.req(
        "PUT", f"/admin/games/{game}/course", w.admin, json={"course_id": w.course_b}
    )
    assert r.status_code == 409
    assert game in [g["id"] for g in w.req("GET", "/game/my-games", w.host_a).json()]


# ---------------------------------------------------------------------------
# Guests (D6)
# ---------------------------------------------------------------------------


def test_rooms_default_to_guests_off(world: World):
    w = world
    game = w.make_game(w.course_a)
    r = w.room_or_error(w.host_a, w.course_a, game)  # no allow_guests field sent
    assert r.status_code == 201
    g = w.guest_token(r.json()["room_code"])
    assert g.status_code == 403
    assert "does not allow guests" in message(g)


async def test_guests_only_join_rooms_that_allow_them(world: World):
    w = world
    closed = w.make_room(
        w.host_a, w.course_a, w.make_game(w.course_a), allow_guests=False
    )
    open_ = w.make_room(
        w.host_a, w.course_a, w.make_game(w.course_a), allow_guests=True
    )

    assert w.guest_token(closed["room_code"]).status_code == 403
    ok = w.guest_token(open_["room_code"])
    assert ok.status_code == 200

    # A guest token obtained for another room is still refused by the socket join check.
    guest = socket_client.TestSocketClient(w.base, ok.json()["access_token"], "guest")
    await guest.connect()
    try:
        await guest.emit(
            "join_room", {"room_code": closed["room_code"], "role": "PLAYER"}
        )
        err = await guest.wait_for("error")
        assert "does not allow guests" in str(err)
        await guest.emit(
            "join_room", {"room_code": open_["room_code"], "role": "PLAYER"}
        )
        assert await guest.wait_for("sync_state")
    finally:
        await guest.disconnect()

    # Admins always pass player checks.
    admin = socket_client.TestSocketClient(w.base, w.admin, "admin-player")
    await admin.connect()
    try:
        await admin.emit(
            "join_room", {"room_code": closed["room_code"], "role": "PLAYER"}
        )
        assert await admin.wait_for("sync_state")
    finally:
        await admin.disconnect()


# ---------------------------------------------------------------------------
# Roster management and host access control
# ---------------------------------------------------------------------------


def test_host_roster_management(world: World):
    w = world
    rows = [
        {
            "netid": f"t4s{uuid.uuid4().hex[:5]}",
            "full_name": "Student One",
            "email": "s1@example.com",
        },
        {
            "netid": f"t4s{uuid.uuid4().hex[:5]}",
            "full_name": "Student Two",
            "email": "s2@example.com",
        },
    ]
    r = w.req(
        "POST",
        f"/host/courses/{w.course_a}/roster/import",
        w.host_a,
        json={"rows": rows},
    )
    assert r.status_code == 200, r.text
    assert r.json()["imported"] == 2

    # A co-host of the same course sees the same roster.
    roster = w.req("GET", f"/host/courses/{w.course_a}/roster", w.cohost_a).json()
    assert {e["netid"] for e in roster} >= {rows[0]["netid"], rows[1]["netid"]}

    # Re-upload without student two deactivates them (full replace).
    r = w.req(
        "POST",
        f"/host/courses/{w.course_a}/roster/import",
        w.host_a,
        json={"rows": rows[:1]},
    )
    assert r.status_code == 200 and r.json()["deactivated"] >= 1
    roster = {
        e["netid"]: e
        for e in w.req("GET", f"/host/courses/{w.course_a}/roster", w.host_a).json()
    }
    assert roster[rows[1]["netid"]]["is_active"] is False
    assert roster[rows[0]["netid"]]["is_active"] is True

    entry_id = roster[rows[0]["netid"]]["id"]
    ok = w.req(
        "PATCH",
        f"/host/courses/{w.course_a}/roster/{entry_id}",
        w.host_a,
        json={"full_name": "Renamed Student"},
    )
    assert ok.status_code == 200 and ok.json()["full_name"] == "Renamed Student"
    reactivate = w.req(
        "PATCH",
        f"/host/courses/{w.course_a}/roster/{roster[rows[1]['netid']]['id']}",
        w.host_a,
        json={"is_active": True},
    )
    assert reactivate.status_code == 200 and reactivate.json()["is_active"] is True

    # Another course's host can't touch it, even through their own course's path.
    assert (
        w.req(
            "PATCH",
            f"/host/courses/{w.course_a}/roster/{entry_id}",
            w.host_b,
            json={"is_active": False},
        ).status_code
        == 403
    )
    assert (
        w.req(
            "PATCH",
            f"/host/courses/{w.course_b}/roster/{entry_id}",
            w.host_b,
            json={"is_active": False},
        ).status_code
        == 404
    )
    unchanged = {
        e["netid"]: e
        for e in w.req("GET", f"/host/courses/{w.course_a}/roster", w.host_a).json()
    }
    assert unchanged[rows[0]["netid"]]["is_active"] is True


def _canvas_csv(*students: tuple[str, str]) -> bytes:
    """A Canvas gradebook export: header, 'Points Possible' row, then (name, netid) rows."""
    lines = [
        "Student,ID,SIS User ID,SIS Login ID,Section,Quiz 1 (123)",
        "    Points Possible,,,,,10",
    ]
    lines += [
        f'"{name}",1,9,{netid.upper()}@WISC.EDU,LEC 001,7' for name, netid in students
    ]
    return ("\n".join(lines) + "\n").encode()


def test_host_roster_csv_upload(world: World):
    """A HOST uploads a raw Canvas CSV; the server parses it and does a full replace.

    Uses course B so the full replace can't deactivate course A's roster used above.
    """
    w = world
    one, two = (f"t4c{uuid.uuid4().hex[:5]}" for _ in range(2))

    def upload(token: str, body: bytes, course: int = w.course_b) -> httpx.Response:
        return w.req(
            "POST",
            f"/host/courses/{course}/roster",
            token,
            files={"file": ("roster.csv", body, "text/csv")},
        )

    r = upload(
        w.host_b, _canvas_csv(("Lovelace, Ada", one), ("Turing, Alan Mathison", two))
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"imported": 2, "updated": 0, "deactivated": 0, "errors": []}
    roster = {
        e["netid"]: e
        for e in w.req("GET", f"/host/courses/{w.course_b}/roster", w.host_b).json()
    }
    # Netid comes from SIS Login ID (lowercased); the name is the given names only.
    assert roster[one]["full_name"] == "Ada"
    assert roster[one]["email"] == f"{one}@wisc.edu"
    assert roster[two]["full_name"] == "Alan Mathison"

    # Re-upload without student two deactivates them.
    r = upload(w.host_b, _canvas_csv(("Lovelace, Ada", one)))
    assert r.status_code == 200, r.text
    assert (r.json()["updated"], r.json()["deactivated"]) == (1, 1)
    roster = {
        e["netid"]: e
        for e in w.req("GET", f"/host/courses/{w.course_b}/roster", w.host_b).json()
    }
    assert roster[one]["is_active"] is True
    assert roster[two]["is_active"] is False

    # A file without the Canvas columns is reported and changes nothing.
    r = upload(w.host_b, b"name,email\nAda,ada@example.com\n")
    assert r.status_code == 200
    assert r.json()["imported"] == 0 and r.json()["deactivated"] == 0
    assert "Missing required columns" in r.json()["errors"][0]
    still = w.req("GET", f"/host/courses/{w.course_b}/roster", w.host_b).json()
    assert {e["netid"]: e["is_active"] for e in still}[one] is True

    # Oversized files are rejected before parsing.
    assert upload(w.host_b, b"x" * (1024 * 1024 + 1)).status_code == 413

    # A HOST of another course can't upload here; nothing changes.
    assert (
        upload(w.host_a, _canvas_csv(("Hopper, Grace", "t4cdenied"))).status_code == 403
    )
    after = w.req("GET", f"/host/courses/{w.course_b}/roster", w.host_b).json()
    assert "t4cdenied" not in {e["netid"] for e in after}


def test_host_is_limited_to_own_course(world: World):
    w = world
    denied = [
        w.req("GET", f"/host/courses/{w.course_b}/roster", w.host_a),
        w.req(
            "POST",
            f"/host/courses/{w.course_b}/roster/import",
            w.host_a,
            json={"rows": [{"netid": "x", "full_name": "X", "email": "x@example.com"}]},
        ),
    ]
    assert [r.status_code for r in denied] == [403, 403]

    # Hosts gain nothing on the admin API.
    for path in ("/admin/users", "/admin/games", "/admin/courses", "/admin/sessions"):
        assert w.req("GET", path, w.host_a).status_code == 403, path
    r = w.req(
        "POST", "/admin/games", w.host_a, json={"title": "x", "course_id": w.course_a}
    )
    assert r.status_code == 403


def test_users_without_host_access_are_rejected(world: World):
    w = world
    assert (
        w.req("GET", f"/host/courses/{w.course_a}/roster", w.plain).status_code == 403
    )
    r = w.req(
        "POST",
        f"/host/courses/{w.course_a}/roster/import",
        w.plain,
        json={"rows": [{"netid": "x", "full_name": "X", "email": "x@example.com"}]},
    )
    assert r.status_code == 403

    # A guest token is rejected too.
    room = w.make_room(w.host_a, w.course_a, w.make_game(w.course_a), allow_guests=True)
    guest = w.guest_token(room["room_code"]).json()["access_token"]
    r = w.req("GET", f"/host/courses/{w.course_a}/roster", guest)
    assert r.status_code in (401, 403)
