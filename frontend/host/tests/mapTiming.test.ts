import { describe, it, expect } from 'vitest';
import {
  updateClock,
  remaining,
  elapsed,
  displaySeconds,
  type MapPhase,
} from '../../shared/mapTiming';
const opened: MapPhase = {
  sessionId: 'one',
  questionId: 1,
  phase: 'OPEN',
  phaseRevision: 1,
  resultsRevealed: false,
  closeReason: null,
  timing: {
    serverNowMs: 1000,
    timeLimitMs: 45000,
    graceMs: 500,
    openedAtMs: 1000,
    displayDeadlineMs: 46000,
    acceptUntilMs: 46500,
    pausedRemainingMs: null,
  },
};
describe('map synchronized timing', () => {
  it('uses RTT midpoint plus monotonic elapsed, including grace', () => {
    const clock = updateClock(null, opened, 200, 100)!;
    expect(remaining(clock, 1200)).toBe(44450);
    expect(elapsed(clock, 1200)).toBe(1050);
    expect(displaySeconds(clock, 45100)).toBe(1);
    expect(displaySeconds(clock, 45600)).toBe(0);
  });
  it('freezes pause budget and ignores stale/equal older clocks', () => {
    const clock = updateClock(
      null,
      {
        ...opened,
        phase: 'LOCKED',
        phaseRevision: 2,
        timing: {
          ...opened.timing,
          serverNowMs: 6000,
          acceptUntilMs: null,
          displayDeadlineMs: null,
          pausedRemainingMs: 40500,
        },
      },
      210,
      110
    )!;
    expect(remaining(clock, 500000)).toBe(40500);
    expect(elapsed(clock, 500000)).toBe(5000);
    expect(updateClock(clock, opened, 220, 120)).toBe(clock);
    expect(displaySeconds(clock, 500000)).toBe(40);
  });
  it('does not trust contradictory equal revisions or an uncorrelated new phase', () => {
    const clock = updateClock(null, opened, 200, 100)!;
    expect(
      updateClock(clock, { ...opened, phase: 'CLOSED' }, 300, 200)?.synchronized
    ).toBe(false);
    expect(
      updateClock(clock, { ...opened, phaseRevision: 2 }, 300)?.synchronized
    ).toBe(false);
  });
});
