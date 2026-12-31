import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronUp, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { appUrl } from '../lib/appLinks';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { attachmentInput, type ImageAttachment, type QuestionMedia } from '../../../shared/media';
import MapQuestionForm, { MapQuestionSummary, type MapQuestionPayload } from '../components/MapQuestionForm';
import {
  RANKING_MAX_ITEM_LENGTH, RANKING_MAX_ITEMS, RANKING_MIN_ITEMS, RANKING_TIME_LIMIT,
  buildRankingPayload, rankingItemsError, rankingItemsInOrder, type RankingGrading,
} from '../../../shared/ranking';

// Admin authors ranking and map questions here; other types remain in Host tools.

interface Game {
  id: number;
  title: string;
  course_id: number | null;
  archived_at: string | null;
  is_played: boolean;
  is_live: boolean;
}

interface Question {
  id: number;
  type: string;
  grading_type: RankingGrading;
  prompt: string;
  config: Record<string, unknown>;
  answer_data: Record<string, unknown>;
  time_limit_seconds: number;
  points_value: number;
  order_index: number;
  content_revision: number;
  media?: QuestionMedia;
}

interface RankingDraft {
  expectedRevision?: number;
  promptImage?: ImageAttachment;
  grading: RankingGrading;
  prompt: string;
  items: string[];
  timeLimitSeconds: number;
  pointsValue: number;
}

const TYPE_LABELS: Record<string, string> = {
  multiple_choice: 'Multiple choice',
  true_false: 'True / False',
  fill_in_the_blank: 'Fill in the blank',
  multi_select: 'Multi-select',
  ranking: 'Ranking',
  map_selection: 'Map selection',
};

const newDraft = (): RankingDraft => ({
  grading: 'ACCURACY',
  prompt: '',
  items: Array(RANKING_MIN_ITEMS).fill(''),
  timeLimitSeconds: RANKING_TIME_LIMIT,
  pointsValue: 1,
});

function questionToDraft(q: Question): RankingDraft {
  return {
    expectedRevision: q.content_revision,
    promptImage: q.media?.prompt,
    grading: q.grading_type,
    prompt: q.prompt,
    items: rankingItemsInOrder(q.config, q.answer_data),
    timeLimitSeconds: q.time_limit_seconds,
    pointsValue: q.points_value,
  };
}

function draftToPayload(draft: RankingDraft) {
  return {
    ...(draft.expectedRevision === undefined ? {} : { expected_revision: draft.expectedRevision }),
    type: 'ranking',
    grading_type: draft.grading,
    prompt: draft.prompt,
    ...buildRankingPayload(draft.items, draft.grading),
    time_limit_seconds: draft.timeLimitSeconds,
    points_value: draft.pointsValue,
    // Images are attached in Host tools; keep an existing prompt image on save.
    media: draft.promptImage ? { prompt: attachmentInput(draft.promptImage) } : {},
  };
}

const selectClass = 'w-full rounded-xl border-2 border-edge bg-surface px-3 py-2 text-sm text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2';

