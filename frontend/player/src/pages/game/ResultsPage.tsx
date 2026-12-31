import { MediaPrompt, MediaLegend } from '../../../../shared/QuestionMedia';
import MapResult from '../../components/map/MapResult';
import { useGame } from './GameLayout';

function describeAnswer(
  lastAnswerData: Record<string, unknown> | null,
  type: string,
  options: string[] | undefined,
): string | null {
  if (!lastAnswerData) return null;
  if (type === 'multiple_choice') {
    const idx = lastAnswerData.selectedIndex;
    if (typeof idx === 'number' && options && options[idx] !== undefined) {
      return `${String.fromCharCode(65 + idx)} — ${options[idx]}`;
    }
  }
  if (type === 'true_false') {
    return lastAnswerData.selectedValue ? 'True' : 'False';
  }
  if (type === 'fill_in_the_blank') {
    return typeof lastAnswerData.text === 'string' ? lastAnswerData.text : null;
  }
  return null;
}

function OrderColumn({
  title,
  items,
  order,
  compareTo,
}: {
  title: string;
  items: string[];
  order: number[];
  compareTo?: number[];
}) {
  return (
    <div className="flex-1 min-w-0">
      <p className="text-ink-muted text-xs uppercase tracking-wide mb-2">{title}</p>
      <ol className="flex flex-col gap-1 text-left">
        {order.map((itemIdx, slot) => {
          const wrong = compareTo !== undefined && compareTo[slot] !== itemIdx;
          return (
            <li
              key={slot}
              className={`rounded-lg px-2 py-1 text-sm font-semibold break-words
                ${wrong ? 'bg-danger-soft text-danger' : 'bg-surface text-ink'}`}
            >
              {slot + 1}. {items[itemIdx]}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function RankingResult() {
  const { questionResults, currentQuestion, lastAnswerData } = useGame();
  if (!questionResults || !currentQuestion) return null;
  const { answerReveal, yourPoints, yourSwaps } = questionResults;
  const items = currentQuestion.config.items ?? [];
  const yourOrder = Array.isArray(lastAnswerData?.order)
    ? (lastAnswerData.order as number[])
    : null;
  const correctOrder = answerReveal.type === 'ranking' ? answerReveal.correctOrder : null;

  let headline;
  if (answerReveal.type === 'completeness') {
    headline = <p className="text-ink text-4xl font-black">{yourOrder ? 'Answer recorded!' : 'No answer'}</p>;
  } else if (yourSwaps === null || yourSwaps === undefined) {
    headline = <p className="text-danger text-4xl font-black">No answer</p>;
  } else if (yourSwaps === 0) {
    headline = <p className="text-success text-4xl font-black">Perfect!</p>;
  } else {
    const lost = Math.round((currentQuestion.pointsValue - yourPoints) * 100) / 100;
    headline = (
      <div>
        <p className="text-warning text-3xl font-black">
          {yourSwaps} swap{yourSwaps === 1 ? '' : 's'} away from correct
        </p>
        <p className="text-ink-muted text-base mt-1">−{lost.toLocaleString()} pts</p>
      </div>
    );
  }

  return (
    <>
      {headline}
      {(yourOrder || correctOrder) && (
        <div className="flex gap-3 w-full max-w-md">
          {yourOrder && (
            <OrderColumn title="Your order" items={items} order={yourOrder} compareTo={correctOrder ?? undefined} />
          )}
          {correctOrder && <OrderColumn title="Correct order" items={items} order={correctOrder} />}
        </div>
      )}
    </>
  );
}

export default function ResultsPage() {
  const { questionResults, currentQuestion, lastAnswerData } = useGame();

  if (!questionResults) {
    return (
      <div className="min-h-page flex items-center justify-center">
        <p className="text-ink-muted">Loading results…</p>
      </div>
    );
  }

  const { answerReveal, yourPoints, yourScore, yourRank, playerCount } = questionResults;
  if (questionResults.resultVisibility === 'not_presented' || questionResults.resultVisibility === 'unrevealed') {
    return (
      <main className="p-6 text-center">
        <p>{currentQuestion?.prompt}</p>
        <p>{questionResults.resultVisibility === 'not_presented' ? 'Not presented' : 'Results not revealed'}</p>
      </main>
    );
  }
  if(currentQuestion?.type === 'map_selection') return <main className="px-3 py-6 max-w-4xl mx-auto text-center space-y-5">
    <MediaPrompt question={currentQuestion} /><MediaLegend question={currentQuestion} />
    <MapResult visibility={questionResults.resultVisibility} countryId={questionResults.yourCountryId}
      correctCountryId={answerReveal.type === 'map_selection' ? answerReveal.correctCountryId : null}
      isCorrect={questionResults.yourIsCorrect} points={yourPoints} />
    <p>Total: {yourScore.toLocaleString()} pts · Rank #{yourRank} of {playerCount}</p>
    <p>Waiting for next question…</p>
  </main>;

  const answeredLabel = describeAnswer(
    lastAnswerData,
    currentQuestion?.type ?? '',
    currentQuestion?.config.options,
  );
  const isCompleteness = answerReveal.type === 'completeness';
  const isFitb = answerReveal.type === 'fill_in_the_blank';
  const isCorrect = !isCompleteness && yourPoints > 0;

  const fitbAccepted: string[] =
    isFitb && 'acceptedAnswers' in answerReveal ? answerReveal.acceptedAnswers : [];
  // Ranking gets its own view: partial credit must not read as "Correct!".
  const isRanking = currentQuestion?.type === 'ranking';

  return (
    <div className="min-h-page flex flex-col items-center justify-center p-6 gap-5 text-center">
      {currentQuestion && <><MediaPrompt question={currentQuestion} /><MediaLegend question={currentQuestion} /></>}

      {/* Correct / Wrong / Recorded */}
      {isRanking ? (
        <RankingResult />
      ) : isCompleteness ? (
        <p className="text-ink text-4xl font-black">Answer recorded!</p>
      ) : isCorrect ? (
        <p className="text-success text-4xl font-black">Correct!</p>
      ) : (
        <p className="text-danger text-4xl font-black">Incorrect</p>
      )}

      {/* What the player answered */}
      {answeredLabel && (
        <p className="text-ink-muted text-base">
          You answered: <span className="text-ink font-semibold">{answeredLabel}</span>
        </p>
      )}

      {/* Correct answer for FITB ACCURACY */}
      {isFitb && fitbAccepted.length > 0 && (
        <p className="text-ink-muted text-base">
          Correct: <span className="text-success font-semibold">{fitbAccepted.join(' / ')}</span>
        </p>
      )}

      {/* Points for this question */}
      <p className="text-ink text-3xl font-bold">
        +{yourPoints.toLocaleString()} pts
      </p>

      {/* Running total and rank */}
      <div className="mt-2 space-y-1">
        <p className="text-ink-muted text-lg">
          Total: <span className="font-bold text-ink">{yourScore.toLocaleString()}</span> pts
        </p>
        <p className="text-ink-muted text-base">
          Rank <span className="font-bold text-ink">#{yourRank}</span> of {playerCount}
        </p>
      </div>

      <p className="text-ink-muted text-sm mt-4">Waiting for next question…</p>
    </div>
  );
}
