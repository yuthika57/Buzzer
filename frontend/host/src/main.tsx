import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/nunito-sans';
import './index.css';
import App from './App';
import { applyStoredTheme } from './lib/theme';

// Apply a saved light/dark choice before the first render (T9 theme runtime).
applyStoredTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
