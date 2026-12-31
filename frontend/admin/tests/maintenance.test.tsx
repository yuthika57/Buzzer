import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import App from '../src/App';
import GameMaintenancePage from '../src/pages/GameMaintenancePage';
import UserDetailPage from '../src/pages/UserDetailPage';
import { api, ApiError } from '../src/lib/api';

vi.mock('../src/lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/api')>(),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const courses = [{ id: 1, name: 'Course A', semester: 'Fall' }, { id: 2, name: 'Course B', semester: 'Spring' }];
const legacy = { id: 3, title: 'Legacy quiz', description: 'Old game', course_id: null, archived_at: null, is_played: true, session_count: 2 };
const archived = { ...legacy, id: 4, title: 'Archived quiz', course_id: 1, archived_at: '2026-09-30T12:00:00' };
let unassignedRows: typeof legacy[];
let archivedRows: typeof archived[];

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DEV', false);
  vi.stubEnv('BASE_URL', '/');
  unassignedRows = [legacy];
  archivedRows = [archived];
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/admin/courses') return courses;
    if (path === '/admin/games?unassigned=true') return unassignedRows;
    if (path === '/admin/games?archived=true') return archivedRows;
    if (path === '/admin/games/4') return archived;
    if (path === '/admin/users' || path === '/admin/users/guests') return [];
    throw new Error(`Unexpected GET ${path}`);
  });
  vi.mocked(api.post).mockResolvedValue({});
  vi.mocked(api.put).mockResolvedValue({});
  vi.mocked(api.delete).mockResolvedValue({});
});

it.each(['/', '/unknown', '/sessions', '/courses/1/roster', '/games/3/questions'])('lands on Users for %s and separates app links from admin navigation', async path => {
  localStorage.setItem('token', 'admin');
  window.history.replaceState({}, '', path);
  render(<App />);
  await screen.findByRole('heading', { name: 'Users', exact: true });
  expect(window.location.pathname).toBe('/users');
  const nav = within(screen.getByRole('navigation', { name: 'Administration' }));
  expect(nav.getAllByRole('link').map(a => a.textContent?.trim())).toEqual(['Users', 'Courses', 'Guests', 'Games (maintenance)', 'Questions']);
  expect(nav.queryByRole('link', { name: 'Sessions' })).toBeNull();
  const other = within(screen.getByRole('navigation', { name: 'Other apps' }));
  expect(other.getByRole('link', { name: 'Host tools' }).getAttribute('href')).toBe('/host/');
  expect(other.getByRole('link', { name: 'Player app' }).getAttribute('href')).toBe('/player/join');
});

it('protects the maintenance route, then sends login to Users', async () => {
  window.history.replaceState({}, '', '/games');
  vi.mocked(api.post).mockResolvedValue({ access_token: 'admin' });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { name: 'Admin Login' });
  expect(api.get).not.toHaveBeenCalled();
  await user.type(screen.getByPlaceholderText('Username'), 'admin');
  await user.type(screen.getByPlaceholderText('Password'), 'password');
  await user.click(screen.getByRole('button', { name: 'Sign In' }));
  await screen.findByRole('heading', { name: 'Users', exact: true });
  expect(localStorage.getItem('token')).toBe('admin');
  expect(window.location.pathname).toBe('/users');
});

it('keeps the admin basename out of links to the other built apps', async () => {
  vi.stubEnv('BASE_URL', '/admin/');
  window.history.replaceState({}, '', '/admin/');
  localStorage.setItem('token', 'admin');
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { name: 'Users', exact: true });
  expect(window.location.pathname).toBe('/admin/users');
  await user.click(screen.getByRole('link', { name: 'Games (maintenance)' }));
  await screen.findByRole('heading', { name: 'Unassigned games (1)' });
  expect(window.location.pathname).toBe('/admin/games');
  expect(screen.getAllByRole('link', { name: 'Host tools' }).map(a => a.getAttribute('href'))).toEqual(['/host/', '/host/games']);
});

