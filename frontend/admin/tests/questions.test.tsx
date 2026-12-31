import { beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import QuestionsPage from '../src/pages/QuestionsPage';
import { api, ApiError } from '../src/lib/api';

vi.mock('../src/lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/api')>(),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const game = { id: 5, title: 'Planets', course_id: 1, archived_at: null, is_played: false, is_live: false };
const mc = {
  id: 10, type: 'multiple_choice', grading_type: 'ACCURACY', prompt: 'Largest planet?',
  config: { options: ['Jupiter', 'Mars'] }, answer_data: { answer_points: [1, 0] },
  time_limit_seconds: 30, points_value: 1, order_index: 0, content_revision: 1,
};
// Stored shuffled: correctOrder lists item indexes from slot 1 down.
const ranking = {
  id: 11, type: 'ranking', grading_type: 'ACCURACY', prompt: 'Closest to the Sun first',
  config: { items: ['Earth', 'Mercury', 'Mars', 'Venus'] }, answer_data: { correctOrder: [1, 3, 0, 2] },
  time_limit_seconds: 45, points_value: 2, order_index: 1, content_revision: 3,
  media: { prompt: { imageId: 'img1', alt: 'Solar system', width: 10 } },
};
const mapQuestion = {
  id: 12, type: 'map_selection', grading_type: 'ACCURACY', prompt: 'Select Japan.',
  config: { mapVersion: 'world-v1' }, answer_data: { correctCountryId: 'JPN' },
  time_limit_seconds: 73, points_value: 2.5, order_index: 2, content_revision: 4,
  media: {
    prompt: { imageId: 'prompt1', alt: 'A landscape' },
    canvas: { imageId: 'clue1', alt: 'A landmark' },
  },
};
let current: typeof game;
let listedQuestions: unknown[];

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DEV', false);
  current = game;
  listedQuestions = [mc, ranking];
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/admin/games') return [game];
    if (path === '/admin/games/5') return current;
    if (path === '/admin/games/5/questions') return listedQuestions;
    throw new Error(`Unexpected GET ${path}`);
  });
  vi.mocked(api.post).mockResolvedValue({});
  vi.mocked(api.put).mockResolvedValue({});
});

function renderPage(path = '/questions?game=5', navigation = false) {
  return render(<MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    {navigation && <nav>
      <Link to="/questions?game=5">Open game A</Link>
      <Link to="/questions?game=6">Open game B</Link>
    </nav>}
    <Routes><Route path="/questions" element={<QuestionsPage />} /></Routes>
  </MemoryRouter>);
}

it('picks a game and lists its questions, editing ranking here and other types in Host tools', async () => {
  const user = userEvent.setup();
  renderPage('/questions');
  await user.selectOptions(await screen.findByLabelText('Game'), '5');
  await screen.findByRole('heading', { name: 'Planets (2 questions)' });
  const mcRow = screen.getByRole('listitem', { name: 'Question 1' });
  const rankRow = screen.getByRole('listitem', { name: 'Question 2' });
  expect(within(mcRow).getByRole('link', { name: 'Edit in Host tools' }).getAttribute('href')).toBe('/host/games/5/questions');
  expect(within(mcRow).queryByRole('button', { name: /Edit/ })).toBeNull();
  // Ranking items are shown in correct order, not the stored shuffle.
  expect(within(rankRow).getAllByRole('listitem').map(li => li.textContent)).toEqual(['Mercury', 'Venus', 'Earth', 'Mars']);
  expect(within(rankRow).getByRole('button', { name: 'Edit question 2' })).toBeTruthy();
});

it('creates a ranking question with the correct order and default ranking time limit', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add ranking question' }));
  const form = within(screen.getByRole('form', { name: 'New ranking question' }));
  expect((form.getByLabelText('Time limit (seconds)') as HTMLInputElement).value).toBe('45');
  await user.type(form.getByLabelText('Prompt'), 'Smallest to largest');
  for (const [i, name] of ['Moon', 'Mars', 'Earth', 'Jupiter'].entries()) {
    await user.type(form.getByLabelText(`Item ${i + 1}`), ` ${name} `);
  }
  await user.click(form.getByRole('button', { name: 'Save ranking question' }));
  expect(api.post).toHaveBeenCalledWith('/admin/games/5/questions', {
    type: 'ranking', grading_type: 'ACCURACY', prompt: 'Smallest to largest',
    config: { items: ['Moon', 'Mars', 'Earth', 'Jupiter'] }, answer_data: { correctOrder: [0, 1, 2, 3] },
    time_limit_seconds: 45, points_value: 1, media: {},
  });
  await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
});

