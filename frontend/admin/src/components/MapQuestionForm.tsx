import { useState } from 'react';
import mapCatalog from '../../../host/src/data/maps/world-v1/catalog.json';
import type { QuestionMedia } from '../../../shared/media';
import { Button } from './ui/button';
import { Input } from './ui/input';

interface MapQuestion {
  prompt: string;
  grading_type: 'ACCURACY' | 'COMPLETENESS';
  config: Record<string, unknown>;
  answer_data: Record<string, unknown>;
  time_limit_seconds: number;
  points_value: number;
  content_revision: number;
  media?: QuestionMedia;
}

interface MapDraft {
  prompt: string;
  grading: MapQuestion['grading_type'];
  correctCountryId: string;
  time: string;
  points: string;
  expectedRevision?: number;
}

const countries = [...mapCatalog.countries].sort((a, b) => a.name.localeCompare(b.name));
const countryName = (id: unknown) => countries.find(c => c.countryId === id)?.name;
const selectClass = 'w-full rounded-xl border-2 border-edge bg-surface px-3 py-2 text-sm text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2';

function storedDataError(question?: MapQuestion): string {
  if (!question) return '';
  const validConfig = question.config.mapVersion === mapCatalog.mapVersion && Object.keys(question.config).length === 1;
  const validAnswer = question.grading_type === 'COMPLETENESS'
    ? Object.keys(question.answer_data).length === 0
    : Object.keys(question.answer_data).length === 1 && !!countryName(question.answer_data.correctCountryId);
  return validConfig && validAnswer ? '' : 'This question contains unsupported map data. Reload the latest version or ask an administrator to check its map version and answer key before editing.';
}

function draftToPayload(draft: MapDraft) {
  return {
    ...(draft.expectedRevision === undefined ? {} : { expected_revision: draft.expectedRevision }),
    type: 'map_selection' as const,
    prompt: draft.prompt,
    grading_type: draft.grading,
    config: { mapVersion: mapCatalog.mapVersion },
    answer_data: draft.grading === 'ACCURACY' ? { correctCountryId: draft.correctCountryId } : {},
    time_limit_seconds: Number(draft.time),
    points_value: Number(draft.points),
    // Omit media: the backend preserves both existing image slots on update.
  };
}

export type MapQuestionPayload = ReturnType<typeof draftToPayload>;

export function MapQuestionSummary({ question }: { question: MapQuestion }) {
  return <p className="mt-2 text-ink-muted">
    Map: {String(question.config.mapVersion ?? 'Unknown version')} ·{' '}
    {question.grading_type === 'COMPLETENESS'
      ? 'Any valid country earns full points.'
      : `Correct country: ${countryName(question.answer_data.correctCountryId) ?? 'Unsupported country'}`}
  </p>;
}

export default function MapQuestionForm({ initial, title, saving, disabled, hostEditor, onSave, onCancel }: {
  initial?: MapQuestion;
  title: string;
  saving: boolean;
  disabled: boolean;
  hostEditor: string;
  onSave: (payload: MapQuestionPayload) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<MapDraft>(() => ({
    prompt: initial?.prompt ?? '',
    grading: initial?.grading_type ?? 'ACCURACY',
    correctCountryId: typeof initial?.answer_data.correctCountryId === 'string' ? initial.answer_data.correctCountryId : '',
    time: String(initial?.time_limit_seconds ?? 45),
    points: String(initial?.points_value ?? 1),
    expectedRevision: initial?.content_revision,
  }));
  const [search, setSearch] = useState('');
  const problem = storedDataError(initial);
  const blocked = saving || disabled || !!problem;

  function set<K extends keyof MapDraft>(key: K, value: MapDraft[K]) {
    setDraft(prev => ({ ...prev, [key]: value }));
  }

  return <form aria-label={title} className="space-y-4" onSubmit={event => {
    event.preventDefault();
    if (blocked || !event.currentTarget.checkValidity()) return;
    if (draft.grading === 'ACCURACY' && !countryName(draft.correctCountryId)) return;
    onSave(draftToPayload(draft));
  }}>
    <h3 className="font-semibold text-ink">{title}</h3>
    {problem && <p role="alert" className="text-danger text-sm">{problem}</p>}
    <fieldset disabled={blocked} className="space-y-4">
      <div>
        <label htmlFor="map-prompt" className="block text-xs text-ink-muted mb-1">Prompt</label>
        <textarea id="map-prompt" required maxLength={2000} rows={3} value={draft.prompt}
          onChange={event => set('prompt', event.target.value)}
          className="w-full resize-none rounded-xl border-2 border-edge bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
          placeholder="e.g. Select the country whose capital is Tokyo." />
      </div>
      <div>
        <label htmlFor="map-grading" className="block text-xs text-ink-muted mb-1">Grading</label>
        <select id="map-grading" className={selectClass} value={draft.grading} onChange={event => {
          setDraft(prev => ({ ...prev, grading: event.target.value as MapDraft['grading'], correctCountryId: '' }));
          setSearch('');
        }}>
          <option value="ACCURACY">Accuracy (correct country earns points)</option>
          <option value="COMPLETENESS">Completeness (any valid country earns points)</option>
        </select>
      </div>
      <p className="text-sm text-ink-muted">Map: {String(initial?.config.mapVersion ?? mapCatalog.mapVersion)}. Covers 195 present-day countries.
        Ask for exactly one country when grading for accuracy. Players see no country names until results.</p>
      {draft.grading === 'ACCURACY' ? <>
        <div>
          <label htmlFor="map-search" className="block text-xs text-ink-muted mb-1">Find country</label>
          <Input id="map-search" value={search} onChange={event => setSearch(event.target.value)} />
        </div>
        <div>
          <label htmlFor="map-country" className="block text-xs text-ink-muted mb-1">Correct country</label>
          <select id="map-country" className={selectClass} required value={draft.correctCountryId}
            onChange={event => set('correctCountryId', event.target.value)}>
            <option value="">Choose a country</option>
            {countries.filter(c => c.countryId === draft.correctCountryId || c.name.toLowerCase().includes(search.trim().toLowerCase()))
              .map(c => <option key={c.countryId} value={c.countryId}>{c.name}</option>)}
          </select>
        </div>
      </> : <p className="text-sm text-ink-muted">Any valid country earns full points. There is no correct-country key.</p>}
      <div className="flex flex-wrap gap-4">
        <div>
          <label htmlFor="map-time" className="block text-xs text-ink-muted mb-1">Time limit (seconds)</label>
          <Input id="map-time" type="number" required min="2" max="300" step="1" className="w-28 text-sm"
            value={draft.time} onChange={event => set('time', event.target.value)} />
        </div>
        <div>
          <label htmlFor="map-points" className="block text-xs text-ink-muted mb-1">Points value</label>
          <Input id="map-points" type="number" required min="0" max="100000" step="any" className="w-28 text-sm"
            value={draft.points} onChange={event => set('points', event.target.value)} />
        </div>
      </div>
    </fieldset>
    {(initial?.media?.prompt || initial?.media?.canvas) && <div className="space-y-1 text-sm text-ink-muted">
      {initial.media.prompt && <p>Prompt image ({initial.media.prompt.alt}) is retained on save.</p>}
      {initial.media.canvas && <p>Canvas clue image ({initial.media.canvas.alt}) is retained on save.</p>}
      <a href={hostEditor} className="underline text-ink">Manage images in Host tools</a>
    </div>}
    <div className="flex gap-3">
      <Button type="submit" disabled={blocked}>{saving ? 'Saving…' : 'Save map question'}</Button>
      <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}
