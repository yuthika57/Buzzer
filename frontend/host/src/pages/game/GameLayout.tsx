import { MediaProvider } from "../../../../shared/QuestionMedia";
import { useQuestionMedia } from "../../../../shared/useQuestionMedia";
import { useMediaSession } from "../../../../shared/useMediaSession";
import type { MediaCounts } from "../../../../shared/media";
import { useHostMap, type HostMap } from "../../components/map/useHostMap";
import type { MapPhase } from "../../../../shared/mapTiming";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { Outlet, useNavigate, useParams } from "react-router-dom";
import { api } from "../../lib/api";
import { acceptsScoreSnapshot } from "../../lib/scoreUpdates";
import { QRCodeSVG } from "qrcode.react";
import ThemeToggle from "../../components/ThemeToggle";
import { io, Socket } from "socket.io-client";
import type {
  AnswerPhaseEndedPayload,
  AnswerStatusPayload,
  HostGameOverPayload,
  HostPhase,
  HostResultsPayload,
  PlayerInfo,
  PlayerJoinedPayload,
  PlayerLeftPayload,
  QuestionPayload,
  SyncStatePayload,
} from "../../types/game";

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface GameContextValue {
  map: HostMap;
  phase: HostPhase;
  roomCode: string;
  gameTitle: string;
  players: PlayerInfo[];
  playerCount: number;
  currentQuestion: QuestionPayload | null;
  answeredCount: number;
  allAnswered: boolean; // every player has answered (drives auto-advance)
  answerPhaseEnded: boolean; // timer expired or all answered (drives Lock button)
  questionLocked: boolean; // host explicitly locked the question
  lockedTimerSeconds: number | null; // remaining seconds when locked (for reconnect)
  questionResults: HostResultsPayload | null;
  gameOver: HostGameOverPayload | null;
  autoAdvance: boolean;
  setAutoAdvance: (v: boolean) => void;
  emitAdvance: () => void;
  emitLockQuestion: () => void;
}

const GameContext = createContext<GameContextValue | null>(null);

