import { expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/lib/api';
import { appUrl } from '../src/lib/appLinks';

it.each([
  [403, { message: 'Admin access required' }, 'Admin access required'],
  [409, { message: 'Room ABC234 is live' }, 'Room ABC234 is live'],
  [422, { detail: [{ loc: ['body', 'course_id'], msg: 'Field required' }] }, 'course_id: Field required'],
  [404, { detail: 'Game not found' }, 'Game not found'],
] as const)('retains status and explanation for HTTP %s', async (status, body, message) => {
  localStorage.setItem('token', 'admin');
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  const result = api.put('/admin/games/3/course', { course_id: 1 });
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status, message });
  expect(fetch).toHaveBeenCalledWith('/api/admin/games/3/course', expect.objectContaining({
    method: 'PUT', body: '{"course_id":1}', headers: expect.objectContaining({ Authorization: 'Bearer admin' }),
  }));
});

it('handles an empty successful deletion response', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
  await expect(api.delete('/admin/games/3')).resolves.toEqual({});
});

it('links to built app roots and deep routes', () => {
  vi.stubEnv('DEV', false);
  expect(appUrl('host')).toBe('/host/');
  expect(appUrl('host', '/courses/7/roster')).toBe('/host/courses/7/roster');
  expect(appUrl('player', '/join')).toBe('/player/join');
});

it('links to the separate Vite ports during development', () => {
  vi.stubEnv('DEV', true);
  const host = new URL(appUrl('host', '/courses/7/roster'));
  expect(host.hostname).toBe(window.location.hostname);
  expect(host.port).toBe('5173');
  expect(host.pathname).toBe('/courses/7/roster');
  const player = new URL(appUrl('player', '/join'));
  expect(player.port).toBe('5174');
  expect(player.pathname).toBe('/join');
});
