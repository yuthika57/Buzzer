import {
  MediaPrompt,
  MediaOption,
  useLiveMedia,
} from "../../../../shared/QuestionMedia";
import { MediaLoadStatus } from "../../../../shared/MediaPreparation";
import { mediaSlots } from "../../../../shared/media";
import MapQuestion from "../../components/map/MapQuestion";
import { useEffect, useRef, useState, useCallback } from "react";
import { useGame } from "./GameLayout";
import { TimerBar } from "../../components/ui/TimerBar";

interface RankingControlProps {
  items: string[];
  disabled: boolean;
  submitted: boolean;
  onSubmit: (order: number[]) => void;
}

/**
 * Ranking answer control: the list starts in stored order (indices 0..n-1) and the player
 * moves rows with ↑/↓. Keyed by question ID by the caller so it resets per question.
 */
function RankingControl({
  items,
  disabled,
  submitted,
  onSubmit,
}: RankingControlProps) {
  const [order, setOrder] = useState<number[]>(() => items.map((_, i) => i));
  const [movedItem, setMovedItem] = useState<number | null>(null);

  useEffect(() => {
    if (movedItem === null) return;
    const t = setTimeout(() => setMovedItem(null), 600);
    return () => clearTimeout(t);
  }, [movedItem]);

  function move(slot: number, delta: -1 | 1) {
    const target = slot + delta;
    if (disabled || target < 0 || target >= order.length) return;
    setOrder((prev) => {
      const next = [...prev];
      [next[slot], next[target]] = [next[target], next[slot]];
      return next;
    });
    setMovedItem(order[slot]);
  }

  return (
    <div className="flex flex-col gap-2">
      <ol
        className="flex flex-col gap-2"
        aria-label="Your ranking, top to bottom"
      >
        {order.map((itemIdx, slot) => (
          <li
            key={itemIdx}
            className={`flex items-center gap-3 rounded-2xl pl-4 pr-2 py-2 border-2 motion-safe:transition-colors
              ${movedItem === itemIdx ? "bg-brand-soft border-edge" : "bg-surface-muted border-edge"}
              ${disabled ? "opacity-50" : ""}`}
          >
            <span className="text-xl font-black w-7 shrink-0 text-ink">
              {slot + 1}
            </span>
            <span className="flex-1 text-lg font-semibold text-ink break-words">
              {items[itemIdx]}
            </span>
            <button
              type="button"
              onClick={() => move(slot, -1)}
              disabled={disabled || slot === 0}
              aria-label={`Move ${items[itemIdx]} up`}
              className="w-11 h-11 shrink-0 rounded-xl bg-surface-muted text-ink text-xl font-bold active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed"
            >
              ↑
            </button>
            <button
              type="button"
              onClick={() => move(slot, 1)}
              disabled={disabled || slot === order.length - 1}
              aria-label={`Move ${items[itemIdx]} down`}
              className="w-11 h-11 shrink-0 rounded-xl bg-surface-muted text-ink text-xl font-bold active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed"
            >
              ↓
            </button>
          </li>
        ))}
      </ol>
      {!submitted && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSubmit(order)}
          className="w-full rounded-2xl py-5 text-brand-on font-black text-2xl bg-brand hover:bg-brand-strong active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed mt-2"
        >
          Submit ranking
        </button>
      )}
    </div>
  );
}

// Answer tiles use the option palette (never status colours): pastel fills, dark text,
// letter label kept, press effect instead of a hover colour (T9 spec).
const OPTION_COLORS = [
  "bg-option-1",
  "bg-option-2",
  "bg-option-3",
  "bg-option-4",
  "bg-option-5",
  "bg-option-6",
  "bg-option-7",
  "bg-option-8",
];

function optionLabel(i: number): string {
  return String.fromCharCode(65 + i); // A, B, C, … Z
}

