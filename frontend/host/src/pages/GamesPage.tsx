import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, List, Upload, Trash2, Pencil } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';

import type { Course, Game } from '../types/management';

const selectClass =
  'w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-ink text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2';

export default function GamesPage() {
  const [games, setGames] = useState<Game[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<number | null>(null);
  const [filterCourse, setFilterCourse] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [courseId, setCourseId] = useState('');
  const [importCourseId, setImportCourseId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [maxPlayers, setMaxPlayers] = useState('150');
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingGame, setEditingGame] = useState<Game | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editMaxPlayers, setEditMaxPlayers] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  async function load() {
    try {
      const [data, cs] = await Promise.all([
        api.get<Game[]>('/host/games?include_archived=true'),
        api.get<Course[]>('/game/my-courses'),
      ]);
      setGames(data);
      setCourses(cs);
    } catch (err) {
      setGames([]);
      setCourses([]);
      setError(err instanceof Error ? err.message : 'Failed to load games');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!courseId) return;
    setSaving(true);
    setError('');
    try {
      await api.post('/host/games', {
        title,
        description,
        max_players: Number(maxPlayers),
        course_id: Number(courseId),
      });
      setTitle(''); setDescription(''); setMaxPlayers('150'); setCourseId('');
      setShowForm(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create game');
    } finally {
      setSaving(false);
    }
  }

  function startEdit(g: Game) {
    if (g.is_played || g.archived_at || g.is_live) return;
    setShowForm(false);
    setEditingGame(g);
    setEditTitle(g.title);
    setEditDescription(g.description);
    setEditMaxPlayers(String(g.max_players));
  }

  async function handleEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingGame || editingGame.is_played || editingGame.archived_at || editingGame.is_live) return;
    setEditSaving(true);
    setError('');
    try {
      await api.put(`/host/games/${editingGame.id}`, {
        title: editTitle,
        description: editDescription,
        max_players: Number(editMaxPlayers),
      });
      setEditingGame(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update game');
      if (err instanceof ApiError && [403, 409].includes(err.status)) { setEditingGame(null); await load(); }
    } finally {
      setEditSaving(false);
    }
  }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !importCourseId) return;
    setImporting(true);
    setError('');
    try {
      if (file.size > 32 * 1024 * 1024) throw new Error('Game bundles must be no larger than 32 MiB.');
      const result = await api.postBytes<{ game_id: number }>(`/host/games/import?course_id=${encodeURIComponent(importCourseId)}`, file, 'application/json');
      await load();
      navigate(`/games/${result.game_id}/questions`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function gameAction(game: Game, action: 'delete' | 'archive' | 'duplicate' | 'export') {
    if (action === 'delete' && (game.is_played || game.archived_at || game.is_live)) return;
    if (action === 'archive' && (!game.is_played || game.archived_at || game.is_live)) return;
    if (action === 'delete' && !confirm(`Delete “${game.title}” and its ${game.session_count} sessions? This cannot be undone.`)) return;
    if (action === 'archive' && !confirm(`Archive “${game.title}”? Its sessions and scores will be kept.`)) return;
    setBusy(game.id);
    setError('');
    try {
      if (action === 'export') await api.download(`/host/games/${game.id}/export`);
      else if (action === 'duplicate') {
        const copy = await api.post<Game>(`/host/games/${game.id}/duplicate`);
        navigate(`/games/${copy.id}/questions`);
      } else {
        if (action === 'delete') await api.delete(`/host/games/${game.id}`);
        else await api.post(`/host/games/${game.id}/archive`);
        await load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Game action failed');
      if (err instanceof ApiError && [403, 409].includes(err.status)) await load();
    } finally { setBusy(null); }
  }

  const visibleGames = games.filter(game => !filterCourse || game.course_id === Number(filterCourse));
  const activeGames = visibleGames.filter(game => !game.archived_at);
  const archivedGames = visibleGames.filter(game => game.archived_at);

  function gameRow(g: Game) {
    const course = courses.find(c => c.id === g.course_id);
    return <Card key={g.id} className="flex flex-wrap items-center justify-between gap-4 p-5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-semibold text-ink break-words">{g.title}</h2>
          {g.is_live && <span className="rounded-full bg-warning-soft text-warning px-2 py-1 text-xs">Live room {g.live_room_code}</span>}
          {g.is_played && <span className="rounded-full bg-warning-soft text-warning px-2 py-1 text-xs">Played / locked</span>}
          {g.archived_at && <span className="rounded-full bg-surface-muted text-ink px-2 py-1 text-xs">Archived</span>}
        </div>
        {g.description && <p className="text-ink-muted text-sm mt-1 break-words">{g.description}</p>}
        <p className="text-ink-muted text-sm mt-1">{course ? `${course.name} — ${course.semester}` : `Course ${g.course_id}`} · Max {g.max_players} players</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {!g.is_played && !g.archived_at && !g.is_live && <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => startEdit(g)}><Pencil size={14} className="mr-1" />Edit</Button>}
        <Button variant="outline" size="sm" onClick={() => navigate(`/games/${g.id}/questions`)}><List size={14} className="mr-1" />{g.is_played || g.archived_at || g.is_live ? 'View questions' : 'Questions'}</Button>
        <Button variant="outline" size="sm" onClick={() => navigate(`/games/${g.id}/questions?images=1`)}>Images</Button>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void gameAction(g, 'duplicate')}>Duplicate</Button>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void gameAction(g, 'export')}>Export</Button>
        {!g.archived_at && !g.is_live && (g.is_played ?
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void gameAction(g, 'archive')}>Archive</Button> :
          <Button variant="destructive" size="sm" disabled={busy !== null} onClick={() => void gameAction(g, 'delete')}><Trash2 size={14} className="mr-1" />Delete</Button>)}
      </div>
    </Card>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-bold text-ink">Games</h1>
        <div className="flex flex-wrap gap-2 items-center">
          <select
            aria-label="Course to import into"
            className="rounded-lg border-2 border-edge bg-surface px-2 py-1.5 text-ink text-sm"
            value={importCourseId}
            onChange={(e) => setImportCourseId(e.target.value)}
          >
            <option value="">Import into course…</option>
            {courses.map((c) => (
              <option key={c.id} value={c.id}>{c.name} — {c.semester}</option>
            ))}
          </select>
          <input ref={fileRef} type="file" aria-label="Game bundle" accept=".json" className="hidden" onChange={handleImport} />
          <Button
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
            disabled={importing || !importCourseId}
            title={importCourseId ? undefined : 'Choose a course first'}
          >
            <Upload size={14} className="mr-1" />
            {importing ? 'Importing\u2026' : 'Import JSON'}
          </Button>
          <Button size="sm" disabled={!courses.length || loading} onClick={() => { setShowForm(!showForm); setEditingGame(null); }}>
            <Plus size={16} className="mr-1" /> New Game
          </Button>
        </div>
      </div>

      {error && <p role="alert" className="text-danger text-sm">{error}</p>}

      {showForm && (
        <Card className="mb-6">
          <CardHeader><h3 className="text-lg font-semibold text-ink">Create Game</h3></CardHeader>
          <CardContent>
            <form onSubmit={handleCreate} className="space-y-3">
              <div>
                <label htmlFor="new-game-course" className="block text-xs text-ink-muted mb-1">
                  Course (cannot be changed later)
                </label>
                <select
                  id="new-game-course"
                  className={selectClass}
                  value={courseId}
                  onChange={(e) => setCourseId(e.target.value)}
                  required
                >
                  <option value="">Select a course…</option>
                  {courses.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} — {c.semester}</option>
                  ))}
                </select>
              </div>
              <Input aria-label="Title" maxLength={255} placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} required />
              <textarea
                aria-label="Description" maxLength={5000} placeholder="Description (optional)"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-ink placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2 resize-none"
                rows={3}
              />
              <div>
                <label className="block text-xs text-ink-muted mb-1">Max players</label>
                <Input
                  aria-label="Max players" required type="number"
                  value={maxPlayers}
                  onChange={(e) => setMaxPlayers(e.target.value)}
                  min="1"
                  max="500"
                />
              </div>
              <div className="flex gap-3">
                <Button type="submit" disabled={saving || !courseId}>{saving ? 'Creating\u2026' : 'Create'}</Button>
                <Button type="button" variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {editingGame && (
        <Card className="mb-6">
          <CardHeader><h3 className="text-lg font-semibold text-ink">Edit Game</h3></CardHeader>
          <CardContent>
            <form onSubmit={handleEdit} className="space-y-3">
              <Input aria-label="Title" maxLength={255} placeholder="Title" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} required />
              <textarea
                aria-label="Description" maxLength={5000} placeholder="Description (optional)"
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                className="w-full rounded-lg border-2 border-edge bg-surface px-3 py-2 text-ink placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2 resize-none"
                rows={3}
              />
              <div>
                <label className="block text-xs text-ink-muted mb-1">Max players</label>
                <Input
                  aria-label="Max players" required type="number"
                  value={editMaxPlayers}
                  onChange={(e) => setEditMaxPlayers(e.target.value)}
                  min="1"
                  max="500"
                />
              </div>
              <div className="flex gap-3">
                <Button type="submit" disabled={editSaving}>{editSaving ? 'Saving\u2026' : 'Save'}</Button>
                <Button type="button" variant="ghost" onClick={() => setEditingGame(null)}>Cancel</Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <div className="max-w-sm">
        <label htmlFor="game-course-filter" className="block text-sm text-ink-muted mb-1">Filter by course</label>
        <select id="game-course-filter" className={selectClass} value={filterCourse} onChange={e => setFilterCourse(e.target.value)}>
          <option value="">All my courses</option>
          {courses.map(c => <option key={c.id} value={c.id}>{c.name} — {c.semester}</option>)}
        </select>
      </div>
      {loading ? <p role="status" className="text-ink-muted">Loading games…</p> : <>
        {courses.length === 0 && <p className="text-ink-muted">No courses available. Ask an administrator for HOST access.</p>}
        <div className="space-y-3">{activeGames.length ? activeGames.map(gameRow) : <p className="text-ink-muted">No active games in these courses.</p>}</div>
        <details className="rounded-xl border-2 border-edge p-4">
          <summary className="cursor-pointer font-semibold">Archived games ({archivedGames.length})</summary>
          <div className="space-y-3 mt-4">{archivedGames.length ? archivedGames.map(gameRow) : <p className="text-ink-muted">No archived games.</p>}</div>
        </details>
      </>}
    </div>
  );
}