function RankingForm({ initial, title, saving, onSave, onCancel }: {
  initial: RankingDraft;
  title: string;
  saving: boolean;
  onSave: (payload: ReturnType<typeof draftToPayload>) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [validation, setValidation] = useState('');

  function set<K extends keyof RankingDraft>(key: K, value: RankingDraft[K]) {
    setDraft(prev => ({ ...prev, [key]: value }));
  }

  function moveItem(index: number, direction: -1 | 1) {
    const items = [...draft.items];
    const target = index + direction;
    [items[index], items[target]] = [items[target], items[index]];
    set('items', items);
  }

  return <form aria-label={title} className="space-y-4" onSubmit={event => {
    event.preventDefault();
    if (saving) return;
    const problem = rankingItemsError(draft.items);
    if (problem) { setValidation(problem); return; }
    setValidation('');
    onSave(draftToPayload(draft));
  }}>
    <h3 className="font-semibold text-ink">{title}</h3>
    {validation && <p role="alert" className="text-danger text-sm">{validation}</p>}
    <fieldset disabled={saving} className="space-y-4">
      <div>
        <label htmlFor="ranking-grading" className="block text-xs text-ink-muted mb-1">Grading</label>
        <select id="ranking-grading" className={selectClass} value={draft.grading}
          onChange={event => set('grading', event.target.value as RankingGrading)}>
          <option value="ACCURACY">Accuracy (correct order earns points)</option>
          <option value="COMPLETENESS">Completeness (any order earns points)</option>
        </select>
      </div>
      <div>
        <label htmlFor="ranking-prompt" className="block text-xs text-ink-muted mb-1">Prompt</label>
        <textarea id="ranking-prompt" required maxLength={2000} rows={3} value={draft.prompt}
          onChange={event => set('prompt', event.target.value)}
          className="w-full resize-none rounded-xl border-2 border-edge bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
          placeholder="e.g. Order these planets from closest to farthest from the Sun" />
        <p className="text-ink-muted text-xs mt-1">State the direction, e.g. &lsquo;from most to least reactive&rsquo;. Slot 1 is the top.</p>
        {draft.promptImage && <p className="text-ink-muted text-xs mt-1">This question has a prompt image ({draft.promptImage.alt}). It is kept on save; change it in Host tools.</p>}
      </div>
      <div>
        <p id="ranking-items-label" className="block text-xs text-ink-muted mb-2">
          {draft.grading === 'ACCURACY' ? 'Items in correct order' : 'Items'}
        </p>
        <ol aria-labelledby="ranking-items-label" className="space-y-2">
          {draft.items.map((item, i) => <li key={i} className="flex items-center gap-2">
            <span className="w-5 text-right font-mono text-xs text-ink-muted">{i + 1}</span>
            <Input aria-label={`Item ${i + 1}`} placeholder={`Item ${i + 1}`} required
              maxLength={RANKING_MAX_ITEM_LENGTH} className="flex-1 text-sm" value={item}
              onChange={event => { const items = [...draft.items]; items[i] = event.target.value; set('items', items); }} />
            <Button type="button" variant="ghost" size="sm" aria-label={`Move item ${i + 1} up`} disabled={i === 0} onClick={() => moveItem(i, -1)}>
              <ChevronUp size={12} />
            </Button>
            <Button type="button" variant="ghost" size="sm" aria-label={`Move item ${i + 1} down`} disabled={i === draft.items.length - 1} onClick={() => moveItem(i, 1)}>
              <ChevronDown size={12} />
            </Button>
            {draft.items.length > RANKING_MIN_ITEMS && <Button type="button" variant="ghost" size="sm" aria-label={`Remove item ${i + 1}`}
              onClick={() => set('items', draft.items.filter((_, j) => j !== i))}>
              <Trash2 size={12} />
            </Button>}
          </li>)}
        </ol>
        {draft.items.length < RANKING_MAX_ITEMS && <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => set('items', [...draft.items, ''])}>
          <Plus size={12} className="mr-1" /> Add item
        </Button>}
        <p className="text-ink-muted text-xs mt-1">
          {RANKING_MIN_ITEMS}&ndash;{RANKING_MAX_ITEMS} unique items, up to {RANKING_MAX_ITEM_LENGTH} characters each. Players see them shuffled.{' '}
          {draft.grading === 'ACCURACY'
            ? 'Each pair in the wrong order costs points; a perfect order earns full points.'
            : 'Any order earns full points; the class’s orders are shown on the results screen.'}
        </p>
      </div>
      <div className="flex flex-wrap gap-4">
        <div>
          <label htmlFor="ranking-time" className="block text-xs text-ink-muted mb-1">Time limit (seconds)</label>
          <Input id="ranking-time" type="number" required min="2" max="300" className="w-28 text-sm"
            value={draft.timeLimitSeconds} onChange={event => set('timeLimitSeconds', Number(event.target.value))} />
        </div>
        <div>
          <label htmlFor="ranking-points" className="block text-xs text-ink-muted mb-1">Points value</label>
          <Input id="ranking-points" type="number" required min="0" max="100000" step="any" className="w-28 text-sm"
            value={draft.pointsValue} onChange={event => set('pointsValue', Number(event.target.value))} />
        </div>
      </div>
    </fieldset>
    <div className="flex gap-3">
      <Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save ranking question'}</Button>
      <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}

