export const MANIFEST_CANDIDATES = [
  'package.json',
  'requirements.txt',
  'Pipfile',
  'pyproject.toml',
  'go.mod',
  'index.html',
  'vite.config.js',
  'vite.config.mjs',
  'next.config.js',
  'next.config.mjs',
  '.env.example',
  '.env.sample',
];

export const MAX_MANIFEST_BYTES = 128 * 1024;
export const TRUNCATION_MARKER = '\n… [truncated by LazyDeploy]';
