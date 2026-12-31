import mapCatalog from '../data/maps/world-v1/catalog.json';
import { useEffect, useState } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import ImageLibrary from '../components/images/ImageLibrary';
import ImagePicker, { QuestionImages } from '../components/images/ImagePicker';
import { attachmentInput, type ImageAttachment, type OptionImageAttachment, type QuestionMedia } from '../../../shared/media';
import {
  RANKING_MAX_ITEM_LENGTH, RANKING_MAX_ITEMS, RANKING_MIN_ITEMS, RANKING_TIME_LIMIT,
  buildRankingPayload, rankingItemsInOrder,
} from '../../../shared/ranking';
import { ArrowLeft, Plus, Trash2, ChevronUp, ChevronDown, Download } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Card, CardContent, CardHeader } from '../components/ui/card';

type QuestionType = 'multiple_choice' | 'true_false' | 'fill_in_the_blank' | 'multi_select' | 'ranking' | 'map_selection';
type GradingType = 'ACCURACY' | 'COMPLETENESS';

interface Question {
  id: number;
  type: QuestionType;
  grading_type: GradingType;
  prompt: string;
  config: Record<string, unknown>;
  answer_data: Record<string, unknown>;
  time_limit_seconds: number;
  points_value: number;
  order_index: number;
  content_revision: number;
  media?: QuestionMedia;
}

import type { Game } from '../types/management';

// ---- helpers for building config/answer_data per type ----

interface McOption { text: string; points: number; image?: OptionImageAttachment }

function buildMcPayload(options: McOption[], _grading: GradingType) {
  return {
    config: { options: options.map((o) => o.text) },
    answer_data: { answer_points: options.map((o) => o.points) },
  };
}

function buildTfPayload(truePoints: number, falsePoints: number) {
  return {
    config: {},
    answer_data: { answer_points: { true: truePoints, false: falsePoints } },
  };
}

function buildMsPayload(options: McOption[]) {
  return {
    config: { options: options.map((o) => o.text) },
    answer_data: { answer_points: options.map((o) => o.points) },
  };
}

interface FibAnswer { text: string; points: number }

function buildFibPayload(answers: FibAnswer[], editDistance: number) {
  return {
    config: {},
    answer_data: {
      acceptedAnswers: answers.map((a) => a.text),
      answerPoints: answers.map((a) => a.points),
      editDistance,
    },
  };
}

// Ranking rules and payload shape are shared with the admin editor (shared/ranking.ts).
const DEFAULT_TIME_LIMIT = 30;

// ---- QuestionForm subcomponent ----

interface FormState {
  expectedRevision?: number;
  promptImage?: ImageAttachment;
  canvasImage?: ImageAttachment;
  type: QuestionType;
  grading: GradingType;
  prompt: string;
  timeLimitSeconds: number;
  pointsValue: number;
  // multiple_choice
  mcOptions: McOption[];
  // true_false
  tfTruePoints: number;
  tfFalsePoints: number;
  // fill_in_the_blank
  fibAnswers: FibAnswer[];
  fibEditDistance: number;
  // multi_select
  msOptions: McOption[];
  // ranking (correct order, slot 1 first)
  rankItems: string[];
  correctCountryId: string;
}

const defaultForm = (): FormState => ({
  correctCountryId: '',
  type: 'multiple_choice',
  grading: 'ACCURACY',
  prompt: '',
  timeLimitSeconds: DEFAULT_TIME_LIMIT,
  pointsValue: 1,
  mcOptions: [{ text: '', points: 1 }, { text: '', points: 0 }],
  tfTruePoints: 1,
  tfFalsePoints: 0,
  fibAnswers: [{ text: '', points: 1 }],
  fibEditDistance: 0,
  msOptions: [{ text: '', points: 1 }, { text: '', points: 1 }],
  rankItems: Array(RANKING_MIN_ITEMS).fill(''),
});

function questionToForm(q: Question): FormState {
  const base: FormState = {
    ...defaultForm(),
    expectedRevision: q.content_revision,
    promptImage: q.media?.prompt,
    canvasImage: q.media?.canvas,
    type: q.type,
    grading: q.grading_type,
    prompt: q.prompt,
    timeLimitSeconds: q.time_limit_seconds,
    pointsValue: q.points_value,
  };
  if (q.type === 'map_selection') {
    base.correctCountryId = (q.answer_data.correctCountryId as string) ?? '';
  } else if (q.type === 'multiple_choice') {
    const opts = (q.config['options'] as string[]) ?? [];
    const pts = (q.answer_data['answer_points'] as number[]) ?? [];
    base.mcOptions = opts.map((text, i) => ({ text, points: pts[i] ?? 0, image: q.media?.options?.[String(i)] }));
  } else if (q.type === 'true_false') {
    const ap = q.answer_data['answer_points'] as { true: number; false: number } | undefined;
    base.tfTruePoints = ap?.true ?? 1;
    base.tfFalsePoints = ap?.false ?? 0;
  } else if (q.type === 'fill_in_the_blank') {
    const accepted = (q.answer_data['acceptedAnswers'] as string[]) ?? [];
    const pts = (q.answer_data['answerPoints'] as number[]) ?? [];
    base.fibAnswers = accepted.length
      ? accepted.map((text, i) => ({ text, points: pts[i] ?? 1 }))
      : [{ text: '', points: 1 }];
    base.fibEditDistance = (q.answer_data['editDistance'] as number) ?? 0;
  } else if (q.type === 'multi_select') {
    const opts = (q.config['options'] as string[]) ?? [];
    const pts = (q.answer_data['answer_points'] as number[]) ?? [];
    base.msOptions = opts.length
      ? opts.map((text, i) => ({ text, points: pts[i] ?? 1, image: q.media?.options?.[String(i)] }))
      : [{ text: '', points: 1 }, { text: '', points: 1 }];
  } else if (q.type === 'ranking') {
    base.rankItems = rankingItemsInOrder(q.config, q.answer_data);
  }
  return base;
}

