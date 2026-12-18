import { createFirebaseSession, getFirebaseConfig } from './api.js';

const FIREBASE_VERSION = '13.5.1';
const FIREBASE_CDN = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
const APP_NAME = 'lazydeploy-email-auth';

let firebaseAuthPromise;

async function loadFirebaseAuth() {
  if (!firebaseAuthPromise) {
    firebaseAuthPromise = (async () => {
      const { config } = await getFirebaseConfig();
      const [appSdk, authSdk] = await Promise.all([
        import(`${FIREBASE_CDN}/firebase-app.js`),
        import(`${FIREBASE_CDN}/firebase-auth.js`),
      ]);
      const app = appSdk.getApps().find((item) => item.name === APP_NAME)
        ?? appSdk.initializeApp(config, APP_NAME);
      const auth = authSdk.initializeAuth(app, {
        persistence: authSdk.inMemoryPersistence,
      });
      return { auth, authSdk };
    })().catch((error) => {
      firebaseAuthPromise = null;
      throw error;
    });
  }
  return firebaseAuthPromise;
}

function actionSettings(action) {
  // Firebase's authorized domains include localhost but not 127.0.0.1.
  const host = window.location.hostname;
  const origin = host === '127.0.0.1' || host === '[::1]' || host === '::1'
    ? `http://localhost${window.location.port ? `:${window.location.port}` : ''}`
    : window.location.origin;
  const url = new URL('/', origin);
  url.searchParams.set('emailAction', action);
  return { url: url.toString() };
}

function friendlyAuthError(error) {
  const messages = {
    'auth/email-already-in-use': 'An account already uses this email. Try signing in.',
    'auth/invalid-email': 'Enter a valid email address.',
    'auth/weak-password': 'Choose a stronger password.',
    'auth/invalid-credential': 'Email or password is incorrect.',
    'auth/user-not-found': 'Email or password is incorrect.',
    'auth/wrong-password': 'Email or password is incorrect.',
    'auth/too-many-requests': 'Too many attempts. Wait a little, then try again.',
    'auth/operation-not-allowed': 'Email and password sign-in is not enabled in Firebase yet.',
    'auth/network-request-failed': 'Could not reach Firebase. Check your connection and try again.',
    'auth/unauthorized-continue-uri': 'Add this site to Firebase Authentication’s authorized domains.',
    'auth/invalid-continue-uri': 'The email link return address is not allowed in Firebase.',
  };
  return messages[error?.code] ?? error?.message ?? 'Firebase sign-in failed. Please try again.';
}

export async function registerWithFirebase(email, password) {
  const { auth, authSdk } = await loadFirebaseAuth();
  let accountCreated = false;
  try {
    const credential = await authSdk.createUserWithEmailAndPassword(auth, email, password);
    accountCreated = true;
    await authSdk.sendEmailVerification(credential.user, actionSettings('verified'));
    return 'Check your email and click the confirmation link. Then return here to sign in.';
  } catch (error) {
    const message = friendlyAuthError(error);
    if (accountCreated) {
      throw new Error(`Your account was created, but the confirmation email could not be sent. ${message}`);
    }
    throw new Error(message);
  } finally {
    if (auth.currentUser) await authSdk.signOut(auth);
  }
}

export async function loginWithFirebase(email, password) {
  const { auth, authSdk } = await loadFirebaseAuth();
  try {
    const credential = await authSdk.signInWithEmailAndPassword(auth, email, password);
    if (!credential.user.emailVerified) {
      await authSdk.sendEmailVerification(credential.user, actionSettings('verified'));
      throw new Error('Confirm your email using the link we just sent, then sign in again.');
    }
    const idToken = await credential.user.getIdToken();
    await createFirebaseSession(idToken);
  } catch (error) {
    throw new Error(friendlyAuthError(error));
  } finally {
    if (auth.currentUser) await authSdk.signOut(auth);
  }
}

export async function requestFirebasePasswordReset(email) {
  const { auth, authSdk } = await loadFirebaseAuth();
  try {
    await authSdk.sendPasswordResetEmail(auth, email, actionSettings('password-reset'));
    return 'If an account matches that email, Firebase will send a password reset link.';
  } catch (error) {
    throw new Error(friendlyAuthError(error));
  }
}
