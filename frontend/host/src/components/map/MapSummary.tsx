import catalog from '../../data/maps/world-v1/catalog.json';
import type { AnswerReveal } from '../../types/game';
const name = (id: string) =>
  catalog.countries.find((c) => c.countryId === id)?.name ?? 'Unknown country';
export default function MapSummary({
  visibility,
  reveal,
  distribution = {},
  answered = 0,
  total = 0,
}: {
  visibility?: 'revealed' | 'unrevealed' | 'not_presented';
  reveal?: AnswerReveal;
  distribution?: Record<string, number>;
  answered?: number;
  total?: number;
}) {
  if (visibility !== 'revealed')
    return (
      <p className="text-xl text-ink">
        {visibility === 'not_presented'
          ? 'Not presented'
          : 'Results not revealed'}
      </p>
    );
  const correct =
    reveal?.type === 'map_selection' ? reveal.correctCountryId : null;
  const ids = [
    ...new Set([...Object.keys(distribution), ...(correct ? [correct] : [])]),
  ].sort(
    (a, b) =>
      (distribution[b] ?? 0) - (distribution[a] ?? 0) || a.localeCompare(b)
  );
  return (
    <div className="w-full max-w-2xl space-y-3 text-xl text-ink">
      {correct && (
        <p className="font-extrabold">Correct country: {name(correct)}</p>
      )}
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-divider">
            <th className="p-2">Country</th>
            <th className="p-2">Answers</th>
          </tr>
        </thead>
        <tbody>
          {ids.map((id) => (
            <tr key={id} className={id === correct ? 'bg-success-soft text-ink' : ''}>
              <td className="p-2">
                {name(id)}
                {id === correct ? ' · Correct' : ''}
              </td>
              <td className="p-2">{distribution[id] ?? 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        {answered} / {total} answered
        {correct && answered > 0
          ? ` · ${Math.round(((distribution[correct] ?? 0) / answered) * 100)}% correct`
          : ''}
      </p>
    </div>
  );
}
