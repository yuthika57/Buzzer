import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader } from '../components/ui/card';

interface Course { id: number; name: string; semester: string }
interface Game { id: number; title: string; course_id: number | null }
interface ActiveSession {
  session_id: string;
  room_code: string;
  status: string;
  game_title: string;
  course_name: string;
  course_semester: string;
}

export default function HomePage() {
  const [courses, setCourses] = useState<Course[]>([]);
  const [games, setGames] = useState<Game[]>([]);
  const [activeSessions, setActiveSessions] = useState<ActiveSession[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [courseId, setCourseId] = useState<number | ''>('');
  const [gameId, setGameId] = useState<number | ''>('');
  const [allowGuests, setAllowGuests] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const navigate = useNavigate();

  useEffect(() => {
    Promise.all([
      api.get<Course[]>('/game/my-courses'),
      api.get<Game[]>('/game/my-games'),
      api.get<ActiveSession[]>('/game/my-active-sessions'),
    ]).then(([c, g, s]) => {
      setCourses(c);
      setGames(g);
      setActiveSessions(s);
      if (c.length === 1) selectCourse(c[0].id, g);
    }).catch(err => setError(err instanceof Error ? err.message : 'Failed to load courses or games.')).finally(() => setInitialLoading(false));
  }, []);

  // Each game belongs to one course; only that course's games can be run in it.
  const courseGames = games.filter(g => g.course_id === courseId);

  function selectCourse(id: number | '', allGames: Game[] = games) {
    setCourseId(id);
    const inCourse = allGames.filter(g => g.course_id === id);
    setGameId(inCourse.length === 1 ? inCourse[0].id : '');
  }

  async function deleteSession(sessionId: string) {
    if (deleting || activeSessions.find(s => s.session_id === sessionId)?.status !== 'LOBBY') return;
    setDeleting(true);
    setError('');
    try {
      await api.delete(`/game/sessions/${sessionId}?expected_status=LOBBY`);
      setActiveSessions(prev => prev.filter(s => s.session_id !== sessionId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete session');
      if (err instanceof ApiError && (err.status === 403 || err.status === 409)) {
        try { setActiveSessions(await api.get<ActiveSession[]>('/game/my-active-sessions')); } catch { /* Keep the denial message. */ }
      }
    } finally {
      setConfirmDelete(null);
      setDeleting(false);
    }
  }

  async function createRoom() {
    if (!courseId || !gameId) return;
    setError('');
    setLoading(true);
    try {
      const data = await api.post<{ room_code: string }>('/game/rooms', {
        course_id: courseId,
        game_id: gameId,
        allow_guests: allowGuests,
      });
      navigate(`/game/${data.room_code}/lobby`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create room');
      setLoading(false);
    }
  }

  return (
    <div className="flex flex-col items-center gap-6">
      <div className="w-full flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Home</h1>
        <div className="flex flex-wrap gap-4 text-sm text-ink">
          <Link className="underline" to="/courses">Manage rosters</Link>
          <Link className="underline" to="/games">Manage games</Link>
          <Link className="underline" to="/sessions">Session history</Link>
        </div>
      </div>
      {initialLoading && <p role="status" className="text-ink-muted">Loading courses and games…</p>}
      {activeSessions.length > 0 && (
        <Card className="w-full border-warning">
          <CardHeader>
            <h2 className="text-lg font-semibold text-warning">Active Sessions</h2>
            <p className="text-ink-muted text-sm">You have running games — rejoin one or create a new room below.</p>
          </CardHeader>
          <CardContent className="space-y-2">
            {activeSessions.map(s => (
              <div
                key={s.session_id}
                className="flex flex-wrap gap-3 items-center justify-between rounded-lg bg-surface border-2 border-edge px-4 py-3"
              >
                <div>
                  <p className="text-ink font-medium">{s.game_title}</p>
                  <p className="text-ink-muted text-sm">{s.course_name} · {s.course_semester}</p>
                  <p className="text-ink-muted text-xs mt-0.5">
                    Room <span className="font-mono text-ink-muted">{s.room_code}</span>
                    {' · '}
                    <span className={s.status === 'IN_PROGRESS' ? 'text-success' : 'text-warning'}>
                      {s.status === 'IN_PROGRESS' ? 'In Progress' : 'Lobby'}
                    </span>
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {confirmDelete === s.session_id && s.status === 'LOBBY' ? (
                    <>
                      <span className="text-danger text-xs">Delete this session?</span>
                      <Button size="sm" variant="destructive" disabled={deleting} onClick={() => void deleteSession(s.session_id)}>
                        Confirm
                      </Button>
                      <Button size="sm" variant="ghost" disabled={deleting} onClick={() => setConfirmDelete(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" variant="outline" onClick={() => navigate(`/game/${s.room_code}/lobby`)}>
                        Rejoin
                      </Button>
                      {s.status === 'LOBBY' && <Button size="sm" variant="destructive" onClick={() => setConfirmDelete(s.session_id)}>
                        Delete
                      </Button>}
                    </>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card className="w-full max-w-lg">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-2xl font-bold text-ink">Create Game Room</h2>
              <p className="text-ink-muted text-sm mt-1">Select a course and quiz to begin</p>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <label htmlFor="course-select" className="block text-sm font-medium text-ink-muted mb-1">Course</label>
            <select
              id="course-select"
              value={courseId}
              onChange={e => selectCourse(e.target.value ? Number(e.target.value) : '')}
              className="w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
            >
              <option value="">Select a course…</option>
              {courses.map(c => (
                <option key={c.id} value={c.id}>{c.name} — {c.semester}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="quiz-select" className="block text-sm font-medium text-ink-muted mb-1">Quiz</label>
            <select
              id="quiz-select"
              value={gameId}
              onChange={e => setGameId(e.target.value ? Number(e.target.value) : '')}
              disabled={!courseId}
              className="w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink disabled:opacity-50 focus-visible:outline-offset-2"
            >
              <option value="">{courseId ? 'Select a quiz…' : 'Select a course first'}</option>
              {courseGames.map(g => (
                <option key={g.id} value={g.id}>{g.title}</option>
              ))}
            </select>
            {courseId !== '' && courseGames.length === 0 && (
              <p className="text-ink-muted text-xs mt-1">This course has no quizzes yet. <Link className="text-ink underline" to="/games">Create a game</Link></p>
            )}
          </div>
          <label className="flex items-start gap-2 text-sm text-ink-muted">
            <input
              type="checkbox"
              checked={allowGuests}
              onChange={e => setAllowGuests(e.target.checked)}
              className="mt-0.5 rounded"
            />
            <span>
              Allow guests
              <span className="block text-xs text-ink-muted">
                Anyone with the room code can join without an account. Leave off to limit the
                room to students in this course.
              </span>
            </span>
          </label>
          {error && <p role="alert" className="text-danger text-sm">{error}</p>}
          <Button
            className="w-full"
            size="lg"
            onClick={createRoom}
            disabled={!courseId || !gameId || loading || initialLoading}
          >
            {loading ? 'Creating room…' : 'Create Room'}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
