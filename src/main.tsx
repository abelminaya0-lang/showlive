import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import './index.css';

async function cleanupStaleServiceWorkers(): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return false;
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    const hadController = Boolean(navigator.serviceWorker.controller);
    if (regs.length === 0) return false;
    await Promise.all(regs.map((r) => r.unregister()));
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    return hadController;
  } catch {
    return false;
  }
}

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    if (!sessionStorage.getItem('showlive_chunk_reload')) {
      sessionStorage.setItem('showlive_chunk_reload', '1');
      cleanupStaleServiceWorkers().finally(() => window.location.reload());
    }
  } catch {
    window.location.reload();
  }
});

if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    registerSW({
      immediate: true,
      onRegisteredSW(_swUrl, registration) {
        if (registration) {
          registration.update().catch(() => {});
        }
      },
    });
  } else {
    // In dev/preview mode, remove any previously installed SW that could serve stale HTML/chunks
    cleanupStaleServiceWorkers().then((hadController) => {
      if (!hadController) return;
      try {
        if (!sessionStorage.getItem('showlive_dev_sw_cleaned')) {
          sessionStorage.setItem('showlive_dev_sw_cleaned', '1');
          window.location.reload();
        }
      } catch {
        // Ignore storage errors
      }
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
