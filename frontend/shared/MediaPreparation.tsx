import { useLiveMedia } from "./QuestionMedia";

export function MediaLoadStatus() {
  const { scope, session } = useLiveMedia();
  if (!session?.attempt) return null;
  const failed = scope?.status === "failed" || session.status === "failed";
  return (
    <div className="media-ui media-load-status">
      {(session.status !== "ready" || session.preparing) && (
        <p role="status" className={failed ? "media-error" : undefined}>
          {failed
            ? "Some question content could not be displayed."
            : session.status === "ready"
              ? "Waiting for connected displays…"
              : "Loading question content…"}
        </p>
      )}
      {(failed || session.message) && (
        <button
          type="button"
          className="media-primary"
          onClick={() => session.retry(() => scope?.retry())}
        >
          Retry content
        </button>
      )}
      {session.message && <p role="status">{session.message}</p>}
    </div>
  );
}

export default function MediaPreparation() {
  const { session } = useLiveMedia();
  if (!session) return null;
  const counts = session.counts;
  return (
    <div className="media-ui media-preparation">
      <p role="status">
        {counts
          ? `${counts.ready} ready · ${counts.loading} loading · ${counts.failed} failed`
          : "Synchronizing readiness…"}
        {" · Starts automatically when everyone is ready."}
      </p>
      <MediaLoadStatus />
      <details>
        <summary>Loading recovery</summary>
        <p>
          Host display: {session.status}. Loading is untimed; late joins share
          the remaining time.
        </p>
        <div className="media-toolbar">
          <button
            type="button"
            disabled={!session.connected}
            onClick={() => session.command("start")}
          >
            Retry start
          </button>
          <button
            type="button"
            disabled={!session.connected}
            onClick={() => session.command("start", true)}
          >
            Start anyway (
            {counts
              ? `${counts.connected - counts.ready} players not ready; host ${session.status}`
              : "readiness unknown"}
            )
          </button>
          <button
            type="button"
            disabled={!session.connected}
            onClick={() => session.command("retry")}
          >
            Retry preparation
          </button>
          <button
            type="button"
            disabled={!session.connected}
            onClick={() => session.command("skip")}
          >
            Skip question
          </button>
          <button
            type="button"
            disabled={!session.connected}
            onClick={session.sync}
          >
            Synchronize readiness
          </button>
          <button
            type="button"
            className="media-destructive"
            disabled={!session.connected}
            onClick={() => session.command("end")}
          >
            End game
          </button>
        </div>
      </details>
    </div>
  );
}
