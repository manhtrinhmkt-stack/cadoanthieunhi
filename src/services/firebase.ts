import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  browserLocalPersistence,
  browserSessionPersistence,
  setPersistence,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  User as FirebaseUser
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  onSnapshot,
  Firestore
} from 'firebase/firestore';
import defaultConfig from '../../firebase-applet-config.json';

function cleanConfigVal(val: unknown, fallback: string = ''): string {
  const raw = typeof val === 'string' && val.trim().length > 0 ? val : fallback;
  return raw.trim().replace(/^["']|["']$/g, '');
}

// Support both compiled firebase-applet-config.json and VITE_ environment variables on Vercel
export const firebaseConfig = {
  projectId: cleanConfigVal(import.meta.env.VITE_FIREBASE_PROJECT_ID, defaultConfig.projectId),
  appId: cleanConfigVal(import.meta.env.VITE_FIREBASE_APP_ID, defaultConfig.appId),
  apiKey: cleanConfigVal(import.meta.env.VITE_FIREBASE_API_KEY, defaultConfig.apiKey),
  authDomain: cleanConfigVal(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN, defaultConfig.authDomain),
  firestoreDatabaseId: cleanConfigVal(import.meta.env.VITE_FIRESTORE_DATABASE_ID, defaultConfig.firestoreDatabaseId || '(default)'),
  storageBucket: cleanConfigVal(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET, defaultConfig.storageBucket),
  messagingSenderId: cleanConfigVal(import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID, defaultConfig.messagingSenderId)
};

// Initialize Firebase App
export const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

// Initialize Firebase Auth
export const auth = getAuth(app);

// Ensure local persistence is active for long-lived sessions
setPersistence(auth, browserLocalPersistence).catch((err) => {
  console.warn('[Firebase Auth] Persistence set warning:', err);
});

// Initialize Cloud Firestore with specified database ID
export const db: Firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);

// Structured Firestore Error Diagnostics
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

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Test connection on boot according to skill guidelines
export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error: any) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('[Firestore] Please check your Firebase configuration (client is offline).');
    }
    return false;
  }
}
testConnection();

// -------------------------------------------------------------
// USERNAME TO TECHNICAL EMAIL MAPPING
// -------------------------------------------------------------
export const INTERNAL_AUTH_DOMAIN = '@cantus.local';

export function usernameToEmail(username: string): string {
  const clean = username.trim().toLowerCase();
  if (clean.includes('@')) {
    return clean;
  }
  return `${clean}${INTERNAL_AUTH_DOMAIN}`;
}

export function emailToUsername(email: string | null | undefined): string {
  if (!email) return 'admin';
  if (email.endsWith(INTERNAL_AUTH_DOMAIN)) {
    return email.slice(0, -INTERNAL_AUTH_DOMAIN.length);
  }
  return email.split('@')[0];
}

// -------------------------------------------------------------
// AUTHENTICATION HELPERS & PERSISTENT REMEMBER-ME STORAGE
// -------------------------------------------------------------

export const SESSION_STORAGE_KEY = 'cantus_auth_session';
export const REMEMBERED_CRED_KEY = 'cantus_auth_remembered_cred';

function encodeCred(data: { u: string; p: string; projectId?: string }): string {
  try {
    return btoa(unescape(encodeURIComponent(JSON.stringify(data))));
  } catch {
    return btoa(JSON.stringify(data));
  }
}

function decodeCred(str: string): { u: string; p: string; projectId?: string } | null {
  try {
    const json = decodeURIComponent(escape(atob(str)));
    return JSON.parse(json);
  } catch {
    try {
      return JSON.parse(atob(str));
    } catch {
      return null;
    }
  }
}

export function getSavedSession(): { username: string; displayName: string; rememberMe: boolean; projectId?: string } | null {
  try {
    const local = localStorage.getItem(SESSION_STORAGE_KEY);
    if (local) return JSON.parse(local);
    const session = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (session) return JSON.parse(session);
  } catch (e) {
    console.warn('[Firebase Auth] Error reading saved session:', e);
  }
  return null;
}

