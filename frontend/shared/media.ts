/** Safe media metadata. Authoring writes deliberately strip descriptor-only fields. */
export interface ImageAttachment {
  imageId: string;
  alt: string;
  width?: number;
  height?: number;
  byteSize?: number;
}
export interface OptionImageAttachment extends ImageAttachment {
  showText: boolean;
}
export interface QuestionMedia {
  prompt?: ImageAttachment;
  canvas?: ImageAttachment;
  options?: Record<string, OptionImageAttachment>;
}

export type LoadStatus = "loading" | "ready" | "failed";
export interface MediaIdentity {
  sessionId: string;
  questionId: number;
  preparationId?: string | null;
  mediaRevision?: number;
  questionStage?: "PREPARING" | "QUESTION" | "RESULTS" | "COMPLETED";
  startedAt?: string | null;
  serverNowMs?: number;
  skipped?: boolean;
}
export interface MediaQuestion extends MediaIdentity {
  type: string;
  prompt: string;
  media?: QuestionMedia;
  config: { options?: string[] };
  phaseRevision?: number;
}
export interface MediaCounts extends MediaIdentity {
  readinessRevision: number;
  ready: number;
  loading: number;
  failed: number;
  connected: number;
  hostStatus: LoadStatus;
  unknown?: boolean;
}
export function mediaSlots(media?: QuestionMedia): [string, ImageAttachment][] {
  return [
    ...(media?.prompt
      ? [["prompt", media.prompt] as [string, ImageAttachment]]
      : []),
    ...(media?.canvas
      ? [["canvas", media.canvas] as [string, ImageAttachment]]
      : []),
    ...Object.entries(media?.options ?? {}).map(
      ([index, image]) =>
        [`option:${index}`, image] as [string, ImageAttachment],
    ),
  ];
}
export function samePreparation(a: MediaIdentity, b: MediaIdentity) {
  return (
    a.sessionId === b.sessionId &&
    a.questionId === b.questionId &&
    a.preparationId === b.preparationId &&
    a.mediaRevision === b.mediaRevision
  );
}

export function attachmentInput(image: ImageAttachment) {
  return { imageId: image.imageId, alt: image.alt.trim() };
}
