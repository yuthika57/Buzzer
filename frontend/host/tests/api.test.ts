import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/lib/api';

afterEach(() => vi.useRealTimers());

it('keeps permission/conflict status and backend messages, including the blocking room', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
    error: 'CONFLICT', message: 'Game is in use by room ABC234 (LOBBY)',
  }), { status: 409 })));
  await expect(api.put('/host/games/1', { title: 'New' })).rejects.toMatchObject({
    name: 'ApiError', status: 409, message: 'Game is in use by room ABC234 (LOBBY)',
  });
});

it('renders validation arrays as readable field errors', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
    detail: [{ loc: ['body', 'course_id'], msg: 'Field required' }],
  }), { status: 422 })));
  await expect(api.post('/host/games', {})).rejects.toThrow('course_id: Field required');
});

it('sends an authenticated multipart upload without a JSON content type', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('{"game_id":7}', { status: 201 }));
  vi.stubGlobal('fetch', fetch);
  localStorage.setItem('token', 'host-token');
  const form = new FormData();
  form.append('course_id', '3');
  form.append('file', new File(['{}'], 'quiz.json'));
  await expect(api.postForm('/host/games/import', form)).resolves.toEqual({ game_id: 7 });
  expect(fetch).toHaveBeenCalledWith('/api/host/games/import', {
    method: 'POST', headers: { Authorization: 'Bearer host-token' }, body: form,
  });
});

it('uploads bounded caller-owned bytes and fetches private image Blobs with cancellation and no cache', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response('{"id":"image"}'))
    .mockResolvedValueOnce(new Response('webp bytes', { headers: { 'Content-Type': 'image/webp' } }));
  vi.stubGlobal('fetch', fetch);
  localStorage.setItem('token', 'host-token');
  const file = new File(['png bytes'], 'clue.png', { type: 'image/png' });
  await expect(api.postBytes('/host/games/1/images', file)).resolves.toEqual({ id: 'image' });
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/host/games/1/images', {
    method: 'POST', headers: { Authorization: 'Bearer host-token', 'Content-Type': 'application/octet-stream' }, body: file,
  });
  const controller = new AbortController();
  const blob = await api.getBlob('/host/games/1/images/image/content', controller.signal);
  expect(blob.type).toBe('image/webp');
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/host/games/1/images/image/content', {
    headers: { Authorization: 'Bearer host-token' }, signal: controller.signal, cache: 'no-store',
  });
});

describe('authenticated downloads', () => {
  it('uses the response filename, downloads the blob, and releases its URL', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(new Response('Player,Total\nA,1', {
      headers: { 'Content-Disposition': 'attachment; filename="scores.csv"' },
    }));
    vi.stubGlobal('fetch', fetch);
    const create = vi.fn().mockReturnValue('blob:test');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    let filename = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { filename = this.download; });
    localStorage.setItem('token', 'host-token');
    await api.download('/host/sessions/abc/export?format=raw');
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer host-token');
    expect(filename).toBe('scores.csv');
    expect(create).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:test');
  });
  it('shows denied download errors instead of saving an error response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"You do not have HOST access to this course"}', { status: 403 })));
    await expect(api.download('/host/sessions/abc/report')).rejects.toBeInstanceOf(ApiError);
  });
});
