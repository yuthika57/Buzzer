"""Pure validation, pause-budget and reveal-policy checks (no network)."""

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.models.map_submission import MapQuestionPhase
from app.schemas.admin import QuestionCreate
from app.services import map_selection as maps, map_submission as ledger
from app.services.game_service import calculate_score


def question(**changes):
    return {
        "type": "map_selection",
        "grading_type": "ACCURACY",
        "prompt": "Select Japan",
        "config": {"mapVersion": "world-v1"},
        "answer_data": {"correctCountryId": "JPN"},
        "time_limit_seconds": 45,
        "points_value": 10,
        **changes,
    }


@pytest.mark.parametrize(
    "answer",
    [
        None,
        [],
        {},
        {"countryId": "jpn"},
        {"countryId": "Japan"},
        {"countryId": " JPN"},
        {"countryId": True},
        {"countryId": 23},
        {"countryId": "JPN", "extra": 1},
    ],
)
def test_invalid_answers_never_earn_completeness(answer):
    assert not maps.valid_answer(answer)
    result = calculate_score(
        SimpleNamespace(**question(grading_type="COMPLETENESS", answer_data={})), answer
    )
    assert result.points_awarded == 0 and not result.is_correct


@pytest.mark.parametrize(
    "changes",
    [
        {"config": {}},
        {"config": {"mapVersion": "future"}},
        {"config": {"mapVersion": "world-v1", "correctCountryId": "JPN"}},
        {"answer_data": {"correctCountryId": "TWN"}},
        {"answer_data": {"correctCountryId": False}},
        {"grading_type": "COMPLETENESS"},
    ],
)
def test_authoring_rejects_invalid_contract(changes):
    with pytest.raises(ValidationError):
        QuestionCreate(**question(**changes))


def test_zero_points_does_not_change_correctness():
    q = SimpleNamespace(**question(points_value=0))
    assert calculate_score(q, {"countryId": "JPN"}).is_correct
    assert not calculate_score(q, {"countryId": "ITA"}).is_correct


def test_pause_repeated_resume_preserves_acceptance_budget_and_first_open():
    start = datetime(2026, 10, 2, 12)
    phase = MapQuestionPhase(
        session_id="s", question_id=1, phase="NOT_STARTED", phase_revision=0
    )
    q = SimpleNamespace(**question(), id=1)
    assert ledger.transition(phase, q, "start", start) == (True, "OK")
    ledger.transition(phase, q, "pause", start + timedelta(milliseconds=44000))
    assert phase.paused_remaining_ms == 1500
    assert ledger.snapshot(phase, q, start)["timing"]["displayDeadlineMs"] is None
    ledger.transition(phase, q, "resume", start + timedelta(hours=1))
    assert phase.accept_until == start + timedelta(hours=1, milliseconds=1500)
    assert phase.opened_at == start
    ledger.transition(phase, q, "pause", start + timedelta(hours=1, milliseconds=1200))
    assert phase.paused_remaining_ms == 300  # no fresh 500ms grace on resume
    ledger.transition(phase, q, "resume", start + timedelta(hours=2))
    assert ledger.transition(
        phase, q, "pause", start + timedelta(hours=2, milliseconds=300)
    ) == (False, "QUESTION_CLOSED")
    assert phase.close_reason == "EXPIRED"
    revision = phase.phase_revision
    assert ledger.transition(phase, q, "resume", start + timedelta(hours=3)) == (
        False,
        "QUESTION_CLOSED",
    )
    assert phase.phase_revision == revision


def test_reveal_revision_and_unasked_policy():
    at = datetime(2026, 10, 2, 12)
    q = SimpleNamespace(**question(), id=1)
    phase = MapQuestionPhase(
        session_id="s", question_id=1, phase="NOT_STARTED", phase_revision=0
    )
    ledger.transition(phase, q, "skip", at)
    assert maps.visibility(phase) == "not_presented"
    assert not ledger.reveal(phase, at)
    phase = MapQuestionPhase(
        session_id="s", question_id=1, phase="NOT_STARTED", phase_revision=0
    )
    ledger.transition(phase, q, "start", at)
    ledger.close(phase, at + timedelta(seconds=46), "EXPIRED")
    assert maps.visibility(phase) == "unrevealed" and phase.phase_revision == 2
    assert ledger.reveal(phase, at + timedelta(seconds=47))
    assert phase.phase_revision == 3 and phase.close_reason == "EXPIRED"
    assert not ledger.reveal(phase, at + timedelta(seconds=48))
    assert phase.results_revealed_at == at + timedelta(seconds=47)
    assert maps.visibility(phase) == "revealed"
