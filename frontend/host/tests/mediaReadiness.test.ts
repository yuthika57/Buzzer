import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Socket } from "socket.io-client";
import { MediaResources } from "../../shared/mediaResources";
import { useMediaSession } from "../../shared/useMediaSession";
import type { MediaQuestion } from "../../shared/media";

const question: MediaQuestion = {
  sessionId: "session",
  questionId: 1,
  preparationId: "first",
  mediaRevision: 1,
  questionStage: "PREPARING",
  type: "multiple_choice",
  prompt: "Clue",
  config: { options: ["One"] },
  media: {
    prompt: { imageId: "image", alt: "A clue" },
    options: { "0": { imageId: "image", alt: "Choice", showText: false } },
  },
};

it("pins deduplicated decoded resources through a screen-consumer gap, then revokes the last URL", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue({ ok: true, blob: async () => new Blob(["image"]) });
  vi.stubGlobal("fetch", fetcher);
  const decode = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = decode;
    },
  );
  URL.createObjectURL = vi.fn().mockReturnValue("blob:clue");
  URL.revokeObjectURL = vi.fn();
  const resources = new MediaResources("account", question);
  const release = resources.pin();
  let consumer = resources.retain();
  await waitFor(() => expect(resources.status).toBe("ready"));
  consumer();
  await Promise.resolve();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  consumer = resources.retain();
  resources.retry();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][1].headers.Authorization).toBe("Bearer account");
  expect(fetcher.mock.calls[0][0]).toContain(
    "/sessions/session/questions/1/images/image/content",
  );
  release();
  await Promise.resolve();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  consumer();
  await Promise.resolve();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:clue");
});

it("aborts a departed question and discards its late decoded result", async () => {
  let finish!: () => void;
  const decoding = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const fetcher = vi
    .fn()
    .mockResolvedValue({ ok: true, blob: async () => new Blob(["image"]) });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = () => decoding;
    },
  );
  URL.createObjectURL = vi.fn().mockReturnValue("blob:old");
  URL.revokeObjectURL = vi.fn();
  const resources = new MediaResources("old-account", question);
  const release = resources.pin();
  await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
  release();
  await Promise.resolve();
  finish();
  await waitFor(() =>
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:old"),
  );
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  expect(resources.entries.get("image")?.url).toBeUndefined();
});

it("registers a generation before reporting readiness and fences retry, reconnect and stale renders/counts", () => {
  const listeners = new Map<string, ((data: any) => void)[]>();
  const registrations: ((
    error: Error | null,
    ack: { registered: boolean },
  ) => void)[] = [];
  const emit = vi.fn((event: string, data: any, ack?: any) => {
    if (data.status === "loading") registrations.push(ack);
    else ack?.(null, { registered: true });
  });
  const socket = {
    id: "connection",
    connected: true,
    on: (event: string, fn: any) =>
      listeners.set(event, [...(listeners.get(event) ?? []), fn]),
    emit,
    timeout: () => socket,
    volatile: { emit },
  };
  const { result, unmount } = renderHook(() => useMediaSession("PLAYER"));
  let detach = () => {};
  act(() => {
    detach = result.current.attach(socket as unknown as Socket);
    result.current.accept(question);
    result.current.assets("ready");
  });
  const first = result.current.attempt!.key;
  act(() => {
    result.current.render("option:0", first);
  });
  expect(
    emit.mock.calls.filter(([, data]) => data.status === "ready"),
  ).toHaveLength(0);
  act(() => registrations[0](null, { registered: true }));
  expect(
    emit.mock.calls.filter(([, data]) => data.status === "ready"),
  ).toHaveLength(1);
  act(() =>
    result.current.readiness({
      ...question,
      readinessRevision: 8,
      ready: 1,
      failed: 0,
      loading: 0,
      connected: 1,
      hostStatus: "ready",
    }),
  );
  act(() =>
    result.current.readiness({
      ...question,
      readinessRevision: 7,
      ready: 0,
      failed: 1,
      loading: 0,
      connected: 1,
      hostStatus: "ready",
    }),
  );
  expect(result.current.counts?.ready).toBe(1);
  act(() => {
    result.current.accept({
      ...question,
      preparationId: "retry",
      mediaRevision: 2,
    });
    result.current.assets("ready");
    registrations[1](null, { registered: true });
    result.current.render("option:0", first);
  });
  expect(result.current.status).toBe("loading");
  expect(result.current.counts).toBeNull();
  act(() => {
    expect(result.current.accept(question)).toBe(false);
    listeners.get("disconnect")!.forEach((fn) => fn({}));
  });
  const retried = { ...question, preparationId: "retry", mediaRevision: 2 };
  act(() => {
    socket.id = "reconnected";
    result.current.accept(retried);
  });
  expect(result.current.attempt!.key).toContain("reconnected");
  act(() => result.current.reset("session"));
  act(() =>
    expect(result.current.accept({ ...retried, mediaRevision: 100 })).toBe(
      false,
    ),
  );
  detach();
  unmount();
});

