export interface MapTiming {
  serverNowMs: number;
  timeLimitMs: number;
  graceMs: number;
  openedAtMs: number | null;
  displayDeadlineMs: number | null;
  acceptUntilMs: number | null;
  pausedRemainingMs: number | null;
}
export interface MapPhase {
  preparationId?: string | null;
  mediaRevision?: number;
  sessionId: string;
  questionId: number;
  phase: "NOT_STARTED" | "OPEN" | "LOCKED" | "CLOSED";
  phaseRevision: number;
  resultsRevealed: boolean;
  closeReason: string | null;
  timing: MapTiming;
}
export interface MapClock {
  snapshot: MapPhase;
  serverAtAnchor: number;
  anchor: number;
  synchronized: boolean;
}
export function sameSlot(
  a: Pick<MapPhase, "sessionId" | "questionId">,
  b: Pick<MapPhase, "sessionId" | "questionId">,
): boolean {
  return a.sessionId === b.sessionId && a.questionId === b.questionId;
}
function phaseSignature(s: MapPhase): string {
  const { serverNowMs: _now, ...timing } = s.timing;
  return JSON.stringify([
    s.phase,
    s.phaseRevision,
    s.resultsRevealed,
    s.closeReason,
    timing,
  ]);
}
export function updateClock(
  previous: MapClock | null,
  incoming: MapPhase,
  received: number,
  sent?: number,
): MapClock | null {
  if (previous && sameSlot(previous.snapshot, incoming)) {
    incoming = { ...previous.snapshot, ...incoming };
    if ((incoming.mediaRevision ?? 0) < (previous.snapshot.mediaRevision ?? 0))
      return previous;
    if (incoming.phaseRevision < previous.snapshot.phaseRevision)
      return previous;
    if (incoming.phaseRevision === previous.snapshot.phaseRevision) {
      if (phaseSignature(incoming) !== phaseSignature(previous.snapshot))
        return { ...previous, synchronized: false };
      if (incoming.timing.serverNowMs < previous.snapshot.timing.serverNowMs)
        return previous;
      // Uncorrelated broadcasts never replace a synchronized equal-revision clock.
      if (sent === undefined && previous.synchronized)
        return { ...previous, snapshot: { ...previous.snapshot, ...incoming } };
    }
  }
  return {
    snapshot: incoming,
    serverAtAnchor:
      incoming.timing.serverNowMs +
      (sent === undefined ? 0 : Math.max(0, received - sent) / 2),
    anchor: received,
    synchronized: sent !== undefined,
  };
}
export function remaining(clock: MapClock, now: number): number {
  const { snapshot: s } = clock;
  const budget = s.timing.timeLimitMs + s.timing.graceMs;
  if (s.phase === "LOCKED")
    return Math.max(0, Math.min(budget, s.timing.pausedRemainingMs ?? 0));
  if (s.phase !== "OPEN") return s.phase === "NOT_STARTED" ? budget : 0;
  return Math.max(
    0,
    Math.min(
      budget,
      (s.timing.acceptUntilMs ?? 0) -
        (clock.serverAtAnchor + Math.max(0, now - clock.anchor)),
    ),
  );
}
export function elapsed(clock: MapClock, now: number): number {
  return Math.floor(
    clock.snapshot.timing.timeLimitMs +
      clock.snapshot.timing.graceMs -
      remaining(clock, now),
  );
}
export function displaySeconds(clock: MapClock, now: number): number {
  return Math.ceil(
    Math.max(remaining(clock, now) - clock.snapshot.timing.graceMs, 0) / 1000,
  );
}
