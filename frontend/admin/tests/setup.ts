import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  window.history.replaceState({}, '', '/');
});

Object.defineProperty(window, 'matchMedia', { writable: true, value: (media: string) => ({
  matches: false, media, onchange: null,
  addEventListener() {}, removeEventListener() {},
}) });