function formToPayload(form: FormState) {
  let config: Record<string, unknown> = {};
  let answer_data: Record<string, unknown> = {};
  if (form.type === 'map_selection') {
    config = { mapVersion: 'world-v1' };
    answer_data = form.grading === 'ACCURACY' ? { correctCountryId: form.correctCountryId } : {};
  } else if (form.type === 'multiple_choice') {
    const p = buildMcPayload(form.mcOptions, form.grading);
    config = p.config;
    answer_data = p.answer_data;
  } else if (form.type === 'true_false') {
    const p = buildTfPayload(form.tfTruePoints, form.tfFalsePoints);
    config = p.config;
    answer_data = p.answer_data;
  } else if (form.type === 'multi_select') {
    const p = buildMsPayload(form.msOptions);
    config = p.config;
    answer_data = p.answer_data;
  } else if (form.type === 'ranking') {
    const p = buildRankingPayload(form.rankItems, form.grading);
    config = p.config;
    answer_data = p.answer_data;
  } else {
    const p = buildFibPayload(form.fibAnswers.filter((a) => a.text.trim()), form.fibEditDistance);
    config = p.config;
    answer_data = p.answer_data;
  }
  const points_value =
    form.grading === 'COMPLETENESS' || form.type === 'ranking' || form.type === 'map_selection'
      ? form.pointsValue
      : form.type === 'multiple_choice'
      ? Math.max(0, ...form.mcOptions.map((o) => o.points))
      : form.type === 'true_false'
      ? Math.max(form.tfTruePoints, form.tfFalsePoints)
      : form.type === 'multi_select'
      ? form.msOptions.reduce((sum, o) => sum + (o.points > 0 ? o.points : 0), 0)
      : Math.max(0, ...form.fibAnswers.map((a) => a.points));
  const media: QuestionMedia = {};
  if (form.promptImage) media.prompt = attachmentInput(form.promptImage);
  if (form.type === 'map_selection' && form.canvasImage) media.canvas = attachmentInput(form.canvasImage);
  const options = form.type === 'multiple_choice' ? form.mcOptions : form.type === 'multi_select' ? form.msOptions : [];
  options.forEach((option, index) => {
    if (option.image) (media.options ??= {})[String(index)] = { ...attachmentInput(option.image), showText: option.image.showText };
  });
  return {
    media,
    ...(form.expectedRevision === undefined ? {} : { expected_revision: form.expectedRevision }),
    type: form.type,
    grading_type: form.grading,
    prompt: form.prompt,
    config,
    answer_data,
    time_limit_seconds: form.timeLimitSeconds,
    points_value,
  };
}