it('navigates to maintenance and keeps course create/edit plus direct host roster links', async () => {
  localStorage.setItem('token', 'admin');
  const user = userEvent.setup();
  render(<App />);
  await user.click(screen.getByRole('link', { name: 'Games (maintenance)' }));
  await screen.findByRole('heading', { name: 'Unassigned games (1)' });
  expect(window.location.pathname).toBe('/games');
  await user.click(screen.getByRole('link', { name: 'Courses', exact: true }));
  await screen.findByText('Course A');
  expect(screen.getAllByRole('link', { name: 'Roster' })[0].getAttribute('href')).toBe('/host/courses/1/roster');
  await user.click(screen.getByRole('button', { name: 'New Course' }));
  await user.type(screen.getByPlaceholderText('Course name (e.g. CS 537)'), 'New course');
  await user.type(screen.getByPlaceholderText('Semester (e.g. Fall 2026)'), 'Fall');
  await user.click(screen.getByRole('button', { name: 'Create', exact: true }));
  expect(api.post).toHaveBeenCalledWith('/admin/courses', { name: 'New course', semester: 'Fall' });
  await user.click(screen.getByRole('button', { name: 'Edit Course A' }));
  await user.clear(screen.getByPlaceholderText('Course name'));
  await user.type(screen.getByPlaceholderText('Course name'), 'Renamed');
  await user.click(screen.getByRole('button', { name: 'Save', exact: true }));
  expect(api.put).toHaveBeenCalledWith('/admin/courses/1', { name: 'Renamed', semester: 'Fall' });
  await user.click(screen.getByRole('button', { name: 'Logout' }));
  expect(localStorage.getItem('token')).toBeNull();
  await screen.findByRole('heading', { name: 'Admin Login' });
});

it('assigns a required course to a played legacy game and refreshes both lists', async () => {
  vi.mocked(api.put).mockImplementation(async () => { unassignedRows = []; return {}; });
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  const assign = await screen.findByRole('button', { name: 'Assign course' });
  expect((assign as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Assignment is permanent/)).toBeTruthy();
  const legacySection = within(screen.getByRole('region', { name: 'Unassigned games (1)' }));
  expect(legacySection.getByText('Played / locked')).toBeTruthy();
  expect(legacySection.queryByRole('button', { name: /Delete|Edit/ })).toBeNull();
  await user.selectOptions(screen.getByLabelText('Course for Legacy quiz'), '2');
  await user.click(assign);
  expect(api.put).toHaveBeenCalledWith('/admin/games/3/course', { course_id: 2 });
  await screen.findByText('No unassigned games.');
  expect(screen.getByText('Archived quiz')).toBeTruthy();
  expect(api.get).toHaveBeenCalledWith('/admin/games?unassigned=true');
  expect(api.get).toHaveBeenCalledWith('/admin/games?archived=true');
});