export default function QuestionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const gameId = Number(searchParams.get('game')) || null;
  const [games, setGames] = useState<Game[]>([]);
  const [game, setGame] = useState<Game | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<number | 'new-ranking' | 'new-map' | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const requestId = useRef(0);
  const gameGeneration = useRef(0);
  const readOnly = !game || game.is_played || !!game.archived_at || game.is_live;

  // Invalidate pending work as soon as navigation commits, including A → B → A.
  // Keep this separate from requestId: a save starts its own list reload.
  useLayoutEffect(() => () => {
    ++gameGeneration.current;
    ++requestId.current;
  }, [gameId]);

  useEffect(() => {
    api.get<Game[]>('/admin/games')
      .then(setGames)
      .catch(err => setError(err instanceof Error ? err.message : 'Failed to load games'));
  }, []);

  const load = useCallback(async () => {
    const current = ++requestId.current;
    if (gameId === null) { setGame(null); setQuestions([]); setLoading(false); return false; }
    setLoading(true);
    try {
      const [g, qs] = await Promise.all([
        api.get<Game>(`/admin/games/${gameId}`),
        api.get<Question[]>(`/admin/games/${gameId}/questions`),
      ]);
      if (current !== requestId.current) return false;
      setGame(g);
      setQuestions(qs);
      return true;
    } catch (err) {
      if (current !== requestId.current) return false;
      // No editing after a denied or failed read.
      setGame(null);
      setQuestions([]);
      setError(err instanceof Error ? err.message : 'Failed to load questions');
      return false;
    } finally {
      if (current === requestId.current) setLoading(false);
    }
  }, [gameId]);

  useEffect(() => {
    setEditing(null);
    setSaving(false);
    setSaveBlocked(false);
    setError('');
    void load();
  }, [load]);

  async function save(payload: ReturnType<typeof draftToPayload> | MapQuestionPayload) {
    if (readOnly || saving || saveBlocked || editing === null) return;
    const generation = gameGeneration.current;
    setSaving(true);
    setError('');
    try {
      if (typeof editing === 'string') {
        // New drafts carry no expected_revision, which QuestionCreate would reject.
        await api.post(`/admin/games/${gameId}/questions`, payload);
      } else {
        await api.put(`/admin/games/${gameId}/questions/${editing}`, payload);
      }
      if (generation !== gameGeneration.current) return;
      setEditing(null);
      await load();
    } catch (err) {
      if (generation !== gameGeneration.current) return;
      setError(err instanceof Error ? err.message : 'Failed to save question');
      // A 409 means the game was locked or the question changed elsewhere: stop saving
      // until the author reloads the latest version.
      if (err instanceof ApiError && err.status === 409) setSaveBlocked(true);
      if (err instanceof ApiError && [403, 404, 409].includes(err.status)) {
        const current = await api.get<Game>(`/admin/games/${gameId}`).catch(() => null);
        if (generation === gameGeneration.current) setGame(current);
      }
    } finally {
      if (generation === gameGeneration.current) setSaving(false);
    }
  }

  async function reloadLatest() {
    if (saving) return;
    const generation = gameGeneration.current;
    if (await load() && generation === gameGeneration.current) { setEditing(null); setSaveBlocked(false); setError(''); }
  }

  const editingQuestion = typeof editing === 'number' ? questions.find(q => q.id === editing) : undefined;
  const hostEditor = gameId === null ? '' : appUrl('host', `/games/${gameId}/questions`);

  return <div className="p-8 max-w-5xl space-y-6">
    <header>
      <h2 className="text-2xl font-bold text-ink">Questions</h2>
      <p className="mt-2 text-sm text-ink-muted">
        Create and edit ranking and map selection questions here. Other question types, images and question order are
        edited in <a href={gameId === null ? appUrl('host', '/games') : hostEditor} className="underline text-ink">Host tools</a>.
      </p>
    </header>

    <div className="max-w-md">
      <label htmlFor="questions-game" className="block text-xs text-ink-muted mb-1">Game</label>
      <select id="questions-game" className={selectClass} value={gameId ?? ''} disabled={saving}
        onChange={event => setSearchParams(event.target.value ? { game: event.target.value } : {})}>
        <option value="">Select a game…</option>
        {games.map(g => <option key={g.id} value={g.id}>
          {g.title}{g.archived_at ? ' (archived)' : g.course_id === null ? ' (no course)' : ''}
        </option>)}
      </select>
    </div>

    {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-danger text-sm">
      <span>{error}</span>
      {saveBlocked && <Button variant="outline" size="sm" disabled={saving} onClick={() => void reloadLatest()}>Reload latest</Button>}
    </div>}

    {gameId !== null && (loading ? <p role="status" className="text-ink-muted">Loading questions…</p> : game && <section aria-labelledby="questions-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="questions-heading" className="text-lg font-semibold">{game.title} ({questions.length} question{questions.length === 1 ? '' : 's'})</h3>
        {!readOnly && editing === null && <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={saveBlocked} onClick={() => setEditing('new-ranking')}>
            <Plus size={14} className="mr-1" /> Add ranking question
          </Button>
          <Button size="sm" disabled={saveBlocked} onClick={() => setEditing('new-map')}>
            <Plus size={14} className="mr-1" /> Add map question
          </Button>
        </div>}
      </div>
      {readOnly && <p role="status" className="rounded-xl bg-warning-soft px-3 py-2 text-sm text-warning">
        {game.is_live ? 'This game has a live room, so its questions are locked.'
          : game.archived_at ? 'This game is archived. Unarchive it in Games (maintenance) to edit.'
          : 'This game has been played, so its questions are locked. Use Duplicate in Host tools to edit a copy.'}
      </p>}

      {editing === 'new-ranking' && <Card className="p-5 shadow-none">
        <RankingForm initial={newDraft()} title="New ranking question" saving={saving}
          onSave={payload => void save(payload)} onCancel={() => setEditing(null)} />
      </Card>}
      {editing === 'new-map' && <Card className="p-5 shadow-none">
        <MapQuestionForm title="New map question" saving={saving} disabled={readOnly || saveBlocked} hostEditor={hostEditor}
          onSave={payload => void save(payload)} onCancel={() => setEditing(null)} />
      </Card>}

      {questions.length === 0 && editing === null && <p className="text-ink-muted text-sm">No questions yet.</p>}
      <ol className="space-y-3">
        {questions.map((q, i) => <li key={q.id} aria-label={`Question ${i + 1}`}>
          <Card className="p-5 shadow-none border border-divider rounded-lg text-sm">
            {editingQuestion?.id === q.id ? (q.type === 'map_selection'
              ? <MapQuestionForm key={`${q.id}-${q.content_revision}`} initial={q} title={`Edit question ${i + 1}`}
                  saving={saving} disabled={readOnly || saveBlocked} hostEditor={hostEditor}
                  onSave={payload => void save(payload)} onCancel={() => setEditing(null)} />
              : <RankingForm key={`${q.id}-${q.content_revision}`} initial={questionToDraft(q)}
                  title={`Edit question ${i + 1}`} saving={saving}
                  onSave={payload => void save(payload)} onCancel={() => setEditing(null)} />)
            : <div className="flex flex-wrap items-start gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-ink-muted">{i + 1}. {TYPE_LABELS[q.type] ?? q.type} · {q.grading_type === 'ACCURACY' ? 'Accuracy' : 'Completeness'} · {q.time_limit_seconds}s</p>
                <p className="mt-1 font-semibold text-ink break-words">{q.prompt}</p>
                {q.type === 'ranking' && <ol className="mt-2 list-decimal pl-5 text-ink-muted">
                  {rankingItemsInOrder(q.config, q.answer_data).map((item, j) => <li key={j}>{item}</li>)}
                </ol>}
                {q.type === 'map_selection' && <MapQuestionSummary question={q} />}
              </div>
              {q.type === 'ranking' || q.type === 'map_selection'
                ? !readOnly && <Button variant="outline" size="sm" disabled={editing !== null || saveBlocked}
                    aria-label={`Edit question ${i + 1}`} onClick={() => setEditing(q.id)}>Edit</Button>
                : <a href={hostEditor} className="text-sm underline text-ink">Edit in Host tools</a>}
            </div>}
          </Card>
        </li>)}
      </ol>
    </section>)}
  </div>;
}
