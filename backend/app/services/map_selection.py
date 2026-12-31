"""Pure map catalog, validation, scoring and authorized reveal helpers."""

import json
from pathlib import Path


_PATH = Path(__file__).resolve().parents[1] / "data/maps/world-v1/catalog.json"
CATALOG = json.loads(_PATH.read_text())
COUNTRIES = {c["countryId"]: c for c in CATALOG["countries"]}
assert len(COUNTRIES) == 195, "Invalid bundled map catalog"
VERSION = "world-v1"
GRACE_MS = 500


def valid_country(value):
    return isinstance(value, str) and value in COUNTRIES


def validate_question(grading, config, answer):
    if config != {"mapVersion": VERSION}:
        raise ValueError("map_selection config must contain only mapVersion: world-v1")
    if grading == "COMPLETENESS":
        if answer != {}:
            raise ValueError("COMPLETENESS map_selection answer_data must be empty")
    elif set(answer) != {"correctCountryId"} or not valid_country(
        answer.get("correctCountryId")
    ):
        raise ValueError("Select a supported correctCountryId for map_selection")


def valid_answer(answer):
    return (
        isinstance(answer, dict)
        and set(answer) == {"countryId"}
        and valid_country(answer["countryId"])
    )


def score(question, answer):
    from ..schemas.game import ScoreResult

    correct = valid_answer(answer) and (
        question.grading_type == "COMPLETENESS"
        or answer["countryId"] == question.answer_data["correctCountryId"]
    )
    return ScoreResult(
        points_awarded=question.points_value if correct else 0, is_correct=correct
    )


def reveal(grading, answer):
    return (
        {"type": "completeness"}
        if grading == "COMPLETENESS"
        else {"type": "map_selection", "correctCountryId": answer["correctCountryId"]}
    )


def visibility(phase):
    if phase is None:
        return "unrevealed"
    if phase.opened_at is None:
        return "not_presented"
    return "revealed" if phase.results_revealed_at else "unrevealed"
