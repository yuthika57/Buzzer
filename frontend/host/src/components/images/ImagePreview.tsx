import { useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";

// Author previews are deliberately local; live-game resource pins belong to step 6.
// A library opens one preview at a time; attachment previews share this fetch bound.
let active = 0;
const waiting: (() => void)[] = [];
async function boundedBlob(path: string, signal: AbortSignal) {
  await new Promise<void>((resolve) => {
    const start = () => {
      active++;
      resolve();
    };
    if (active < 3) start();
    else waiting.push(start);
  });
  try {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return await api.getBlob(path, signal);
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export function imageError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return "Your sign-in expired. Sign in again to access images.";
    if (error.status === 403) return `Image access denied. ${error.message}`;
    if (error.status === 404)
      return "This image is no longer available. Reload the library and choose another image.";
    if (error.status === 503)
      return `Images are temporarily unavailable. Try again shortly. ${error.message}`;
  }
  return error instanceof Error && error.name !== "AbortError"
    ? error.message
    : "Image loading timed out. Retry when connected.";
}

export default function ImagePreview({
  gameId,
  imageId,
  alt,
  width,
  height,
}: {
  gameId: number;
  imageId: string;
  alt: string;
  width?: number;
  height?: number;
}) {
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [token, setToken] = useState(() => localStorage.getItem("token"));
  useEffect(() => {
    const syncToken = () => setToken(localStorage.getItem("token"));
    window.addEventListener("storage", syncToken);
    window.addEventListener("focus", syncToken);
    return () => {
      window.removeEventListener("storage", syncToken);
      window.removeEventListener("focus", syncToken);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    let ownedUrl = "";
    setUrl("");
    setError("");
    setLoaded(false);
    const timeout = window.setTimeout(() => {
      controller.abort();
      setError("Image loading timed out. Retry when connected.");
    }, 20000);
    void boundedBlob(
      `/host/games/${gameId}/images/${encodeURIComponent(imageId)}/content`,
      controller.signal,
    )
      .then((blob) => {
        if (disposed || controller.signal.aborted) return;
        ownedUrl = URL.createObjectURL(blob);
        setUrl(ownedUrl);
      })
      .catch((err) => {
        if (!disposed) setError(imageError(err));
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timeout);
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [gameId, imageId, token, attempt]);
  return (
    <div
      className="media-preview"
      style={{ aspectRatio: `${width || 4} / ${height || 3}` }}
    >
      {url && !error && (
        <img
          src={url}
          alt={alt || "Selected image; add an alternative description below"}
          onLoad={() => setLoaded(true)}
          onError={() =>
            setError(
              "The image could not be displayed. Retry or choose another image.",
            )
          }
        />
      )}
      {!loaded && !error && <p role="status">Loading image…</p>}
      {error && (
        <div role="alert">
          <p>{alt}</p>
          <p>{error}</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Retry image
          </button>
        </div>
      )}
    </div>
  );
}