it.each(["HOST", "PLAYER"] as const)(
  "%s readiness requires rendered visible slots, including map clues, while players hide prompt images",
  (role) => {
    const emit = vi.fn((_event: string, _data: any, ack?: any) =>
      ack?.(null, { registered: true }),
    );
    const socket = {
      id: "connection",
      connected: true,
      on: vi.fn(),
      emit,
      timeout: () => socket,
      volatile: { emit },
    };
    const { result, unmount } = renderHook(() => useMediaSession(role));
    let detach = () => {};
    act(() => {
      detach = result.current.attach(socket as unknown as Socket);
      result.current.accept({
        ...question,
        media: { prompt: question.media!.prompt },
      });
    });
    expect(result.current.status).toBe("loading");
    act(() => result.current.assets("ready"));
    expect(result.current.status).toBe(
      role === "PLAYER" ? "ready" : "loading",
    );
    if (role === "HOST") {
      act(() => result.current.render("prompt", result.current.attempt!.key));
      expect(result.current.status).toBe("ready");
    }
    act(() => {
      result.current.accept({
        ...question,
        type: "map_selection",
        preparationId: "map",
        mediaRevision: 2,
        media: {
          prompt: question.media!.prompt,
          canvas: { imageId: "canvas", alt: "Canvas clue" },
        },
      });
      result.current.assets("ready");
    });
    const key = result.current.attempt!.key;
    expect(result.current.status).toBe("loading");
    act(() => result.current.render("canvas", key));
    expect(result.current.status).toBe("loading");
    act(() =>
      result.current.render(role === "PLAYER" ? "geometry" : "prompt", key),
    );
    expect(result.current.status).toBe("ready");
    detach();
    unmount();
  },
);

for (const type of ["map_selection", "multiple_choice"]) {
  it(`automatically starts ${type} once after matching host and player readiness; retries only fresh readiness`, () => {
    vi.useFakeTimers();
    const listeners = new Map<string, (data: any) => void>();
    const emit = vi.fn((_event: string, _data: any, ack?: any) =>
      ack?.(null, { registered: true }),
    );
    const socket = {
      id: "host",
      connected: true,
      on: (event: string, fn: any) => listeners.set(event, fn),
      emit,
      timeout: () => socket,
      volatile: { emit },
    };
    const q = { ...question, type, phaseRevision: 0, media: undefined };
    const { result, unmount } = renderHook(() => useMediaSession("HOST"));
    let detach = () => {};
    act(() => {
      detach = result.current.attach(socket as unknown as Socket);
      result.current.accept(q);
    });
    const ready = {
      ...q,
      readinessRevision: 1,
      connected: 1,
      ready: 1,
      loading: 0,
      failed: 0,
      hostStatus: "ready" as const,
    };
    const starts = () =>
      emit.mock.calls.filter(([, data]) => data.action === "start");
    act(() => result.current.readiness(ready));
    expect(starts()).toHaveLength(0); // Local display must have loaded, too.
    act(() => result.current.assets("ready"));
    expect(starts()).toHaveLength(1);
    expect(starts()[0][0]).toBe(
      type === "map_selection" ? "host_advance" : "media_command",
    );
    expect(starts()[0][1]).toMatchObject({
      preparationId: "first",
      expectedMediaRevision: 1,
      startAnyway: false,
    });
    act(() => {
      result.current.readiness(ready);
      result.current.assets("ready");
    });
    expect(starts()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current.message).toContain("Start could not be confirmed");
    act(() => result.current.readiness({ ...ready, readinessRevision: 2 }));
    expect(starts()).toHaveLength(1); // No unbounded retry of an uncertain start.
    act(() =>
      result.current.accept({
        ...q,
        questionStage: "QUESTION",
        mediaRevision: 2,
      }),
    );
    act(() =>
      result.current.readiness({
        ...ready,
        mediaRevision: 2,
        readinessRevision: 2,
      }),
    );
    expect(starts()).toHaveLength(1); // An open timer cannot be restarted.
    act(() => {
      result.current.accept({ ...q, preparationId: "next", mediaRevision: 3 });
      result.current.assets("ready");
      result.current.readiness({
        ...ready,
        preparationId: "first",
        mediaRevision: 3,
        readinessRevision: 10,
      });
    });
    expect(starts()).toHaveLength(1);
    act(() =>
      result.current.readiness({
        ...ready,
        preparationId: "next",
        mediaRevision: 3,
        readinessRevision: 11,
        ready: 0,
        failed: 1,
      }),
    );
    expect(starts()).toHaveLength(1);
    // Disconnected players leave the barrier; the server still checks membership at Start.
    act(() =>
      result.current.readiness({
        ...ready,
        preparationId: "next",
        mediaRevision: 3,
        readinessRevision: 12,
        connected: 0,
        ready: 0,
      }),
    );
    expect(starts()).toHaveLength(2);
    detach();
    unmount();
    vi.useRealTimers();
  });
}
