import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { api, ApiError } from '../src/lib/api';
import type { Game, SessionItem } from '../src/types/management';
import SessionsPage from '../src/pages/SessionsPage';
import GamesPage from '../src/pages/GamesPage';
import QuestionEditorPage from '../src/pages/QuestionEditorPage';
import RosterPage from '../src/pages/RosterPage';
import CoursesPage from '../src/pages/CoursesPage';
import HomePage from '../src/pages/HomePage';
import ManagementLayout from '../src/components/ManagementLayout';
import GameOverPage from '../src/pages/game/GameOverPage';

vi.mock('../src/lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/api')>(),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(), postForm: vi.fn(), postBytes: vi.fn(), getBlob: vi.fn(), download: vi.fn() },
}));
vi.mock('../src/pages/game/GameLayout', () => ({ useGame: () => ({ gameOver: null }) }));

const courses = [{ id: 1, name: 'Course A', semester: 'Fall' }, { id: 2, name: 'Course B', semester: 'Fall' }];
const game: Game = { id: 3, title: 'Quiz A', description: 'Description', course_id: 1, max_players: 20,
  created_at: '2026-09-30T12:00:00', archived_at: null, is_played: false, session_count: 0 };
const question = { id: 5, type: 'multiple_choice', grading_type: 'ACCURACY', prompt: 'Pick B', config: { options: ['A', 'B'] },
  answer_data: { answer_points: [0, 1] }, time_limit_seconds: 30, points_value: 1, order_index: 0, content_revision: 1, media: {} };
const session: SessionItem = { session_id: 'abc', room_code: 'ABC234', status: 'COMPLETED', game_id: 3, game_title: 'Quiz A',
  course_id: 1, course_name: 'Course A', course_semester: 'Fall', host_display_name: 'Runner',
  created_at: '2026-09-30T12:00:00', completed_at: '2026-09-30T12:01:00', player_count: 12, can_delete: true };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/game/my-courses') return courses;
    if (path.startsWith('/host/sessions')) return [session];
    if (path === '/host/games?include_archived=true') return [game];
    if (path.endsWith('/questions')) return [question];
    if (path === '/host/games/3') return game;
    throw new Error(`Unexpected GET ${path}`);
  });
  vi.mocked(api.download).mockResolvedValue(undefined);
  vi.mocked(api.delete).mockResolvedValue({});
});

function page(component: React.ReactNode, path = '/', route = '*') {
  return render(<MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <Routes><Route path={route} element={component} /><Route path="/games/9/questions" element={<p>Editable copy</p>} /></Routes>
  </MemoryRouter>);
}

it('navigates between management pages and signs out', async () => {
  localStorage.setItem('token', 'host');
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/home']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes>
    <Route element={<ManagementLayout />}>
      <Route path="/home" element={<p>Start a room</p>} />
      <Route path="/courses" element={<CoursesPage />} />
    </Route><Route path="/login" element={<p>Sign in</p>} />
  </Routes></MemoryRouter>);
  await user.click(screen.getByRole('link', { name: 'Courses' }));
  await screen.findByText('Course A');
  expect(screen.getAllByRole('link', { name: /Manage roster/ })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: /Create|Edit/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(localStorage.getItem('token')).toBeNull();
  expect(screen.getByText('Sign in')).toBeTruthy();
});