it('edits a ranking question: reorders items, sends the revision and keeps the prompt image', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 2' }));
  const form = within(screen.getByRole('form', { name: 'Edit question 2' }));
  expect(form.getByText(/prompt image \(Solar system\)/)).toBeTruthy();
  await user.click(form.getByRole('button', { name: 'Move item 1 down' }));
  await user.selectOptions(form.getByLabelText('Grading'), 'COMPLETENESS');
  await user.click(form.getByRole('button', { name: 'Save ranking question' }));
  expect(api.put).toHaveBeenCalledWith('/admin/games/5/questions/11', {
    expected_revision: 3, type: 'ranking', grading_type: 'COMPLETENESS', prompt: 'Closest to the Sun first',
    config: { items: ['Venus', 'Mercury', 'Earth', 'Mars'] }, answer_data: {},
    time_limit_seconds: 45, points_value: 2, media: { prompt: { imageId: 'img1', alt: 'Solar system' } },
  });
});

it('blocks duplicate items before calling the API', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add ranking question' }));
  const form = within(screen.getByRole('form', { name: 'New ranking question' }));
  await user.type(form.getByLabelText('Prompt'), 'Order these');
  for (const [i, name] of ['A', 'b', 'B', 'C'].entries()) await user.type(form.getByLabelText(`Item ${i + 1}`), name);
  await user.click(form.getByRole('button', { name: 'Save ranking question' }));
  expect((await form.findByRole('alert')).textContent).toBe('Items must be unique (ignoring case).');
  expect(api.post).not.toHaveBeenCalled();
});

it('locks a played game: no add or edit actions', async () => {
  current = { ...game, is_played: true };
  renderPage();
  await screen.findByRole('heading', { name: 'Planets (2 questions)' });
  expect(screen.getByRole('status').textContent).toContain('has been played');
  expect(screen.queryByRole('button', { name: /Add ranking question|Edit question/ })).toBeNull();
});

it('stops saving after a 409 until the latest version is reloaded', async () => {
  vi.mocked(api.put).mockRejectedValue(new ApiError(409, 'Question changed since you opened it'));
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 2' }));
  await user.click(screen.getByRole('button', { name: 'Save ranking question' }));
  const alert = await screen.findByText('Question changed since you opened it');
  expect(api.put).toHaveBeenCalledTimes(1);
  await user.click(within(alert.parentElement!).getByRole('button', { name: 'Reload latest' }));
  await waitFor(() => expect(screen.queryByText('Question changed since you opened it')).toBeNull());
  expect(screen.queryByRole('form')).toBeNull();
  expect((screen.getByRole('button', { name: 'Edit question 2' }) as HTMLButtonElement).disabled).toBe(false);
});

it('lists map answer summaries with native editing while other types still link to Host tools', async () => {
  listedQuestions.push(mapQuestion);
  renderPage();
  const row = await screen.findByRole('listitem', { name: 'Question 3' });
  expect(within(row).getByText('Map: world-v1 · Correct country: Japan')).toBeTruthy();
  expect(within(row).getByRole('button', { name: 'Edit question 3' })).toBeTruthy();
  expect(within(row).queryByRole('link', { name: 'Edit in Host tools' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Edit in Host tools' }).getAttribute('href')).toBe('/host/games/5/questions');
});

it('creates a map with an explicit country, preserves selection during search, and uses only Admin payload fields', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  const form = within(screen.getByRole('form', { name: 'New map question' }));
  expect((form.getByLabelText('Correct country') as HTMLSelectElement).value).toBe('');
  expect((form.getByLabelText('Time limit (seconds)') as HTMLInputElement).value).toBe('45');
  expect((form.getByLabelText('Points value') as HTMLInputElement).value).toBe('1');
  await user.type(form.getByLabelText('Prompt'), 'Select Japan.');
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.post).not.toHaveBeenCalled();
  await user.type(form.getByLabelText('Find country'), 'jAp');
  expect(form.queryByRole('option', { name: 'France', exact: true })).toBeNull();
  await user.selectOptions(form.getByLabelText('Correct country'), 'JPN');
  await user.clear(form.getByLabelText('Find country'));
  await user.type(form.getByLabelText('Find country'), 'France');
  expect((form.getByLabelText('Correct country') as HTMLSelectElement).value).toBe('JPN');
  expect(form.getByRole('option', { name: 'Japan', exact: true })).toBeTruthy();
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.post).toHaveBeenCalledWith('/admin/games/5/questions', {
    type: 'map_selection', grading_type: 'ACCURACY', prompt: 'Select Japan.',
    config: { mapVersion: 'world-v1' }, answer_data: { correctCountryId: 'JPN' },
    time_limit_seconds: 45, points_value: 1,
  });
});

