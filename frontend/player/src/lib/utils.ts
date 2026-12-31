import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// Teach tailwind-merge the T9 shadow names; otherwise it reads `shadow-pop` as a shadow
// colour, so `cn('shadow-pop', 'shadow-none')` would keep both and the pop shadow would win.
const twMerge = extendTailwindMerge({
  extend: { classGroups: { shadow: [{ shadow: ['pop', 'pop-sm'] }] } },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Returns true if the token is missing, malformed, or past its exp claim. */
export function isTokenExpired(token: string | null): boolean {
  if (!token) return true;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return Date.now() / 1000 >= (payload.exp ?? 0);
  } catch {
    return true;
  }
}