export function useGame(): GameContextValue {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error("useGame must be used within GameLayout");
  return ctx;
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export default function GameLayout() {
  const { code = "" } = useParams<{ code: string }>();
  const routerNavigate = useNavigate();
  const navigateRef = useRef(routerNavigate);
  navigateRef.current = routerNavigate;
  const navigate = useCallback(
    (to: string, options?: { replace?: boolean }) =>
      navigateRef.current(to, options),
    [],
  );
  const socketRef = useRef<Socket | null>(null);
  const media = useMediaSession("HOST");
  const map = useHostMap();
  const questionRef = useRef<QuestionPayload | null>(null);
  const answerRevision = useRef(-1);
  const resultsShown = useRef(false);
  const currentQuestionIdRef = useRef<number | null>(null);

  const [phase, setPhase] = useState<HostPhase>("lobby");
  const [gameTitle, setGameTitle] = useState("");
  const [players, setPlayers] = useState<PlayerInfo[]>([]);
  const [playerCount, setPlayerCount] = useState(0);
  const [currentQuestion, setCurrentQuestion] =
    useState<QuestionPayload | null>(null);
  const [answeredCount, setAnsweredCount] = useState(0);
  const [allAnswered, setAllAnswered] = useState(false);
  const [answerPhaseEnded, setAnswerPhaseEnded] = useState(false);
  const [questionLocked, setQuestionLocked] = useState(false);
  const [lockedTimerSeconds, setLockedTimerSeconds] = useState<number | null>(
    null,
  );
  const [questionResults, setQuestionResults] =
    useState<HostResultsPayload | null>(null);
  const [gameOver, setGameOver] = useState<HostGameOverPayload | null>(null);
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [error, setError] = useState("");
  const resources = useQuestionMedia(currentQuestion);
  useEffect(() => {
    media.assets(resources?.status ?? "ready");
  }, [resources, resources?.snapshot(), media.attempt?.key]);

  useEffect(() => {
    // React can reuse this layout when only the room-code parameter changes.
    // Retire the previous session pin and protocol state before joining the new room.
    media.reset();
    map.clear();
    setCurrentQuestion(null);
    setQuestionResults(null);
    setGameOver(null);
    questionRef.current = null;
    currentQuestionIdRef.current = null;
    const token = localStorage.getItem("token");
    if (!token || !code) {
      navigate("/home", { replace: true });
      return;
    }

    api
      .get<{ game_title: string }>(`/game/rooms/${code}`)
      .then((data) => setGameTitle(data.game_title))
      .catch(() => {}); // non-fatal — title stays blank if fetch fails

    const sock = io({
      path: "/socket.io",
      auth: (cb) => cb({ token: localStorage.getItem("token") ?? "" }),
      transports: ["websocket", "polling"],
    });
    socketRef.current = sock;
    const detachMap = map.attach(sock);
    const detachMedia = media.attach(sock);
    const showQuestion = (data: QuestionPayload) => {
      if (!data || !media.accept(data)) return;
      const old = questionRef.current;
      const changed =
        old?.questionId !== data.questionId ||
        old?.sessionId !== data.sessionId;
      questionRef.current = data;
      setCurrentQuestion(data);
      if (
        data.type === "map_selection" &&
        (changed ||
          old?.preparationId !== data.preparationId ||
          old?.phaseRevision !== data.phaseRevision)
      )
        map.open(data as MapPhase);
      else if (data.type !== "map_selection") map.clear();
      currentQuestionIdRef.current = data.questionId;
      if (changed || data.questionStage === "PREPARING") {
        resultsShown.current = false;
        answerRevision.current = -1;
        setAnsweredCount(0);
        setAllAnswered(false);
        setAnswerPhaseEnded(false);
        setQuestionResults(null);
      }
      setQuestionLocked(data.questionLocked ?? false);
      setLockedTimerSeconds(data.timerRemainingSeconds ?? null);
      if (
        data.questionStage === "RESULTS" ||
        data.questionStage === "COMPLETED"
      )
        return;
      setPhase("question");
      navigate(`/game/${code}/question`, { replace: true });
    };
    sock.on("map_preparing", showQuestion);
    sock.on("media_preparing", showQuestion);
    sock.on(
      "media_host_sync",
      (data: { question?: QuestionPayload; readiness?: MediaCounts }) => {
        if (data.question) showQuestion(data.question);
        if (data.readiness) media.readiness(data.readiness);
      },
    );
    const skipped = (data: QuestionPayload) => {
      if (!media.accept(data)) return;
      questionRef.current = data;
      setCurrentQuestion(data);
      resultsShown.current = true;
      setQuestionResults({
        questionId: data.questionId,
        resultVisibility: "not_presented",
        answerReveal: { type: "withheld" },
        answerDistribution: {},
        totalAnswered: 0,
        totalPlayers: 0,
      });
      setPhase("results");
      navigate(`/game/${code}/results`);
    };
    sock.on("map_skipped", skipped);
    sock.on("media_skipped", skipped);
    const commandSnapshot = (data: { snapshot?: QuestionPayload }) => {
      if (data.snapshot?.type && data.snapshot.config)
        showQuestion(data.snapshot);
    };
    sock.on("media_command_result", commandSnapshot);
    sock.on("map_command_result", commandSnapshot);

    sock.on("connect", () => {
      setError("");
      sock.emit("join_room", { room_code: code, role: "HOST" });
    });

    sock.on("connect_error", (err) => {
      setError(`Connection error: ${err.message}`);
    });

    sock.on("sync_state", (data: SyncStatePayload) => {
      setPlayers(data.players ?? []);
      setPlayerCount(data.playerCount ?? data.players?.length ?? 0);
      if (
        questionRef.current?.mediaRevision !== undefined ||
        data.questionPhase === "PREPARING"
      )
        return;
      if (data.status === "LOBBY") {
        setPhase("lobby");
        navigate(`/game/${code}/lobby`, { replace: true });
      } else if (data.status === "IN_PROGRESS") {
        if (data.currentQuestion) {
          setCurrentQuestion(data.currentQuestion);
          questionRef.current = data.currentQuestion;
          currentQuestionIdRef.current = data.currentQuestion.questionId;
        }
        if (data.questionLocked) {
          setQuestionLocked(true);
          setLockedTimerSeconds(data.timerRemainingSeconds ?? null);
        }
        if (data.questionPhase === "QUESTION") {
          setPhase("question");
          navigate(`/game/${code}/question`, { replace: true });
        } else if (data.questionPhase === "RESULTS") {
          setPhase("results");
          navigate(`/game/${code}/results`, { replace: true });
        }
      }
    });

    sock.on("player_joined", (data: PlayerJoinedPayload) => {
      setPlayers((prev) =>
        prev.some((p) => p.userId === data.userId)
          ? prev
          : [...prev, { userId: data.userId, displayName: data.displayName }],
      );
      setPlayerCount(data.playerCount);
    });

    sock.on("player_left", (data: PlayerLeftPayload) => {
      setPlayers((prev) => prev.filter((p) => p.userId !== data.userId));
      setPlayerCount(data.playerCount);
    });

    sock.on("new_question", showQuestion);

    sock.on("answer_status", (data: AnswerStatusPayload) => {
      if (
        !acceptsScoreSnapshot(
          questionRef.current,
          answerRevision.current,
          resultsShown.current,
          data,
        )
      )
        return;
      answerRevision.current = data.scoreRevision!;
      setAnsweredCount(data.answeredCount);
      if (data.totalPlayers) setPlayerCount(data.totalPlayers);
    });

    sock.on("answer_phase_ended", (data: AnswerPhaseEndedPayload) => {
      // Ignore stale events from a previous question's orphaned timer task
      if (
        resultsShown.current ||
        data.questionId !== currentQuestionIdRef.current
      )
        return;
      if (questionRef.current?.type === "map_selection") {
        if (
          resultsShown.current ||
          data.sessionId !== questionRef.current.sessionId
        )
          return;
        // Map counts arrive only through revision-guarded answer_status snapshots.
      } else {
        setAnsweredCount(data.answeredCount);
        if (data.totalPlayers) setPlayerCount(data.totalPlayers);
      }
      setAnswerPhaseEnded(true);
      if (data.allAnswered) setAllAnswered(true);
    });

    sock.on(
      "question_locked",
      (data: { questionId: number; remainingSeconds: number }) => {
        setQuestionLocked(true);
        setLockedTimerSeconds(data.remainingSeconds);
      },
    );

    sock.on("question_unlocked", () => {
      setQuestionLocked(false);
      setLockedTimerSeconds(null);
    });

    sock.on("question_results", (data: HostResultsPayload) => {
      const old = questionRef.current;
      if (
        !old ||
        old.questionId !== data.questionId ||
        (data.sessionId && data.sessionId !== old.sessionId)
      )
        return;
      const next = { ...old, ...data, questionStage: "RESULTS" as const };
      if (!media.accept(next)) return;
      questionRef.current = next;
      setCurrentQuestion(next);
      if (
        data.questionId !== questionRef.current?.questionId ||
        (data.sessionId && data.sessionId !== questionRef.current?.sessionId)
      )
        return;
      resultsShown.current = true;
      if (questionRef.current?.type === "map_selection")
        map.phase(data as unknown as MapPhase);
      setQuestionResults(data);
      setPhase("results");
      navigate(`/game/${code}/results`);
    });

    sock.on("game_over", (data: HostGameOverPayload) => {
      if (
        data.mediaRevision !== undefined &&
        data.mediaRevision < (questionRef.current?.mediaRevision ?? 0)
      )
        return;
      media.reset(data.sessionId);
      questionRef.current = null;
      setCurrentQuestion(null);
      setGameOver(data);
      setPhase("gameover");
      navigate(`/game/${code}/gameover`);
    });

    sock.on("game_abandoned", () => {
      navigate("/home", { replace: true });
    });

    sock.on("error", (data: { message: string }) => {
      setError(data.message);
    });

    const accountChanged = () => {
      if (localStorage.getItem("token") !== token) {
        media.reset();
        setCurrentQuestion(null);
        sock.disconnect();
        navigate("/home", { replace: true });
      }
    };
    window.addEventListener("storage", accountChanged);
    return () => {
      window.removeEventListener("storage", accountChanged);
      detachMedia();
      detachMap();
      sock.disconnect();
      socketRef.current = null;
    };
  }, [code, navigate]);

  const emitAdvance = useCallback(() => {
    if (questionRef.current?.type === "map_selection")
      map.command("host_advance");
    else if (questionRef.current?.preparationId)
      media.command(
        questionRef.current.questionStage === "RESULTS" ? "advance" : "reveal",
      );
    else socketRef.current?.emit("host_advance", {});
  }, []);

  const emitLockQuestion = useCallback(() => {
    if (questionRef.current?.type === "map_selection")
      map.command("host_lock_question");
    else socketRef.current?.emit("host_lock_question", {});
  }, []);

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 pt-16">
        {/* The error state returns before the join panel, so it carries its own toggle. */}
        <ThemeToggle className="fixed top-3 right-3 z-40" />
        <div className="text-center space-y-4">
          <p className="text-danger text-lg">{error}</p>
          <button
            className="text-ink underline"
            onClick={() => navigate("/home")}
          >
            Back to Home
          </button>
        </div>
      </div>
    );
  }

  const playerJoinUrl = `${window.location.origin}/player/join?code=${code}`;

  return (
    <GameContext.Provider
      value={{
        map,
        phase,
        roomCode: code,
        gameTitle,
        players,
        playerCount,
        currentQuestion,
        answeredCount,
        allAnswered,
        answerPhaseEnded,
        questionLocked,
        lockedTimerSeconds,
        questionResults,
        gameOver,
        autoAdvance,
        setAutoAdvance,
        emitAdvance,
        emitLockQuestion,
      }}
    >
      <MediaProvider scope={resources} session={media}>
        <div className="media-projector">
          <Outlet />
        </div>
      </MediaProvider>

      {/* Persistent join panel — always visible in the bottom-right corner */}
      <div className="fixed bottom-4 right-4 flex flex-col items-center gap-2 bg-canvas border-2 border-edge rounded-2xl p-3 shadow-pop backdrop-blur-sm">
        <div className="bg-qr-surface rounded-lg p-1.5">
          <QRCodeSVG value={playerJoinUrl} size={96} />
        </div>
        <div className="text-center">
          <p className="text-ink-muted text-[10px] uppercase tracking-widest leading-none mb-0.5">
            Room Code
          </p>
          <p className="text-ink font-mono font-black tracking-widest text-xl leading-none">
            {code}
          </p>
        </div>
        <ThemeToggle />
      </div>
    </GameContext.Provider>
  );
}
