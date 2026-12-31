import type { Config } from 'tailwindcss';

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Nunito Sans Variable"', 'ui-rounded', 'system-ui', 'sans-serif'],
      },
      // Semantic tokens: values live in src/index.css.
      // Accents are `accent-*` so they don't clobber Tailwind's own cyan/pink/lime palettes.
      colors: {
        canvas: 'var(--canvas)',
        surface: { DEFAULT: 'var(--surface)', muted: 'var(--surface-muted)' },
        ink: { DEFAULT: 'var(--ink)', muted: 'var(--ink-muted)' },
        'fixed-ink': 'var(--fixed-ink)',
        edge: 'var(--edge)',
        divider: 'var(--divider)',
        brand: { DEFAULT: 'var(--brand)', strong: 'var(--brand-strong)', soft: 'var(--brand-soft)', on: 'var(--brand-on)' },
        success: { DEFAULT: 'var(--success)', soft: 'var(--success-soft)', on: 'var(--success-on)' },
        warning: { DEFAULT: 'var(--warning)', soft: 'var(--warning-soft)' },
        danger: { DEFAULT: 'var(--danger)', strong: 'var(--danger-strong)', soft: 'var(--danger-soft)', on: 'var(--danger-on)' },
        accent: {
          cyan: 'var(--accent-cyan)', 'cyan-soft': 'var(--accent-cyan-soft)',
          lime: 'var(--accent-lime)', 'lime-soft': 'var(--accent-lime-soft)',
          yellow: 'var(--accent-yellow)',
        },
        option: {
          1: 'var(--option-1)', 2: 'var(--option-2)', 3: 'var(--option-3)', 4: 'var(--option-4)',
          5: 'var(--option-5)', 6: 'var(--option-6)', 7: 'var(--option-7)', 8: 'var(--option-8)',
        },
        'qr-surface': 'var(--qr-surface)',
        scrim: 'var(--scrim)',
      },
      boxShadow: {
        pop: '3px 3px 0 var(--shadow)',
        'pop-sm': '2px 2px 0 var(--shadow)',
      },
      // App.tsx reserves the top 4rem for the fixed theme toggle (pt-16), so full-height
      // pages use min-h-page instead of min-h-screen to avoid a 4rem scroll on every screen.
      minHeight: {
        page: 'calc(100vh - 4rem)',
      },
    },
  },
  plugins: [],
} satisfies Config;
