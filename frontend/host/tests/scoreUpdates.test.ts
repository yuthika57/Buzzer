import { it, expect } from "vitest";
import { acceptsScoreSnapshot } from "../src/lib/scoreUpdates";
it("ignores an old map receipt while a later non-map question is active", () => {
  const current = { sessionId: "game", questionId: 20 };
  expect(
    acceptsScoreSnapshot(current, 2, false, {
      sessionId: "game",
      questionId: 19,
      scoreRevision: 8,
    }),
  ).toBe(false);
  expect(
    acceptsScoreSnapshot(current, 2, false, {
      sessionId: "old-game",
      questionId: 20,
      scoreRevision: 8,
    }),
  ).toBe(false);
  expect(
    acceptsScoreSnapshot(current, 2, false, { ...current, scoreRevision: 3 }),
  ).toBe(true);
});
it("does not regress, repeat or replace results with answer counts", () => {
  const current = { sessionId: "game", questionId: 20 };
  for (const revision of [undefined, 1, 2])
    expect(
      acceptsScoreSnapshot(current, 2, false, {
        ...current,
        scoreRevision: revision,
      }),
    ).toBe(false);
  expect(
    acceptsScoreSnapshot(current, 2, true, { ...current, scoreRevision: 3 }),
  ).toBe(false);
});