it('clears the map key on grading changes without resetting other fields, and creates completeness without a key', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  const form = within(screen.getByRole('form', { name: 'New map question' }));
  await user.type(form.getByLabelText('Prompt'), 'Select a country.');
  await user.selectOptions(form.getByLabelText('Correct country'), 'JPN');
  await user.clear(form.getByLabelText('Time limit (seconds)'));
  await user.type(form.getByLabelText('Time limit (seconds)'), '81');
  await user.clear(form.getByLabelText('Points value'));
  await user.type(form.getByLabelText('Points value'), '0');
  await user.selectOptions(form.getByLabelText('Grading'), 'COMPLETENESS');
  expect(form.queryByLabelText('Correct country')).toBeNull();
  expect(form.queryByLabelText('Find country')).toBeNull();
  await user.selectOptions(form.getByLabelText('Grading'), 'ACCURACY');
  expect((form.getByLabelText('Correct country') as HTMLSelectElement).value).toBe('');
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.post).not.toHaveBeenCalled();
  await user.selectOptions(form.getByLabelText('Grading'), 'COMPLETENESS');
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.post).toHaveBeenCalledWith('/admin/games/5/questions', {
    type: 'map_selection', grading_type: 'COMPLETENESS', prompt: 'Select a country.',
    config: { mapVersion: 'world-v1' }, answer_data: {}, time_limit_seconds: 81, points_value: 0,
  });
});

it('edits map values with the captured revision and preserves both images by omitting media', async () => {
  listedQuestions.push(mapQuestion);
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 3' }));
  const form = within(screen.getByRole('form', { name: 'Edit question 3' }));
  expect((form.getByLabelText('Correct country') as HTMLSelectElement).value).toBe('JPN');
  expect((form.getByLabelText('Time limit (seconds)') as HTMLInputElement).value).toBe('73');
  expect((form.getByLabelText('Points value') as HTMLInputElement).value).toBe('2.5');
  expect(form.getByText('Prompt image (A landscape) is retained on save.')).toBeTruthy();
  expect(form.getByText('Canvas clue image (A landmark) is retained on save.')).toBeTruthy();
  expect(form.getByRole('link', { name: 'Manage images in Host tools' }).getAttribute('href')).toBe('/host/games/5/questions');
  await user.selectOptions(form.getByLabelText('Correct country'), 'FRA');
  listedQuestions = [mc, ranking, { ...mapQuestion, answer_data: { correctCountryId: 'FRA' } }];
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.put).toHaveBeenCalledWith('/admin/games/5/questions/12', {
    expected_revision: 4, type: 'map_selection', grading_type: 'ACCURACY', prompt: 'Select Japan.',
    config: { mapVersion: 'world-v1' }, answer_data: { correctCountryId: 'FRA' },
    time_limit_seconds: 73, points_value: 2.5,
  });
  expect(await screen.findByText('Map: world-v1 · Correct country: France')).toBeTruthy();
});

