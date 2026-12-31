import { MediaProvider } from "../../../../shared/QuestionMedia";
import { useQuestionMedia } from "../../../../shared/useQuestionMedia";
import { useMediaSession } from "../../../../shared/useMediaSession";
import type { MediaCounts } from "../../../../shared/media";
import {
  useMapSession,
  type MapSession,
} from "../../components/map/useMapSession";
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
import { isTokenExpired } from "../../lib/utils";
import { io, Socket } from "socket.io-client";
import type {
  AnswerResultPayload,
  PlayerGameOverPayload,
  PlayerJoinedPayload,
  PlayerPhase,
  PlayerResultsPayload,
  QuestionPayload,
  SyncStatePayload,
} from "../../types/game";

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface GameContextValue {
  map: MapSession;
  phase: PlayerPhase;
  gameStatus: "LOBBY" | "IN_PROGRESS";
  roomCode: string;
  playerCount: number;
  hostDisconnected: boolean;
  currentQuestion: QuestionPayload | null;
  questionLocked: boolean;
  lastAnswerData: Record<string, unknown> | null;
  answerResult: AnswerResultPayload | null;
  questionResults: PlayerResultsPayload | null;
  gameOver: PlayerGameOverPayload | null;
  emitAnswer: (
    questionId: number,
    answerData: Record<string, unknown>,
    answerTimeMs: number,
  ) => void;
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
  const media = useMediaSession("PLAYER");
  const map = useMapSession();
  const currentQuestionRef = useRef<QuestionPayload | null>(null);
  // Ref mirrors phase so socket event closures (registered once) can read current value.
  const phaseRef = useRef<PlayerPhase>("lobby");

  const [phase, setPhase] = useState<PlayerPhase>("lobby");
  const [gameStatus, setGameStatus] = useState<"LOBBY" | "IN_PROGRESS">(
    "LOBBY",
  );
  const [playerCount, setPlayerCount] = useState(0);
  const [hostDisconnected, setHostDisconnected] = useState(false);
  const [currentQuestion, setCurrentQuestion] =
    useState<QuestionPayload | null>(null);
  const [questionLocked, setQuestionLocked] = useState(false);
  const [lastAnswerData, setLastAnswerData] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [answerResult, setAnswerResult] = useState<AnswerResultPayload | null>(
    null,
  );
  const [questionResults, setQuestionResults] =
    useState<PlayerResultsPayload | null>(null);
  const [gameOver, setGameOver] = useState<PlayerGameOverPayload | null>(null);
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
    currentQuestionRef.current = null;
    phaseRef.current = "lobby";
    const token = localStorage.getItem("token");
    if (!token || isTokenExpired(token)) {
      localStorage.removeItem("token");
      navigate(code ? `/name/${code}` : "/join", { replace: true });
      return;
    }
    if (!code) {
      navigate("/join", { replace: true });
      return;
    }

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
      const old = currentQuestionRef.current;
      const changed =
        old?.questionId !== data.questionId ||
        old?.sessionId !== data.sessionId;
      currentQuestionRef.current = data;
      setCurrentQuestion(data);
      if (
        data.type === "map_selection" &&
        (changed ||
          old?.preparationId !== data.preparationId ||
          old?.phaseRevision !== data.phaseRevision)
      )
        map.open(data as MapPhase);
      if (changed) {
        setLastAnswerData(null);
        setAnswerResult(null);
        setQuestionResults(null);
      }
      setQuestionLocked(data.questionLocked ?? data.phase === "LOCKED");
      setHostDisconnected(false);
      setGameStatus("IN_PROGRESS");
      if (
        !changed &&
        phaseRef.current === "feedback" &&
        data.questionStage === "QUESTION"
      )
        return;
      if (
        data.questionStage === "RESULTS" ||
        data.questionStage === "COMPLETED"
      )
        return;
      setPhase("question");
      phaseRef.current = "question";
      navigate(`/game/${code}/question`, { replace: true });
    };
    sock.on("map_preparing", showQuestion);
    sock.on("media_preparing", showQuestion);
    sock.on(
      "media_sync",
      (data: { question?: QuestionPayload; readiness?: MediaCounts }) => {
        if (data.question) showQuestion(data.question);
        if (data.readiness) media.readiness(data.readiness);
      },
    );
    const skipped = (data: QuestionPayload) => {
      if (!media.accept(data)) return;
      currentQuestionRef.current = data;
      setCurrentQuestion(data);
      phaseRef.current = "results";
      setQuestionResults({
        questionId: data.questionId,
        resultVisibility: "not_presented",
        answerReveal: { type: "withheld" },
        yourPoints: 0,
        yourScore: 0,
        yourRank: 0,
        playerCount: 0,
      });
      setPhase("results");
      navigate(`/game/${code}/results`);
    };
    sock.on("map_skipped", skipped);
    sock.on("media_skipped", skipped);

    sock.on("connect", () => {
      setError("");
      if (phaseRef.current !== "gameover") {
        sock.emit("join_room", { room_code: code, role: "PLAYER" });
      }
    });

    sock.on("connect_error", (err) => {
      if (phaseRef.current !== "gameover") {
        if (currentQuestionRef.current?.type !== "map_selection")
          setError(`Connection error: ${err.message}`);
      }
    });

    sock.on("sync_state", (data: SyncStatePayload) => {
      setPlayerCount(data.playerCount ?? 0);
      if (data.questionLocked) setQuestionLocked(true);
      if (
        currentQuestionRef.current?.mediaRevision !== undefined ||
        data.questionPhase === "PREPARING"
      )
        return;
      if (data.status === "LOBBY") {
        setGameStatus("LOBBY");
        setPhase("lobby");
        navigate(`/game/${code}/lobby`, { replace: true });
      } else if (data.status === "IN_PROGRESS") {
        // Game already running — update state but don't navigate; new_question
        // (or question_results) will drive routing to the correct page.
        setGameStatus("IN_PROGRESS");
      }
    });

    sock.on("player_joined", (data: PlayerJoinedPayload) => {
      setPlayerCount(data.playerCount);
    });

    sock.on("new_question", showQuestion);

    sock.on("question_locked", () => {
      setQuestionLocked(true);
    });

    sock.on("question_unlocked", () => {
      setQuestionLocked(false);
    });

    sock.on("answer_received", (data: AnswerResultPayload) => {
      if (data.alreadyAnswered) return; // ignore duplicate-submit echo
      if (data.questionId !== currentQuestionRef.current?.questionId) return;
      phaseRef.current = "feedback";
      setAnswerResult(data);
      setPhase("feedback");
      navigate(`/game/${code}/feedback`);
    });

    sock.on("question_results", (data: PlayerResultsPayload) => {
      const old = currentQuestionRef.current;
      if (
        !old ||
        old.questionId !== data.questionId ||
        (data.sessionId && data.sessionId !== old.sessionId)
      )
        return;
      const next = { ...old, ...data, questionStage: "RESULTS" as const };
      if (!media.accept(next)) return;
      currentQuestionRef.current = next;
      setCurrentQuestion(next);
      if (data.sessionId) {
        map.settle(
          data as unknown as MapPhase & {
            yourCountryId?: string | null;
            resultVisibility?: string;
          },
        );
        if (
          data.sessionId !== currentQuestionRef.current?.sessionId ||
          data.questionId !== currentQuestionRef.current.questionId
        )
          return;
      }
      phaseRef.current = "results";
      setQuestionResults(data);
      setPhase("results");
      navigate(`/game/${code}/results`);
    });

    sock.on("game_over", (data: PlayerGameOverPayload) => {
      if (
        data.mediaRevision !== undefined &&
        data.mediaRevision < (currentQuestionRef.current?.mediaRevision ?? 0)
      )
        return;
      media.reset(data.sessionId);
      currentQuestionRef.current = null;
      setCurrentQuestion(null);
      phaseRef.current = "gameover";
      setGameOver(data);
      setPhase("gameover");
      navigate(`/game/${code}/gameover`);
      sock.disconnect();
    });

    sock.on("host_disconnected", () => {
      setHostDisconnected(true);
    });

    sock.on("game_abandoned", () => {
      navigate("/join", { replace: true });
    });

    sock.on("error", (data: { message: string }) => {
      if (phaseRef.current !== "gameover") {
        if (currentQuestionRef.current?.type !== "map_selection")
          setError(data.message);
        else map.fail();
      }
    });

    const accountChanged = () => {
      if (localStorage.getItem("token") !== token) {
        media.reset();
        setCurrentQuestion(null);
        sock.disconnect();
        navigate("/join", { replace: true });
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

  function emitAnswer(
    questionId: number,
    answerData: Record<string, unknown>,
    answerTimeMs: number,
  ) {
    if (
      currentQuestion?.preparationId &&
      (currentQuestion.questionStage !== "QUESTION" ||
        media.status !== "ready" ||
        !media.connected)
    )
      return;
    setLastAnswerData(answerData);
    socketRef.current?.emit("submit_answer", {
      question_id: questionId,
      answer_data: answerData,
      answer_time_ms: answerTimeMs,
    });
  }

  if (error && phase !== "gameover") {
    return (
      <div className="min-h-page flex items-center justify-center p-4">
        <div className="text-center space-y-4">
          <p className="text-danger text-lg">{error}</p>
          <button
            className="text-ink underline"
            onClick={() => navigate("/join")}
          >
            Back to Join
          </button>
        </div>
      </div>
    );
  }

  return (
    <GameContext.Provider
      value={{
        map,
        phase,
        gameStatus,
        roomCode: code,
        playerCount,
        hostDisconnected,
        currentQuestion,
        questionLocked,
        lastAnswerData,
        answerResult,
        questionResults,
        gameOver,
        emitAnswer,
      }}
    >
      {hostDisconnected && phase !== "gameover" && (
        <div className="fixed top-0 inset-x-0 bg-warning-soft text-warning border-b-2 border-edge text-center py-2 text-sm z-50">
          Host disconnected — waiting for them to reconnect…
        </div>
      )}
      <MediaProvider scope={resources} session={media}>
        <Outlet />
      </MediaProvider>
    </GameContext.Provider>
  );
}