it('unarchives while disabling repeated actions and removes the archived row', async () => {
  let finish!: () => void;
  vi.mocked(api.post).mockImplementation(() => new Promise(resolve => { finish = () => { archivedRows = []; resolve({}); }; }));
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.click(await screen.findByRole('button', { name: 'Unarchive' }));
  expect(api.post).toHaveBeenCalledWith('/admin/games/4/unarchive');
  expect((screen.getByRole('button', { name: 'Unarchive' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Delete permanently' }) as HTMLButtonElement).disabled).toBe(true);
  finish();
  await screen.findByText('No archived games.');
  expect(screen.getByText(/Played content remains locked/)).toBeTruthy();
});

it('disables assignment when no courses exist', async () => {
  const originalGet = vi.mocked(api.get).getMockImplementation()!;
  vi.mocked(api.get).mockImplementation(async path => path === '/admin/courses' ? [] : originalGet(path));
  render(<GameMaintenancePage />);
  await screen.findByText('Create a course in Courses before assigning games.');
  expect((screen.getByLabelText('Course for Legacy quiz') as HTMLSelectElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Assign course' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.put).not.toHaveBeenCalled();
});

it('fetches the current session count, allows cancel, and permanently deletes only after confirmation', async () => {
  const originalGet = vi.mocked(api.get).getMockImplementation()!;
  vi.mocked(api.get).mockImplementation(async path => path === '/admin/games/4' ? { ...archived, session_count: 7 } : originalGet(path));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.click(await screen.findByRole('button', { name: 'Delete permanently' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(confirm.mock.calls[0][0]).toContain('This deletes 7 sessions and all their scores');
  expect(confirm.mock.calls[0][0]).toContain('Archived quiz');
  expect(confirm.mock.calls[0][0]).toContain('cannot be undone');
  expect(api.delete).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  vi.mocked(api.delete).mockImplementation(async () => { archivedRows = []; return {}; });
  await user.click(screen.getByRole('button', { name: 'Delete permanently' }));
  await screen.findByText('No archived games.');
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(api.delete).toHaveBeenCalledWith('/admin/games/4');
});

it('does not offer permanent deletion when the refreshed game is no longer archived', async () => {
  const originalGet = vi.mocked(api.get).getMockImplementation()!;
  vi.mocked(api.get).mockImplementation(async path => {
    if (path === '/admin/games/4') { archivedRows = []; return { ...archived, archived_at: null }; }
    return originalGet(path);
  });
  const confirm = vi.spyOn(window, 'confirm');
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.click(await screen.findByRole('button', { name: 'Delete permanently' }));
  expect((await screen.findByRole('alert')).textContent).toContain('no longer archived');
  expect(confirm).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Delete permanently' })).toBeNull();
});

it('shows a live-room deletion conflict and retains the game', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.mocked(api.delete).mockRejectedValue(new ApiError(409, 'Game has a live room ABC234 (IN_PROGRESS)'));
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.click(await screen.findByRole('button', { name: 'Delete permanently' }));
  expect((await screen.findByRole('alert')).textContent).toContain('ABC234 (IN_PROGRESS)');
  expect(screen.getByText('Archived quiz')).toBeTruthy();
  expect(api.delete).toHaveBeenCalledTimes(1);
});

it('refreshes a course-assignment conflict without retrying', async () => {
  vi.mocked(api.put).mockImplementation(async () => { unassignedRows = []; throw new ApiError(409, 'This game already belongs to a course'); });
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.selectOptions(await screen.findByLabelText('Course for Legacy quiz'), '1');
  await user.click(screen.getByRole('button', { name: 'Assign course' }));
  expect((await screen.findByRole('alert')).textContent).toContain('already belongs');
  expect(screen.queryByRole('button', { name: 'Assign course' })).toBeNull();
  expect(api.put).toHaveBeenCalledTimes(1);
});

it('shows a denied read without maintenance actions', async () => {
  vi.mocked(api.get).mockRejectedValue(new ApiError(403, 'Admin access required'));
  render(<GameMaintenancePage />);
  expect((await screen.findByRole('alert')).textContent).toBe('Admin access required');
  expect(screen.queryByRole('button', { name: /Assign course|Unarchive|Delete permanently/ })).toBeNull();
});

it('clears stale actions when admin access is lost during a mutation', async () => {
  vi.mocked(api.post).mockImplementation(async () => {
    vi.mocked(api.get).mockRejectedValue(new ApiError(403, 'Admin access required'));
    throw new ApiError(403, 'Admin access required');
  });
  const user = userEvent.setup();
  render(<GameMaintenancePage />);
  await user.click(await screen.findByRole('button', { name: 'Unarchive' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Admin access required');
  expect(screen.queryByRole('button', { name: /Assign course|Unarchive|Delete permanently/ })).toBeNull();
});

it('keeps course HOST/PLAYER grants without requiring a game_access field', async () => {
  const detail = { id: 'u1', username: 'teacher', netid: null, display_name: 'Teacher', email: null,
    role: 'USER', created_at: '2026-09-30', last_login: null, course_access: [{ course_id: 1, role: 'HOST' }] };
  vi.mocked(api.get).mockImplementation(async path => path === '/admin/courses' ? courses : detail);
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/users/u1']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes>
    <Route path="/users/:userId" element={<UserDetailPage />} />
  </Routes></MemoryRouter>);
  await screen.findByText('Course Access');
  expect(screen.queryByText('Game Access')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add Courses' }));
  await user.click(within(screen.getByText('Course B — Spring').parentElement!).getByRole('checkbox'));
  await user.click(screen.getByRole('button', { name: 'PLAYER', exact: true }));
  await user.click(screen.getByRole('button', { name: 'Grant Selected (1)' }));
  expect(api.post).toHaveBeenCalledWith('/admin/users/u1/course-access', { course_id: 2, role: 'PLAYER' });
  expect(vi.mocked(api.get).mock.calls.every(([path]) => !path.includes('/games'))).toBe(true);
});
