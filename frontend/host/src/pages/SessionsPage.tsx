import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileText, Trash2, ChevronDown, ChevronUp } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Input } from '../components/ui/input';

import SessionDeleteDialog from '../components/SessionDeleteDialog';
import { sessionDate, type Course, type SessionItem } from '../types/management';

type StatusFilter = 'ALL' | 'LOBBY' | 'IN_PROGRESS' | 'COMPLETED' | 'ABANDONED';

interface ExportOptions {
  format: 'canvas' | 'raw';
  title: string;
  assignmentId: string;
  sisDomain: string;
  rosterOnly: boolean;
  perQuestion: boolean;
}

const STATUS_COLORS: Record<string, string> = {
  LOBBY: 'bg-surface-muted text-ink-muted',
  IN_PROGRESS: 'bg-success-soft text-success',
  COMPLETED: 'bg-brand-soft text-ink',
  ABANDONED: 'bg-danger-soft text-danger',
};

function statusLabel(s: string) {
  if (s === 'IN_PROGRESS') return 'In Progress';
  return s.charAt(0) + s.slice(1).toLowerCase();
}

export default function SessionsPage() {
  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState('');
  const [deleting, setDeleting] = useState(false);
  const requestId = useRef(0);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [exportOpts, setExportOpts] = useState<Record<string, ExportOptions>>({});
  const [downloading, setDownloading] = useState<string | null>(null);
  const [reportLoading, setReportLoading] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter !== 'ALL') params.set('status', statusFilter);
      if (courseId) params.set('course_id', courseId);
      const data = await api.get<SessionItem[]>(`/host/sessions${params.size ? `?${params}` : ''}`);
      if (current === requestId.current) setSessions(data);
    } catch (err) {
      if (current === requestId.current) {
        setSessions([]);
        setError(err instanceof Error ? err.message : 'Failed to load sessions');
      }
    } finally { if (current === requestId.current) setLoading(false); }
  }, [courseId, statusFilter]);

  useEffect(() => {
    setError('');
    setConfirmDelete(null);
    void load();
    return () => { ++requestId.current; };
  }, [load]);
  useEffect(() => {
    let current = true;
    api.get<Course[]>('/game/my-courses').then(data => { if (current) setCourses(data); })
      .catch(err => { if (current) setError(err instanceof Error ? err.message : 'Failed to load courses'); });
    return () => { current = false; };
  }, []);

  function getOpts(sessionId: string, gameTitle: string): ExportOptions {
    return exportOpts[sessionId] ?? {
      format: 'canvas',
      title: gameTitle,
      assignmentId: '',
      sisDomain: 'wisc.edu',
      rosterOnly: true,
      perQuestion: false,
    };
  }

  function setOpt<K extends keyof ExportOptions>(sessionId: string, gameTitle: string, key: K, val: ExportOptions[K]) {
    setExportOpts((prev) => ({
      ...prev,
      [sessionId]: { ...getOpts(sessionId, gameTitle), [key]: val },
    }));
  }

  async function handleExport(session: SessionItem, raw = false) {
    const opts = getOpts(session.session_id, session.game_title);
    setDownloading(session.session_id);
    setError('');
    try {
      const format = raw ? 'raw' : opts.format;
      const params = new URLSearchParams({ format });
      if (format === 'canvas') {
        const columnTitle = opts.assignmentId.trim()
          ? `${opts.title} (${opts.assignmentId.trim()})`
          : opts.title;
        if (columnTitle) params.set('title', columnTitle);
        params.set('sis_domain', opts.sisDomain);
        params.set('roster_only', String(opts.rosterOnly));
        params.set('per_question', String(opts.perQuestion));
      }
      await api.download(`/host/sessions/${session.session_id}/export?${params}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setDownloading(null);
    }
  }

  async function handleReport(sessionId: string) {
    setReportLoading(sessionId);
    setError('');
    try {
      await api.download(`/host/sessions/${sessionId}/report`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Report download failed');
    } finally {
      setReportLoading(null);
    }
  }

  async function handleDelete(session: SessionItem) {
    if (!session.can_delete || deleting) return;
    setDeleting(true);
    setError('');
    try {
      await api.delete(`/game/sessions/${session.session_id}?expected_status=${session.status}`);
      setSessions(prev => prev.filter(s => s.session_id !== session.session_id));
      setConfirmDelete(null);
      setExpandedId(null);
    } catch (err) {
      setConfirmDelete(null);
      if (err instanceof ApiError && (err.status === 403 || err.status === 409)) await load();
      setError(err instanceof Error ? err.message : 'Delete failed');
    } finally { setDeleting(false); }
  }

  const deleteSession = sessions.find(s => s.session_id === confirmDelete && s.can_delete);

  const filters: StatusFilter[] = ['ALL', 'IN_PROGRESS', 'COMPLETED', 'LOBBY', 'ABANDONED'];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink">Sessions</h1>
        {/* Status filter tabs */}
        <div className="flex flex-wrap gap-1 bg-surface rounded-lg p-1">
          {filters.map((f) => (
            <button
              key={f}
              aria-pressed={statusFilter === f}
              onClick={() => setStatusFilter(f)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                statusFilter === f
                  ? 'bg-brand text-brand-on'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              {f === 'ALL' ? 'All' : f === 'IN_PROGRESS' ? 'In Progress' : statusLabel(f)}
            </button>
          ))}
        </div>
      </div>

      <div className="max-w-sm">
        <label htmlFor="session-course" className="block text-sm text-ink-muted mb-1">Filter by course</label>
        <select id="session-course" value={courseId} onChange={e => setCourseId(e.target.value)} className="w-full rounded-lg border-2 border-edge bg-surface px-3 py-2">
          <option value="">All my courses</option>
          {courses.map(c => <option key={c.id} value={c.id}>{c.name} — {c.semester}</option>)}
        </select>
      </div>
      {error && <p role="alert" className="text-danger text-sm">{error}</p>}
      {deleteSession && <SessionDeleteDialog key={deleteSession.session_id} session={deleteSession}
        busy={deleting} downloading={downloading === deleteSession.session_id} error={error}
        onCancel={() => setConfirmDelete(null)} onConfirm={() => void handleDelete(deleteSession)}
        onDownload={() => void handleExport(deleteSession, true)} />}


      {loading ? (
        <p className="text-ink-muted">Loading…</p>
      ) : sessions.length === 0 ? (
        <p className="text-ink-muted">No sessions found.</p>
      ) : (
        <div className="space-y-2">
          {sessions.map((s) => {
            const isExpanded = expandedId === s.session_id;
            const opts = getOpts(s.session_id, s.game_title);
            const isDownloading = downloading === s.session_id;

            return (
              <Card key={s.session_id} className="overflow-hidden">
                {/* Session row */}
                <div className="flex flex-wrap items-center gap-4 px-5 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-ink">{s.game_title}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[s.status] ?? 'bg-surface-muted text-ink-muted'}`}>
                        {statusLabel(s.status)}
                      </span>
                    </div>
                    <p className="text-ink-muted text-sm mt-0.5">
                      {s.course_name} · {s.course_semester}
                      {s.host_display_name && <span className="text-ink-muted"> · {s.host_display_name}</span>}
                    </p>
                    <p className="text-ink-muted text-xs mt-0.5">
                      Room <span className="font-mono text-ink-muted">{s.room_code}</span>
                      {' · '}{s.player_count} player{s.player_count !== 1 ? 's' : ''}
                      {' · '}{sessionDate(s.created_at)}
                      {s.completed_at && <span> → {sessionDate(s.completed_at)}</span>}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={reportLoading === s.session_id}
                      onClick={() => void handleReport(s.session_id)}
                      title="Download standalone HTML report"
                    >
                      <FileText size={13} className="mr-1" />
                      {reportLoading === s.session_id ? 'Building…' : 'Report'}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedId(isExpanded ? null : s.session_id)}
                    >
                      <Download size={13} className="mr-1" /> Export
                      {isExpanded ? <ChevronUp size={12} className="ml-1" /> : <ChevronDown size={12} className="ml-1" />}
                    </Button>
                    {s.can_delete && <Button size="sm" variant="destructive" disabled={deleting}
                      onClick={() => { setError(''); setConfirmDelete(s.session_id); }}>
                      <Trash2 size={13} className="mr-1" />Delete
                    </Button>}
                  </div>
                </div>

                {/* Export options panel */}
                {isExpanded && (
                  <div className="border-t border-divider bg-surface px-5 py-4 space-y-4">
                    {/* Format selector */}
                    <div>
                      <p className="text-xs text-ink-muted mb-2 font-medium uppercase tracking-wider">Export format</p>
                      <div className="flex gap-2">
                        {(['canvas', 'raw'] as const).map((fmt) => (
                          <button
                            key={fmt}
                            aria-pressed={opts.format === fmt}
                            onClick={() => setOpt(s.session_id, s.game_title, 'format', fmt)}
                            className={`px-4 py-2 rounded-lg text-sm font-medium border-2 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2 ${
                              opts.format === fmt
                                ? 'bg-brand border-edge text-brand-on'
                                : 'border-edge text-ink-muted hover:bg-surface-muted hover:text-ink'
                            }`}
                          >
                            {opts.format === fmt && <span aria-hidden="true">✓ </span>}{fmt === 'canvas' ? 'Canvas Gradebook' : 'Raw CSV'}
                          </button>
                        ))}
                      </div>
                    </div>

                    {opts.format === 'canvas' && (
                      <>
                        {/* Assignment title + ID */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <label className="block text-xs text-ink-muted mb-1">Assignment name</label>
                            <Input
                              aria-label="Assignment name" value={opts.title}
                              onChange={(e) => setOpt(s.session_id, s.game_title, 'title', e.target.value)}
                              placeholder="Quiz title…"
                              className="text-sm"
                            />
                          </div>
                          <div>
                            <label className="block text-xs text-ink-muted mb-1">
                              Canvas assignment ID
                              <span className="text-ink-muted ml-1">(optional)</span>
                            </label>
                            <Input
                              aria-label="Canvas assignment ID" value={opts.assignmentId}
                              onChange={(e) => setOpt(s.session_id, s.game_title, 'assignmentId', e.target.value)}
                              placeholder="e.g. 12345"
                              className="text-sm font-mono"
                            />
                          </div>
                        </div>
                        {/* Column header preview */}
                        <p className="text-ink-muted text-xs -mt-2">
                          Column header preview:{' '}
                          <span className="font-mono text-ink-muted">
                            {opts.assignmentId.trim()
                              ? `${opts.title} (${opts.assignmentId.trim()})`
                              : opts.title || '—'}
                          </span>
                        </p>
                        {/* SIS domain */}
                        <div className="max-w-xs">
                          <label className="block text-xs text-ink-muted mb-1">
                            SIS Login ID domain
                            <span className="text-ink-muted ml-1">(appended to netid)</span>
                          </label>
                          <Input
                            aria-label="SIS Login ID domain" value={opts.sisDomain}
                            onChange={(e) => setOpt(s.session_id, s.game_title, 'sisDomain', e.target.value)}
                            placeholder="wisc.edu"
                            className="text-sm font-mono"
                          />
                          <p className="text-ink-muted text-xs mt-1">
                            Preview: <span className="font-mono">jsmith{opts.sisDomain ? `@${opts.sisDomain}` : ''}</span>
                          </p>
                        </div>

                        {/* Canvas options */}
                        <div className="space-y-2">
                          <label className="flex items-center gap-2 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={opts.rosterOnly}
                              onChange={(e) => setOpt(s.session_id, s.game_title, 'rosterOnly', e.target.checked)}
                              className="rounded border-edge accent-brand"
                            />
                            <span className="text-sm text-ink-muted">
                              Roster-matched players only
                              <span className="text-ink-muted ml-1 text-xs">(skip guests and local accounts without a netid)</span>
                            </span>
                          </label>
                          <label className="flex items-center gap-2 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={opts.perQuestion}
                              onChange={(e) => setOpt(s.session_id, s.game_title, 'perQuestion', e.target.checked)}
                              className="rounded border-edge accent-brand"
                            />
                            <span className="text-sm text-ink-muted">
                              Per-question breakdown
                              <span className="text-ink-muted ml-1 text-xs">(one column per question, otherwise total only)</span>
                            </span>
                          </label>
                        </div>
                      </>
                    )}

                    {opts.format === 'raw' && (
                      <p className="text-ink-muted text-xs">
                        Raw CSV includes all players, per-question scores, and totals.
                      </p>
                    )}

                    <Button
                      onClick={() => void handleExport(s)}
                      disabled={isDownloading}
                      size="sm"
                    >
                      <Download size={13} className="mr-1.5" />
                      {isDownloading ? 'Downloading…' : 'Download CSV'}
                    </Button>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
