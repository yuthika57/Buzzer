import { useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import {
  elapsed,
  remaining,
  sameSlot,
  updateClock,
  type MapClock,
  type MapPhase,
} from "../../../../shared/mapTiming";
import { prepareMap } from "./mapData";

export interface MapEnvelope {
  session_id: string;
  question_id: number;
  submission_id: string;
  answer_data: { countryId: string };
  answer_time_ms: number;
}
interface Receipt extends Partial<MapPhase> {
  sessionId: string;
  questionId: number;
  submissionId: string | null;
  requestId?: string;
  slotStatus: "accepted" | "unanswered" | "unresolved" | "unavailable";
  attemptStatus: "accepted" | "rejected" | "unknown" | null;
  acceptedCountryId?: string;
  acceptedSubmissionId?: string;
  attemptCode?: string;
  code?: string;
  canSubmitNow: boolean;
}
type State =
  | "draft"
  | "pending"
  | "uncertain"
  | "accepted"
  | "rejected"
  | "unanswered";
interface Slot {
  state: State;
  envelope?: MapEnvelope;
  acceptedCountryId?: string;
  clock: MapClock | null;
  message: string;
}
const blank = (): Slot => ({ state: "draft", clock: null, message: "" });
function storageKey(sessionId: string, questionId: number): string {
  const token = localStorage.getItem("token") ?? "";
  let user = "";
  try {
    user = JSON.parse(
      atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
    ).sub;
  } catch {
    /* no send without authenticated transport */
  }
  return `buzzer:map:${user}:${sessionId}:${questionId}`;
}
export function useMapSession() {
  const socket = useRef<Socket | null>(null);
  const active = useRef<{ sessionId: string; questionId: number } | null>(null);
  const slots = useRef(new Map<string, Slot>());
  const requests = useRef(new Map<string, { key: string; sent: number }>());
  const lastCheck = useRef(0);

  const [, render] = useState(0);
  const redraw = () => render((v) => v + 1);
  const keyOf = (s: { sessionId: string; questionId: number }) =>
    storageKey(s.sessionId, s.questionId);
  const current = () =>
    active.current ? slots.current.get(keyOf(active.current)) : undefined;
  const change = (key: string, next: Slot) => {
    slots.current.set(key, next);
    redraw();
  };

  function check(manual = false) {
    const a = active.current,
      sock = socket.current;
    if (!a || !sock?.connected) return;
    const key = keyOf(a),
      slot = slots.current.get(key)!;
    if ([...requests.current.values()].some((r) => r.key === key)) return;
    if (manual && performance.now() - lastCheck.current < 2000) return;
    lastCheck.current = performance.now();
    const requestId = crypto.randomUUID();
    requests.current.set(requestId, { key, sent: performance.now() });
    sock.emit("get_map_answer_status", {
      ...a,
      requestId,
      ...(slot.envelope ? { submissionId: slot.envelope.submission_id } : {}),
    });
    setTimeout(() => {
      if (requests.current.delete(requestId)) {
        change(key, {
          ...slots.current.get(key)!,
          message: "Status is unavailable. Check again when connected.",
        });
      }
    }, 5000);
  }
  function phase(snapshot: MapPhase, sent?: number) {
    const key = keyOf(snapshot),
      slot = slots.current.get(key) ?? blank();
    const clock = updateClock(slot.clock, snapshot, performance.now(), sent);
    if (
      slot.clock &&
      snapshot.phaseRevision > slot.clock.snapshot.phaseRevision
    ) {
      for (const [id, request] of requests.current)
        if (request.key === key) requests.current.delete(id);
    }
    change(key, { ...slot, clock });
    if (
      active.current &&
      sameSlot(active.current, snapshot) &&
      !clock?.synchronized &&
      socket.current?.connected
    )
      check();
  }
  function receive(data: Receipt) {
    const key = keyOf(data),
      slot = slots.current.get(key) ?? blank();
    const request = data.requestId
      ? requests.current.get(data.requestId)
      : undefined;
    if (data.requestId && (!request || request.key !== key)) return;
    if (data.requestId) requests.current.delete(data.requestId);
    const matching =
      !slot.envelope || data.submissionId === slot.envelope.submission_id;
    let next = { ...slot };
    if (
      request &&
      !slot.envelope &&
      slot.state === "draft" &&
      data.slotStatus === "unresolved"
    )
      next.message = "";
    if (data.phase && data.timing && typeof data.phaseRevision === "number")
      next.clock = updateClock(
        slot.clock,
        data as MapPhase,
        performance.now(),
        request?.sent,
      );
    // Slot acceptance is immutable even if its attached phase snapshot is older.
    if (data.slotStatus === "accepted" && data.acceptedCountryId) {
      next = {
        ...next,
        state: "accepted",
        acceptedCountryId: data.acceptedCountryId,
        message: "Answer recorded — waiting for results.",
      };
      try {
        sessionStorage.setItem(
          key,
          JSON.stringify({
            envelope: next.envelope,
            acceptedCountryId: data.acceptedCountryId,
            state: "accepted",
          }),
        );
      } catch {
        /* SQL receipt remains authoritative */
      }
    } else if (slot.state !== "accepted" && data.slotStatus === "unanswered") {
      next = {
        ...next,
        state: "unanswered",
        envelope: undefined,
        message:
          data.timing?.openedAtMs === null
            ? "Question not presented."
            : "No answer recorded.",
      };
      try {
        sessionStorage.removeItem(key);
      } catch {
        /* recovery still works without local storage */
      }
    } else if (
      slot.state !== "accepted" &&
      matching &&
      data.attemptStatus === "rejected"
    ) {
      next = {
        ...next,
        state: "rejected",
        message: `Answer not recorded: ${(data.attemptCode ?? "rejected").replace(/_/g, " ").toLowerCase()}.`,
      };
    } else if (data.slotStatus === "unavailable") {
      next = {
        ...next,
        state:
          slot.envelope && slot.state !== "accepted" ? "uncertain" : slot.state,
        message:
          "We could not confirm your answer. Check status when connected.",
      };
    } else if (
      slot.envelope &&
      matching &&
      data.attemptStatus === "unknown" &&
      slot.state !== "accepted"
    ) {
      next = {
        ...next,
        state: "uncertain",
        message: "We couldn't confirm your answer. It may have been recorded.",
      };
    }
    change(key, next);
  }
  function open(question: MapPhase) {
    active.current = {
      sessionId: question.sessionId,
      questionId: question.questionId,
    };
    const key = keyOf(question);
    if (!slots.current.has(key)) {
      let slot = blank();
      try {
        const raw = sessionStorage.getItem(key);
        const stored = JSON.parse(raw ?? "null");
        if (raw !== null)
          slot = {
            ...slot,
            state: "uncertain",
            message:
              "Your saved answer could not be confirmed. Check status; answering stays frozen until the server settles it.",
          };
        if (
          stored?.envelope &&
          stored.envelope.session_id === question.sessionId &&
          stored.envelope.question_id === question.questionId &&
          typeof stored.envelope.submission_id === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
            stored.envelope.submission_id,
          ) &&
          typeof stored.envelope.answer_data?.countryId === "string" &&
          Number.isInteger(stored.envelope.answer_time_ms)
        )
          slot = {
            ...slot,
            envelope: stored.envelope,
            state: "uncertain",
            message: "We couldn't confirm your answer. Checking status…",
          };
        if (stored?.state === "accepted")
          slot = {
            ...slot,
            state: "accepted",
            acceptedCountryId: stored.acceptedCountryId,
          };
      } catch {
        slot.state = "uncertain";
        slot.message =
          "Your saved answer could not be read. Check status; a replacement answer cannot be sent safely.";
      }
      slots.current.set(key, slot);
    }
    phase(question);
    check();
    redraw();
  }
  function send(envelope: MapEnvelope) {
    const sock = socket.current,
      key = storageKey(envelope.session_id, envelope.question_id),
      slot = slots.current.get(key)!;
    if (!sock?.connected) {
      change(key, {
        ...slot,
        state: "uncertain",
        message: "Disconnected. Your frozen answer has not been retried.",
      });
      return;
    }
    change(key, { ...slot, state: "pending", message: "Submitting…" });
    // Connected check + volatile avoids Socket.IO's disconnected packet buffer.
    sock.volatile.emit("submit_answer", envelope);
    setTimeout(() => {
      const latest = slots.current.get(key)!;
      if (
        latest.state === "pending" &&
        latest.envelope?.submission_id === envelope.submission_id
      ) {
        change(key, {
          ...latest,
          state: "uncertain",
          message:
            "We couldn't confirm your answer. It may have been recorded.",
        });
        if (active.current && keyOf(active.current) === key) check();
      }
    }, 5000);
  }
  function submit(countryId: string) {
    const slot = current(),
      a = active.current;
    if (
      !slot ||
      !a ||
      !slot.clock?.synchronized ||
      !["draft", "rejected"].includes(slot.state) ||
      slot.clock.snapshot.phase !== "OPEN" ||
      remaining(slot.clock, performance.now()) <= 0 ||
      !socket.current?.connected
    )
      return;
    const envelope: MapEnvelope = {
      session_id: a.sessionId,
      question_id: a.questionId,
      submission_id: crypto.randomUUID(),
      answer_data: { countryId },
      answer_time_ms: elapsed(slot.clock, performance.now()),
    };
    const key = keyOf(a);
    try {
      sessionStorage.setItem(key, JSON.stringify({ envelope }));
    } catch {
      change(key, {
        ...slot,
        message:
          "Your answer could not be saved on this device. Enable session storage before submitting.",
      });
      return;
    }
    change(key, { ...slot, envelope });
    send(envelope);
  }
  function settle(
    data: MapPhase & {
      yourCountryId?: string | null;
      resultVisibility?: string;
    },
  ) {
    if (!data.sessionId || data.resultVisibility !== "revealed") return;
    const key = keyOf(data),
      slot = slots.current.get(key) ?? blank();
    const next: Slot = {
      ...slot,
      envelope: undefined,
      state: data.yourCountryId ? "accepted" : "unanswered",
      acceptedCountryId: data.yourCountryId ?? undefined,
      clock: data.timing
        ? updateClock(slot.clock, data, performance.now())
        : slot.clock,
      message: data.yourCountryId ? "Answer recorded." : "No answer recorded.",
    };
    change(key, next);
    try {
      sessionStorage.setItem(
        key,
        JSON.stringify({
          state: next.state,
          acceptedCountryId: next.acceptedCountryId,
        }),
      );
    } catch {
      /* committed results already settle this slot */
    }
  }
  function retry() {
    const slot = current();
    if (slot?.state === "uncertain" && slot.envelope) send(slot.envelope);
  }
  function prepare() {
    void prepareMap().catch(() => {});
  }
  function retryPreparation() {
    prepare();
  }
  function fail() {
    const a = active.current,
      slot = current();
    if (!a || !slot) return;
    change(keyOf(a), {
      ...slot,
      state: slot.state === "pending" ? "uncertain" : slot.state,
      message:
        "Connection or session needs recovery. Check status before retrying.",
    });
    if (slot.state === "pending") check();
  }
  function clear() {
    active.current = null;
    slots.current.clear();
    requests.current.clear();
    redraw();
  }
  function attach(sock: Socket) {
    socket.current = sock;
    sock.on("map_prepare", prepare);
    sock.on("map_answer_status", receive);
    sock.on("map_phase", phase);
    sock.on("disconnect", () => {
      requests.current.clear();
      const a = active.current,
        slot = current();
      if (!a || !slot) return;
      change(keyOf(a), {
        ...slot,
        clock: slot.clock ? { ...slot.clock, synchronized: false } : null,
        state: slot.state === "pending" ? "uncertain" : slot.state,
        message:
          slot.envelope && slot.state !== "accepted"
            ? "We couldn't confirm your answer. It may have been recorded."
            : "Disconnected. Reconnect to synchronize.",
      });
    });
    sock.on("connect", () => {
      check();
    });
    const visibility = () => {
      if (document.visibilityState === "visible") {
        const slot = current();
        if (slot?.clock) slot.clock.synchronized = false;
        check();
        redraw();
      }
    };
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }
  return {
    clear,
    ...(current() ?? blank()),
    connected: !!socket.current?.connected,
    open,
    attach,
    phase,
    settle,
    submit,
    retry,
    check: () => check(true),
    prepare,
    retryPreparation,
    fail,
  };
}
export type MapSession = ReturnType<typeof useMapSession>;