export async function loginWithUsername(
  username: string, 
  password: string, 
  rememberMe: boolean = true
): Promise<{ username: string; displayName: string; uid: string }> {
  const cleanUsername = username.trim().toLowerCase();
  const technicalEmail = usernameToEmail(cleanUsername);

  // Set persistent session according to user's "Ghi nhớ đăng nhập" choice
  try {
    await setPersistence(auth, rememberMe ? browserLocalPersistence : browserSessionPersistence);
  } catch (persErr) {
    console.warn('[Firebase Auth] Persistence configuration error:', persErr);
  }

  const credential = await signInWithEmailAndPassword(auth, technicalEmail, password);
  const user = credential.user;

  const resultUser = {
    username: cleanUsername,
    displayName: cleanUsername === 'admin' ? 'Ban Quản Trị' : (user.displayName || cleanUsername),
    uid: user.uid
  };

  const sessionData = {
    username: cleanUsername,
    displayName: resultUser.displayName,
    rememberMe,
    projectId: firebaseConfig.projectId,
    savedAt: Date.now()
  };

  if (rememberMe) {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sessionData));
    localStorage.setItem(REMEMBERED_CRED_KEY, encodeCred({ u: cleanUsername, p: password, projectId: firebaseConfig.projectId }));
    localStorage.setItem('cantus_saved_username', cleanUsername);
    localStorage.setItem('cantus_remember_me', 'true');
  } else {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sessionData));
    localStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem(REMEMBERED_CRED_KEY);
    localStorage.setItem('cantus_remember_me', 'false');
  }

  return resultUser;
}

export async function tryAutoLogin(): Promise<{ username: string; displayName: string; uid: string } | null> {
  // 1. If Firebase Auth already has an active authenticated currentUser
  if (auth.currentUser && auth.currentUser.email) {
    const cleanUsername = emailToUsername(auth.currentUser.email);
    return {
      username: cleanUsername,
      displayName: cleanUsername === 'admin' ? 'Ban Quản Trị' : (auth.currentUser.displayName || cleanUsername),
      uid: auth.currentUser.uid
    };
  }

  // 2. Attempt REAL Firebase sign-in using remembered credentials (if user enabled "Ghi nhớ đăng nhập")
  const savedCredStr = localStorage.getItem(REMEMBERED_CRED_KEY);
  if (savedCredStr) {
    const cred = decodeCred(savedCredStr);
    if (cred && cred.u && cred.p) {
      try {
        console.log('[Firebase Auth] Khôi phục phiên đăng nhập từ ghi nhớ...');
        return await loginWithUsername(cred.u, cred.p, true);
      } catch (err: any) {
        console.warn('[Firebase Auth] Tự động đăng nhập thất bại:', err);
        const code = err?.code || '';
        if (
          code === 'auth/wrong-password' ||
          code === 'auth/user-not-found' ||
          code === 'auth/invalid-credential' ||
          code === 'auth/invalid-email' ||
          code === 'auth/operation-not-allowed'
        ) {
          localStorage.removeItem(REMEMBERED_CRED_KEY);
          localStorage.removeItem(SESSION_STORAGE_KEY);
        }
      }
    }
  }

  // Never fake a logged-in session without a real Firebase Auth user:
  // Firestore Security Rules require request.auth != null for real-time Cloud sync.
  return null;
}

export async function logoutUser(): Promise<void> {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem(REMEMBERED_CRED_KEY);
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch (e) {
    console.warn('[Auth] Error clearing storage on logout:', e);
  }
  await signOut(auth);
}

export async function changeCurrentUserPassword(currentPassword: string, newPassword: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('Bạn chưa đăng nhập hoặc phiên làm việc đã kết thúc.');
  }

  // Re-authenticate user before changing password
  const credential = EmailAuthProvider.credential(user.email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await updatePassword(user, newPassword);

  // If credentials were remembered, update with new password so auto-login continues working
  const savedCredStr = localStorage.getItem(REMEMBERED_CRED_KEY);
  if (savedCredStr) {
    const cred = decodeCred(savedCredStr);
    if (cred) {
      localStorage.setItem(
        REMEMBERED_CRED_KEY,
        encodeCred({ u: cred.u, p: newPassword, projectId: firebaseConfig.projectId })
      );
    }
  }
}

