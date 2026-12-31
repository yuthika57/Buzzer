// Test-only entry point importing the production Canvas component.
import { fileURLToPath } from 'node:url';
const player = fileURLToPath(new URL('../../frontend/player', import.meta.url));
export default {
  root: fileURLToPath(new URL('../..', import.meta.url)),
  esbuild: { jsx: 'automatic', jsxImportSource: 'react' },
  resolve: {
    alias: {
      react: `${player}/node_modules/react`,
      'react-dom': `${player}/node_modules/react-dom`,
    },
  },
  server: { host: '127.0.0.1', port: 18082, strictPort: true, watch: null },
};
