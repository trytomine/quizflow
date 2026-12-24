type UpdateReadyListener = () => void;

const listeners = new Set<UpdateReadyListener>();
let swRegistration: ServiceWorkerRegistration | null = null;
let updateReady = false;
let initialized = false;
let lastVisibilityCheckAt = 0;

function notifyReady(): void {
  if (updateReady) return;
  updateReady = true;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function isPwaUpdateReady(): boolean {
  return updateReady;
}

export function onPwaUpdateReady(listener: UpdateReadyListener): () => void {
  listeners.add(listener);
  if (updateReady) {
    listener();
  }
  return () => {
    listeners.delete(listener);
  };
}

export function initPwaUpdater(): void {
  if (initialized) return;
  if (import.meta.env.VITE_QUIZFLOW_MODE !== 'static') return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  initialized = true;

  const watchRegistration = (reg: ServiceWorkerRegistration) => {
    swRegistration = reg;
    if (reg.waiting && navigator.serviceWorker.controller) {
      notifyReady();
    }
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          notifyReady();
        }
      });
    });
  };

  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register('/sw.js')
      .then(watchRegistration)
      .catch(() => undefined);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !swRegistration) return;
    const now = Date.now();
    if (now - lastVisibilityCheckAt < 60 * 60 * 1000) return;
    lastVisibilityCheckAt = now;
    void swRegistration.update().catch(() => undefined);
  });
}

export async function checkPwaSwUpdate(): Promise<boolean> {
  if (!swRegistration) return updateReady;
  try {
    await swRegistration.update();
    if (swRegistration.waiting && navigator.serviceWorker.controller) {
      notifyReady();
      return true;
    }
  } catch {
    // ignore offline errors
  }
  return updateReady;
}

export function applyPwaUpdate(): void {
  if (typeof window === 'undefined') return;
  const waiting = swRegistration?.waiting;
  if (!waiting || !('serviceWorker' in navigator)) {
    window.location.reload();
    return;
  }

  let reloaded = false;
  const doReload = () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };

  navigator.serviceWorker.addEventListener('controllerchange', doReload, { once: true });
  waiting.postMessage({ type: 'SKIP_WAITING' });
  window.setTimeout(doReload, 2500);
}
