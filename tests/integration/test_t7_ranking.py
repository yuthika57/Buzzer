"""
Integration tests for the T7 ranking question type.

Covers: storage (trimmed items, stored shuffle whose untouched order scores 0), validation
422s, update behaviour (unchanged save keeps the shuffle, changed items reshuffle, config and
answer_data patched together, D14 structure check for every type), D14a played-question
guards (409), gateway answer checks, live scoring against the spec's worked examples, host
rankingStats, personal swaps, COMPLETENESS ranking, and live-vs-game-over stats agreement.

Answers are indices into the *stored* (shuffled) items, so every test reads the stored
question back and maps the intended order onto stored indices.

Teardown deletes every game this module created (which removes sessions and scores too).
"""

from __future__ import annotations

import asyncio
import json
import uuid

import httpx
import pytest

from .conftest import create_guest_tokens, create_room
from .engine import socket_client
from .test_t4_host_access import World, world  # noqa: F401

_TIMEOUT = 10.0
_EVENT_TIMEOUT = 15.0

REACTIVITY = ["K", "Na", "Ca", "Mg", "Al", "Zn"]  # most → least reactive


def ranking_body(items, correct_order=None, grading="ACCURACY", points=10, prompt=None):
    body = {
        "type": "ranking",
        "grading_type": grading,
        "prompt": prompt or "Rank from most to least reactive",
        "config": {"items": items},
        "answer_data": {} if correct_order is None else {"correctOrder": correct_order},
        "time_limit_seconds": 45,
        "points_value": points,
    }
    return body


