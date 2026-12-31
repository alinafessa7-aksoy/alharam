import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  setLogLevel,
  waitForPendingWrites,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  hasPendingOfflineWrites,
  markAllSynced,
  markPendingWrite,
  setOnlineStatus,
  setSyncStatus,
} from './offlineSyncState';

const app = initializeApp(firebaseConfig);

if (typeof window !== 'undefined') {
  setLogLevel('error');
}

function createFirestoreClient(): Firestore {
  if (typeof window !== 'undefined') {
    try {
      return initializeFirestore(
        app,
        {
          experimentalForceLongPolling: true,
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
        },
        firebaseConfig.firestoreDatabaseId,
      );
    } catch {
      try {
        return initializeFirestore(
          app,
          {
            experimentalForceLongPolling: true,
            localCache: persistentLocalCache({
              tabManager: persistentSingleTabManager({ forceOwnership: true }),
            }),
          },
          firebaseConfig.firestoreDatabaseId,
        );
      } catch {
        try {
          return initializeFirestore(
            app,
            { experimentalForceLongPolling: true },
            firebaseConfig.firestoreDatabaseId,
          );
        } catch {
          return getFirestore(app, firebaseConfig.firestoreDatabaseId);
        }
      }
    }
  }
  return getFirestore(app, firebaseConfig.firestoreDatabaseId);
}

export const db = createFirestoreClient();

let syncInFlight: Promise<boolean> | null = null;
let verifyInFlight: Promise<CloudSyncResult> | null = null;
let enableNetworkInFlight: Promise<void> | null = null;
let testConnectionInFlight: Promise<boolean> | null = null;
let lastEnableNetworkAt = 0;
let retryTimerId: number | null = null;
let retryAttempt = 0;
let firestoreClientCrashed = false;
const crashListeners = new Set<(crashed: boolean) => void>();

export function isFirestoreAssertionError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err || '');
  return (
    raw.includes('INTERNAL ASSERTION FAILED') ||
    raw.includes('ID: b815') ||
    raw.includes('ID: ca9') ||
    raw.includes('ID: ve9')
  );
}

export function isFirestoreClientCrashed(): boolean {
  return firestoreClientCrashed;
}

export function subscribeFirestoreCrash(listener: (crashed: boolean) => void): () => void {
  crashListeners.add(listener);
  if (firestoreClientCrashed) {
    listener(true);
  }
  return () => {
    crashListeners.delete(listener);
  };
}

export function notifyFirestoreClientCrash(err: unknown): void {
  if (!isFirestoreAssertionError(err)) return;
  if (firestoreClientCrashed) return;
  firestoreClientCrashed = true;
  cancelPendingSyncRetry();
  setSyncStatus('idle');
  crashListeners.forEach((fn) => fn(true));
}

export function cancelPendingSyncRetry(): void {
  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }
  retryAttempt = 0;
}

export function schedulePendingSyncRetry(): void {
  if (typeof window === 'undefined') return;
  if (firestoreClientCrashed) return;
  if (isDeviceOffline() || !hasPendingOfflineWrites()) return;
  if (retryTimerId !== null || syncInFlight || verifyInFlight) return;

  const delayMs = Math.min(30_000, 3_000 * Math.pow(2, retryAttempt));
  retryAttempt = Math.min(retryAttempt + 1, 4);
  retryTimerId = window.setTimeout(() => {
    retryTimerId = null;
    if (!firestoreClientCrashed && !isDeviceOffline() && hasPendingOfflineWrites()) {
      void flushPendingWritesToServer();
    }
  }, delayMs);
}

export function isDeviceOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export type CloudSyncResult = {
  ok: boolean;
  code?: 'offline' | 'auth' | 'permission' | 'timeout' | 'unreachable' | 'crashed' | 'unknown';
  message?: string;
};

const ENABLE_NETWORK_COOLDOWN_MS = 15_000;
const CRASH_USER_MESSAGE =
  'توقفت جلسة الاتصال بقاعدة البيانات مؤقتاً بسبب تذبذب الشبكة — يرجى تحديث الصفحة الآن ثم إعادة المحاولة.';

