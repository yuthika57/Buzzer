import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { MediaQuestion } from "./media";
import { MediaResources } from "./mediaResources";

const emptySubscribe = () => () => {};
const emptySnapshot = () => 0;

export function useQuestionMedia(question: MediaQuestion | null) {
  const [account, setAccount] = useState(
    () => localStorage.getItem("token") ?? "",
  );
  useEffect(() => {
    const sync = () => setAccount(localStorage.getItem("token") ?? "");
    window.addEventListener("storage", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("focus", sync);
    };
  }, []);
  // Immutable media and content are frozen for the whole live session. Stage and
  // preparation generation deliberately do not participate in resource identity.
  const key =
    question && !question.skipped
      ? `${question.sessionId}:${question.questionId}`
      : "";
  const scope = useMemo(
    () =>
      key && account && question ? new MediaResources(account, question) : null,
    [key, account],
  );
  useEffect(() => scope?.pin(), [scope]);
  useEffect(() => {
    scope?.retry();
  }, [scope, question?.preparationId]);
  useSyncExternalStore(
    scope?.subscribe ?? emptySubscribe,
    scope?.snapshot ?? emptySnapshot,
  );
  return scope;
}
