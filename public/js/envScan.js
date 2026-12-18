const VITE_BUILTINS = new Set(['MODE', 'BASE_URL', 'PROD', 'DEV', 'SSR']);

const NODE_DOT = /\bprocess\.env\.([A-Za-z_$][\w$]*)/g;
const NODE_BRACKET = /\bprocess\.env\[\s*(['"`])([^'"`]+)\1\s*\]/g;
const NODE_DESTRUCTURE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*process\.env\b/g;
const VITE_DOT = /\bimport\.meta\.env\.([A-Za-z_$][\w$]*)/g;
const VITE_BRACKET = /\bimport\.meta\.env\[\s*(['"`])([^'"`]+)\1\s*\]/g;
const PY_ENVIRON_GET = /\bos\.environ\.get\(\s*(['"])([^'"]+)\1/g;
const PY_GETENV = /\bos\.getenv\(\s*(['"])([^'"]+)\1/g;
const PY_ENVIRON_INDEX = /\bos\.environ\[\s*(['"])([^'"]+)\1\s*\]/g;
const VALID_NAME = /^[A-Za-z_$][\w$-]*$/;

function addName(store, raw, { vite = false } = {}) {
  if (typeof raw !== 'string') return;
  const name = raw.trim();
  if (!name || !VALID_NAME.test(name) || (vite && VITE_BUILTINS.has(name))) return;
  store.add(name);
}

function scanDestructuredNames(store, body) {
  for (const part of body.split(',')) {
    const key = part.split(/[=:]/)[0].trim().replace(/^['"]|['"]$/g, '');
    addName(store, key);
  }
}

/** Add environment variable names found in a source string to a Set. */
export function scanEnvText(content, store) {
  for (const match of content.matchAll(NODE_DOT)) addName(store, match[1]);
  for (const match of content.matchAll(NODE_BRACKET)) addName(store, match[2]);
  for (const match of content.matchAll(VITE_DOT)) addName(store, match[1], { vite: true });
  for (const match of content.matchAll(VITE_BRACKET)) addName(store, match[2], { vite: true });
  for (const match of content.matchAll(PY_ENVIRON_GET)) addName(store, match[2]);
  for (const match of content.matchAll(PY_GETENV)) addName(store, match[2]);
  for (const match of content.matchAll(PY_ENVIRON_INDEX)) addName(store, match[2]);
  for (const match of content.matchAll(NODE_DESTRUCTURE)) scanDestructuredNames(store, match[1]);
}
