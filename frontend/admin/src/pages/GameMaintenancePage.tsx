import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { appUrl } from '../lib/appLinks';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';

interface Course { id: number; name: string; semester: string }
interface Game {
  id: number;
  title: string;
  description: string;
  course_id: number | null;
  archived_at: string | null;
  is_played: boolean;
  session_count: number;
}

export default function GameMaintenancePage() {
  const [unassigned, setUnassigned] = useState<Game[]>([]);
  const [archived, setArchived] = useState<Game[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [choices, setChoices] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setLoading(true);
    try {
      const [us, ar, cs] = await Promise.all([
        api.get<Game[]>('/admin/games?unassigned=true'),
        api.get<Game[]>('/admin/games?archived=true'),
        api.get<Course[]>('/admin/courses'),
      ]);
      if (current !== requestId.current) return;
      setUnassigned(us);
      setArchived(ar);
      setCourses(cs);
      setChoices({});
    } catch (err) {
      if (current !== requestId.current) return;
      // Do not leave maintenance actions enabled after a denied/failed refresh.
      setUnassigned([]);
      setArchived([]);
      setCourses([]);
      setError(err instanceof Error ? err.message : 'Failed to load games');
    } finally {
      if (current === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { ++requestId.current; };
  }, [load]);

  async function act(game: Game, action: 'assign' | 'unarchive' | 'delete') {
    if (busy !== null || loading) return;
    const courseId = choices[game.id];
    if (action === 'assign' && (game.course_id !== null || !courseId)) return;
    if (action !== 'assign' && !game.archived_at) return;
    setBusy(game.id);
    setError('');
    setSuccess('');
    try {
      if (action === 'assign') {
        await api.put(`/admin/games/${game.id}/course`, { course_id: Number(courseId) });
        setSuccess(`Course assigned to “${game.title}”.`);
      } else if (action === 'unarchive') {
        await api.post(`/admin/games/${game.id}/unarchive`);
        setSuccess(`“${game.title}” unarchived. Played content remains locked.`);
      } else {
        // Refresh the impact count before presenting the irreversible confirmation.
        const current = await api.get<Game>(`/admin/games/${game.id}`);
        if (!current.archived_at) {
          await load();
          setError('This game is no longer archived. Review the updated list.');
          return;
        }
        if (!window.confirm(`Permanently delete “${current.title}”? This deletes ${current.session_count} sessions and all their scores, as well as the game and its questions. This cannot be undone.`)) return;
        await api.delete(`/admin/games/${game.id}`);
        setSuccess(`“${current.title}” permanently deleted.`);
      }
      await load();
    } catch (err) {
      if (err instanceof ApiError && [403, 404, 409].includes(err.status)) await load();
      setError(err instanceof Error ? err.message : 'Game maintenance failed');
    } finally { setBusy(null); }
  }

  function summary(game: Game) {
    const course = courses.find(c => c.id === game.course_id);
    return <div className="min-w-0 flex-1">
      <h3 className="font-semibold text-ink break-words">{game.title}</h3>
      {game.description && <p className="text-sm text-ink-muted mt-1 break-words">{game.description}</p>}
      <p className="text-sm text-ink-muted mt-1">
        {game.course_id === null ? 'No course assigned' : course ? `${course.name} — ${course.semester}` : `Course ${game.course_id}`}
        {' · '}{game.session_count} session{game.session_count === 1 ? '' : 's'}
      </p>
      <div className="flex flex-wrap gap-2 mt-2 text-xs">
        {game.is_played && <span className="rounded-full bg-warning-soft px-2 py-1 text-warning">Played / locked</span>}
        {game.archived_at && <span className="rounded-full bg-surface-muted px-2 py-1 text-ink">Archived</span>}
      </div>
    </div>;
  }

  const disabled = loading || busy !== null;
  return <div className="p-8 max-w-5xl space-y-8">
    <header>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold text-ink">Games (maintenance)</h2>
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => { setError(''); setSuccess(''); void load(); }}>Refresh</Button>
      </div>
      <p className="mt-2 text-sm text-ink-muted">Assign legacy games to courses and manage archived games. Create and edit games in <a href={appUrl('host', '/games')} className="underline text-ink">Host tools</a>.</p>
    </header>
    {error && <p role="alert" className="text-danger text-sm">{error}</p>}
    {success && <p role="status" className="text-success text-sm">{success}</p>}
    {loading ? <p role="status" className="text-ink-muted">Loading games…</p> : <>
      <section aria-labelledby="unassigned-heading" className="space-y-3">
        <h2 id="unassigned-heading" className="text-lg font-semibold">Unassigned games ({unassigned.length})</h2>
        <p className="text-sm text-ink-muted">These games cannot run until a course is assigned. Assignment is permanent; existing sessions keep their original courses.</p>
        {unassigned.length > 0 && courses.length === 0 && <p className="text-warning text-sm">Create a course in Courses before assigning games.</p>}
        {unassigned.length === 0 && <p className="text-ink-muted text-sm">No unassigned games.</p>}
        {unassigned.map(game => <Card key={game.id} className="flex flex-wrap items-center gap-4 p-5 shadow-none border border-divider rounded-lg text-sm">
          {summary(game)}
          <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); void act(game, 'assign'); }}>
            <div>
              <label htmlFor={`course-${game.id}`} className="block text-xs text-ink-muted mb-1">Course for {game.title}</label>
              <select id={`course-${game.id}`} required disabled={disabled || courses.length === 0}
                value={choices[game.id] ?? ''} onChange={event => setChoices(prev => ({ ...prev, [game.id]: event.target.value }))}
                className="max-w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2">
                <option value="">Select a course…</option>
                {courses.map(course => <option key={course.id} value={course.id}>{course.name} — {course.semester}</option>)}
              </select>
            </div>
            <Button size="sm" type="submit" disabled={disabled || !choices[game.id]}>Assign course</Button>
          </form>
        </Card>)}
      </section>
      <section aria-labelledby="archived-heading" className="space-y-3">
        <h2 id="archived-heading" className="text-lg font-semibold">Archived games ({archived.length})</h2>
        <p className="text-sm text-ink-muted">Unarchiving preserves sessions and scores. Played games remain locked; use Duplicate in Host tools to edit a copy.</p>
        {archived.length === 0 && <p className="text-ink-muted text-sm">No archived games.</p>}
        {archived.map(game => <Card key={game.id} className="flex flex-wrap items-center gap-4 p-5 shadow-none border border-divider rounded-lg text-sm">
          {summary(game)}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => void act(game, 'unarchive')}>Unarchive</Button>
            <Button variant="destructive" size="sm" disabled={disabled} onClick={() => void act(game, 'delete')}>Delete permanently</Button>
          </div>
        </Card>)}
      </section>
    </>}
    {busy !== null && <p role="status" className="text-ink-muted text-sm">Updating game…</p>}
  </div>;
}
