import { MediaPrompt, useLiveMedia } from "../../../../shared/QuestionMedia";
import { MediaLoadStatus } from "../../../../shared/MediaPreparation";
import { useEffect, useState } from "react";
import { useGame } from "../../pages/game/GameLayout";
import MapCanvas from "./MapCanvas";
import { displaySeconds, remaining } from "../../../../shared/mapTiming";

export default function MapQuestion() {
  const { currentQuestion: q, map } = useGame();
  const { session: media, scope } = useLiveMedia();
  const [draft, setDraft] = useState<string | null>(
    map.envelope?.answer_data.countryId ?? null,
  );
  const [ready, setReady] = useState(false);
  const [now, setNow] = useState(performance.now());
  useEffect(() => scope?.retain(), [scope]);
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), 100);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (map.state === "rejected")
      setDraft(map.envelope?.answer_data.countryId ?? null);
  }, [map.state, map.envelope]);
  if (!q) return null;
  const clock = map.clock,
    phase = clock?.snapshot.phase;
  const frozen = !["draft", "rejected"].includes(map.state);
  const selected =
    map.acceptedCountryId ??
    (frozen ? (map.envelope?.answer_data.countryId ?? draft) : draft);
  const editable =
    !!clock?.synchronized &&
    phase === "OPEN" &&
    remaining(clock, now) > 0 &&
    !frozen &&
    map.connected &&
    (!q.preparationId || media?.status === "ready");
  return (
    <main className="px-3 py-5 max-w-4xl mx-auto space-y-3 text-ink">
      <p className="text-center text-ink-muted">
        Question {q.questionNumber} of {q.totalQuestions}
      </p>
      {phase !== "NOT_STARTED" && (
        <p className="text-center font-semibold tabular-nums" role="timer">
          {phase === "CLOSED"
            ? "Answering closed"
            : clock?.synchronized
              ? `${displaySeconds(clock, now)}s${phase === "LOCKED" ? " · Paused" : ""}`
              : "Synchronizing timer…"}
        </p>
      )}
      <MediaPrompt question={q} showText={false} showImage={false} />
      <MediaLoadStatus />
      <MapCanvas
        selected={selected}
        onSelect={setDraft}
        disabled={!editable}
        renderKey={media?.attempt?.key}
        clue={q.media?.canvas}
        clueResource={
          q.media?.canvas
            ? scope?.entries.get(q.media.canvas.imageId)
            : undefined
        }
        onClueReady={() => {
          if (media?.attempt) media.render("canvas", media.attempt.key);
        }}
        onClueFailure={() => {
          if (q.media?.canvas) scope?.renderFailed(q.media.canvas.imageId);
          if (media?.attempt) media.render("canvas", media.attempt.key, false);
        }}
        onReady={() => {
          setReady(true);
          if (media?.attempt) media.render("geometry", media.attempt.key);
        }}
        onFailure={() => {
          if (media?.attempt)
            media.render("geometry", media.attempt.key, false);
        }}
        onRetry={() => media?.retry(() => scope?.retry())}
      />
      <p role="status" className="text-center">
        {map.message || (phase === "LOCKED" ? "Answers paused." : "")}
      </p>
      {["draft", "rejected"].includes(map.state) && (
        <button
          className="map-action w-full font-extrabold"
          disabled={!draft || !editable || !ready}
          onClick={() => draft && map.submit(draft)}
        >
          Submit country
        </button>
      )}
      {map.state === "uncertain" && (
        <div className="map-tools">
          <button
            className="map-action"
            disabled={!map.connected}
            onClick={map.check}
          >
            Check status
          </button>
          <button
            className="map-action"
            disabled={!map.connected || !map.envelope}
            onClick={map.retry}
          >
            Retry same answer
          </button>
        </div>
      )}
      {!clock?.synchronized && map.state !== "uncertain" && (
        <button
          className="map-action"
          disabled={!map.connected}
          onClick={map.check}
        >
          Synchronize
        </button>
      )}
    </main>
  );
}