function QuestionForm({
  initial,
  onSave,
  onCancel,
  saving,
  gameId,
  disabled,
  canPreview,
  saveBlocked,
  onMutationError,
}: {
  initial: FormState;
  gameId: number;
  disabled: boolean;
  canPreview: boolean;
  saveBlocked: boolean;
  onMutationError: (error: unknown) => void;
  onSave: (payload: ReturnType<typeof formToPayload>) => void;
  onCancel: () => void;
  saving: boolean;
}) {
  const [form, setForm] = useState<FormState>(initial);
  const [countrySearch, setCountrySearch] = useState('');
  const [validation, setValidation] = useState('');

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  // Ranking takes longer to answer; swap the default time limit only if it hasn't been changed.
  function setType(type: QuestionType) {
    setForm((prev) => {
      let timeLimitSeconds = prev.timeLimitSeconds;
      if ((type === 'ranking' || type === 'map_selection') && timeLimitSeconds === DEFAULT_TIME_LIMIT) timeLimitSeconds = RANKING_TIME_LIMIT;
      if (!['ranking','map_selection'].includes(type) && ['ranking','map_selection'].includes(prev.type) && timeLimitSeconds === RANKING_TIME_LIMIT) timeLimitSeconds = DEFAULT_TIME_LIMIT;
      return { ...prev, type, timeLimitSeconds, correctCountryId: '' };
    });
  }

  function moveRankItem(index: number, direction: -1 | 1) {
    const items = [...form.rankItems];
    const target = index + direction;
    [items[index], items[target]] = [items[target], items[index]];
    set('rankItems', items);
  }

  function moveOption(key: 'mcOptions' | 'msOptions', index: number, delta: number) {
    const options = [...form[key]];
    const target = index + delta;
    if (target < 0 || target >= options.length) return;
    [options[index], options[target]] = [options[target], options[index]];
    set(key, options);
  }

  return (
    <form onSubmit={e => {
      e.preventDefault();
      if (saving || disabled || saveBlocked) return;
      const payload = formToPayload(form);
      const attachments = [payload.media.prompt, payload.media.canvas, ...Object.values(payload.media.options ?? {})].filter(Boolean);
      const options = form.type === 'multiple_choice' ? form.mcOptions : form.type === 'multi_select' ? form.msOptions : [];
      if (attachments.some(image => !image!.alt.trim())) { setValidation('Add alternative text for every attached image.'); return; }
      if (options.some(option => !option.text.trim())) { setValidation('Every option needs a nonempty text label, including image-only options.'); return; }
      setValidation(''); onSave(payload);
    }}>
      {validation && <p role="alert" className="text-danger">{validation}</p>}
      <fieldset disabled={saving || disabled} className="space-y-4">
      {/* Type + grading */}
      <div className="flex gap-3">
        <div className="flex-1">
          <label className="block text-xs text-ink-muted mb-1">Question type</label>
          <select
            className="w-full rounded-xl border-2 border-edge bg-surface px-3 py-2 text-ink text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
            aria-label="Question type" value={form.type}
            onChange={(e) => setType(e.target.value as QuestionType)}
          >
            <option value="multiple_choice">Multiple Choice</option>
            <option value="true_false">True / False</option>
            <option value="fill_in_the_blank">Fill in the Blank</option>
            <option value="multi_select">Multi-Select (Select All That Apply)</option>
            <option value="ranking">Ranking (Put in Order)</option>
            <option value="map_selection">Map Selection (Country)</option>
          </select>
        </div>
        <div className="flex-1">
          <label className="block text-xs text-ink-muted mb-1">Grading</label>
          <select
            className="w-full rounded-xl border-2 border-edge bg-surface px-3 py-2 text-ink text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
            aria-label="Grading" value={form.grading}
            onChange={(e) => setForm(prev => ({ ...prev, grading: e.target.value as GradingType, correctCountryId: '' }))}
          >
            <option value="ACCURACY">Accuracy</option>
            <option value="COMPLETENESS">Completeness</option>
          </select>
        </div>
      </div>

      {/* Prompt */}
      <div>
        <label className="block text-xs text-ink-muted mb-1">Prompt</label>
        <textarea aria-label="Prompt" maxLength={2000}
          className="w-full rounded-xl border-2 border-edge bg-surface px-3 py-2 text-ink placeholder:text-ink-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2 resize-none text-sm"
          rows={3}
          placeholder="Question text\u2026"
          value={form.prompt}
          onChange={(e) => set('prompt', e.target.value)}
          required
        />
        {form.type === 'ranking' && (
          <p className="text-ink-muted text-xs mt-1">
            State the direction, e.g. &lsquo;from most to least reactive&rsquo;. Slot 1 is the top.
          </p>
        )}
      </div>

      <ImagePicker canPreview={canPreview} gameId={gameId} label="Prompt image" value={form.promptImage} disabled={saving || disabled} onChange={value => set('promptImage', value)} onMutationError={onMutationError} />
      {form.type === 'map_selection' && <ImagePicker canPreview={canPreview} gameId={gameId} label="Canvas clue image" value={form.canvasImage} disabled={saving || disabled} onChange={value => set('canvasImage', value)} onMutationError={onMutationError} />}

      {/* Type-specific */}
      {form.type === 'map_selection' && <div className="space-y-3">
        <p className="text-ink-muted text-sm">A frozen modern-country map: 193 UN members plus Vatican City and Palestine. Use a present-day-country prompt with exactly one answer. Players see no country names until results.</p>
        {form.grading === 'ACCURACY' && <>
          <Input aria-label="Find country" placeholder="Find country" value={countrySearch} onChange={e => setCountrySearch(e.target.value)} />
          <label className="block">Correct country
            <select aria-label="Correct country" required value={form.correctCountryId} onChange={e => set('correctCountryId',e.target.value)} className="block w-full bg-surface border-2 border-edge rounded-xl p-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2">
              <option value="">Choose a country</option>
              {[...mapCatalog.countries].sort((a,b) => a.name.localeCompare(b.name)).filter(c => c.countryId === form.correctCountryId || c.name.toLowerCase().includes(countrySearch.toLowerCase())).map(c => <option value={c.countryId} key={c.countryId}>{c.name}</option>)}
            </select>
          </label>
        </>}
        {form.grading === 'COMPLETENESS' && <p>Any valid country earns the full points. There is no correct-country key.</p>}
      </div>}
      {form.type === 'multiple_choice' && (
        <div>
          <label className="block text-xs text-ink-muted mb-2">Options</label>
          {form.grading === 'ACCURACY' && (
            <div className="flex gap-2 mb-1 px-0.5">
              <span className="flex-1 text-xs text-ink-muted">Answer text</span>
              <span className="w-24 text-xs text-ink-muted">Points</span>
              {form.mcOptions.length > 2 && <span className="w-7" />}
            </div>
          )}
          <div className="space-y-2">
            {form.mcOptions.map((opt, i) => (
              <div key={i} className="space-y-2 border-b border-divider pb-3"><div className="flex gap-2 items-center">
                <Input
                  required aria-label={`Option ${i + 1}`} placeholder={`Option ${i + 1}`}
                  value={opt.text}
                  onChange={(e) => {
                    const opts = [...form.mcOptions];
                    opts[i] = { ...opts[i], text: e.target.value };
                    set('mcOptions', opts);
                  }}
                  className="flex-1 text-sm"
                />
                {form.grading === 'ACCURACY' && (
                  <Input
                    type="number"
                    aria-label={`Option ${i + 1} points`} placeholder="pts"
                    value={opt.points}
                    onChange={(e) => {
                      const opts = [...form.mcOptions];
                      opts[i] = { ...opts[i], points: Number(e.target.value) };
                      set('mcOptions', opts);
                    }}
                    className="w-24 text-sm"
                    min="0"
                    step="any"
                  />
                )}
                {form.mcOptions.length > 2 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Remove answer" onClick={() => set('mcOptions', form.mcOptions.filter((_, j) => j !== i))}
                  >
                    <Trash2 size={12} />
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" aria-label={`Move option ${i + 1} up`} disabled={i === 0} onClick={() => moveOption('mcOptions', i, -1)}><ChevronUp size={12} /></Button>
                <Button type="button" variant="ghost" size="sm" aria-label={`Move option ${i + 1} down`} disabled={i === form.mcOptions.length - 1} onClick={() => moveOption('mcOptions', i, 1)}><ChevronDown size={12} /></Button>
              </div>
              <ImagePicker canPreview={canPreview} gameId={gameId} label={`Option ${i + 1} image`} option value={opt.image} disabled={saving || disabled} onChange={image => set('mcOptions', form.mcOptions.map((option, index) => index === i ? { ...option, image } : option))} onMutationError={onMutationError} />
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => set('mcOptions', [...form.mcOptions, { text: '', points: 0 }])}
            >
              <Plus size={12} className="mr-1" /> Add option
            </Button>
          </div>
        </div>
      )}

      {form.type === 'multi_select' && (
        <div>
          <label className="block text-xs text-ink-muted mb-2">Options</label>
          {form.grading === 'ACCURACY' && (
            <div className="flex gap-2 mb-1 px-0.5">
              <span className="flex-1 text-xs text-ink-muted">Answer text</span>
              <span className="w-24 text-xs text-ink-muted">Points (neg = penalty)</span>
              {form.msOptions.length > 2 && <span className="w-7" />}
            </div>
          )}
          <div className="space-y-2">
            {form.msOptions.map((opt, i) => (
              <div key={i} className="space-y-2 border-b border-divider pb-3"><div className="flex gap-2 items-center">
                <Input
                  required aria-label={`Option ${i + 1}`} placeholder={`Option ${i + 1}`}
                  value={opt.text}
                  onChange={(e) => {
                    const opts = [...form.msOptions];
                    opts[i] = { ...opts[i], text: e.target.value };
                    set('msOptions', opts);
                  }}
                  className="flex-1 text-sm"
                />
                {form.grading === 'ACCURACY' && (
                  <Input
                    type="number"
                    aria-label={`Option ${i + 1} points`} placeholder="pts"
                    value={opt.points}
                    onChange={(e) => {
                      const opts = [...form.msOptions];
                      opts[i] = { ...opts[i], points: Number(e.target.value) };
                      set('msOptions', opts);
                    }}
                    className="w-24 text-sm"
                    step="any"
                  />
                )}
                {form.msOptions.length > 2 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Remove answer" onClick={() => set('msOptions', form.msOptions.filter((_, j) => j !== i))}
                  >
                    <Trash2 size={12} />
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" aria-label={`Move option ${i + 1} up`} disabled={i === 0} onClick={() => moveOption('msOptions', i, -1)}><ChevronUp size={12} /></Button>
                <Button type="button" variant="ghost" size="sm" aria-label={`Move option ${i + 1} down`} disabled={i === form.msOptions.length - 1} onClick={() => moveOption('msOptions', i, 1)}><ChevronDown size={12} /></Button>
              </div>
              <ImagePicker canPreview={canPreview} gameId={gameId} label={`Option ${i + 1} image`} option value={opt.image} disabled={saving || disabled} onChange={image => set('msOptions', form.msOptions.map((option, index) => index === i ? { ...option, image } : option))} onMutationError={onMutationError} />
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => set('msOptions', [...form.msOptions, { text: '', points: 1 }])}
            >
              <Plus size={12} className="mr-1" /> Add option
            </Button>
          </div>
          {form.grading === 'ACCURACY' && (
            <p className="text-ink-muted text-xs mt-1">
              Correct options: positive pts. Distractors: negative pts (penalty). Score = sum of selected, capped at 0.
            </p>
          )}
        </div>
      )}

      {form.type === 'true_false' && form.grading === 'ACCURACY' && (
        <div>
          <label className="block text-xs text-ink-muted mb-2">Points per answer</label>
          <div className="flex gap-4">
            <div>
              <span className="text-ink-muted text-sm">True:</span>
              <Input
                type="number"
                value={form.tfTruePoints}
                onChange={(e) => set('tfTruePoints', Number(e.target.value))}
                className="w-28 mt-1 text-sm"
                min="0"
                step="any"
              />
            </div>
            <div>
              <span className="text-ink-muted text-sm">False:</span>
              <Input
                type="number"
                value={form.tfFalsePoints}
                onChange={(e) => set('tfFalsePoints', Number(e.target.value))}
                className="w-28 mt-1 text-sm"
                min="0"
                step="any"
              />
            </div>
          </div>
        </div>
      )}

      {form.type === 'fill_in_the_blank' && form.grading === 'ACCURACY' && (
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-ink-muted mb-2">Accepted answers</label>
            <div className="flex gap-2 mb-1 px-0.5">
              <span className="flex-1 text-xs text-ink-muted">Answer text</span>
              <span className="w-24 text-xs text-ink-muted">Points</span>
              {form.fibAnswers.length > 1 && <span className="w-7" />}
            </div>
            <div className="space-y-2">
              {form.fibAnswers.map((ans, i) => (
                <div key={i} className="flex gap-2 items-center">
                  <Input
                    placeholder={`Answer ${i + 1}`}
                    value={ans.text}
                    onChange={(e) => {
                      const answers = [...form.fibAnswers];
                      answers[i] = { ...answers[i], text: e.target.value };
                      set('fibAnswers', answers);
                    }}
                    className="flex-1 text-sm"
                  />
                  <Input
                    type="number"
                    placeholder="pts"
                    value={ans.points}
                    onChange={(e) => {
                      const answers = [...form.fibAnswers];
                      answers[i] = { ...answers[i], points: Number(e.target.value) };
                      set('fibAnswers', answers);
                    }}
                    className="w-24 text-sm"
                    min="0"
                    step="any"
                  />
                  {form.fibAnswers.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label="Remove answer" onClick={() => set('fibAnswers', form.fibAnswers.filter((_, j) => j !== i))}
                    >
                      <Trash2 size={12} />
                    </Button>
                  )}
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => set('fibAnswers', [...form.fibAnswers, { text: '', points: 1 }])}
              >
                <Plus size={12} className="mr-1" /> Add answer
              </Button>
            </div>
          </div>
          <div>
            <label className="block text-xs text-ink-muted mb-1">Edit distance tolerance (fuzzy match)</label>
            <Input
              type="number"
              aria-label="Edit distance tolerance" required value={form.fibEditDistance}
              onChange={(e) => set('fibEditDistance', Number(e.target.value))}
              className="w-28 text-sm"
              min="0"
            />
          </div>
        </div>
      )}

      {form.type === 'ranking' && (
        <div>
          <label className="block text-xs text-ink-muted mb-2">
            {form.grading === 'ACCURACY' ? 'Items in correct order' : 'Items'}
          </label>
          <ol className="space-y-2">
            {form.rankItems.map((item, i) => (
              <li key={i} className="flex gap-2 items-center">
                <span className="w-5 text-right text-xs text-ink-muted font-mono">{i + 1}</span>
                <Input
                  aria-label={`Item ${i + 1}`} placeholder={`Item ${i + 1}`}
                  value={item}
                  onChange={(e) => {
                    const items = [...form.rankItems];
                    items[i] = e.target.value;
                    set('rankItems', items);
                  }}
                  className="flex-1 text-sm"
                  maxLength={RANKING_MAX_ITEM_LENGTH}
                  required
                />
                <Button
                  type="button" variant="ghost" size="sm"
                  aria-label={`Move item ${i + 1} up`} disabled={i === 0}
                  onClick={() => moveRankItem(i, -1)}
                >
                  <ChevronUp size={12} />
                </Button>
                <Button
                  type="button" variant="ghost" size="sm"
                  aria-label={`Move item ${i + 1} down`} disabled={i === form.rankItems.length - 1}
                  onClick={() => moveRankItem(i, 1)}
                >
                  <ChevronDown size={12} />
                </Button>
                {form.rankItems.length > RANKING_MIN_ITEMS && (
                  <Button
                    type="button" variant="ghost" size="sm"
                    aria-label={`Remove item ${i + 1}`}
                    onClick={() => set('rankItems', form.rankItems.filter((_, j) => j !== i))}
                  >
                    <Trash2 size={12} />
                  </Button>
                )}
              </li>
            ))}
          </ol>
          {form.rankItems.length < RANKING_MAX_ITEMS && (
            <Button
              type="button" variant="outline" size="sm" className="mt-2"
              onClick={() => set('rankItems', [...form.rankItems, ''])}
            >
              <Plus size={12} className="mr-1" /> Add item
            </Button>
          )}
          <p className="text-ink-muted text-xs mt-1">
            {RANKING_MIN_ITEMS}&ndash;{RANKING_MAX_ITEMS} unique items, up to {RANKING_MAX_ITEM_LENGTH} characters each.
            Players see them shuffled.{' '}
            {form.grading === 'ACCURACY'
              ? 'Each pair in the wrong order costs points; a perfect order earns full points.'
              : 'Any order earns full points; the class’s orders are shown on the results screen.'}
          </p>
        </div>
      )}

      {/* Time + points */}
      <div className="flex gap-4">
        <div>
          <label className="block text-xs text-ink-muted mb-1">Time limit (seconds)</label>
          <Input
            type="number"
            aria-label="Time limit (seconds)" required value={form.timeLimitSeconds}
            onChange={(e) => set('timeLimitSeconds', Number(e.target.value))}
            className="w-28 text-sm"
            min="2"
            max="300"
          />
        </div>
        {(form.grading === 'COMPLETENESS' || form.type === 'ranking' || form.type === 'map_selection') && (
          <div>
            <label className="block text-xs text-ink-muted mb-1">Points value</label>
            <Input
              type="number"
              aria-label="Points value" required value={form.pointsValue}
              onChange={(e) => set('pointsValue', Number(e.target.value))}
              className="w-28 text-sm"
              min="0"
              max="100000"
              step="any"
            />
          </div>
        )}
      </div>

      </fieldset>
      <div className="flex gap-3 mt-4">
        <Button type="submit" disabled={saving || disabled || saveBlocked}>
          {saving ? 'Saving\u2026' : 'Save Question'}
        </Button>
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

// ---- Main page ----

export default function QuestionEditorPage() {
  const { gameId } = useParams<{ gameId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showImages, setShowImages] = useState(searchParams.get('images') === '1');
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [formVersion, setFormVersion] = useState(0);
  const [game, setGame] = useState<Game | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const readOnly = !game || game.is_played || !!game.archived_at || !!game.is_live;

  async function load() {
    try {
      const [g, qs] = await Promise.all([
        api.get<Game>(`/host/games/${gameId}`),
        api.get<Question[]>(`/host/games/${gameId}/questions`),
      ]);
      setGame(g);
      setQuestions(qs);
      if (editingId !== null && !qs.some(q => q.id === editingId)) setEditingId(null);
      return true;
    } catch (err) {
      setGame(null);
      setError(err instanceof Error ? err.message : 'Failed to load');
      return false;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [gameId]);

  async function refreshLocks() {
    try { setGame(await api.get<Game>(`/host/games/${gameId}`)); }
    catch { setGame(null); }
  }

  async function saveFailed(err: unknown) {
    setError(err instanceof Error ? err.message : 'Failed to save question');
    if (err instanceof ApiError && err.status === 409) setSaveBlocked(true);
    if (err instanceof ApiError && [401, 403, 409].includes(err.status)) await refreshLocks();
  }

  async function reloadLatest() {
    if (saving) return;
    setSaving(true);
    if (await load()) { setFormVersion(n => n + 1); setSaveBlocked(false); setError(''); }
    setSaving(false);
  }

  function closeImages() {
    setShowImages(false);
    if (searchParams.has('images')) { const next = new URLSearchParams(searchParams); next.delete('images'); setSearchParams(next, { replace: true }); }
  }


  async function addQuestion(payload: ReturnType<typeof formToPayload>) {
    if (readOnly || saving || saveBlocked) return;
    setSaving(true);
    setError('');
    try {
      await api.post(`/host/games/${gameId}/questions`, payload);
      setShowAddForm(false);
      await load();
    } catch (err) {
      await saveFailed(err);
    } finally {
      setSaving(false);
    }
  }

  async function updateQuestion(id: number, payload: ReturnType<typeof formToPayload>) {
    if (readOnly || saving || saveBlocked) return;
    setSaving(true);
    setError('');
    try {
      await api.put(`/host/games/${gameId}/questions/${id}`, payload);
      setEditingId(null);
      await load();
    } catch (err) {
      await saveFailed(err);
    } finally {
      setSaving(false);
    }
  }

  async function deleteQuestion(id: number) {
    if (readOnly || saving) return;
    if (!confirm('Delete this question?')) return;
    setSaving(true);
    setError('');
    try {
      await api.delete(`/host/games/${gameId}/questions/${id}`);
      setQuestions((prev) => prev.filter((q) => q.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete question');
      if (err instanceof ApiError && [403, 409].includes(err.status)) await load();
    } finally { setSaving(false); }
  }

  async function moveQuestion(index: number, direction: -1 | 1) {
    if (readOnly || saving) return;
    const newOrder = [...questions];
    const target = index + direction;
    if (target < 0 || target >= newOrder.length) return;
    [newOrder[index], newOrder[target]] = [newOrder[target], newOrder[index]];
    setSaving(true);
    setError('');
    try {
      await api.post(`/host/games/${gameId}/questions/reorder`, {
        order: newOrder.map((q) => q.id),
      });
      setQuestions(newOrder);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reorder');
      if (err instanceof ApiError && [403, 409].includes(err.status)) await load();
    } finally { setSaving(false); }
  }

  async function handleExport() {
    setDownloading(true);
    setError('');
    try {
      await api.download(`/host/games/${gameId}/export`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setDownloading(false);
    }
  }

  async function duplicateGame() {
    if (!game || saving) return;
    setSaving(true);
    setError('');
    try {
      const copy = await api.post<Game>(`/host/games/${game.id}/duplicate`);
      navigate(`/games/${copy.id}/questions`);
    } catch (err) { setError(err instanceof Error ? err.message : 'Failed to duplicate game'); }
    finally { setSaving(false); }
  }

  const typeLabel: Record<QuestionType, string> = {
    multiple_choice: 'MC',
    true_false: 'T/F',
    fill_in_the_blank: 'Fill',
    multi_select: 'Multi',
    ranking: 'Ranking',
    map_selection: 'Map Selection',
  };

  if (loading) return <div className="p-8 text-ink-muted">Loading\u2026</div>;

  return (
    <div className="space-y-6 text-ink">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <button
            onClick={() => navigate('/games')}
            className="flex items-center gap-2 text-ink underline text-sm mb-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
          >
            <ArrowLeft size={14} /> Back to Games
          </button>
          <h1 className="text-2xl font-black text-ink">{game?.title || 'Questions'}</h1>
          <p className="text-ink-muted text-sm mt-0.5">{questions.length} question{questions.length !== 1 ? 's' : ''}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={!game || saving} onClick={() => setShowImages(true)}>Images</Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleExport()}
            disabled={downloading || !game}
          >
            <Download size={14} className="mr-1" />
            {downloading ? 'Exporting\u2026' : 'Export JSON'}
          </Button>
          <Button size="sm" disabled={readOnly || saving} onClick={() => { setShowAddForm(true); setEditingId(null); setSaveBlocked(false); setError(''); setFormVersion(n => n + 1); }}>
            <Plus size={14} className="mr-1" /> Add Question
          </Button>
        </div>
      </div>

      {error && <p role="alert" className="text-danger text-sm">{error}</p>}
      {saveBlocked && <div className="media-ui media-attachment"><p>Your draft is preserved. Review the latest server version before saving again. Reloading discards this draft.</p><button type="button" disabled={saving} onClick={() => void reloadLatest()}>Reload latest (discard draft)</button></div>}
      {showImages && game && <ImageLibrary gameId={game.id} readOnly={readOnly} onClose={closeImages} onMutationError={() => void refreshLocks()} />}

      {game && readOnly && <div className="rounded-2xl border-2 border-warning bg-warning-soft shadow-pop p-4 space-y-3">
        <p className="text-warning">{game.is_live
          ? `This game is live in room ${game.live_room_code ?? ''} and is read-only. Duplicate it to make changes.`
          : game.is_played
          ? 'This game has been played and is locked. Duplicate it to make changes.'
          : 'This game is archived and is read-only. Duplicate it to make changes.'}</p>
        <Button disabled={saving} onClick={() => void duplicateGame()}>{saving ? 'Duplicating…' : 'Duplicate game'}</Button>
      </div>}
      {/* Add question form */}
      {showAddForm && (
        <Card className="rounded-2xl border-2 border-edge bg-surface text-ink !shadow-pop">
          <CardHeader><h3 className="font-extrabold text-ink">New Question</h3></CardHeader>
          <CardContent>
            <QuestionForm key={`new:${formVersion}`}
              gameId={Number(gameId)} canPreview={!!game} disabled={readOnly} saveBlocked={saveBlocked} onMutationError={() => void refreshLocks()}
              initial={defaultForm()}
              onSave={(payload) => void addQuestion(payload)}
              onCancel={() => { setShowAddForm(false); setSaveBlocked(false); void load(); }}
              saving={saving}
            />
          </CardContent>
        </Card>
      )}

      {/* Question list */}
      {questions.length === 0 && !showAddForm && (
        <p className="text-ink-muted">No questions yet.{!readOnly && ' Add one above.'}</p>
      )}

      <div className="space-y-4">
        {questions.map((q, i) => (
          <Card key={q.id} className="rounded-2xl border-2 border-edge bg-surface text-ink !shadow-pop">
            {editingId === q.id ? (
              <>
                <CardHeader>
                  <h3 className="font-extrabold text-ink">Edit Question {i + 1}</h3>
                </CardHeader>
                <CardContent>
                  <QuestionForm key={`${q.id}:${formVersion}`}
                    gameId={Number(gameId)} canPreview={!!game} disabled={readOnly} saveBlocked={saveBlocked} onMutationError={() => void refreshLocks()}
                    initial={questionToForm(q)}
                    onSave={(payload) => void updateQuestion(q.id, payload)}
                    onCancel={() => { setEditingId(null); setSaveBlocked(false); void load(); }}
                    saving={saving}
                  />
                </CardContent>
              </>
            ) : (
              <div className="flex items-start gap-4 px-6 py-4">
                {/* Reorder buttons */}
                <div className="flex flex-col gap-1 mt-1">
                  <button
                    onClick={() => void moveQuestion(i, -1)}
                    aria-label={`Move question ${i + 1} up`}
                    disabled={readOnly || saving || i === 0}
                    className="rounded-xl p-1 text-ink-muted hover:bg-surface-muted hover:text-ink disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
                  >
                    <ChevronUp size={16} />
                  </button>
                  <button
                    onClick={() => void moveQuestion(i, 1)}
                    aria-label={`Move question ${i + 1} down`}
                    disabled={readOnly || saving || i === questions.length - 1}
                    className="rounded-xl p-1 text-ink-muted hover:bg-surface-muted hover:text-ink disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2"
                  >
                    <ChevronDown size={16} />
                  </button>
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 mb-1">
                    <span className="text-ink-muted text-xs font-mono">Q{i + 1}</span>
                    <span className="px-1.5 py-0.5 rounded text-xs bg-surface-muted text-ink-muted">
                      {typeLabel[q.type]}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-xs bg-surface-muted text-ink-muted">
                      {q.grading_type}
                    </span>
                    <span className="text-ink-muted text-xs">{q.time_limit_seconds}s · {q.points_value}pts</span>
                  </div>
                  <p className="text-ink text-sm leading-relaxed">{q.prompt}</p>
                  {game && <QuestionImages gameId={Number(gameId)} media={q.media} />}

                  {q.type === 'multiple_choice' && (
                    <div className="mt-2 space-y-1">
                      {((q.config['options'] as string[]) ?? []).map((opt, oi) => {
                        const pts = ((q.answer_data['answer_points'] as number[]) ?? [])[oi] ?? 0;
                        return (
                          <div key={oi} className="flex items-center gap-2 text-xs">
                            <span className={pts > 0 ? 'text-success' : 'text-ink-muted'}>
                              {pts > 0 ? '\u2713' : '\u25cb'}
                            </span>
                            <span className={pts > 0 ? 'text-ink' : 'text-ink-muted'}>{opt}</span>
                            {pts > 0 && <span className="text-ink-muted">({pts}pts)</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'true_false' && (
                    <div className="mt-2 flex gap-4 text-xs">
                      {(['true', 'false'] as const).map((k) => {
                        const pts = (q.answer_data['answer_points'] as Record<string, number>)?.[k] ?? 0;
                        return (
                          <span key={k} className={pts > 0 ? 'text-success' : 'text-ink-muted'}>
                            {k.charAt(0).toUpperCase() + k.slice(1)}: {pts}pts
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'fill_in_the_blank' && (
                    <div className="mt-2 text-xs text-ink-muted">
                      Accepted: {((q.answer_data['acceptedAnswers'] as string[]) ?? []).join(', ')}
                      {(q.answer_data['editDistance'] as number) > 0 && (
                        <span className="ml-2 text-ink-muted">(±{q.answer_data['editDistance'] as number} edit distance)</span>
                      )}
                    </div>
                  )}

                  {q.type === 'multi_select' && (
                    <div className="mt-2 space-y-1">
                      {((q.config['options'] as string[]) ?? []).map((opt, oi) => {
                        const pts = ((q.answer_data['answer_points'] as number[]) ?? [])[oi] ?? 0;
                        const isCorrect = pts > 0;
                        return (
                          <div key={oi} className="flex items-center gap-2 text-xs">
                            <span className={isCorrect ? 'text-success' : pts < 0 ? 'text-danger' : 'text-ink-muted'}>
                              {isCorrect ? '\u2713' : pts < 0 ? '\u2212' : '\u25cb'}
                            </span>
                            <span className={isCorrect ? 'text-ink' : 'text-ink-muted'}>{opt}</span>
                            {pts !== 0 && <span className="text-ink-muted">({pts > 0 ? '+' : ''}{pts}pts)</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'ranking' && (() => {
                    const items = (q.config['items'] as string[]) ?? [];
                    const correct = q.answer_data['correctOrder'] as number[] | undefined;
                    return (
                      <div className="mt-2 text-xs">
                        <ol className="space-y-0.5 text-ink-muted list-decimal list-inside">
                          {(correct ?? items.map((_, i) => i)).map((itemIdx, slot) => (
                            <li key={slot}>{items[itemIdx]}</li>
                          ))}
                        </ol>
                        {!correct && <p className="text-ink-muted mt-1">(no correct order — completeness)</p>}
                      </div>
                    );
                  })()}
                </div>

                <div className="flex gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={readOnly || saving}
                    onClick={() => { setEditingId(q.id); setShowAddForm(false); setSaveBlocked(false); setError(''); setFormVersion(n => n + 1); }}
                  >
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Delete question ${i + 1}`}
                    disabled={readOnly || saving}
                    onClick={() => void deleteQuestion(q.id)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
