import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { sessionDate, type SessionItem } from '../types/management';

interface Props {
  session: SessionItem;
  busy: boolean;
  downloading: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
  onDownload: () => void;
}

export default function SessionDeleteDialog({ session, busy, downloading, error, onCancel, onConfirm, onDownload }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const codeId = useId();
  const [code, setCode] = useState('');
  const strong = session.status === 'COMPLETED' || session.status === 'IN_PROGRESS';
  const allowed = session.can_delete && (!strong || code === session.room_code);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);

  return <dialog ref={dialogRef} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}
    className="w-[calc(100%_-_2rem)] max-w-lg max-h-[90vh] overflow-y-auto rounded-xl border-2 border-edge bg-canvas p-6 text-ink shadow-pop backdrop:bg-scrim">
    <h2 id={titleId} className="text-xl font-semibold">Delete this session?</h2>
    <dl className="my-4 space-y-2 text-sm">
      <div><dt className="text-ink-muted">Game</dt><dd>{session.game_title}</dd></div>
      <div><dt className="text-ink-muted">Course</dt><dd>{session.course_name} — {session.course_semester}</dd></div>
      <div><dt className="text-ink-muted">Date</dt><dd>{sessionDate(session.created_at)}</dd></div>
      <div><dt className="text-ink-muted">Players</dt><dd>{session.player_count}</dd></div>
      <div><dt className="text-ink-muted">Room</dt><dd className="font-mono">{session.room_code}</dd></div>
    </dl>
    <p className="text-danger">All players’ scores for this session will be permanently deleted and cannot be recovered.</p>
    {session.status === 'IN_PROGRESS' && <p className="mt-3 text-warning">This game may still be running. Deleting it does not notify connected players or stop the game; their screens will stop updating and may show errors.</p>}
    {strong && <div className="my-4 space-y-3">
      <Button variant="outline" disabled={downloading || busy} onClick={onDownload}>
        {downloading ? 'Downloading…' : 'Download scores (CSV)'}
      </Button>
      <label htmlFor={codeId} className="block text-sm">Type <span className="font-mono font-bold">{session.room_code}</span> exactly to confirm deletion.</label>
      <Input id={codeId} aria-label="Room code confirmation" autoComplete="off" spellCheck={false} value={code} onChange={event => setCode(event.target.value)} disabled={busy} />
    </div>}
    {error && <p role="alert" className="my-3 text-danger text-sm">{error}</p>}
    <div className="mt-5 flex justify-end gap-3">
      <Button autoFocus variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      <Button variant="destructive" disabled={!allowed || busy} onClick={() => { if (allowed && !busy) onConfirm(); }}>
        {busy ? 'Deleting…' : 'Delete session'}
      </Button>
    </div>
  </dialog>;
}
