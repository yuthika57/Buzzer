import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ImageAttachment, MediaQuestion, QuestionMedia } from "./media";
import { mediaSlots } from "./media";
import type { MediaResources } from "./mediaResources";
import type { MediaSession } from "./useMediaSession";
import { useQuestionMedia } from "./useQuestionMedia";

interface Context {
  scope: MediaResources | null;
  session?: MediaSession;
  review: string | null;
  openReview: (key: string | null) => void;
}
const MediaContext = createContext<Context>({
  scope: null,
  review: null,
  openReview: () => {},
});
export function MediaProvider({
  scope,
  session,
  children,
}: {
  scope: MediaResources | null;
  session: MediaSession;
  children: ReactNode;
}) {
  const [review, openReview] = useState<string | null>(null);
  return (
    <MediaContext.Provider value={{ scope, session, review, openReview }}>
      {children}
    </MediaContext.Provider>
  );
}
export function useLiveMedia() {
  return useContext(MediaContext);
}

export function MediaImage({
  image,
  slot,
}: {
  image: ImageAttachment;
  slot: string;
}) {
  const { scope, session } = useLiveMedia();
  const ref = useRef<HTMLImageElement>(null);
  const entry = scope?.entries.get(image.imageId);
  const attempt = session?.attempt?.key;
  useEffect(() => scope?.retain(), [scope]);
  useEffect(() => {
    if (!attempt || entry?.status !== "ready") return;
    const frame = requestAnimationFrame(() => {
      if (ref.current?.complete && ref.current.naturalWidth > 0)
        session?.render(slot, attempt);
    });
    return () => cancelAnimationFrame(frame);
  }, [entry?.url, entry?.status, attempt, slot]);
  return (
    <span
      className="media-live-image"
      style={{ aspectRatio: `${image.width || 4} / ${image.height || 3}` }}
    >
      {entry?.status === "ready" && entry.url ? (
        <img
          ref={ref}
          src={entry.url}
          alt={image.alt}
          onLoad={() => {
            if (attempt) session?.render(slot, attempt);
          }}
          onError={() => {
            scope?.renderFailed(image.imageId);
            if (attempt) session?.render(slot, attempt, false);
          }}
        />
      ) : (
        <span role={entry?.status === "failed" ? "alert" : "status"}>
          {image.alt}
          <br />
          {entry?.error || "Loading image…"}
        </span>
      )}
    </span>
  );
}

export function MediaPrompt({
  question,
  showText = true,
  showImage = true,
}: {
  question: Pick<MediaQuestion, "prompt" | "media">;
  showText?: boolean;
  showImage?: boolean;
}) {
  if (!showText && !(showImage && question.media?.prompt)) return null;
  return (
    <div className="media-ui media-prompt">
      {showText && <h1>{question.prompt}</h1>}
      {showImage && question.media?.prompt && (
        <MediaImage image={question.media.prompt} slot="prompt" />
      )}
    </div>
  );
}
export function MediaOption({
  media,
  index,
  label,
}: {
  media?: QuestionMedia;
  index: number;
  label: string;
}) {
  const image = media?.options?.[String(index)];
  return (
    <span className="media-option">
      <span className={image && !image.showText ? "sr-only" : ""}>{label}</span>
      {image && <MediaImage image={image} slot={`option:${index}`} />}
    </span>
  );
}
export function MediaLegend({
  question,
}: {
  question: Pick<MediaQuestion, "config" | "media">;
}) {
  return (
    <div className="media-ui media-legend">
      {question.media?.canvas && (
        <section>
          <h2>Map clue</h2>
          <MediaImage image={question.media.canvas} slot="canvas" />
        </section>
      )}
      {!!Object.keys(question.media?.options ?? {}).length &&
        question.config.options?.map((label, index) => (
          <div className="media-choice" key={index}>
            <b>{String.fromCharCode(65 + index)}</b>
            <MediaOption media={question.media} index={index} label={label} />
          </div>
        ))}
    </div>
  );
}

function ReviewBody({ question }: { question: MediaQuestion }) {
  const scope = useQuestionMedia(question);
  return (
    <MediaContext.Provider
      value={{ scope, review: null, openReview: () => {} }}
    >
      <MediaPrompt question={question} />
      <MediaLegend question={question} />
      {scope?.status === "failed" && (
        <button type="button" onClick={() => scope.retry()}>
          Retry images
        </button>
      )}
    </MediaContext.Provider>
  );
}
export function MediaReview({ question }: { question: MediaQuestion }) {
  const { review, openReview } = useLiveMedia();
  if (!mediaSlots(question.media).length) return null;
  const key = `${question.sessionId}:${question.questionId}`;
  const open = review === key;
  return (
    <section className="media-ui media-review">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => openReview(open ? null : key)}
      >
        {open ? "Hide" : "View"} question images
      </button>
      {open && <ReviewBody question={question} />}
    </section>
  );
}
