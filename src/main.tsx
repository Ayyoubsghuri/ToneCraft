import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Installable desktop/mobile app: register the offline service worker in production builds.
if (import.meta.env.PROD && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('Service worker registration failed', e));
  });
}

// Title-bar-less window (installed web app or desktop app): our top bar becomes the window header.
type WCO = EventTarget & { visible: boolean };
const wco = (navigator as Navigator & { windowControlsOverlay?: WCO }).windowControlsOverlay;
if (wco) {
  const sync = () => document.documentElement.classList.toggle('wco', wco.visible);
  sync();
  wco.addEventListener('geometrychange', sync);
}
