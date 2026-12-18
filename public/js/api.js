async function getJSON(url, init) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    ...init,
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const error = new Error(payload?.error ?? `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }

  return payload;
}

export function getHealth() {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('health-timeout')), 2000);
  });
  return Promise.race([getJSON('/api/health'), timeout]);
}

export function searchHosts({ queries }) {
  return getJSON('/api/search-hosts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ queries }),
  });
}

export function getSession() {
  return getJSON('/api/auth/session');
}

export function getFirebaseConfig() {
  return getJSON('/api/auth/firebase/config');
}

export function createFirebaseSession(idToken) {
  return getJSON('/api/auth/firebase/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
}

export function signInWithGoogle() {
  window.location.assign('/api/auth/google/start');
}

export function signOut() {
  return getJSON('/api/auth/logout', { method: 'POST' });
}

export function createSavedReport(report) {
  return getJSON('/api/reports', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  });
}

export function listSavedReports() {
  return getJSON('/api/reports');
}

export function deleteSavedReport(id) {
  return getJSON(`/api/reports/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