// -------------------------------------------------------------
// FIRESTORE APP DATA PERSISTENCE
// -------------------------------------------------------------

const APP_DATA_COLLECTION = 'app_data';
const APP_DATA_DOC = 'cantus_store';
const APP_DATA_PATH = `${APP_DATA_COLLECTION}/${APP_DATA_DOC}`;

export async function loadAppDataFromFirestore(): Promise<{ masses?: any[]; songs?: any[]; sheets?: any[] } | null> {
  if (!auth.currentUser) {
    handleFirestoreError(new Error('Chưa xác thực tài khoản Firebase (auth.currentUser is null)'), OperationType.GET, APP_DATA_PATH);
  }
  try {
    const docRef = doc(db, APP_DATA_COLLECTION, APP_DATA_DOC);
    const snap = await getDoc(docRef);

    if (snap.exists()) {
      const data = snap.data();
      return {
        masses: Array.isArray(data.masses) ? data.masses : [],
        songs: Array.isArray(data.songs) ? data.songs : [],
        sheets: Array.isArray(data.sheets) ? data.sheets : []
      };
    }
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.GET, APP_DATA_PATH);
  }
  return null;
}

// Direct authoritative server fetch bypassing any local client cache
export async function forceReloadAppDataFromFirestore(): Promise<{ masses?: any[]; songs?: any[]; sheets?: any[] } | null> {
  if (!auth.currentUser) {
    handleFirestoreError(new Error('Chưa xác thực tài khoản Firebase (auth.currentUser is null)'), OperationType.GET, APP_DATA_PATH);
  }
  try {
    const docRef = doc(db, APP_DATA_COLLECTION, APP_DATA_DOC);
    const snap = await getDocFromServer(docRef);
    if (snap.exists()) {
      const data = snap.data();
      return {
        masses: Array.isArray(data?.masses) ? data.masses : [],
        songs: Array.isArray(data?.songs) ? data.songs : [],
        sheets: Array.isArray(data?.sheets) ? data.sheets : []
      };
    }
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.GET, APP_DATA_PATH);
  }
  return null;
}

export function subscribeToAppData(
  onData: (data: { masses: any[]; songs: any[]; sheets: any[] } | null) => void,
  onError?: (err: any) => void
): () => void {
  if (!auth.currentUser) {
    if (onError) {
      onError(new Error('Chưa xác thực phiên Firebase. Vui lòng đăng nhập lại để đồng bộ Cloud.'));
    }
    return () => {};
  }

  const docRef = doc(db, APP_DATA_COLLECTION, APP_DATA_DOC);
  return onSnapshot(
    docRef,
    (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        onData({
          masses: Array.isArray(data?.masses) ? data.masses : [],
          songs: Array.isArray(data?.songs) ? data.songs : [],
          sheets: Array.isArray(data?.sheets) ? data.sheets : []
        });
      } else {
        onData(null);
      }
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, APP_DATA_PATH);
      } catch (wrappedErr) {
        if (onError) onError(wrappedErr);
      }
    }
  );
}

export async function saveAppDataToFirestore(payload: { masses?: any[]; songs?: any[]; sheets?: any[] }): Promise<void> {
  if (!auth.currentUser) {
    handleFirestoreError(new Error('Chưa xác thực phiên Firebase. Vui lòng đăng nhập lại để lưu lên Cloud.'), OperationType.WRITE, APP_DATA_PATH);
  }
  try {
    const docRef = doc(db, APP_DATA_COLLECTION, APP_DATA_DOC);
    // Firestore setDoc throws an error if any field in the document or arrays is undefined.
    const sanitized = JSON.parse(
      JSON.stringify({
        masses: payload.masses ?? [],
        songs: payload.songs ?? [],
        sheets: payload.sheets ?? [],
        updatedAt: new Date().toISOString()
      })
    );
    await setDoc(docRef, sanitized);
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.WRITE, APP_DATA_PATH);
  }
}

