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
let retryTimerId: number | null = null;
let retryAttempt = 0;

export function cancelPendingSyncRetry(): void {
  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }
  retryAttempt = 0;
}

export function schedulePendingSyncRetry(): void {
  if (typeof window === 'undefined') return;
  if (isDeviceOffline() || !hasPendingOfflineWrites()) return;
  if (retryTimerId !== null || syncInFlight) return;

  const delayMs = Math.min(30_000, 3_000 * Math.pow(2, retryAttempt));
  retryAttempt = Math.min(retryAttempt + 1, 4);
  retryTimerId = window.setTimeout(() => {
    retryTimerId = null;
    if (!isDeviceOffline() && hasPendingOfflineWrites()) {
      void flushPendingWritesToServer();
    }
  }, delayMs);
}

export function isDeviceOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export type CloudSyncResult = {
  ok: boolean;
  code?: 'offline' | 'auth' | 'permission' | 'timeout' | 'unreachable' | 'unknown';
  message?: string;
};

export async function syncFirestoreNetworkState(
  online: boolean,
  forceEnable = false,
): Promise<void> {
  setOnlineStatus(online);
  try {
    if (!online) {
      cancelPendingSyncRetry();
      // Do not call disableNetwork(db) on transient offline events — Firestore queues locally
      // and reconnects much more reliably without tearing down its active transport channel.
    } else if (forceEnable) {
      await enableNetwork(db);
    }
  } catch {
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
 * to finish uploading to the server. Returns a clear diagnostic result on failure.
 */
export async function verifyCloudSync(timeoutMs = 20_000): Promise<CloudSyncResult> {
  if (isDeviceOffline()) {
    cancelPendingSyncRetry();
    setOnlineStatus(false);
    return {
      ok: false,
      code: 'offline',
      message: 'الجهاز غير متصل بالإنترنت حالياً — تحقق من الشبكة ثم أعد الضغط على «مزامنة».',
    };
  }

  if (syncInFlight) {
    await syncInFlight.catch(() => false);
  }

  if (retryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(retryTimerId);
    retryTimerId = null;
  }

  let outcome: CloudSyncResult = { ok: false, code: 'unknown' };

  syncInFlight = (async () => {
    const hadPending = hasPendingOfflineWrites();
    setSyncStatus('syncing');

    try {
      await syncFirestoreNetworkState(true, true);

      // Verify auth + direct HTTPS reachability first so we catch stalled/blocked networks or expired sessions fast.
      const restStatus = await probeFirestoreRest(Math.min(8_000, timeoutMs));
      if (restStatus === 'auth') {
        outcome = {
          ok: false,
          code: 'auth',
          message: 'انتهت صلاحية جلسة الدخول — يرجى تسجيل الخروج ثم الدخول مجدداً لإتمام المزامنة.',
        };
        setSyncStatus('idle');
        return false;
      }
      if (restStatus === 'permission') {
        outcome = {
          ok: false,
          code: 'permission',
          message: 'الحساب غير مصرح له أو تم تغيير كلمة السر من الإدارة — يرجى تسجيل الخروج ثم الدخول مجدداً.',
        };
        setSyncStatus('idle');
        return false;
      }
      if (restStatus === 'unreachable') {
        outcome = {
          ok: false,
          code: 'unreachable',
          message: 'تعذر الوصول إلى خادم قاعدة البيانات السحابية — تحقق من اتصال الإنترنت أو جرّب شبكة أخرى.',
        };
        if (hadPending || hasPendingOfflineWrites()) {
          schedulePendingSyncRetry();
        }
        setSyncStatus('idle');
        return false;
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
      outcome = { ok: true };
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '');
      if (isDeviceOffline()) {
        cancelPendingSyncRetry();
        setOnlineStatus(false);
        outcome = {
          ok: false,
          code: 'offline',
          message: 'انقطع اتصال الإنترنت أثناء المزامنة — أعد المحاولة بعد عودة الشبكة.',
        };
      } else if (msg === 'sync-timeout') {
        outcome = {
          ok: false,
          code: 'timeout',
          message: 'الخادم متصل، لكن رفع بعض التعديلات تأخر — أعد الضغط على «مزامنة» بعد لحظات.',
        };
        if (hadPending || hasPendingOfflineWrites()) {
          schedulePendingSyncRetry();
        }
        setSyncStatus('idle');
      } else {
        outcome = {
          ok: false,
          code: 'unknown',
          message: getReadableFirestoreMessage(
            err,
            'تعذر التأكد من اكتمال المزامنة مع الخادم حالياً — تحقق من الاتصال ثم أعد المحاولة.',
          ),
        };
        if (hadPending || hasPendingOfflineWrites()) {
          schedulePendingSyncRetry();
        }
        setSyncStatus('idle');
      }
      return false;
    } finally {
      syncInFlight = null;
      if (!isDeviceOffline() && hasPendingOfflineWrites() && retryTimerId === null) {
        schedulePendingSyncRetry();
      }
    }
  })();

  await syncInFlight;
  return outcome;
}

/**
 * Waits for all queued offline Firestore mutations to finish uploading to the server.
 * Safe to invoke repeatedly; deduplicates concurrent sync calls.
 */
export async function flushPendingWritesToServer(
  timeoutMs = 20_000,
  forceReconnect = false,
): Promise<boolean> {
  if (forceReconnect) {
    const res = await verifyCloudSync(timeoutMs);
    return res.ok;
  }

  if (isDeviceOffline()) {
    cancelPendingSyncRetry();
    setOnlineStatus(false);
    return false;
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
      await syncFirestoreNetworkState(true, false);
      await Promise.race([
        waitForPendingWrites(db),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('sync-timeout')), timeoutMs),
        ),
      ]);
      cancelPendingSyncRetry();
      markAllSynced(false);
      return true;
    } catch {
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
      if (!isDeviceOffline() && hasPendingOfflineWrites() && retryTimerId === null) {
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
  if (isDeviceOffline()) {
    markPendingWrite(1);
    writePromise
      .then(() => {
        void flushPendingWritesToServer();
      })
      .catch(() => {
        markPendingWrite(-1);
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
        .catch(() => {
          // Write was rejected by the server; avoid leaving a permanently stuck pending count
          markPendingWrite(-1);
        });
      return { queuedOffline: true };
    }

    return { queuedOffline: false };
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
  if (connectionTested && !force) return true;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  connectionTested = true;

  await syncFirestoreNetworkState(true);

  const probe = async () => {
    await getDocFromServer(doc(db, 'test', 'connection'));
  };

  try {
    await probe();
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline') || msg.includes('unavailable')) {
      // Retry once after short delay in case of transient startup handshake
      await new Promise((resolve) => setTimeout(resolve, 1200));
      try {
        await probe();
        return true;
      } catch (retryError) {
        const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
        if (retryMsg.includes('the client is offline')) {
          console.error('Please check your Firebase configuration (client is offline).');
        }
        return false;
      }
    }
    // permission-denied or not-found means backend responded cleanly
    return true;
  }
}
