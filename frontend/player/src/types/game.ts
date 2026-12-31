import type { MediaIdentity, QuestionMedia } from "../../../shared/media";
export interface SyncStatePayload {
  questionPhase?: string;
  status: "LOBBY" | "IN_PROGRESS" | "COMPLETED" | "ABANDONED";
  playerCount: number;
  questionLocked?: boolean;
}

export interface PlayerJoinedPayload {
  playerCount: number;
}

export type QuestionType =
  | "multiple_choice"
  | "true_false"
  | "fill_in_the_blank"
  | "multi_select"
  | "ranking"
  | "map_selection";

export interface QuestionConfig {
  mapVersion?: string;
  options?: string[];
  maxLength?: number;
  /** ranking: items in stored (shuffled) order; answers are indices into this list */
  items?: string[];
}

export interface QuestionPayload
  extends Omit<
      Partial<import("../../../shared/mapTiming").MapPhase>,
      keyof MediaIdentity
    >,
    MediaIdentity {
  sessionId: string;
  media?: QuestionMedia;
  questionLocked?: boolean;
  timerRemainingSeconds?: number | null;
  questionId: number;
  questionNumber: number;
  totalQuestions: number;
  type: QuestionType;
  prompt: string;
  config: QuestionConfig;
  timeLimitSeconds: number;
  pointsValue: number;
}

export interface AnswerResultPayload {
  questionId: number;
  isCorrect: boolean;
  pointsAwarded: number;
  totalScore: number;
  alreadyAnswered?: boolean;
}

export type PlayerAnswerReveal =
  | { type: "multiple_choice"; correctIndices: number[] }
  | { type: "true_false"; correctValue: boolean }
  | {
      type: "fill_in_the_blank";
      acceptedAnswers: string[];
      editDistance: number;
    }
  | { type: "completeness" }
  | { type: "multi_select"; answerPoints: number[] }
  /** correctOrder[slot] = index into config.items of the item that belongs in that slot */
  | { type: "map_selection"; correctCountryId: string }
  | { type: "withheld" }
  | { type: "ranking"; correctOrder: number[] };

export interface PlayerResultsPayload {
  mediaRevision?: number;
  media?: QuestionMedia;
  sessionId?: string;
  resultVisibility?: "revealed" | "unrevealed" | "not_presented";
  yourCountryId?: string | null;
  yourIsCorrect?: boolean | null;
  questionId: number;
  answerReveal: PlayerAnswerReveal;
  yourPoints: number;
  yourScore: number;
  yourRank: number;
  playerCount: number;
  /** ranking (ACCURACY) only: neighbour swaps away from correct; null if no answer */
  yourSwaps?: number | null;
}

export interface QuestionSummaryItem {
  sessionId: string;
  media?: QuestionMedia;
  resultVisibility?: "revealed" | "unrevealed" | "not_presented";
  isCorrect?: boolean | null;
  questionId: number;
  prompt: string;
  type: QuestionType;
  gradingType: "ACCURACY" | "COMPLETENESS";
  config: QuestionConfig;
  pointsAwarded: number;
  maxPoints: number;
  answerTimeMs: number | null;
  playerAnswer: {
    countryId?: string;
    selectedIndex?: number;
    selectedValue?: boolean;
    text?: string;
    selectedIndices?: number[];
    order?: number[];
  } | null;
  answerReveal: PlayerAnswerReveal;
  /** ranking (ACCURACY) only */
  swaps?: number | null;
}

export interface PlayerGameOverPayload {
  sessionId?: string;
  mediaRevision?: number;
  yourFinalScore: number;
  yourFinalRank: number;
  playerCount: number;
  questionSummary: QuestionSummaryItem[];
}

export type PlayerPhase =
  | "lobby"
  | "question"
  | "feedback"
  | "results"
  | "gameover";