MC_BODY = {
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


def inversions(order: list[int], correct_order: list[int]) -> int:
    rank = {item: pos for pos, item in enumerate(correct_order)}
    s = [rank[i] for i in order]
    return sum(1 for a in range(len(s)) for b in range(a + 1, len(s)) if s[a] > s[b])


def canonical(q: dict) -> list[str]:
    """Items in correct order, read from a stored question."""
    items = q["config"]["items"]
    return [items[k] for k in q["answer_data"]["correctOrder"]]


def to_stored(q: dict, texts: list[str]) -> list[int]:
    """Map an order given as item texts onto indices into the stored items."""
    items = q["config"]["items"]
    return [items.index(t) for t in texts]


def detail(r: httpx.Response) -> str:
    body = r.json()
    assert isinstance(body.get("detail"), (str, list)), f"no detail in {body}"
    return str(body["detail"])


class Api:
    def __init__(self, base: str, token: str):
        self.base = base
        self.h = {"Authorization": f"Bearer {token}"}
        self.games: list[int] = []

    def req(self, method: str, path: str, **kw) -> httpx.Response:
        return httpx.request(method, f"{self.base}/api{path}", headers=self.h, timeout=_TIMEOUT, **kw)

    def course(self) -> int:
        r = self.req("POST", "/admin/courses", json={"name": f"T7 {uuid.uuid4().hex[:6]}", "semester": "Test"})
        assert r.status_code == 201, r.text
        return r.json()["id"]

    def game(self, course_id: int) -> int:
        r = self.req(
            "POST",
            "/admin/games",
            json={"title": f"T7 game {uuid.uuid4().hex[:6]}", "description": "", "course_id": course_id},
        )
        assert r.status_code == 201, r.text
        self.games.append(r.json()["id"])
        return r.json()["id"]

    def add(self, game_id: int, body: dict) -> httpx.Response:
        return self.req("POST", f"/admin/games/{game_id}/questions", json=body)

    def update(self, game_id: int, qid: int, body: dict) -> httpx.Response:
        return self.req("PUT", f"/admin/games/{game_id}/questions/{qid}", json=body)

    def questions(self, game_id: int) -> list[dict]:
        r = self.req("GET", f"/admin/games/{game_id}/questions")
        assert r.status_code == 200, r.text
        return r.json()

    def question(self, game_id: int, qid: int) -> dict:
        return next(q for q in self.questions(game_id) if q["id"] == qid)

    def import_game(self, course_id: int, questions: list[dict]) -> int:
        bundle = {
            "format": "buzzer/game",
            "version": 1,
            "game": {"title": f"T7 import {uuid.uuid4().hex[:6]}", "description": ""},
            "questions": questions,
        }
        r = self.req(
            "POST",
            "/admin/games/import",
            files={"file": ("game.json", json.dumps(bundle), "application/json")},
            data={"course_id": str(course_id)},
        )
        assert r.status_code == 201, r.text
        self.games.append(r.json()["game_id"])
        return r.json()["game_id"]


@pytest.fixture(scope="module")
def api(docker_stack, base_url: str, admin_token: str):
    a = Api(base_url, admin_token)
    a.course_id = a.course()
    yield a
    for game_id in a.games:
        a.req("DELETE", f"/admin/games/{game_id}")


async def play(
    base_url: str,
    host_token: str,
    room_code: str,
    player_tokens: list[str],
    answers_per_question: list[list[dict | None]],
    before_answers=None,
) -> dict:
    """
    Run a whole game. answers_per_question[q][p] is player p's answer_data (None = skip).
    ``before_answers(players, question_id)`` runs before answers on the first question.
    Returns the host/player question_results, answer acks and game_over payloads.
    """
    host = socket_client.TestSocketClient(base_url, host_token, "host")
    players = [socket_client.TestSocketClient(base_url, t, f"p{i}") for i, t in enumerate(player_tokens)]
    out: dict = {"host_results": [], "player_results": [], "acks": [], "host_over": None, "player_over": []}
    try:
        await asyncio.gather(*[c.connect() for c in [host, *players]])
        await host.emit("join_room", {"room_code": room_code, "role": "HOST"})
        for p in players:
            await p.emit("join_room", {"room_code": room_code, "role": "PLAYER"})
            await asyncio.sleep(0.05)
        await host.wait_for("sync_state", _EVENT_TIMEOUT)
        await asyncio.gather(*[p.wait_for("sync_state", _EVENT_TIMEOUT) for p in players])

        await host.emit("host_advance", {})
        for q_idx, answers in enumerate(answers_per_question):
            await host.wait_for("new_question", _EVENT_TIMEOUT)
            new_qs = await asyncio.gather(*[p.wait_for("new_question", _EVENT_TIMEOUT) for p in players])
            qid = new_qs[0]["questionId"]
            if q_idx == 0 and before_answers:
                await before_answers(players, qid)

            acks = [None] * len(players)
            for p_idx, ans in enumerate(answers):
                if ans is not None:
                    await players[p_idx].emit(
                        "submit_answer", {"question_id": qid, "answer_data": ans, "answer_time_ms": 300}
                    )
            await asyncio.sleep(0.1)
            for p_idx, ans in enumerate(answers):
                if ans is not None:
                    acks[p_idx] = await players[p_idx].wait_for("answer_received", _EVENT_TIMEOUT)
            out["acks"].append(acks)

            await host.emit("host_advance", {})
            out["host_results"].append(await host.wait_for("question_results", _EVENT_TIMEOUT))
            out["player_results"].append(
                await asyncio.gather(*[p.wait_for("question_results", _EVENT_TIMEOUT) for p in players])
            )
            await host.emit("host_advance", {})

        out["host_over"] = await host.wait_for("game_over", _EVENT_TIMEOUT)
        out["player_over"] = await asyncio.gather(*[p.wait_for("game_over", _EVENT_TIMEOUT) for p in players])
        return out
    finally:
        await asyncio.gather(*[c.disconnect() for c in [host, *players]], return_exceptions=True)


# ---------------------------------------------------------------------------
# Storage and validation
# ---------------------------------------------------------------------------


def test_import_trims_and_stores_a_shuffle_that_scores_zero(api: Api):
    padded = [" K ", "Na", "Ca ", "Mg", "Al", " Zn"]
    game_id = api.import_game(
        api.course_id,
        [
            ranking_body(padded, list(range(6))),
            ranking_body(["Red", "Green", "Blue", "Yellow"], grading="COMPLETENESS", points=1),
        ],
    )
    acc, comp = api.questions(game_id)

    assert sorted(acc["config"]["items"]) == sorted(REACTIVITY)  # trimmed, same items
    assert canonical(acc) == REACTIVITY  # answer key follows the items through the shuffle
    # Submitting the untouched list must earn nothing: ≥ half the 15 pairs flipped.
    assert 2 * inversions(list(range(6)), acc["answer_data"]["correctOrder"]) >= 15

    assert sorted(comp["config"]["items"]) == ["Blue", "Green", "Red", "Yellow"]
    assert comp["answer_data"] == {}


@pytest.mark.parametrize(
    "body",
    [
        ranking_body(["a", "b", "c"], [0, 1, 2]),  # too few
        ranking_body(list("abcdefg"), list(range(7))),  # too many
        ranking_body(["x" * 31, "b", "c", "d"], [0, 1, 2, 3]),  # item too long
        ranking_body(["  ", "b", "c", "d"], [0, 1, 2, 3]),  # blank item
        ranking_body(["Apple", "apple", "c", "d"], [0, 1, 2, 3]),  # duplicate ignoring case
        ranking_body(["a", "b", "c", "d"]),  # ACCURACY without correctOrder
        ranking_body(["a", "b", "c", "d"], [0, 0, 1, 2]),  # not a permutation
        ranking_body(["a", "b", "c", "d"], [0, 1, 2, 4]),  # out of range
    ],
    ids=["3-items", "7-items", "31-chars", "blank", "dup-case", "no-correct", "repeat", "range"],
)
def test_invalid_ranking_questions_are_rejected(api: Api, body):
    game_id = api.game(api.course_id)
    r = api.add(game_id, body)
    assert r.status_code == 422, r.text
    assert api.questions(game_id) == []


# ---------------------------------------------------------------------------
# Updates
# ---------------------------------------------------------------------------


def test_update_keeps_shuffle_unless_items_change(api: Api):
    game_id = api.game(api.course_id)
    q = api.add(game_id, ranking_body(REACTIVITY, list(range(6)))).json()
    stored_items = q["config"]["items"]

    # The editor re-sends items in correct order with an identity key: same canonical sequence.
    r = api.update(game_id, q["id"], {"config": {"items": REACTIVITY}, "answer_data": {"correctOrder": list(range(6))}})
    assert r.status_code == 200, r.text
    assert r.json()["config"]["items"] == stored_items

    r = api.update(game_id, q["id"], {"prompt": "Most to least reactive", "points_value": 5})
    assert r.status_code == 200, r.text
    assert r.json()["config"]["items"] == stored_items

    changed = ["Li", "Na", "Ca", "Mg", "Al", "Zn"]
    r = api.update(game_id, q["id"], {"config": {"items": changed}, "answer_data": {"correctOrder": list(range(6))}})
    assert r.status_code == 200, r.text
    q2 = r.json()
    assert canonical(q2) == changed
    assert 2 * inversions(list(range(6)), q2["answer_data"]["correctOrder"]) >= 15


def test_host_authors_ranking_through_the_host_editor_api(world: World):  # noqa: F811
    """Phase 2 (§4.8): a course HOST creates and edits ranking questions via /host routes,
    sending what the host editor sends — items in correct order, identity correctOrder."""
    r = world.req("POST", "/host/games", world.host_a, json={"title": "T7 host ranking", "course_id": world.course_a})
    assert r.status_code == 201, r.text
    game_id = world.track(r.json()["id"])
    base = f"/host/games/{game_id}/questions"
    editor_payload = {
        "type": "ranking", "grading_type": "ACCURACY", "prompt": "Most to least reactive",
        "config": {"items": REACTIVITY}, "answer_data": {"correctOrder": list(range(6))},
        "time_limit_seconds": 45, "points_value": 10,
    }

    r = world.req("POST", base, world.host_a, json=editor_payload)
    assert r.status_code == 201, r.text
    q = r.json()
    assert canonical(q) == REACTIVITY
    assert 2 * inversions(list(range(6)), q["answer_data"]["correctOrder"]) >= 15  # start scores 0

    # Saving the form unchanged keeps the stored shuffle.
    r = world.req("PUT", f"{base}/{q['id']}", world.host_a, json=editor_payload)
    assert r.status_code == 200, r.text
    assert r.json()["config"] == q["config"] and r.json()["answer_data"] == q["answer_data"]

    # Reordering items in the form changes the answer key.
    swapped = ["Na", "K", *REACTIVITY[2:]]
    r = world.req("PUT", f"{base}/{q['id']}", world.host_a, json={**editor_payload, "config": {"items": swapped}})
    assert r.status_code == 200, r.text
    assert canonical(r.json()) == swapped

    # Validation applies on the host path too, and a host without access is denied.
    r = world.req("PUT", f"{base}/{q['id']}", world.host_a, json={**editor_payload, "config": {"items": list("abc")}, "answer_data": {"correctOrder": [0, 1, 2]}})
    assert r.status_code == 422, r.text
    assert world.req("POST", base, world.host_b, json=editor_payload).status_code == 403


def test_ranking_update_must_send_config_and_answer_data_together(api: Api):
    game_id = api.game(api.course_id)
    q = api.add(game_id, ranking_body(REACTIVITY, list(range(6)))).json()

    for patch in ({"config": {"items": list("abcdef")}}, {"answer_data": {"correctOrder": [5, 4, 3, 2, 1, 0]}}):
        r = api.update(game_id, q["id"], patch)
        assert r.status_code == 422, r.text
        assert "together" in detail(r)
    after = api.question(game_id, q["id"])
    assert after["config"] == q["config"] and after["answer_data"] == q["answer_data"]


def test_update_validates_structure_for_every_type(api: Api):
    """D14 regression: an edit can no longer save a 1-option multiple choice question."""
    game_id = api.game(api.course_id)
    q = api.add(game_id, MC_BODY).json()

    r = api.update(game_id, q["id"], {"config": {"options": ["only"]}, "answer_data": {"answer_points": [1]}})
    assert r.status_code == 422, r.text
    assert "options" in detail(r)
    after = api.question(game_id, q["id"])
    assert after["config"] == MC_BODY["config"] and after["answer_data"] == MC_BODY["answer_data"]


async def test_played_ranking_questions_are_locked_and_duplicates_keep_the_shuffle(api: Api, base_url: str, admin_token: str):
    """Stored answers index into the stored shuffle, so a played game must not reshuffle.

    T4's played-game lock covers this: every edit of a played game is a 409. Duplicate gives
    an editable copy that starts from the same stored shuffle.
    """
    game_id = api.game(api.course_id)
    rank = api.add(game_id, ranking_body(REACTIVITY, list(range(6)))).json()
    mc = api.add(game_id, MC_BODY).json()

    room = create_room(base_url, admin_token, api.course_id, game_id)
    tokens = create_guest_tokens(base_url, room, 1)
    await play(base_url, admin_token, room, tokens, [[{"order": to_stored(rank, REACTIVITY)}], [{"selectedIndex": 1}]])

    # Changing a played ranking question's items would remap stored answers.
    r = api.update(game_id, rank["id"], {"config": {"items": list("abcdef")}, "answer_data": {"correctOrder": list(range(6))}})
    assert r.status_code == 409, r.text
    assert "locked" in r.json()["message"]  # app ConflictError body: {error, message}
    after = api.question(game_id, rank["id"])
    assert after["config"] == rank["config"] and after["answer_data"] == rank["answer_data"]

    # Type changes to/from ranking are blocked the same way.
    r = api.update(game_id, mc["id"], {"type": "ranking", "config": {"items": list("abcd")}, "answer_data": {"correctOrder": [0, 1, 2, 3]}})
    assert r.status_code == 409, r.text
    assert api.question(game_id, mc["id"])["type"] == "multiple_choice"

    # The duplicate copies the stored shuffle as-is and can be edited.
    r = api.req("POST", f"/host/games/{game_id}/duplicate")
    assert r.status_code == 201, r.text
    copy_id = r.json()["id"]
    api.games.append(copy_id)
    copy_rank, copy_mc = api.questions(copy_id)
    assert copy_rank["config"] == rank["config"] and copy_rank["answer_data"] == rank["answer_data"]
    r = api.update(copy_id, copy_mc["id"], {"type": "ranking", "config": {"items": list("abcd")}, "answer_data": {"correctOrder": [0, 1, 2, 3]}})
    assert r.status_code == 200, r.text
    assert canonical(r.json()) == list("abcd")


# ---------------------------------------------------------------------------
# Live game
# ---------------------------------------------------------------------------


async def test_live_scoring_stats_and_swaps(api: Api, base_url: str, admin_token: str):
    game_id = api.game(api.course_id)
    acc = api.add(game_id, ranking_body(REACTIVITY, list(range(6)), points=10)).json()
    comp = api.add(game_id, ranking_body(["W", "X", "Y", "Z"], grading="COMPLETENESS", points=1)).json()

    exact = to_stored(acc, REACTIVITY)
    one_swap = to_stored(acc, ["K", "Na", "Mg", "Ca", "Al", "Zn"])
    zn_first = to_stored(acc, ["Zn", "K", "Na", "Ca", "Mg", "Al"])
    untouched = [0, 1, 2, 3]

    async def bad_answers(players, qid):
        # Player 3 only sends malformed orders; each is rejected and nothing is recorded.
        bad = players[3]
        for order in ([0, 1, 2], [0, 0, 1, 2, 3, 4], [0, 1, 2, 3, 4, 6], [0, 1, 2, 3, 4, "5"]):
            await bad.emit("submit_answer", {"question_id": qid, "answer_data": {"order": order}, "answer_time_ms": 100})
            err = await bad.wait_for("error", _EVENT_TIMEOUT)
            assert "permutation" in err.get("message", ""), err

    room = create_room(base_url, admin_token, api.course_id, game_id)
    tokens = create_guest_tokens(base_url, room, 4)
    out = await play(
        base_url,
        admin_token,
        room,
        tokens,
        [
            [{"order": exact}, {"order": one_swap}, {"order": zn_first}, None],
            [{"order": untouched}, {"order": untouched}, {"order": untouched}, None],
        ],
        before_answers=bad_answers,
    )

    # Scores match the spec's worked examples (§4.10).
    acks = out["acks"][0]
    assert [(a["pointsAwarded"], a["isCorrect"]) for a in acks[:3]] == [(10, True), (8.67, False), (3.33, False)]
    # COMPLETENESS: the untouched list earns full points.
    assert [a["pointsAwarded"] for a in out["acks"][1][:3]] == [1, 1, 1]

    zn_idx = acc["config"]["items"].index("Zn")
    expected_stats = {
        "percentPerfect": 33.3,
        "averageScore": 7.33,
        "mostMisplaced": {"index": zn_idx, "avgSlotsOff": 1.7},  # Zn: 5 slots off for 1 of 3
    }
    host_q1 = out["host_results"][0]
    assert host_q1["answerReveal"] == {"type": "ranking", "correctOrder": acc["answer_data"]["correctOrder"]}
    assert host_q1["rankingStats"] == expected_stats
    assert host_q1["totalAnswered"] == 3

    assert [r["yourSwaps"] for r in out["player_results"][0]] == [0, 1, 5, None]
    assert all("yourSwaps" not in r for r in out["player_results"][1])  # COMPLETENESS

    host_q2 = out["host_results"][1]
    assert host_q2["answerReveal"] == {"type": "completeness"}
    assert host_q2["rankingStats"] == {"mostCommonSlot": [0, 1, 2, 3]}

    # Game-over summaries agree with the live results.
    summary = out["host_over"]["questionSummary"]
    assert summary[0]["rankingStats"] == expected_stats
    assert summary[1]["rankingStats"] == {"mostCommonSlot": [0, 1, 2, 3]}
    assert [p["questionSummary"][0]["swaps"] for p in out["player_over"]] == [0, 1, 5, None]


async def test_stats_with_no_perfect_answers(api: Api, base_url: str, admin_token: str):
    game_id = api.game(api.course_id)
    q = api.add(game_id, ranking_body(["A", "B", "C", "D"], [0, 1, 2, 3], points=10)).json()
    room = create_room(base_url, admin_token, api.course_id, game_id)
    tokens = create_guest_tokens(base_url, room, 2)
    out = await play(
        base_url,
        admin_token,
        room,
        tokens,
        [[{"order": to_stored(q, ["B", "A", "C", "D"])}, {"order": to_stored(q, ["A", "B", "D", "C"])}]],
    )
    stats = out["host_results"][0]["rankingStats"]
    assert stats["percentPerfect"] == 0
    assert stats["averageScore"] == 6.67
    assert out["host_over"]["questionSummary"][0]["rankingStats"] == stats
