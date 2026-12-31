import { MediaPrompt, MediaLegend } from "../../../../shared/QuestionMedia";
import MediaPreparation, {
  MediaLoadStatus,
} from "../../../../shared/MediaPreparation";
import { useEffect, useState } from "react";
import { useGame } from "../../pages/game/GameLayout";
import { displaySeconds } from "../../../../shared/mapTiming";
import { Button } from "../ui/button";

export default function MapHostQuestion() {
  const {
    currentQuestion: q,
    map,
    answeredCount,
    playerCount,
    emitAdvance,
    emitLockQuestion,
  } = useGame();
  const [now, setNow] = useState(performance.now());
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), 100);
    return () => clearInterval(id);
  }, []);
  const preparing = map.clock?.snapshot.phase === "NOT_STARTED";
  return (
    <main className="max-w-4xl mx-auto py-12 px-6 space-y-7 text-center text-ink">
      <p className="text-xl text-ink">
        Question {q?.questionNumber} of {q?.totalQuestions} · Map Selection ·{" "}
        {q?.gradingType === "COMPLETENESS" ? "Participation" : "Accuracy"}
      </p>
      {q && (
        <>
          <MediaPrompt question={q} />
          <MediaLegend question={q} />
        </>
      )}
      {!preparing && <MediaLoadStatus />}
      {!preparing && (
        <p className="text-2xl font-extrabold tabular-nums" role="timer">
          {map.clock?.snapshot.phase === "CLOSED"
            ? "Answering closed"
            : map.clock?.synchronized
              ? `${displaySeconds(map.clock, now)}s${map.clock.snapshot.phase === "LOCKED" ? " · Paused" : ""}`
              : "Synchronizing…"}
        </p>
      )}
      {!preparing && !map.clock?.synchronized && (
        <Button variant="outline" onClick={map.sync}>
          Synchronize timer
        </Button>
      )}
      {preparing ? (
        <MediaPreparation />
      ) : (
        <>
          <p className="text-2xl">
            {answeredCount} / {playerCount} answered
          </p>
          <div className="flex flex-wrap gap-3 justify-center">
            <Button
              variant="outline"
              disabled={!map.clock || map.clock.snapshot.phase === "CLOSED"}
              onClick={emitLockQuestion}
            >
              {map.clock?.snapshot.phase === "LOCKED"
                ? "Resume question"
                : "Pause question"}
            </Button>
            <Button onClick={emitAdvance}>Show Results</Button>
          </div>
        </>
      )}
      {!preparing && (
        <Button
          variant="outline"
          onClick={() => map.command("host_advance", "end")}
        >
          End game
        </Button>
      )}
      <p role="status" className="text-xl text-warning">
        {map.message}
      </p>
    </main>
  );
}