it.each(['COMPLETED', 'IN_PROGRESS'] as const)('requires the exact room code before deleting %s and offers a backup download', async status => {
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status }]);
  const user = userEvent.setup();
  page(<SessionsPage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  const modal = within(screen.getByRole('dialog'));
  expect(modal.getByText('Course A — Fall')).toBeTruthy();
  expect(modal.getByText('12')).toBeTruthy();
  expect(modal.getByText(/permanently deleted and cannot be recovered/)).toBeTruthy();
  if (status === 'IN_PROGRESS') expect(modal.getByText(/does not notify connected players or stop the game/)).toBeTruthy();
  const confirm = modal.getByRole('button', { name: 'Delete session' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  await user.click(modal.getByRole('button', { name: 'Download scores (CSV)' }));
  expect(api.download).toHaveBeenCalledWith('/host/sessions/abc/export?format=raw');
  const code = modal.getByRole('textbox', { name: 'Room code confirmation' });
  await user.type(code, 'abc234');
  expect(confirm.disabled).toBe(true);
  await user.clear(code);
  await user.type(code, 'ABC234 ');
  expect(confirm.disabled).toBe(true);
  expect(api.delete).not.toHaveBeenCalled();
  await user.clear(code);
  await user.type(code, 'ABC234');
  expect(confirm.disabled).toBe(false);
  await user.click(confirm);
  await waitFor(() => expect(api.delete).toHaveBeenCalledWith(`/game/sessions/abc?expected_status=${status}`));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['LOBBY', 'ABANDONED'] as const)('uses simple confirmation for %s', async status => {
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status }]);
  const user = userEvent.setup();
  page(<SessionsPage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  expect(screen.queryByRole('textbox', { name: 'Room code confirmation' })).toBeNull();
  expect(api.delete).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Delete session' }));
  expect(api.delete).toHaveBeenCalledWith(`/game/sessions/abc?expected_status=${status}`);
});

it('uses can_delete from the server even for a lobby and retains downloads for co-hosts', async () => {
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status: 'LOBBY', can_delete: false }]);
  page(<SessionsPage />);
  await screen.findByText('Quiz A');
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Report' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Export' })).toBeTruthy();
});

it('refreshes session permissions after a 403 and keeps the denial visible', async () => {
  let stale = true;
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status: 'LOBBY', can_delete: stale }]);
  vi.mocked(api.delete).mockImplementation(async () => { stale = false; throw new ApiError(403, 'Only an admin can delete a completed or in-progress session'); });
  const user = userEvent.setup();
  page(<SessionsPage />);
  await user.click(await screen.findByRole('button', { name: 'Delete' }));
  await user.click(screen.getByRole('button', { name: 'Delete session' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('alert').textContent).toContain('Only an admin');
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(api.get).toHaveBeenCalledWith('/host/sessions');
});

