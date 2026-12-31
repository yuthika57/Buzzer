/**
 * Ranking question authoring rules shared by the host and admin editors
 * Mirrors `validate_question_structure` in
 * backend/app/schemas/admin.py so authors see the same rules before the server does.
 */

export const RANKING_MIN_ITEMS = 4;
export const RANKING_MAX_ITEMS = 6;
export const RANKING_MAX_ITEM_LENGTH = 30;
/** Ranking takes longer to answer than the 30 s default. */
export const RANKING_TIME_LIMIT = 45;

export type RankingGrading = 'ACCURACY' | 'COMPLETENESS';

/**
 * Items are authored in correct order; the backend stores them shuffled and, on an
 * unchanged save, keeps the existing shuffle.
 */
export function buildRankingPayload(items: string[], grading: RankingGrading) {
  const trimmed = items.map((t) => t.trim());
  return {
    config: { items: trimmed },
    answer_data: grading === 'ACCURACY' ? { correctOrder: trimmed.map((_, i) => i) } : {},
  };
}

/** Stored (shuffled) items back in correct order, slot 1 first. */
export function rankingItemsInOrder(
  config: Record<string, unknown>,
  answerData: Record<string, unknown>,
): string[] {
  const items = (config['items'] as string[]) ?? [];
  const correct = answerData['correctOrder'] as number[] | undefined;
  return correct ? correct.map((i) => items[i]) : [...items];
}

/** First rule the items break, or null. Same checks as the backend. */
export function rankingItemsError(items: string[]): string | null {
  if (items.length < RANKING_MIN_ITEMS || items.length > RANKING_MAX_ITEMS) {
    return `A ranking question needs ${RANKING_MIN_ITEMS}–${RANKING_MAX_ITEMS} items.`;
  }
  const trimmed = items.map((t) => t.trim());
  if (trimmed.some((t) => t.length < 1 || t.length > RANKING_MAX_ITEM_LENGTH)) {
    return `Every item needs 1–${RANKING_MAX_ITEM_LENGTH} characters.`;
  }
  const folded = trimmed.map((t) => t.toLocaleLowerCase());
  if (new Set(folded).size !== folded.length) return 'Items must be unique (ignoring case).';
  return null;
}
