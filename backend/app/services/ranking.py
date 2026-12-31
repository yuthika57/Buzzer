"""
Ranking question type (T7) — all ranking maths in one place.

Pure functions, no DB or Redis access.

Shapes:
  config      = {"items": [...]}            # stored already shuffled (public)
  answer_data = {"correctOrder": [...]}     # ACCURACY only; correctOrder[k] = index in
                                            # config.items of the item that belongs in slot k
  player      = {"order": [...]}            # indices into the stored config.items, top first
"""

from __future__ import annotations

import random

MIN_ITEMS = 4
MAX_ITEMS = 6
MAX_ITEM_LENGTH = 30

_rng = random.SystemRandom()


def is_valid_order(order: object, n: int) -> bool:
    """True if ``order`` is a permutation of ``0..n-1`` (ints, not bools)."""
    if not isinstance(order, list) or len(order) != n:
        return False
    if any(not isinstance(i, int) or isinstance(i, bool) for i in order):
        return False
    return set(order) == set(range(n))


def inversions(order: list[int], correct_order: list[int]) -> int:
    """Pairs in the wrong relative order = neighbour swaps needed to fix ``order``."""
    rank = {item: pos for pos, item in enumerate(correct_order)}
    s = [rank[i] for i in order]
    return sum(1 for a in range(len(s)) for b in range(a + 1, len(s)) if s[a] > s[b])


def swaps_for(
    player_answer: dict | None, config: dict, answer_data: dict
) -> int | None:
    """Swaps away from correct for one stored answer, or None if unanswered/invalid."""
    order = (player_answer or {}).get("order")
    correct = answer_data.get("correctOrder")
    n = len(config.get("items", []))
    if not is_valid_order(order, n) or not is_valid_order(correct, n):
        return None
    return inversions(order, correct)


def _total_pairs(n: int) -> int:
    return n * (n - 1) // 2


def score(
    points_value: float, order: list[int], correct_order: list[int]
) -> tuple[float, bool, int]:
    """Net-of-guessing pairwise score → (points, is_correct, swaps)."""
    pairs = _total_pairs(len(order))
    swaps = inversions(order, correct_order)
    fraction = max(0.0, (pairs - 2 * swaps) / pairs) if pairs else 1.0
    return round(points_value * fraction, 2), swaps == 0, swaps


def prepare_for_storage(
    grading_type: str,
    items: list[str],
    correct_order: list[int] | None,
    existing: tuple[str, dict, dict] | None = None,
) -> tuple[dict, dict, bool]:
    """
    Trim, shuffle and pair items with their answer key → (config, answer_data, reshuffled).

    Input is already validated. ``existing`` is the stored question's
    ``(grading_type, config, answer_data)``, passed only when the stored type is ranking.
    If its canonical sequence and grading type are unchanged, it is returned as-is so an
    unchanged save keeps the stored shuffle.
    """
    trimmed = [item.strip() for item in items]
    canonical = _canonical(grading_type, trimmed, correct_order)

    if existing is not None:
        ex_grading, ex_config, ex_answer = existing
        ex_canonical = _canonical(
            ex_grading,
            list(ex_config.get("items", [])),
            ex_answer.get("correctOrder"),
        )
        if ex_grading == grading_type and ex_canonical == canonical:
            return ex_config, ex_answer, False

    n = len(canonical)
    if grading_type != "ACCURACY":
        shuffled = canonical[:]
        _rng.shuffle(shuffled)
        return {"items": shuffled}, {}, True

    pairs = _total_pairs(n)
    untouched = list(range(n))
    while True:
        # perm[j] = canonical slot of the item stored at index j
        perm = list(range(n))
        _rng.shuffle(perm)
        new_correct = [0] * n
        for stored_idx, slot in enumerate(perm):
            new_correct[slot] = stored_idx
        # The untouched list must score 0 so submitting it earns nothing.
        if 2 * inversions(untouched, new_correct) >= pairs:
            break
    shuffled = [canonical[slot] for slot in perm]
    return {"items": shuffled}, {"correctOrder": new_correct}, True


def _canonical(
    grading_type: str, items: list[str], correct_order: list[int] | None
) -> list[str] | None:
    if grading_type == "ACCURACY":
        if not is_valid_order(correct_order, len(items)):
            return None
        return [items[k] for k in correct_order]
    return list(items)


def record_keys(order: list[int]) -> list[str]:
    """Answer-distribution keys: ``"<item>:<slot>"`` for every slot."""
    return [f"{item}:{slot}" for slot, item in enumerate(order)]


def reveal(answer_data: dict) -> dict:
    return {
        "type": "ranking",
        "correctOrder": list(answer_data.get("correctOrder", [])),
    }


def stats(
    grading_type: str,
    config: dict,
    answer_data: dict,
    dist: dict[str, int],
    scores: list[tuple[float, bool]],
) -> dict | None:
    """
    Host reveal stats over the players who answered.

    ``dist`` holds the ``"<item>:<slot>"`` counts; ``scores`` is
    ``(points_awarded, is_correct)`` per answer — the scoring result of record.
    """
    answered = len(scores)
    if answered == 0:
        return None
    n = len(config.get("items", []))

    counts: dict[int, dict[int, int]] = {i: {} for i in range(n)}
    for key, count in dist.items():
        item_s, _, slot_s = key.partition(":")
        try:
            item, slot = int(item_s), int(slot_s)
        except ValueError:
            continue
        if item in counts:
            counts[item][slot] = counts[item].get(slot, 0) + count

    if grading_type != "ACCURACY":
        most_common = []
        for i in range(n):
            slots = counts[i]
            most_common.append(
                min(slots, key=lambda s: (-slots[s], s)) if slots else None
            )
        return {"mostCommonSlot": most_common}

    correct_order = list(answer_data.get("correctOrder", []))
    correct_slot = {item: slot for slot, item in enumerate(correct_order)}
    most_misplaced = None
    worst = 0.0
    for item in correct_order:  # ties → earliest in correct order
        off = sum(
            c * abs(slot - correct_slot[item]) for slot, c in counts[item].items()
        )
        avg = off / answered
        if avg > worst:
            worst = avg
            most_misplaced = {"index": item, "avgSlotsOff": round(avg, 1)}

    perfect = sum(1 for _, ok in scores if ok)
    return {
        "percentPerfect": round(perfect / answered * 100, 1),
        "averageScore": round(sum(p for p, _ in scores) / answered, 2),
        "mostMisplaced": most_misplaced,
    }
