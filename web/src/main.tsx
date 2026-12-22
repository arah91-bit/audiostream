/// <reference types="vite/client" />

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { OwnerSetup } from './components/OwnerSetup';
import { applyTheme, getStoredTheme } from './theme';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/source-serif-4';
import './index.css';

applyTheme(getStoredTheme());

if (import.meta.env.PROD && !window.AudioStreamIOS && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => {
    // Online use remains available if installation fails.
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/^\/setup\/?$/.test(window.location.pathname) ? <OwnerSetup /> : <App />}
  </StrictMode>
);
