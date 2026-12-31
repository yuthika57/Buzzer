import { useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import {
  sameSlot,
  updateClock,
  type MapClock,
  type MapPhase,
} from "../../../../shared/mapTiming";

export function useHostMap() {
  const sock = useRef<Socket | null>(null);
  const clock = useRef<MapClock | null>(null);
  const active = useRef<MapPhase | null>(null);
  const requests = useRef(new Map<string, number>());
  const [message, setMessage] = useState("");
  const [, render] = useState(0);
  const refresh = () => render((n) => n + 1);
  function sync() {
    if (!sock.current?.connected || !active.current || requests.current.size)
      return;
    const requestId = crypto.randomUUID();
    requests.current.set(requestId, performance.now());
    sock.current.emit("get_map_host_sync", {
      sessionId: active.current.sessionId,
      questionId: active.current.questionId,
      requestId,
    });
    setTimeout(() => {
      requests.current.delete(requestId);
    }, 5000);
  }
  function phase(value: MapPhase, sent?: number) {
    if (!active.current || !sameSlot(active.current, value)) return;
    if (
      clock.current &&
      value.phaseRevision > clock.current.snapshot.phaseRevision
    )
      requests.current.clear();
    clock.current = updateClock(clock.current, value, performance.now(), sent);
    if (clock.current) active.current = clock.current.snapshot;
    refresh();
    if (!clock.current?.synchronized && sent === undefined) sync();
  }
  function open(value: MapPhase) {
    if (!active.current || !sameSlot(active.current, value)) {
      clock.current = null;
      requests.current.clear();
    }
    active.current = value;
    phase(value);
    sync();
  }
  function clear() {
    active.current = null;
    clock.current = null;
    refresh();
  }
  function command(
    event: "host_advance" | "host_lock_question",
    action?: string,
    startAnyway = false,
  ) {
    const snapshot = clock.current?.snapshot;
    if (!snapshot || !sock.current?.connected) return;
    setMessage("");
    sock.current.volatile.emit(event, {
      sessionId: snapshot.sessionId,
      questionId: snapshot.questionId,
      expectedPhaseRevision: snapshot.phaseRevision,
      preparationId: snapshot.preparationId,
      expectedMediaRevision: snapshot.mediaRevision,
      requestId: crypto.randomUUID(),
      ...(action ? { action } : {}),
      startAnyway,
    });
  }
  function attach(socket: Socket) {
    sock.current = socket;
    socket.on("map_phase", phase);
    socket.on("map_host_sync", (data: MapPhase & { requestId: string }) => {
      const sent = requests.current.get(data.requestId);
      requests.current.delete(data.requestId);
      if (sent !== undefined) {
        phase(data, sent);
      }
    });
    socket.on(
      "map_command_result",
      (data: { code: string; applied: boolean; snapshot: MapPhase | null }) => {
        if (data.snapshot) phase(data.snapshot);
        if (!data.applied && data.code !== "ALREADY_IN_STATE")
          setMessage(
            data.code === "PLAYERS_NOT_READY"
              ? "Some connected players are not ready. Wait, retry preparation, or explicitly start anyway."
              : `Command was not applied: ${data.code.replace(/_/g, " ").toLowerCase()}. State refreshed; choose your next action.`,
          );
      },
    );
    socket.on("disconnect", () => {
      requests.current.clear();
      if (clock.current) clock.current.synchronized = false;
      refresh();
    });
    const foreground = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", foreground);
    return () => document.removeEventListener("visibilitychange", foreground);
  }
  function retryPreparation() {
    command("host_advance", "retry");
  }

  return {
    clock: clock.current,
    message,
    open,
    clear,
    phase,
    attach,
    command,
    retryPreparation,
    sync,
  };
}
export type HostMap = ReturnType<typeof useHostMap>;
