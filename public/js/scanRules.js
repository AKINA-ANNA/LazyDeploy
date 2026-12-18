export const MAX_DEPTH = 4;
export const MAX_ENTRIES = 4000;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_SCANNED_FILES = 400;

const IGNORED_DIRS = new Set([
  'node_modules',
  'bower_components',
  '.git',
  '.svn',
  '.hg',
  'venv',
  '.venv',
  'env',
  '__pycache__',
  'dist',
  'build',
  'out',
  '.next',
  '.output',
  'coverage',
  '.cache',
  '.turbo',
  '.pytest_cache',
  '.mypy_cache',
  '.parcel-cache',
]);

const IGNORED_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const ALLOWED_ENV_FILES = new Set(['.env.example', '.env.sample']);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.tiff', '.ico', '.icns',
  '.mp3', '.mp4', '.m4a', '.mov', '.avi', '.mkv', '.wav', '.ogg', '.flac',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.rar', '.7z',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.o', '.a',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.psd', '.ai', '.sketch', '.fig',
  '.sqlite', '.sqlite3', '.db',
]);

const SCANNABLE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.html', '.vue', '.svelte']);

/** True for secret dotenv files, but false for shareable templates. */
export function isSecretEnvFile(name) {
  const lower = String(name).toLowerCase();
  if (ALLOWED_ENV_FILES.has(lower)) return false;
  return lower === '.env' || lower.startsWith('.env.');
}

export function shouldIgnoreDir(name) {
  return IGNORED_DIRS.has(String(name).toLowerCase());
}

export function shouldIgnoreFile(name) {
  const lower = String(name).toLowerCase();
  if (ALLOWED_ENV_FILES.has(lower)) return false;
  if (IGNORED_FILES.has(lower) || isSecretEnvFile(lower)) return true;
  const extension = lower.slice(lower.lastIndexOf('.'));
  return BINARY_EXTENSIONS.has(extension);
}

export function isScannableFile(file) {
  const name = String(file?.name ?? '').toLowerCase();
  if (isSecretEnvFile(name) || name.endsWith('.min.js') || name.endsWith('.min.css')) return false;
  const extension = name.slice(name.lastIndexOf('.'));
  return SCANNABLE_EXTENSIONS.has(extension);
}