it.each([
  ['Time limit (seconds)', '1'], ['Time limit (seconds)', '301'], ['Time limit (seconds)', '3.5'],
  ['Points value', '-1'], ['Points value', '100001'], ['Points value', ''],
])('blocks invalid map %s: %s', async (label, value) => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  const form = within(screen.getByRole('form', { name: 'New map question' }));
  await user.type(form.getByLabelText('Prompt'), 'Select Japan.');
  await user.selectOptions(form.getByLabelText('Correct country'), 'JPN');
  await user.clear(form.getByLabelText(label));
  if (value) await user.type(form.getByLabelText(label), value);
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.post).not.toHaveBeenCalled();
});

it.each([
  { is_played: true }, { is_live: true }, { archived_at: '2026-10-05' },
])('keeps map controls unavailable for locked games: %j', async lock => {
  listedQuestions.push(mapQuestion);
  current = { ...game, ...lock } as typeof game;
  renderPage();
  await screen.findByRole('listitem', { name: 'Question 3' });
  expect(screen.queryByRole('button', { name: 'Add map question' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit question 3' })).toBeNull();
});

it('keeps a conflicting map draft until explicit reload and never refreshes its revision behind the form', async () => {
  listedQuestions.push(mapQuestion);
  vi.mocked(api.put).mockRejectedValue(new ApiError(409, 'Question changed; reload the latest revision before saving'));
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 3' }));
  const form = within(screen.getByRole('form', { name: 'Edit question 3' }));
  await user.clear(form.getByLabelText('Prompt'));
  await user.type(form.getByLabelText('Prompt'), 'My unsaved draft');
  listedQuestions = [mc, ranking, { ...mapQuestion, prompt: 'Other author', content_revision: 5 }];
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.put).toHaveBeenCalledWith('/admin/games/5/questions/12', expect.objectContaining({ expected_revision: 4 }));
  expect((form.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('My unsaved draft');
  expect((form.getByRole('button', { name: 'Save map question' }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(form.getByRole('button', { name: 'Save map question' }));
  expect(api.put).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Reload latest' }));
  await user.click(await screen.findByRole('button', { name: 'Edit question 3' }));
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('Other author');
});

it('resets map drafts on cancel and game selection, and keeps ranking creation separate', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  await user.type(screen.getByLabelText('Prompt'), 'Discard me');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Add ranking question' }));
  expect(screen.getByRole('form', { name: 'New ranking question' })).toBeTruthy();
  await user.selectOptions(screen.getByLabelText('Game'), '');
  expect(screen.queryByRole('form')).toBeNull();
  await user.selectOptions(screen.getByLabelText('Game'), '5');
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('');
});

it.each([
  { config: { mapVersion: 'world-v2' } }, { answer_data: { correctCountryId: 'UNKNOWN' } },
])('blocks unsupported stored map data: %j', async invalid => {
  listedQuestions.push({ ...mapQuestion, ...invalid });
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 3' }));
  expect(screen.getByRole('alert').textContent).toContain('unsupported map data');
  expect((screen.getByRole('button', { name: 'Save map question' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.put).not.toHaveBeenCalled();
});

it('does not offer map authoring after a failed game read', async () => {
  vi.mocked(api.get).mockRejectedValue(new ApiError(403, 'Access denied'));
  renderPage();
  await screen.findByRole('alert');
  expect(screen.queryByRole('button', { name: 'Add map question' })).toBeNull();
  expect(screen.queryByRole('form')).toBeNull();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function twoGames() {
  const other = { ...game, id: 6, title: 'Geography' };
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/admin/games') return [game, other];
    if (path === '/admin/games/5') return game;
    if (path === '/admin/games/6') return other;
    if (path.endsWith('/questions')) return [mapQuestion];
    throw new Error(`Unexpected GET ${path}`);
  });
}

it('disables the game picker throughout a save and its question reload', async () => {
  twoGames();
  const write = deferred<unknown>();
  const reload = deferred<unknown>();
  vi.mocked(api.put).mockReturnValueOnce(write.promise);
  const user = userEvent.setup();
  renderPage();
  await user.click(await screen.findByRole('button', { name: 'Edit question 1' }));
  await user.click(screen.getByRole('button', { name: 'Save map question' }));
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText('Game'), '6');
  expect((screen.getByLabelText('Game') as HTMLSelectElement).value).toBe('5');
  vi.mocked(api.get).mockImplementationOnce(() => reload.promise);
  await act(async () => { write.resolve({}); });
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(true);
  await act(async () => { reload.resolve(game); });
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(false);
  expect(screen.getByRole('heading', { name: 'Planets (1 question)' })).toBeTruthy();
});

it.each(['success', 'conflict', 'failure'] as const)('ignores a late game A save %s while game B is saving', async outcome => {
  twoGames();
  const oldWrite = deferred<unknown>();
  const newWrite = deferred<unknown>();
  vi.mocked(api.put).mockReturnValueOnce(oldWrite.promise).mockReturnValueOnce(newWrite.promise);
  const user = userEvent.setup();
  renderPage('/questions?game=5', true);
  await user.click(await screen.findByRole('button', { name: 'Edit question 1' }));
  await user.click(screen.getByRole('button', { name: 'Save map question' }));
  // Browser history or another route link can still navigate despite the disabled picker.
  await user.click(screen.getByRole('link', { name: 'Open game B' }));
  await screen.findByRole('heading', { name: 'Geography (1 question)' });
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Edit question 1' }));
  await user.clear(screen.getByLabelText('Prompt'));
  await user.type(screen.getByLabelText('Prompt'), 'Game B draft');
  await user.click(screen.getByRole('button', { name: 'Save map question' }));
  expect(api.put).toHaveBeenLastCalledWith('/admin/games/6/questions/12', expect.objectContaining({ prompt: 'Game B draft' }));
  const reads = vi.mocked(api.get).mock.calls.length;
  await act(async () => {
    if (outcome === 'success') oldWrite.resolve({});
    else oldWrite.reject(new ApiError(outcome === 'conflict' ? 409 : 500, 'Game A save failed'));
  });
  expect(vi.mocked(api.get).mock.calls).toHaveLength(reads);
  expect(screen.getByRole('heading', { name: 'Geography (1 question)' })).toBeTruthy();
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('Game B draft');
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Saving…' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { newWrite.resolve({}); });
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(false);
  expect(screen.getByRole('heading', { name: 'Geography (1 question)' })).toBeTruthy();
});

it('ignores a late game A metadata refresh after switching to game B', async () => {
  twoGames();
  const metadata = deferred<unknown>();
  vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, 'Game A locked'));
  const user = userEvent.setup();
  renderPage('/questions?game=5', true);
  await user.click(await screen.findByRole('button', { name: 'Edit question 1' }));
  vi.mocked(api.get).mockImplementationOnce(() => metadata.promise);
  await user.click(screen.getByRole('button', { name: 'Save map question' }));
  await screen.findByText('Game A locked');
  await user.click(screen.getByRole('link', { name: 'Open game B' }));
  await screen.findByRole('heading', { name: 'Geography (1 question)' });
  await user.click(screen.getByRole('button', { name: 'Edit question 1' }));
  await act(async () => { metadata.resolve({ ...game, is_live: true }); });
  expect(screen.getByRole('heading', { name: 'Geography (1 question)' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save map question' }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('ignores a late creation from an earlier visit when returning to the same game', async () => {
  twoGames();
  const write = deferred<unknown>();
  vi.mocked(api.post).mockReturnValueOnce(write.promise);
  const user = userEvent.setup();
  renderPage('/questions?game=5', true);
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  await user.type(screen.getByLabelText('Prompt'), 'Old creation');
  await user.selectOptions(screen.getByLabelText('Correct country'), 'JPN');
  await user.click(screen.getByRole('button', { name: 'Save map question' }));
  await user.click(screen.getByRole('link', { name: 'Open game B' }));
  await screen.findByRole('heading', { name: 'Geography (1 question)' });
  await user.click(screen.getByRole('link', { name: 'Open game A' }));
  await user.click(await screen.findByRole('button', { name: 'Add map question' }));
  await user.type(screen.getByLabelText('Prompt'), 'New visit draft');
  const reads = vi.mocked(api.get).mock.calls.length;
  await act(async () => { write.resolve({}); });
  expect(vi.mocked(api.get).mock.calls).toHaveLength(reads);
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('New visit draft');
  expect((screen.getByLabelText('Game') as HTMLSelectElement).disabled).toBe(false);
});