it.each(['IN_PROGRESS', 'COMPLETED'] as const)('rejects a stale lobby confirmation and requires a fresh strong confirmation for %s', async status => {
  let currentStatus: SessionItem['status'] = 'LOBBY';
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status: currentStatus }]);
  vi.mocked(api.delete).mockRejectedValueOnce(new ApiError(409, `Session status changed from LOBBY to ${status}. Nothing was deleted.`));
  const user = userEvent.setup();
  page(<SessionsPage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  expect(screen.queryByRole('textbox', { name: 'Room code confirmation' })).toBeNull();
  // Another host starts/finishes the game after the simple dialog was opened.
  currentStatus = status;
  await user.click(screen.getByRole('button', { name: 'Delete session' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect((await screen.findByRole('alert')).textContent).toContain(`LOBBY to ${status}`);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledWith('/game/sessions/abc?expected_status=LOBBY');
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  const modal = within(screen.getByRole('dialog'));
  const confirm = modal.getByRole('button', { name: 'Delete session' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(modal.getByRole('button', { name: 'Download scores (CSV)' })).toBeTruthy();
  if (status === 'IN_PROGRESS') expect(modal.getByText(/does not notify connected players or stop the game/)).toBeTruthy();
  await user.click(confirm);
  expect(api.delete).toHaveBeenCalledTimes(1);
  await user.type(modal.getByRole('textbox', { name: 'Room code confirmation' }), 'ABC234');
  await user.click(confirm);
  expect(api.delete).toHaveBeenLastCalledWith(`/game/sessions/abc?expected_status=${status}`);
  await waitFor(() => expect(screen.queryByText('Quiz A')).toBeNull());
});

it('discards a typed room code when a confirmed running session changes status', async () => {
  let status: SessionItem['status'] = 'IN_PROGRESS';
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [{ ...session, status }]);
  vi.mocked(api.delete).mockRejectedValueOnce(new ApiError(409, 'Session status changed. Nothing was deleted.'));
  const user = userEvent.setup();
  page(<SessionsPage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  await user.type(screen.getByRole('textbox', { name: 'Room code confirmation' }), 'ABC234');
  status = 'COMPLETED';
  await user.click(screen.getByRole('button', { name: 'Delete session' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  expect((screen.getByRole('textbox', { name: 'Room code confirmation' }) as HTMLInputElement).value).toBe('');
  expect((screen.getByRole('button', { name: 'Delete session' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledWith('/game/sessions/abc?expected_status=IN_PROGRESS');
});

it('passes course/status filters and all Canvas options, and downloads raw CSV and HTML', async () => {
  const user = userEvent.setup();
  page(<SessionsPage />);
  await screen.findByText('Quiz A');
  await user.selectOptions(screen.getByLabelText('Filter by course'), '1');
  await user.click(screen.getByRole('button', { name: 'Completed', exact: true }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith('/host/sessions?status=COMPLETED&course_id=1'));
  await user.click(await screen.findByRole('button', { name: 'Export', exact: true }));
  await user.clear(screen.getByLabelText('Assignment name'));
  await user.type(screen.getByLabelText('Assignment name'), 'Quiz total');
  await user.type(screen.getByLabelText('Canvas assignment ID'), '123');
  await user.clear(screen.getByLabelText('SIS Login ID domain'));
  await user.type(screen.getByLabelText('SIS Login ID domain'), 'example.edu');
  await user.click(screen.getByRole('checkbox', { name: /Roster-matched/ }));
  await user.click(screen.getByRole('checkbox', { name: /Per-question/ }));
  await user.click(screen.getByRole('button', { name: 'Download CSV' }));
  const query = new URL(`https://test${vi.mocked(api.download).mock.calls[0][0]}`).searchParams;
  expect(Object.fromEntries(query)).toEqual({ format: 'canvas', title: 'Quiz total (123)', sis_domain: 'example.edu', roster_only: 'false', per_question: 'true' });
  await user.click(screen.getByRole('button', { name: 'Raw CSV' }));
  await user.click(screen.getByRole('button', { name: 'Download CSV' }));
  expect(api.download).toHaveBeenLastCalledWith('/host/sessions/abc/export?format=raw');
  await user.click(screen.getByRole('button', { name: 'Report' }));
  expect(api.download).toHaveBeenLastCalledWith('/host/sessions/abc/report');
});

it('requires a course for game creation/import and sends host API payloads', async () => {
  const user = userEvent.setup();
  vi.mocked(api.postBytes).mockResolvedValue({ game_id: 9 });
  page(<GamesPage />);
  await screen.findByText('Quiz A');
  expect((screen.getByRole('button', { name: 'Import JSON' }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getByRole('button', { name: 'New Game' }));
  expect((screen.getByRole('button', { name: 'Create', exact: true }) as HTMLButtonElement).disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText('Course (cannot be changed later)'), '1');
  await user.type(screen.getByLabelText('Title'), 'New quiz');
  await user.click(screen.getByRole('button', { name: 'Create', exact: true }));
  expect(api.post).toHaveBeenCalledWith('/host/games', { title: 'New quiz', description: '', max_players: 150, course_id: 1 });
  await user.selectOptions(screen.getByLabelText('Course to import into'), '2');
  const file = new File(['{}'], 'quiz.json', { type: 'application/json' });
  await user.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
  await screen.findByText('Editable copy');
  expect(api.postBytes).toHaveBeenCalledWith('/host/games/import?course_id=2', file, 'application/json');
});

it('offers archive for played games and only read/duplicate/export for archived games', async () => {
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [
    game, { ...game, id: 4, title: 'Played', is_played: true }, { ...game, id: 6, title: 'Archived', archived_at: '2026-09-29T12:00:00', is_played: true },
  ]);
  const user = userEvent.setup();
  page(<GamesPage />);
  const played = (await screen.findByText('Played')).closest('.p-5') as HTMLElement;
  expect(within(played).getByRole('button', { name: 'Archive' })).toBeTruthy();
  expect(within(played).queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(within(played).queryByRole('button', { name: 'Edit' })).toBeNull();
  const details = document.querySelector('details')!;
  expect(details.open).toBe(false);
  await user.click(screen.getByText('Archived games (1)'));
  expect(within(details).getAllByRole('button').map(button => button.textContent)).toEqual(['View questions', 'Images', 'Duplicate', 'Export']);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  await user.click(within(played).getByRole('button', { name: 'Archive' }));
  expect(api.post).toHaveBeenCalledWith('/host/games/4/archive');
});

it.each(['played', 'archived'])('keeps %s question content read-only but allows duplication', async state => {
  vi.mocked(api.get).mockImplementation(async path => path.endsWith('/questions') ? [question] : {
    ...game, is_played: state === 'played', archived_at: state === 'archived' ? '2026-09-30T12:00:00' : null,
  });
  vi.mocked(api.post).mockResolvedValue({ ...game, id: 9 });
  const user = userEvent.setup();
  page(<QuestionEditorPage />, '/games/3/questions', '/games/:gameId/questions');
  await screen.findByText('Pick B');
  for (const name of ['Add Question', 'Edit', 'Delete question 1', 'Move question 1 up', 'Move question 1 down']) {
    expect((screen.getByRole('button', { name, exact: true }) as HTMLButtonElement).disabled).toBe(true);
  }
  expect(screen.getByText(/Duplicate it to make changes/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Duplicate game' }));
  expect(api.post).toHaveBeenCalledWith('/host/games/3/duplicate');
  await screen.findByText('Editable copy');
});

it('surfaces a live-room 409 and reloads question lock state', async () => {
  let played = false;
  vi.mocked(api.get).mockImplementation(async path => path.endsWith('/questions') ? [question] : { ...game, is_played: played });
  vi.mocked(api.put).mockImplementation(async () => { played = true; throw new ApiError(409, 'Game is in use by room ABC234 (IN_PROGRESS)'); });
  const user = userEvent.setup();
  page(<QuestionEditorPage />, '/games/3/questions', '/games/:gameId/questions');
  await user.click(await screen.findByRole('button', { name: 'Edit', exact: true }));
  await user.click(screen.getByRole('button', { name: 'Save Question' }));
  expect((await screen.findByRole('alert')).textContent).toContain('ABC234 (IN_PROGRESS)');
  await screen.findByText(/has been played and is locked/);
  expect((screen.getByRole('button', { name: 'Save Question' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByLabelText('Prompt')).toHaveProperty('value', 'Pick B');
});

it('creates a ranking question from items entered in correct order', async () => {
  vi.mocked(api.post).mockResolvedValue({});
  const user = userEvent.setup();
  page(<QuestionEditorPage />, '/games/3/questions', '/games/:gameId/questions');
  await user.click(await screen.findByRole('button', { name: 'Add Question' }));
  await user.selectOptions(screen.getByLabelText('Question type'), 'ranking');
  expect((screen.getByLabelText('Time limit (seconds)') as HTMLInputElement).value).toBe('45');
  await user.type(screen.getByLabelText('Prompt'), 'Most to least reactive');
  for (const [i, text] of [' Na ', 'K', 'Ca', 'Mg'].entries()) await user.type(screen.getByLabelText(`Item ${i + 1}`), text);
  await user.click(screen.getByRole('button', { name: 'Move item 2 up' }));
  await user.click(screen.getByRole('button', { name: 'Add item' }));
  await user.type(screen.getByLabelText('Item 5'), 'Al');
  expect(screen.queryByRole('button', { name: 'Add item' })).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add item' }));
  expect(screen.queryByRole('button', { name: 'Add item' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Remove item 6' }));
  await user.clear(screen.getByLabelText('Points value'));
  await user.type(screen.getByLabelText('Points value'), '10');
  await user.click(screen.getByRole('button', { name: 'Save Question' }));
  expect(api.post).toHaveBeenCalledWith('/host/games/3/questions', {
    type: 'ranking', grading_type: 'ACCURACY', prompt: 'Most to least reactive',
    config: { items: ['K', 'Na', 'Ca', 'Mg', 'Al'] }, answer_data: { correctOrder: [0, 1, 2, 3, 4] },
    time_limit_seconds: 45, points_value: 10, media: {},
  });
});

it('edits a stored ranking question in correct order and resends that order', async () => {
  const ranking = { ...question, id: 6, type: 'ranking', prompt: 'Order these', points_value: 10, time_limit_seconds: 45,
    config: { items: ['Al', 'K', 'Zn', 'Mg', 'Na', 'Ca'] }, answer_data: { correctOrder: [1, 4, 5, 3, 0, 2] } };
  vi.mocked(api.get).mockImplementation(async path => path.endsWith('/questions') ? [ranking] : game);
  vi.mocked(api.put).mockResolvedValue({});
  const user = userEvent.setup();
  page(<QuestionEditorPage />, '/games/3/questions', '/games/:gameId/questions');
  await user.click(await screen.findByRole('button', { name: 'Edit', exact: true }));
  const items = ['K', 'Na', 'Ca', 'Mg', 'Al', 'Zn'];
  items.forEach((text, i) => expect((screen.getByLabelText(`Item ${i + 1}`) as HTMLInputElement).value).toBe(text));
  await user.click(screen.getByRole('button', { name: 'Save Question' }));
  expect(api.put).toHaveBeenCalledWith('/host/games/3/questions/6', expect.objectContaining({
    type: 'ranking', config: { items }, answer_data: { correctOrder: [0, 1, 2, 3, 4, 5] }, points_value: 10,
  }));
});

it('supports roster CSV mapping, import, and entry editing through course-scoped endpoints', async () => {
  const entry = { id: 7, netid: 'student', full_name: 'Student One', email: 'student@example.com', is_active: true, imported_at: '2026-09-30T12:00:00' };
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : [entry]);
  vi.mocked(api.post).mockResolvedValue({ imported: 1, updated: 0, deactivated: 0, errors: [] });
  vi.mocked(api.patch).mockResolvedValue({ ...entry, full_name: 'Renamed' });
  const user = userEvent.setup();
  page(<RosterPage />, '/courses/1/roster', '/courses/:courseId/roster');
  await screen.findByText('Student One');
  expect(screen.getByText(/Students missing from the imported rows will be deactivated/)).toBeTruthy();
  await user.upload(document.querySelector('input[type=file]') as HTMLInputElement,
    new File(['netid,full_name,email\nstudent,Student One,student@example.com'], 'roster.csv', { type: 'text/csv' }));
  await screen.findByText(/Map Columns/);
  await user.click(screen.getByRole('button', { name: /Import 1/ }));
  expect(api.post).toHaveBeenCalledWith('/host/courses/1/roster/import', { rows: [{ netid: 'student', full_name: 'Student One', email: 'student@example.com' }] });
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  await user.clear(screen.getByLabelText('Full name'));
  await user.type(screen.getByLabelText('Full name'), 'Renamed');
  await user.click(screen.getByRole('button', { name: 'Save', exact: true }));
  expect(api.patch).toHaveBeenCalledWith('/host/courses/1/roster/7', { netid: 'student', full_name: 'Renamed', email: 'student@example.com', is_active: true });
});

it('previews only active students omitted from a roster upload', async () => {
  const entries = [
    { id: 1, netid: 'alice', full_name: 'Alice', email: 'alice@example.com', is_active: true },
    { id: 2, netid: 'bob', full_name: 'Bob', email: 'bob@example.com', is_active: true },
    { id: 3, netid: 'carol', full_name: 'Carol', email: 'carol@example.com', is_active: false },
  ];
  vi.mocked(api.get).mockImplementation(async path => path === '/game/my-courses' ? courses : entries);
  const user = userEvent.setup();
  page(<RosterPage />, '/courses/1/roster', '/courses/:courseId/roster');
  await screen.findByText('Alice');
  await user.upload(screen.getByLabelText('Roster CSV'),
    new File(['netid,full_name,email\nalice,Alice,alice@example.com'], 'roster.csv', { type: 'text/csv' }));
  const warning = await screen.findByText(/1 active student is not in this file/);
  expect(within(warning.parentElement!).getByText('Bob (bob)')).toBeTruthy();
  expect(within(warning.parentElement!).queryByText(/Alice|Carol/)).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

it('shows a roster permission denial without enabling import', async () => {
  vi.mocked(api.get).mockRejectedValue(new ApiError(403, 'You do not have HOST access to this course'));
  page(<RosterPage />, '/courses/2/roster', '/courses/:courseId/roster');
  expect((await screen.findByRole('alert')).textContent).toContain('HOST access');
  expect(screen.queryByRole('button', { name: 'Upload CSV' })).toBeNull();
});

it('filters Home games by course, defaults guests off, and only offers lobby deletion', async () => {
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/game/my-courses') return courses;
    if (path === '/game/my-games') return [game, { ...game, id: 4, title: 'Quiz B', course_id: 2 }];
    return [{ ...session, status: 'LOBBY' }, { ...session, session_id: 'live', room_code: 'XYZ234', status: 'IN_PROGRESS' }];
  });
  vi.mocked(api.post).mockResolvedValue({ room_code: 'ABC234' });
  const user = userEvent.setup();
  page(<HomePage />);
  await screen.findByRole('option', { name: 'Course A — Fall' });
  expect((screen.getByLabelText('Quiz') as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1);
  await user.selectOptions(screen.getByLabelText('Course'), '1');
  expect(screen.queryByRole('option', { name: 'Quiz B' })).toBeNull();
  expect((screen.getByRole('checkbox', { name: /Allow guests/ }) as HTMLInputElement).checked).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Create Room' }));
  expect(api.post).toHaveBeenCalledWith('/game/rooms', { course_id: 1, game_id: 3, allow_guests: false });
});

it('removes Home deletion after a lobby starts, including for an admin', async () => {
  let status: SessionItem['status'] = 'LOBBY';
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/game/my-courses') return courses;
    if (path === '/game/my-games') return [game];
    return [{ ...session, status }];
  });
  vi.mocked(api.delete).mockRejectedValue(new ApiError(409, 'Session status changed from LOBBY to IN_PROGRESS. Nothing was deleted.'));
  const user = userEvent.setup();
  page(<HomePage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  status = 'IN_PROGRESS';
  await user.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText('In Progress');
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledWith('/game/sessions/abc?expected_status=LOBBY');
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Rejoin' })).toBeTruthy();
  expect(screen.getByText(/Nothing was deleted/)).toBeTruthy();
});

it('deletes an unchanged lobby from Home with a lobby precondition', async () => {
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/game/my-courses') return courses;
    if (path === '/game/my-games') return [game];
    return [{ ...session, status: 'LOBBY' }];
  });
  const user = userEvent.setup();
  page(<HomePage />);
  await user.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
  await user.click(screen.getByRole('button', { name: 'Confirm' }));
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledWith('/game/sessions/abc?expected_status=LOBBY');
  await waitFor(() => expect(screen.queryByText('Active Sessions')).toBeNull());
});

it('looks up the session ID on GameOver and downloads scores and summary', async () => {
  vi.mocked(api.get).mockResolvedValue({ session_id: 'abc' });
  const user = userEvent.setup();
  page(<GameOverPage />, '/game/ABC234/gameover', '/game/:code/gameover');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Download scores (CSV)' }) as HTMLButtonElement).disabled).toBe(false));
  expect(api.get).toHaveBeenCalledWith('/game/rooms/ABC234');
  await user.click(screen.getByRole('button', { name: 'Download scores (CSV)' }));
  expect(api.download).toHaveBeenLastCalledWith('/host/sessions/abc/export?format=raw');
  await user.click(screen.getByRole('button', { name: 'Download summary (HTML)' }));
  expect(api.download).toHaveBeenLastCalledWith('/host/sessions/abc/report');
  expect(screen.getByRole('link', { name: 'Sessions' }).getAttribute('href')).toBe('/sessions');
});