export async function syncFirestoreNetworkState(
  online: boolean,
  forceEnable = false,
): Promise<void> {
  setOnlineStatus(online);
  if (firestoreClientCrashed) {
    cancelPendingSyncRetry();
    return;
  }
  try {
    if (!online) {
      cancelPendingSyncRetry();
      // Do not call disableNetwork(db) on transient offline events — Firestore queues locally
      // and reconnects much more reliably without tearing down its active transport channel.
    } else if (forceEnable) {
      const now = Date.now();
      if (enableNetworkInFlight) {
        await enableNetworkInFlight;
        return;
      }
      if (now - lastEnableNetworkAt < ENABLE_NETWORK_COOLDOWN_MS) {
        return;
      }
      lastEnableNetworkAt = now;
      enableNetworkInFlight = enableNetwork(db).finally(() => {
        enableNetworkInFlight = null;
      });
      await enableNetworkInFlight;
    }
  } catch (err) {
    if (isFirestoreAssertionError(err)) {
      notifyFirestoreClientCrash(err);
    }
    // Ignore transient network state toggle errors
  }
}

async function probeFirestoreRest(
  timeoutMs = 8_000,
): Promise<'ok' | 'auth' | 'permission' | 'unreachable'> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return 'auth';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents/schoolSettings/main`;

  const doGet = async (forceRefreshToken: boolean): Promise<Response | 'auth' | 'unreachable'> => {
    let token: string;
    try {
      token = await currentUser.getIdToken(forceRefreshToken);
    } catch {
      return 'auth';
    }
    try {
      return await fetch(url, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });
    } catch {
      return 'unreachable';
    }
  };

  try {
    let res = await doGet(false);
    if (typeof res === 'string') return res;
    if (res.status === 401) {
      res = await doGet(true);
      if (typeof res === 'string') return res;
    }
    if (res.ok || res.status === 404) return 'ok';
    if (res.status === 401) return 'auth';
    if (res.status === 403) return 'permission';
    return 'unreachable';
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies live reachability with Firestore and waits for all queued offline writes
 * to finish uploading to the server. Single-flight: concurrent calls share one request.
 */
export async function verifyCloudSync(timeoutMs = 20_000): Promise<CloudSyncResult> {
  if (firestoreClientCrashed) {
    return {
      ok: false,
      code: 'crashed',
      message: CRASH_USER_MESSAGE,
    };
  }
  if (isDeviceOffline()) {
    cancelPendingSyncRetry();
    setOnlineStatus(false);
    return {
      ok: false,
      code: 'offline',
      message: 'الجهاز غير متصل بالإنترنت حالياً — تحقق من الشبكة ثم أعد الضغط على «مزامنة».',
    };
  }

  // True single-flight: return the active verification promise instead of firing overlapping requests
  if (verifyInFlight) {
    return verifyInFlight;
  }

  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }

  verifyInFlight = (async (): Promise<CloudSyncResult> => {
    // If a background flush is already running, wait for it once before probing
    if (syncInFlight) {
      const ok = await syncInFlight.catch(() => false);
      if (firestoreClientCrashed) {
        return { ok: false, code: 'crashed', message: CRASH_USER_MESSAGE };
      }
      if (ok && !hasPendingOfflineWrites()) {
        markAllSynced(true);
        return { ok: true };
      }
    }

    const hadPending = hasPendingOfflineWrites();
    setSyncStatus('syncing');

    const flushPromise = (async (): Promise<CloudSyncResult> => {
      try {
        // Verify auth + direct HTTPS reachability first without resetting active Firestore streams
        const restStatus = await probeFirestoreRest(Math.min(8_000, timeoutMs));
        if (restStatus === 'auth') {
          setSyncStatus('idle');
          return {
            ok: false,
            code: 'auth',
            message: 'انتهت صلاحية جلسة الدخول — يرجى تسجيل الخروج ثم الدخول مجدداً لإتمام المزامنة.',
          };
        }
        if (restStatus === 'permission') {
          setSyncStatus('idle');
          return {
            ok: false,
            code: 'permission',
            message: 'الحساب غير مصرح له أو تم تغيير كلمة السر من الإدارة — يرجى تسجيل الخروج ثم الدخول مجدداً.',
          };
        }
        if (restStatus === 'unreachable') {
          if (hadPending || hasPendingOfflineWrites()) {
            schedulePendingSyncRetry();
          }
          setSyncStatus('idle');
          return {
            ok: false,
            code: 'unreachable',
            message: 'تعذر الوصول إلى خادم قاعدة البيانات السحابية — تحقق من اتصال الإنترنت أو جرّب شبكة أخرى.',
          };
        }

        // Server is confirmed reachable via HTTPS; now flush queued Firestore mutations.
        await Promise.race([
          waitForPendingWrites(db),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('sync-timeout')), timeoutMs),
          ),
        ]);

        cancelPendingSyncRetry();
        markAllSynced(true);
        return { ok: true };
      } catch (err) {
        if (isFirestoreAssertionError(err)) {
          notifyFirestoreClientCrash(err);
          return {
            ok: false,
            code: 'crashed',
            message: CRASH_USER_MESSAGE,
          };
        }
        const msg = err instanceof Error ? err.message : String(err || '');
        if (isDeviceOffline()) {
          cancelPendingSyncRetry();
          setOnlineStatus(false);
          return {
            ok: false,
            code: 'offline',
            message: 'انقطع اتصال الإنترنت أثناء المزامنة — أعد المحاولة بعد عودة الشبكة.',
          };
        }
        if (msg === 'sync-timeout') {
          // Only trigger a cooldown-guarded enableNetwork call after an actual timeout
          void syncFirestoreNetworkState(true, true);
          if (hadPending || hasPendingOfflineWrites()) {
            schedulePendingSyncRetry();
          }
          setSyncStatus('idle');
          return {
            ok: false,
            code: 'timeout',
            message: 'الخادم متصل، لكن رفع بعض التعديلات تأخر — أعد الضغط على «مزامنة» بعد لحظات.',
          };
        }
        if (hadPending || hasPendingOfflineWrites()) {
          schedulePendingSyncRetry();
        }
        setSyncStatus('idle');
        return {
          ok: false,
          code: 'unknown',
          message: getReadableFirestoreMessage(
            err,
            'تعذر التأكد من اكتمال المزامنة مع الخادم حالياً — تحقق من الاتصال ثم أعد المحاولة.',
          ),
        };
      }
    })();

    syncInFlight = flushPromise.then((res) => res.ok);
    try {
      return await flushPromise;
    } finally {
      syncInFlight = null;
      verifyInFlight = null;
      if (!firestoreClientCrashed && !isDeviceOffline() && hasPendingOfflineWrites() && retryTimerId === null) {
        schedulePendingSyncRetry();
      }
    }
  })();

  return verifyInFlight;
}

/**
 * Waits for all queued offline Firestore mutations to finish uploading to the server.
 * Safe to invoke repeatedly; deduplicates concurrent sync calls.
 */
export async function flushPendingWritesToServer(
  timeoutMs = 20_000,
  forceReconnect = false,
): Promise<boolean> {
  if (firestoreClientCrashed) {
    cancelPendingSyncRetry();
    return false;
  }
  if (forceReconnect) {
    const res = await verifyCloudSync(timeoutMs);
    return res.ok;
  }

  if (isDeviceOffline()) {
    cancelPendingSyncRetry();
    setOnlineStatus(false);
    return false;
  }
  if (verifyInFlight) {
    return verifyInFlight.then((r) => r.ok);
  }
  if (syncInFlight) return syncInFlight;

  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }

  syncInFlight = (async () => {
    const hadPending = hasPendingOfflineWrites();
    if (hadPending) {
      setSyncStatus('syncing');
    }
    try {
      await Promise.race([
        waitForPendingWrites(db),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('sync-timeout')), timeoutMs),
        ),
      ]);
      cancelPendingSyncRetry();
      markAllSynced(false);
      return true;
    } catch (err) {
      if (isFirestoreAssertionError(err)) {
        notifyFirestoreClientCrash(err);
        return false;
      }
      if (isDeviceOffline()) {
        cancelPendingSyncRetry();
        setOnlineStatus(false);
      } else if (hadPending || hasPendingOfflineWrites()) {
        setSyncStatus('idle');
        schedulePendingSyncRetry();
      } else {
        setSyncStatus('idle');
      }
      return false;
    } finally {
      syncInFlight = null;
      if (!firestoreClientCrashed && !isDeviceOffline() && hasPendingOfflineWrites() && retryTimerId === null) {
        schedulePendingSyncRetry();
      }
    }
  })();

  return syncInFlight;
}

/**
 * Executes a Firestore write mutation so the UI never hangs when offline or on a dead link.
 * Firestore persists the mutation in IndexedDB immediately and auto-syncs once back online.
 */
export async function runFirestoreWrite(
  writePromise: Promise<void>,
  fallbackTimeoutMs = 4500,
): Promise<{ queuedOffline: boolean }> {
  if (firestoreClientCrashed) {
    throw new Error(CRASH_USER_MESSAGE);
  }
  if (isDeviceOffline()) {
    markPendingWrite(1);
    writePromise
      .then(() => {
        void flushPendingWritesToServer();
      })
      .catch((err) => {
        markPendingWrite(-1);
        if (isFirestoreAssertionError(err)) {
          notifyFirestoreClientCrash(err);
        }
      });
    // Allow IndexedDB queuing and local snapshot updates to flush cleanly
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { queuedOffline: true };
  }

  let settled = false;
  let timerId: number | null = null;

  try {
    const outcome = await Promise.race<'done' | 'timeout'>([
      writePromise.then(() => {
        settled = true;
        return 'done';
      }),
      new Promise<'timeout'>((resolve) => {
        timerId = window.setTimeout(() => resolve('timeout'), fallbackTimeoutMs);
      }),
    ]);

    if (outcome === 'timeout' && !settled) {
      markPendingWrite(1);
      schedulePendingSyncRetry();
      writePromise
        .then(() => {
          void flushPendingWritesToServer();
        })
        .catch((err) => {
          // Write was rejected by the server; avoid leaving a permanently stuck pending count
          markPendingWrite(-1);
          if (isFirestoreAssertionError(err)) {
            notifyFirestoreClientCrash(err);
          }
        });
      return { queuedOffline: true };
    }

    return { queuedOffline: false };
  } catch (err) {
    if (isFirestoreAssertionError(err)) {
      notifyFirestoreClientCrash(err);
    }
    throw err;
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  }
}

export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function getReadableFirestoreMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  let inner = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: string };
    if (parsed && typeof parsed.error === 'string') {
      inner = parsed.error;
    }
  } catch {
    // plain error message
  }

  if (isFirestoreAssertionError(inner)) {
    notifyFirestoreClientCrash(inner);
    return CRASH_USER_MESSAGE;
  }
  if (
    inner.includes('admin-restricted-operation') ||
    inner.includes('ADMIN_ONLY_OPERATION') ||
    inner.includes('operation-not-allowed')
  ) {
    return 'يجب تفعيل خيار الدخول المجهول (Anonymous) في لوحة تحكم Firebase (Authentication -> Sign-in method) ليتمكن الوكلاء والمرشدون من الدخول بالاسم وكلمة السر.';
  }
  if (
    inner.includes('the client is offline') ||
    inner.includes('unavailable') ||
    inner.includes('Could not reach Cloud Firestore')
  ) {
    return 'تعذر الاتصال بخادم قاعدة البيانات السحابية. تأكد من اتصال الإنترنت ثم أعد المحاولة.';
  }
  if (inner.includes('Missing or insufficient permissions')) {
    return 'ليست لديك صلاحية لتنفيذ هذه العملية. يرجى التحقق من تفعيل حسابك لدى الإدارة.';
  }
  if (inner.includes('Quota exceeded')) {
    return 'تم تجاوز الحد اليومي المسموح به للعمليات على قاعدة البيانات.';
  }
  return inner || fallback;
}

let connectionTested = false;

export async function testConnection(force = false): Promise<boolean> {
  if (firestoreClientCrashed) return false;
  if (connectionTested && !force) return true;
  if (testConnectionInFlight) return testConnectionInFlight;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  connectionTested = true;

  testConnectionInFlight = (async () => {
    const probe = async () => {
      await getDocFromServer(doc(db, 'test', 'connection'));
    };

    try {
      await probe();
      return true;
    } catch (error) {
      if (isFirestoreAssertionError(error)) {
        notifyFirestoreClientCrash(error);
        return false;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('the client is offline') || msg.includes('unavailable')) {
        // Retry once after short delay in case of transient startup handshake
        await new Promise((resolve) => setTimeout(resolve, 1200));
        if (firestoreClientCrashed) return false;
        try {
          await probe();
          return true;
        } catch (retryError) {
          if (isFirestoreAssertionError(retryError)) {
            notifyFirestoreClientCrash(retryError);
            return false;
          }
          const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
          if (retryMsg.includes('the client is offline')) {
            console.error('Please check your Firebase configuration (client is offline).');
          }
          return false;
        }
      }
      // permission-denied or not-found means backend responded cleanly
      return true;
    } finally {
      testConnectionInFlight = null;
    }
  })();

  return testConnectionInFlight;
}
