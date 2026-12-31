import type { MediaIdentity, QuestionMedia } from "../../../shared/media";
export interface PlayerInfo {
  userId: string;
  displayName: string;
}

export interface SyncStatePayload {
  status: "LOBBY" | "IN_PROGRESS" | "COMPLETED" | "ABANDONED";
  players: PlayerInfo[];
  playerCount: number;
  questionPhase?: "QUESTION" | "RESULTS" | "PREPARING" | null;
  currentQuestion?: QuestionPayload | null;
  questionLocked?: boolean;
  timerRemainingSeconds?: number | null;
}

export interface PlayerJoinedPayload {
  userId: string;
  displayName: string;
  playerCount: number;
}

export interface PlayerLeftPayload {
  userId: string;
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
  /** ranking: items in stored (shuffled) order; indices elsewhere refer to this list */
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
  gradingType: "ACCURACY" | "COMPLETENESS";
  prompt: string;
  config: QuestionConfig;
  timeLimitSeconds: number;
  pointsValue: number;
  editDistance?: number;
  // startedAt is the server start timestamp; present on first Start and sync.
}

export interface AnswerStatusPayload {
  sessionId?: string;
  questionId?: number;
  scoreRevision?: number;
  userId: string;
  displayName: string;
  answered: boolean;
  answeredCount: number;
  totalPlayers: number;
}

export interface AnswerPhaseEndedPayload {
  sessionId?: string;
  questionId: number;
  answeredCount: number;
  totalPlayers: number;
  allAnswered?: boolean; // true only when every player answered (not just timer expiry)
}

export interface LeaderboardEntry {
  userId: string;
  displayName: string;
  score: number;
  rank: number;
}

export type AnswerReveal =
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
  | { type: "ranking"; correctOrder: number[] }
  | Record<string, never>;

/** Ranking reveal stats over players who answered; null when nobody answered. */
export type RankingStats =
  | {
      percentPerfect: number;
      averageScore: number;
      mostMisplaced: { index: number; avgSlotsOff: number } | null;
    }
  | { mostCommonSlot: (number | null)[] } // COMPLETENESS
  | null;

export interface HostResultsPayload {
  mediaRevision?: number;
  media?: QuestionMedia;
  sessionId?: string;
  resultVisibility?: "revealed" | "unrevealed" | "not_presented";
  questionId: number;
  answerReveal: AnswerReveal;
  answerDistribution: Record<string, number>;
  totalAnswered: number;
  totalPlayers: number;
  rankingStats?: RankingStats;
}

export interface HostQuestionSummaryItem {
  sessionId: string;
  media?: QuestionMedia;
  resultVisibility?: "revealed" | "unrevealed" | "not_presented";
  questionId: number;
  questionNumber: number;
  prompt: string;
  type: QuestionType;
  gradingType: "ACCURACY" | "COMPLETENESS";
  config: QuestionConfig;
  rankingStats?: RankingStats;
  pointsValue: number;
  answerReveal: AnswerReveal;
  answerDistribution: Record<string, number>;
  totalAnswered: number;
  totalPlayers: number;
  correctCount: number;
  avgAnswerTimeMs: number | null;
}

export interface HostGameOverPayload {
  sessionId?: string;
  mediaRevision?: number;
  scores: number[];
  playerCount: number;
  maxPossibleScore: number;
  questionSummary: HostQuestionSummaryItem[];
}

export type HostPhase = "lobby" | "question" | "results" | "gameover";
