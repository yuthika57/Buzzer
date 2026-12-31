import type { AnswerReveal, RankingStats } from '../../types/game';

interface Props {
  items: string[];
  reveal: AnswerReveal;
  stats: RankingStats | undefined;
  pointsValue: number;
  /** compact = game-over card; otherwise the big-screen results view */
  compact?: boolean;
}

/**
 * Ranking reveal: the correct order, % perfect, class average and the most misplaced item.
 * COMPLETENESS questions have no correct order, so each item shows its most common slot.
 */
export default function RankingSummary({ items, reveal, stats, pointsValue, compact = false }: Props) {
  const text = compact ? 'text-sm' : 'text-2xl';
  const statText = compact ? 'text-sm' : 'text-xl';

  if (reveal.type !== 'ranking') {
    const slots = stats && 'mostCommonSlot' in stats ? stats.mostCommonSlot : null;
    return (
      <ul className={`w-full max-w-2xl space-y-2 ${text}`}>
        {items.map((item, i) => (
          <li key={i} className="flex justify-between gap-4 bg-surface rounded-xl px-4 py-2 text-ink">
            <span className="font-semibold">{item}</span>
            <span className="text-ink-muted">
              {slots && slots[i] !== null && slots[i] !== undefined ? `most often #${slots[i]! + 1}` : '—'}
            </span>
          </li>
        ))}
      </ul>
    );
  }

  const accuracy = stats && 'percentPerfect' in stats ? stats : null;
  const misplaced = accuracy?.mostMisplaced ?? null;

  return (
    <div className="w-full max-w-2xl flex flex-col gap-4">
      <ol className={`space-y-2 ${text}`}>
        {reveal.correctOrder.map((itemIdx, slot) => (
          <li
            key={slot}
            className={`flex items-center gap-4 rounded-xl px-4 py-2 font-semibold
              ${misplaced?.index === itemIdx ? 'bg-warning-soft text-warning' : 'bg-surface text-ink'}`}
          >
            <span className="text-ink-muted w-8 text-right">{slot + 1}</span>
            <span>{items[itemIdx]}</span>
          </li>
        ))}
      </ol>

      {accuracy ? (
        <div className={`flex flex-wrap justify-center gap-x-8 gap-y-1 text-ink ${statText}`}>
          <span>
            <span className="font-bold text-success">{accuracy.percentPerfect}%</span> perfect
          </span>
          <span>
            Class average: <span className="font-bold text-ink">{accuracy.averageScore}</span> / {pointsValue}
          </span>
        </div>
      ) : (
        <p className={`text-center text-ink ${statText}`}>No answers</p>
      )}
      {misplaced && (
        <p className={`text-center text-ink ${statText}`}>
          Most misplaced: <span className="font-bold text-warning">{items[misplaced.index]}</span>{' '}
          <span className="text-ink-muted">(avg {misplaced.avgSlotsOff} slots off)</span>
        </p>
      )}
    </div>
  );
}
