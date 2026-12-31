const BASE = '/api';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function checkedFetch(path: string, opts: RequestInit = {}): Promise<Response> {
  const token = localStorage.getItem('token');
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers as Record<string, string> ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    let message = typeof body.message === 'string' ? body.message : `HTTP ${res.status}`;
    if (typeof body.detail === 'string') message = body.detail;
    else if (Array.isArray(body.detail)) {
      message = body.detail.map((item: { loc?: (string | number)[]; msg?: string }) =>
        `${item.loc?.filter(part => part !== 'body').join('.') || 'Request'}: ${item.msg || 'Invalid value'}`,
      ).join('; ');
    }
    throw new ApiError(res.status, message);
  }
  return res;
}

async function apiFetch<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await checkedFetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return text ? JSON.parse(text) as T : {} as T;
}

async function download(path: string): Promise<void> {
  const res = await checkedFetch(path);
  const disposition = res.headers.get('Content-Disposition') ?? '';
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? 'download';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Allow the browser to consume the click before releasing the blob.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export const api = {
  get: <T>(path: string) => apiFetch<T>(path),
  post: <T>(path: string, body?: unknown) => apiFetch<T>(path, 'POST', body),
  put: <T>(path: string, body?: unknown) => apiFetch<T>(path, 'PUT', body),
  patch: <T>(path: string, body?: unknown) => apiFetch<T>(path, 'PATCH', body),
  delete: <T>(path: string) => apiFetch<T>(path, 'DELETE'),
  postForm: async <T>(path: string, body: FormData): Promise<T> => {
    // Let fetch supply the multipart Content-Type and boundary.
    const res = await checkedFetch(path, { method: 'POST', body });
    const text = await res.text();
    return text ? JSON.parse(text) as T : {} as T;
  },
  postBytes: async <T>(path: string, body: Blob, contentType = 'application/octet-stream'): Promise<T> => {
    const res = await checkedFetch(path, { method: 'POST', body, headers: { 'Content-Type': contentType } });
    return await res.json() as T;
  },
  getBlob: async (path: string, signal: AbortSignal): Promise<Blob> => {
    const res = await checkedFetch(path, { signal, cache: 'no-store' });
    return res.blob();
  },
  download,
};