export default function QuestionPage() {
  const { currentQuestion, questionLocked, emitAnswer } = useGame();
  const { session: media } = useLiveMedia();
  const preparing = currentQuestion?.questionStage === "PREPARING";
  const contentBlocked =
    !!currentQuestion?.preparationId &&
    (preparing || media?.status !== "ready" || !media?.connected);
  const startTimeRef = useRef(Date.now());
  const [submitted, setSubmitted] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    new Set(),
  );

  const blocked = submitted || questionLocked || contentBlocked;
  useEffect(() => {
    setSubmitted(false);
    setInputValue("");
    setSelectedIndices(new Set());
  }, [currentQuestion?.questionId]);
  useEffect(() => {
    startTimeRef.current = currentQuestion?.startedAt
      ? new Date(currentQuestion.startedAt).getTime()
      : Date.now();
  }, [currentQuestion?.questionId, currentQuestion?.startedAt]);

  const toggleIndex = useCallback(
    (i: number) => {
      if (blocked) return;
      setSelectedIndices((prev) => {
        const next = new Set(prev);
        if (next.has(i)) next.delete(i);
        else next.add(i);
        return next;
      });
    },
    [blocked],
  );

  if (!currentQuestion) {
    return (
      <div className="min-h-page flex items-center justify-center">
        <p className="text-ink-muted">Loading question…</p>
      </div>
    );
  }

  function submit(answerData: Record<string, unknown>) {
    if (blocked) return;
    setSubmitted(true);
    emitAnswer(
      currentQuestion!.questionId,
      answerData,
      Date.now() - startTimeRef.current,
    );
  }

  const questionLabel = (
    <>
      <p className="text-ink-muted text-sm text-center tracking-wide uppercase mb-1">
        Question {currentQuestion.questionNumber} of{" "}
        {currentQuestion.totalQuestions}
      </p>
      <MediaPrompt
        question={currentQuestion}
        showText={mediaSlots(currentQuestion.media).length === 0}
        showImage={false}
      />
      <MediaLoadStatus />
    </>
  );

  const timer = preparing ? null : (
    <TimerBar
      key={`${currentQuestion.questionId}:${currentQuestion.startedAt}`}
      totalSeconds={currentQuestion.timeLimitSeconds}
      initialSeconds={
        currentQuestion.questionLocked &&
        currentQuestion.timerRemainingSeconds != null
          ? currentQuestion.timerRemainingSeconds
          : currentQuestion.startedAt
            ? Math.min(
                currentQuestion.timeLimitSeconds,
                Math.max(
                  0,
                  currentQuestion.timeLimitSeconds -
                    (Date.now() -
                      new Date(currentQuestion.startedAt).getTime()) /
                      1000,
                ),
              )
            : currentQuestion.timeLimitSeconds
      }
      paused={questionLocked}
    />
  );

  const lockedMsg = (
    <p className="text-center text-warning text-sm mt-4 font-semibold">
      Answers locked — waiting for results…
    </p>
  );

  if (currentQuestion.type === "map_selection")
    return (
      <MapQuestion
        key={`${currentQuestion.sessionId}:${currentQuestion.questionId}`}
      />
    );

  if (currentQuestion.type === "multiple_choice") {
    const options = currentQuestion.config.options ?? [];
    return (
      <div className="py-6 px-4 flex flex-col gap-3">
        <div className="pb-2">
          {questionLabel}
          {timer}
        </div>
        {options.map((opt, i) => (
          <button
            key={i}
            disabled={blocked}
            onClick={() => submit({ selectedIndex: i })}
            className={`w-full flex items-center gap-4 rounded-2xl px-5 py-4 text-left text-fixed-ink font-semibold text-lg border-2 border-edge transition-[transform,box-shadow] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2
              ${blocked ? (currentQuestion.media?.options?.[String(i)] ? "cursor-not-allowed border-dashed" : "opacity-50 cursor-not-allowed") : "shadow-pop-sm active:translate-x-[2px] active:translate-y-[2px] active:shadow-none"}
              ${OPTION_COLORS[i % OPTION_COLORS.length]}`}
          >
            <span className="text-2xl font-black w-8 shrink-0">
              {optionLabel(i)}
            </span>
            <MediaOption media={currentQuestion.media} index={i} label={opt} />
          </button>
        ))}
        {submitted && (
          <p className="text-center text-ink-muted text-sm mt-4">
            Answer submitted — waiting for results…
          </p>
        )}
        {!submitted && questionLocked && lockedMsg}
      </div>
    );
  }

  if (currentQuestion.type === "true_false") {
    return (
      <div className="min-h-page flex flex-col justify-center p-4 gap-4">
        {questionLabel}
        {timer}
        <button
          disabled={blocked}
          onClick={() => submit({ selectedValue: true })}
          className={`w-full rounded-2xl py-8 text-fixed-ink font-black text-3xl border-2 border-edge bg-option-4 transition-[transform,box-shadow] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2
            ${blocked ? "opacity-50 cursor-not-allowed" : "shadow-pop-sm active:translate-x-[2px] active:translate-y-[2px] active:shadow-none"}`}
        >
          True
        </button>
        <button
          disabled={blocked}
          onClick={() => submit({ selectedValue: false })}
          className={`w-full rounded-2xl py-8 text-fixed-ink font-black text-3xl border-2 border-edge bg-option-1 transition-[transform,box-shadow] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2
            ${blocked ? "opacity-50 cursor-not-allowed" : "shadow-pop-sm active:translate-x-[2px] active:translate-y-[2px] active:shadow-none"}`}
        >
          False
        </button>
        {submitted && (
          <p className="text-center text-ink-muted text-sm mt-2">
            Answer submitted — waiting for results…
          </p>
        )}
        {!submitted && questionLocked && lockedMsg}
      </div>
    );
  }

  if (currentQuestion.type === "fill_in_the_blank") {
    const maxLength = currentQuestion.config.maxLength ?? 100;
    return (
      <div className="min-h-page flex flex-col justify-center p-4 gap-5">
        {questionLabel}
        {timer}

        {submitted ? (
          <div className="flex flex-col items-center gap-3">
            <div className="text-5xl">🔒</div>
            <p className="text-ink text-xl font-bold">
              Answer locked in!
            </p>
            <p className="text-ink-muted text-base italic">
              "{inputValue.trim()}"
            </p>
            <p className="text-ink-muted text-sm mt-2">Waiting for results…</p>
          </div>
        ) : questionLocked ? (
          <div className="flex flex-col items-center gap-3 mt-4">
            {lockedMsg}
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = inputValue.trim();
              if (trimmed) submit({ text: trimmed });
            }}
            className="flex flex-col gap-4"
          >
            <input
              disabled={blocked}
              type="text"
              maxLength={maxLength}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="Type your answer…"
              autoFocus
              className="w-full rounded-xl px-4 py-4 text-ink text-xl bg-surface border-2 border-edge placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
            />
            <button
              type="submit"
              disabled={blocked || !inputValue.trim()}
              className="w-full rounded-2xl py-5 text-brand-on font-black text-2xl bg-brand hover:bg-brand-strong border-2 border-edge shadow-pop-sm active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition-[transform,box-shadow] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Submit
            </button>
          </form>
        )}
      </div>
    );
  }

  if (currentQuestion.type === "multi_select") {
    const options = currentQuestion.config.options ?? [];
    return (
      <div className="py-6 px-4 flex flex-col gap-3">
        <div className="pb-2">
          {questionLabel}
          {timer}
        </div>
        <p className="text-center text-ink-muted text-sm">
          Select all that apply
        </p>
        {options.map((opt, i) => {
          const isSelected = selectedIndices.has(i);
          return (
            <button
              key={i}
              disabled={blocked}
              aria-pressed={isSelected}
              onClick={() => toggleIndex(i)}
              className={`w-full flex items-center gap-4 rounded-2xl px-5 py-4 text-left font-semibold text-lg border-2 transition-all
                ${blocked ? (currentQuestion.media?.options?.[String(i)] ? "cursor-not-allowed border-dashed" : "opacity-50 cursor-not-allowed") : "active:scale-95"}
                ${
                  isSelected
                    ? "bg-brand border-edge text-brand-on"
                    : "bg-surface border-edge text-ink hover:bg-surface-muted"
                }`}
            >
              <span
                className={`text-xl font-black w-8 shrink-0 flex items-center justify-center rounded-md border-2 transition-colors
                ${isSelected ? "bg-surface text-ink border-edge" : "border-edge text-ink"}`}
              >
                {isSelected ? "✓" : optionLabel(i)}
              </span>
              <MediaOption
                media={currentQuestion.media}
                index={i}
                label={opt}
              />
            </button>
          );
        })}
        {!submitted && !questionLocked && (
          <button
            disabled={blocked || selectedIndices.size === 0}
            onClick={() =>
              submit({ selectedIndices: Array.from(selectedIndices) })
            }
            className="w-full rounded-2xl py-5 text-brand-on font-black text-2xl bg-brand hover:bg-brand-strong active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed mt-2"
          >
            Submit ({selectedIndices.size} selected)
          </button>
        )}
        {submitted && (
          <p className="text-center text-ink-muted text-sm mt-4">
            Answer submitted — waiting for results…
          </p>
        )}
        {!submitted && questionLocked && lockedMsg}
      </div>
    );
  }

  if (currentQuestion.type === "ranking") {
    const items = currentQuestion.config.items ?? [];
    return (
      <div className="py-6 px-4 flex flex-col gap-3">
        <div className="pb-2">
          {questionLabel}
          {timer}
        </div>
        {/* Ranking direction is in the prompt on the host screen. */}
        <p className="text-center text-ink-muted text-sm">
          Slot 1 is the top. Use ↑ ↓ to reorder.
        </p>
        <RankingControl
          key={currentQuestion.questionId}
          items={items}
          disabled={blocked}
          submitted={submitted}
          onSubmit={(order) => submit({ order })}
        />
        {submitted && (
          <p className="text-center text-ink-muted text-sm mt-4">
            Answer submitted — waiting for results…
          </p>
        )}
        {!submitted && questionLocked && lockedMsg}
      </div>
    );
  }

  return (
    <div className="min-h-page flex items-center justify-center p-6">
      <p className="text-ink-muted">Unsupported question type.</p>
    </div>
  );
}
