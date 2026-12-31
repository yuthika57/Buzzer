import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Socket } from "socket.io-client";
import { useMediaSession } from "../../shared/useMediaSession";

it("uses the common question-scoped counts for maps, rejecting reversed and previous-question publications", () => {
  const listeners = new Map<string, (data: any) => void>();
  const socket = {
    id: "host",
    connected: true,
    on: (event: string, callback: (data: any) => void) =>
      listeners.set(event, callback),
    emit: vi.fn(),
    timeout: () => socket,
  };
  const question = {
    sessionId: "room",
    questionId: 1,
    preparationId: "first",
    mediaRevision: 1,
    type: "map_selection",
    prompt: "Select Japan",
    config: {},
    questionStage: "PREPARING" as const,
  };
  const { result, unmount } = renderHook(() => useMediaSession("HOST"));
  let detach = () => {};
  act(() => {
    detach = result.current.attach(socket as unknown as Socket);
    result.current.accept(question);
  });
  const failed = {
    ...question,
    readinessRevision: 1,
    ready: 0,
    failed: 1,
    loading: 0,
    connected: 1,
    hostStatus: "ready" as const,
  };
  const disconnected = {
    ...failed,
    readinessRevision: 2,
    failed: 0,
    connected: 0,
  };
  const ready = { ...failed, readinessRevision: 3, failed: 0, ready: 1 };
  const reloading = { ...failed, readinessRevision: 4, failed: 0, loading: 1 };
  const deliver = (data: typeof failed) =>
    act(() => listeners.get("map_readiness")!(data));
  deliver(failed);
  deliver(disconnected);
  deliver(failed);
  expect(result.current.counts).toEqual(disconnected);
  deliver(ready);
  deliver(reloading);
  deliver(ready);
  deliver({ ...ready, sessionId: "other-room", readinessRevision: 100 });
  deliver({ ...ready, questionId: 2, readinessRevision: 101 });
  deliver({ ...ready, preparationId: "previous", readinessRevision: 102 });
  expect(result.current.counts).toEqual(reloading);
  act(() =>
    result.current.accept({
      ...question,
      preparationId: "second",
      questionId: 2,
      mediaRevision: 2,
    }),
  );
  deliver({ ...ready, readinessRevision: 103 });
  expect(result.current.counts).toBeNull();
  detach();
  unmount();
});
