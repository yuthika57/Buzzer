import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { cn } from '../lib/utils';
import { onSystemThemeChange, resolvedTheme, toggleTheme, type Theme } from '../lib/theme';

// Theme toggle. The yellow pill's position
// (sun or moon side) shows the current theme; the label says what pressing it does.
export default function ThemeToggle({ className }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>(resolvedTheme);

  // Until the user picks a theme, follow OS changes so the icon matches what CSS shows.
  useEffect(() => onSystemThemeChange(() => {
    if (!document.documentElement.hasAttribute('data-theme')) setTheme(resolvedTheme());
  }), []);

  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => setTheme(toggleTheme())}
      className={cn(
        'inline-flex h-10 w-[4.5rem] shrink-0 items-center rounded-full border-2 border-edge bg-surface-muted p-0.5',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-2',
        className,
      )}
    >
      {(['light', 'dark'] as const).map(side => {
        const Icon = side === 'light' ? Sun : Moon;
        return (
          <span
            key={side}
            aria-hidden="true"
            className={cn(
              'flex h-full flex-1 items-center justify-center rounded-full',
              side === theme ? 'bg-accent-yellow text-fixed-ink' : 'text-ink-muted',
            )}
          >
            <Icon size={16} strokeWidth={2.5} />
          </span>
        );
      })}
    </button>
  );
}
