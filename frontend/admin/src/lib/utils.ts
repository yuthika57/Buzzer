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
