import { fileURLToPath } from 'node:url';

export default {
  plugins: {
    // Name the .ts config explicitly: `tsc -b` emits a gitignored tailwind.config.js next to it,
    // and Tailwind 3 would otherwise load that (possibly stale) .js first.
    tailwindcss: { config: fileURLToPath(new URL('./tailwind.config.ts', import.meta.url)) },
    autoprefixer: {},
  },
};
