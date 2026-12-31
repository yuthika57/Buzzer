import {
  mediaSlots,
  type ImageAttachment,
  type MediaQuestion,
  type LoadStatus,
} from "./media";

export interface MediaResource {
  descriptor: ImageAttachment;
  status: LoadStatus;
  url?: string;
  decoded?: HTMLImageElement;
  error?: string;
  controller?: AbortController;
}

let active = 0;
const queue: (() => void)[] = [];
async function bounded<T>(
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  await new Promise<void>((resolve) => {
    const start = () => {
      active++;
      resolve();
    };
    if (active < 3) start();
    else queue.push(start);
  });
  try {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return await task();
  } finally {
    active--;
    queue.shift()?.();
  }
}

export function mediaFailure(status: number): string {
  if (status === 401)
    return "Your sign-in expired. Sign in again to load images.";
  if (status === 403)
    return "Image access was denied. Check your course or session access.";
  if (status === 404) return "This question image is no longer available.";
  if (status === 503)
    return "Images are temporarily unavailable. Retry when connected.";
  return `Image could not be loaded (HTTP ${status}). Retry when connected.`;
}

/** A layout pin outlives every screen consumer, including the gap across Start. */
export class MediaResources {
  readonly entries = new Map<string, MediaResource>();
  private owners = 0;
  private consumers = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  private retired = false;
  constructor(
    readonly account: string,
    readonly question: MediaQuestion,
  ) {
    for (const [, descriptor] of mediaSlots(question.media)) {
      this.entries.set(descriptor.imageId, { descriptor, status: "loading" });
    }
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.version;
  private changed() {
    this.version++;
    this.listeners.forEach((listener) => listener());
  }
  get status(): LoadStatus {
    const values = [...this.entries.values()];
    return values.some((x) => x.status === "failed")
      ? "failed"
      : values.some((x) => x.status === "loading")
        ? "loading"
        : "ready";
  }
  pin() {
    this.owners++;
    this.retired = false;
    for (const entry of this.entries.values())
      if (!entry.controller && !entry.url) void this.load(entry);
    return () => {
      this.owners--;
      this.collect();
    };
  }
  retain() {
    this.consumers++;
    return () => {
      this.consumers--;
      this.collect();
    };
  }
  private collect() {
    // StrictMode effect replay may reacquire the same pin before this microtask.
    queueMicrotask(() => {
      if (this.owners) return;
      this.retired = true;
      for (const entry of this.entries.values()) entry.controller?.abort();
      if (this.consumers) return;
      for (const entry of this.entries.values()) {
        if (entry.url) URL.revokeObjectURL(entry.url);
        if (entry.decoded) entry.decoded.src = "";
        entry.url = undefined;
        entry.decoded = undefined;
        entry.controller = undefined;
      }
    });
  }
  renderFailed(imageId: string) {
    const entry = this.entries.get(imageId);
    if (!entry || entry.status !== "ready") return;
    entry.status = "failed";
    entry.error = "Image could not be displayed. Retry when connected.";
    this.changed();
  }
  retry() {
    for (const entry of this.entries.values())
      if (entry.status === "failed") void this.load(entry);
  }
  private async load(entry: MediaResource) {
    entry.controller?.abort();
    const controller = new AbortController();
    entry.controller = controller;
    entry.status = "loading";
    entry.error = undefined;
    this.changed();
    let url: string | undefined;
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const decoded = await bounded(controller.signal, async () => {
        const { sessionId, questionId } = this.question;
        const response = await fetch(
          `/api/game/sessions/${encodeURIComponent(sessionId)}/questions/${questionId}/images/${encodeURIComponent(entry.descriptor.imageId)}/content`,
          {
            headers: { Authorization: `Bearer ${this.account}` },
            signal: controller.signal,
            cache: "no-store",
          },
        );
        if (!response.ok) throw new Error(mediaFailure(response.status));
        const blob = await response.blob();
        if (controller.signal.aborted)
          throw new DOMException("Aborted", "AbortError");
        url = URL.createObjectURL(blob);
        const image = new Image();
        image.src = url;
        await Promise.race([
          image.decode(),
          new Promise<never>((_, reject) =>
            controller.signal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            ),
          ),
        ]);
        return image;
      });
      if (
        this.retired ||
        controller.signal.aborted ||
        entry.controller !== controller
      )
        return;
      if (entry.url) URL.revokeObjectURL(entry.url);
      if (entry.decoded) entry.decoded.src = "";
      entry.url = url;
      entry.decoded = decoded;
      entry.status = "ready";
      url = undefined;
    } catch (error) {
      if (!this.retired && entry.controller === controller) {
        entry.status = "failed";
        entry.error =
          error instanceof Error && error.name !== "AbortError"
            ? error.message
            : "Image loading timed out. Retry when connected.";
      }
    } finally {
      clearTimeout(timeout);
      if (url) URL.revokeObjectURL(url);
      if (entry.controller === controller) entry.controller = undefined;
      if (!this.retired) this.changed();
    }
  }
}
