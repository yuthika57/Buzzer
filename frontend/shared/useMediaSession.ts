import { useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import {
  mediaSlots,
  samePreparation,
  type MediaQuestion,
  type MediaIdentity,
  type MediaCounts,
  type LoadStatus,
} from "./media";

export interface MediaAttempt {
  key: string;
  registered: boolean;
  generation: number;
}
export function useMediaSession(role: "HOST" | "PLAYER") {
  const socket = useRef<Socket | null>(null);
  const active = useRef<MediaQuestion | null>(null);
  const closed = useRef<string | null>(null);
  const counts = useRef<MediaCounts | null>(null);
  const attempt = useRef<MediaAttempt | null>(null);
  const generation = useRef(0);
  const rendered = useRef(new Set<string>());
  const assetState = useRef<LoadStatus>("loading");
  const lastReport = useRef("");
  const request = useRef<string | null>(null);
  const autoStart = useRef("");
  const starting = useRef<string | null>(null);
  const lastCommand = useRef<string | null>(null);
  const message = useRef("");
  const localState = useRef<LoadStatus>("loading");
  const [, setVersion] = useState(0);
  const redraw = () => setVersion((n) => n + 1);

  function status() {
    const q = active.current,
      a = attempt.current,
      sock = socket.current;
    if (!q || !a || !sock?.connected) return;
    // Player live screens hide prompt images; decoded assets stay pinned for
    // results, but readiness must not wait for a prompt DOM image to render.
    const slots = mediaSlots(q.media)
      .map(([slot]) => slot)
      .filter((slot) => role !== "PLAYER" || slot !== "prompt");
    if (q.type === "map_selection" && role === "PLAYER") slots.push("geometry");
    const next: LoadStatus =
      assetState.current === "failed" || rendered.current.has("!failed")
        ? "failed"
        : assetState.current === "ready" &&
            slots.every((slot) => rendered.current.has(slot))
          ? "ready"
          : "loading";
    if (localState.current !== next) {
      localState.current = next;
      redraw();
    }
    if (!a.registered || next === "loading" || lastReport.current === next)
      return;
    lastReport.current = next;
    sock.timeout(5000).emit(
      q.type === "map_selection" ? "map_readiness" : "media_readiness",
      {
        sessionId: q.sessionId,
        questionId: q.questionId,
        preparationId: q.preparationId,
        mediaRevision: q.mediaRevision,
        mapVersion: q.type === "map_selection" ? "world-v1" : undefined,
        connectionId: sock.id,
        loadGeneration: a.generation,
        status: next,
      },
      (error: Error | null, ack: { registered?: boolean } | undefined) => {
        if (attempt.current !== a || !sock.connected) return;
        if (error || !ack?.registered) {
          message.current =
            "Readiness could not synchronize. Retry when connected.";
          counts.current = null;
          redraw();
        }
        if (role === "HOST" || error || !ack?.registered) sync();
      },
    );
  }
  function begin(retryResources?: () => void) {
    const q = active.current,
      sock = socket.current;
    if (
      !q?.preparationId ||
      !sock?.connected ||
      !["PREPARING", "QUESTION"].includes(q.questionStage ?? "")
    )
      return;
    message.current = "";
    const a = {
      key: `${q.preparationId}:${sock.id}:${++generation.current}`,
      registered: false,
      generation: generation.current,
    };
    attempt.current = a;
    rendered.current = new Set();
    lastReport.current = "";
    localState.current = "loading";
    redraw();
    sock.timeout(5000).emit(
      q.type === "map_selection" ? "map_readiness" : "media_readiness",
      {
        sessionId: q.sessionId,
        questionId: q.questionId,
        preparationId: q.preparationId,
        mediaRevision: q.mediaRevision,
        mapVersion: q.type === "map_selection" ? "world-v1" : undefined,
        connectionId: sock.id,
        loadGeneration: a.generation,
        status: "loading",
      },
      (error: Error | null, ack: { registered?: boolean } | undefined) => {
        if (attempt.current !== a || !sock.connected) return;
        if (error || !ack?.registered) {
          message.current =
            "Preparation could not synchronize. Retry when connected.";
          localState.current = "failed";
          redraw();
          sync();
          return;
        }
        a.registered = true;
        retryResources?.();
        status();
        redraw();
      },
    );
  }
  function accept(q: MediaQuestion): boolean {
    if (closed.current === q.sessionId) return false;
    const old = active.current;
    if (
      old?.sessionId === q.sessionId &&
      (q.mediaRevision ?? 0) < (old.mediaRevision ?? 0)
    )
      return false;
    if (
      old?.sessionId === q.sessionId &&
      old.mediaRevision === q.mediaRevision &&
      !samePreparation(old, q)
    )
      return false;
    const changed = !old || !samePreparation(old, q);
    active.current = q;
    if (q.questionStage !== "PREPARING") starting.current = null;
    if (changed) {
      lastCommand.current = null;
      counts.current = null;
      message.current = "";
      assetState.current = "loading";
      if (
        !q.preparationId ||
        q.skipped ||
        !["QUESTION", "PREPARING"].includes(q.questionStage ?? "")
      ) {
        attempt.current = null;
        rendered.current.clear();
      } else begin();
      redraw();
    }
    if (
      !changed &&
      !attempt.current &&
      q.preparationId &&
      !q.skipped &&
      ["QUESTION", "PREPARING"].includes(q.questionStage ?? "")
    )
      begin();
    return true;
  }
  function receiveCounts(value: MediaCounts) {
    if (!active.current || !samePreparation(active.current, value)) return;
    if (value.unknown) {
      counts.current = null;
      redraw();
      return;
    }
    if (
      !Number.isSafeInteger(value.readinessRevision) ||
      value.readinessRevision < 1
    )
      return;
    if (
      counts.current &&
      value.readinessRevision <= counts.current.readinessRevision
    )
      return;
    counts.current = value;
    redraw();
  }
  function sync() {
    const q = active.current,
      sock = socket.current;
    if (!q || !sock?.connected || request.current) return;
    const id = crypto.randomUUID();
    request.current = id;
    sock.emit(role === "HOST" ? "get_media_host_sync" : "get_media_sync", {
      sessionId: q.sessionId,
      questionId: q.questionId,
      requestId: id,
    });
    setTimeout(() => {
      if (request.current === id) {
        request.current = null;
        counts.current = null;
        redraw();
      }
    }, 5000);
  }
  function command(action: string, startAnyway = false) {
    const q = active.current,
      sock = socket.current;
    if (!q || !sock?.connected) return;
    const requestId = crypto.randomUUID();
    lastCommand.current = requestId;
    if (action !== "start") starting.current = null;
    if (action === "start") {
      starting.current = requestId;
      message.current = "";
      setTimeout(() => {
        if (
          starting.current !== requestId ||
          active.current?.questionStage !== "PREPARING"
        )
          return;
        starting.current = null;
        message.current =
          "Start could not be confirmed. Synchronize or retry start.";
        counts.current = null;
        redraw();
        sync();
      }, 5000);
    }
    sock.volatile.emit(
      q.type === "map_selection" ? "host_advance" : "media_command",
      {
        sessionId: q.sessionId,
        questionId: q.questionId,
        preparationId: q.preparationId,
        expectedMediaRevision: q.mediaRevision,
        expectedPhaseRevision:
          q.type === "map_selection" ? q.phaseRevision : undefined,
        requestId,
        action,
        startAnyway,
      },
    );
  }
  function attach(sock: Socket) {
    socket.current = sock;
    const disconnected = () => {
      attempt.current = null;
      autoStart.current = "";
      starting.current = null;
      counts.current = null;
      request.current = null;
      localState.current = "loading";
      redraw();
    };
    sock.on("disconnect", disconnected);
    sock.on("map_readiness", receiveCounts);
    sock.on("media_readiness", receiveCounts);
    const synced = (
      value: MediaIdentity & { requestId?: string; readiness?: MediaCounts },
    ) => {
      if (value.requestId && value.requestId === request.current)
        request.current = null;
      if (value.readiness) receiveCounts(value.readiness);
      else if (active.current && samePreparation(active.current, value)) {
        counts.current = null;
        redraw();
      }
    };
    sock.on("media_host_sync", synced);
    sock.on("media_sync", synced);
    const commandResult = (value: {
      requestId?: string;
      applied: boolean;
      code: string;
    }) => {
      if (value.requestId !== lastCommand.current) return;
      lastCommand.current = null;
      starting.current = null;
      if (!value.applied && value.code !== "ALREADY_IN_STATE") {
        message.current =
          value.code === "PLAYERS_NOT_READY"
            ? "Waiting for connected displays. Synchronize or retry if loading stalls."
            : `Command was not applied: ${value.code.replace(/_/g, " ").toLowerCase()}. Synchronize or retry start.`;
        counts.current = null;
        redraw();
        sync();
      }
    };
    sock.on("media_command_result", commandResult);
    sock.on("map_command_result", commandResult);
    const foreground = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("focus", sync);
    return () => {
      document.removeEventListener("visibilitychange", foreground);
      window.removeEventListener("focus", sync);
      socket.current = null;
      starting.current = null;
      lastCommand.current = null;
    };
  }
  function render(slot: string, key: string, succeeded = true) {
    if (attempt.current?.key !== key) return;
    rendered.current.add(succeeded ? slot : "!failed");
    status();
  }
  function assets(state: LoadStatus) {
    assetState.current = state;
    status();
  }
  function reset(sessionId?: string) {
    closed.current = sessionId ?? active.current?.sessionId ?? null;
    active.current = null;
    autoStart.current = "";
    starting.current = null;
    counts.current = null;
    attempt.current = null;
    rendered.current.clear();
    redraw();
  }
  // Start only from a fresh, matching all-ready snapshot. The existing server
  // command rechecks membership/readiness under its session lock. Never override
  // readiness automatically or replay a rejected command against a newer stage.
  useEffect(() => {
    const q = active.current,
      c = counts.current,
      a = attempt.current;
    if (
      role !== "HOST" ||
      !socket.current?.connected ||
      q?.questionStage !== "PREPARING" ||
      !c ||
      !a?.registered ||
      !samePreparation(q, c) ||
      c.unknown
    )
      return;
    if (
      localState.current !== "ready" ||
      c.hostStatus !== "ready" ||
      c.ready !== c.connected ||
      c.loading ||
      c.failed
    ) {
      autoStart.current = "";
      return;
    }
    if (starting.current) return;
    // Count reads themselves advance readinessRevision. Deduplicate the ready
    // state, not that publication counter, so failed sync/start cannot loop.
    const key = `${a.key}:${q.mediaRevision}:${q.phaseRevision}:${c.connected}`;
    if (autoStart.current === key) return;
    autoStart.current = key;
    command("start");
  });
  return {
    preparing: active.current?.questionStage === "PREPARING",
    counts: counts.current,
    attempt: attempt.current,
    status: localState.current,
    message: message.current,
    connected: !!socket.current?.connected,
    readiness: receiveCounts,
    accept,
    attach,
    render,
    assets,
    sync,
    command,
    retry: begin,
    reset,
  };
}
export type MediaSession = ReturnType<typeof useMediaSession>;
