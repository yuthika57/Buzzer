import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { applyStoredTheme, getStoredTheme, resolvedTheme, THEME_KEY, toggleTheme } from '../src/lib/theme';
import ThemeToggle from '../src/components/ThemeToggle';

// jsdom has no matchMedia; stub one whose OS preference each test controls.
function stubSystemTheme(dark: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: dark && query === '(prefers-color-scheme: dark)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});
afterEach(() => vi.unstubAllGlobals());

it('follows the OS until the user chooses, then the saved choice wins', () => {
  stubSystemTheme(true);
  expect(getStoredTheme()).toBeNull();
  expect(resolvedTheme()).toBe('dark');

  expect(toggleTheme()).toBe('light');
  expect(localStorage.getItem(THEME_KEY)).toBe('light');
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(resolvedTheme()).toBe('light');
});

it('applies a saved choice on load and ignores unknown stored values', () => {
  localStorage.setItem(THEME_KEY, 'dark');
  applyStoredTheme();
  expect(document.documentElement.dataset.theme).toBe('dark');

  localStorage.setItem(THEME_KEY, 'purple');
  applyStoredTheme();
  expect(getStoredTheme()).toBeNull();
  expect(document.documentElement.dataset.theme).toBeUndefined();
});

it('still switches when storage is blocked, without persisting', () => {
  stubSystemTheme(false);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  expect(toggleTheme()).toBe('dark');
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(toggleTheme()).toBe('light');
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(toggleTheme()).toBe('dark');
  expect(document.documentElement.dataset.theme).toBe('dark');
  vi.restoreAllMocks();
  expect(localStorage.getItem(THEME_KEY)).toBeNull();
});

it('keeps the current page choice when another tab changes storage', () => {
  stubSystemTheme(false);
  toggleTheme();
  // A different tab changes the shared key without changing this document's root.
  localStorage.setItem(THEME_KEY, 'light');
  expect(resolvedTheme()).toBe('dark');
  expect(toggleTheme()).toBe('light');

  localStorage.setItem(THEME_KEY, 'dark');
  applyStoredTheme();
  expect(resolvedTheme()).toBe('dark');
});

it('toggle button labels the theme it switches to', async () => {
  stubSystemTheme(false);
  render(<ThemeToggle />);
  await userEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeTruthy();
});
