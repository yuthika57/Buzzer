/** Replaceable host counts are scoped to a session/question, including mixed quizzes. */
export function acceptsScoreSnapshot(
  current: { questionId: number; sessionId?: string } | null,
  appliedRevision: number,
  resultsShown: boolean,
  incoming: { questionId?: number; sessionId?: string; scoreRevision?: number },
): boolean {
  return (
    !!current &&
    !resultsShown &&
    incoming.questionId === current.questionId &&
    (!current.sessionId || incoming.sessionId === current.sessionId) &&
    incoming.scoreRevision !== undefined &&
    incoming.scoreRevision > appliedRevision
  );
}
