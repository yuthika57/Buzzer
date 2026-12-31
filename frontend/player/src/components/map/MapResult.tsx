import MapCanvas from './MapCanvas';
import { countryName } from './mapData';

export default function MapResult({
  visibility,
  countryId,
  correctCountryId,
  isCorrect,
  points,
  compact = false,
}: {
  visibility?: 'revealed' | 'unrevealed' | 'not_presented';
  countryId?: string | null;
  correctCountryId?: string | null;
  isCorrect?: boolean | null;
  points?: number;
  compact?: boolean;
}) {
  if (visibility !== 'revealed')
    return (
      <p>
        {visibility === 'not_presented'
          ? 'Not presented'
          : 'Results not revealed'}
      </p>
    );
  return (
    <section className="w-full space-y-3 text-center">
      <h2 className={compact ? 'text-lg font-extrabold' : 'text-3xl font-extrabold'}>
        {!countryId
          ? 'No answer'
          : !correctCountryId
            ? 'Answer recorded'
            : isCorrect
              ? 'Correct'
              : 'Incorrect'}
      </h2>
      <p>Your country: {countryId ? countryName(countryId) : 'No answer'}</p>
      {correctCountryId && (
        <p>Correct country: {countryName(correctCountryId)}</p>
      )}
      {points !== undefined && <p>+{points.toLocaleString()} pts</p>}
      {!compact && (
        <>
          <p className="text-sm text-ink-muted">
            {correctCountryId ? countryId === correctCountryId ? 'Your selection matches the correct country, shown in green.' : 'Your selection is gold; the correct country is green.' : 'Your selection is highlighted in gold.'} Names above remain available if the map cannot load.
          </p>
          <MapCanvas
            selected={countryId ?? null}
            correct={correctCountryId}
            readOnly
          />
        </>
      )}
    </section>
  );
}
