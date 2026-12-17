import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import './styles/index.css';
import { applyThemePack } from '@arx/ui/theme/theme-packs';
import { App } from './app/App';

applyThemePack('muse-warm');

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root container #root not found in document.');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
