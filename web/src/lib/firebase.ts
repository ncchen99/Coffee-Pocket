/**
 * Firebase Analytics — loaded lazily, off the critical path.
 *
 * `firebase/app` + `firebase/analytics` (~150 kB min) are pulled in via dynamic
 * import() only once the browser is idle, so they never block first paint and never
 * inflate the initial bundle.
 */
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

let started = false;

async function initAnalytics(): Promise<void> {
  const [{ initializeApp, getApp, getApps }, { getAnalytics, isSupported }] = await Promise.all([
    import("firebase/app"),
    import("firebase/analytics"),
  ]);
  if (!(await isSupported())) return;
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  getAnalytics(app);
}

/** Schedule analytics init for when the main thread is idle (fallback: 2.5 s). */
export function scheduleAnalytics(): void {
  if (started || typeof window === "undefined") return;
  if (!firebaseConfig.apiKey || !firebaseConfig.measurementId) return;
  started = true;
  const run = () => {
    initAnalytics().catch((err) => console.warn("Firebase Analytics init failed", err));
  };
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof w.requestIdleCallback === "function") {
    w.requestIdleCallback(run, { timeout: 5000 });
  } else {
    window.setTimeout(run, 2500);
  }
}
