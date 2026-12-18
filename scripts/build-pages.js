import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SOURCE = path.join(ROOT, 'src');
const PUBLIC = path.join(ROOT, 'public');

await rm(DIST, { recursive: true, force: true });
await cp(PUBLIC, DIST, { recursive: true });

const browserModules = path.join(DIST, 'js');
await mkdir(browserModules, { recursive: true });
for (const filename of ['hostFinder.js', 'hostMatcher.js', 'marketScore.js']) {
  await cp(path.join(SOURCE, 'inspector', filename), path.join(browserModules, filename));
}

const browserProviderRegistry = path.join(DIST, 'deployer', 'providers');
await mkdir(browserProviderRegistry, { recursive: true });
await cp(
  path.join(SOURCE, 'deployer', 'providers', 'registry.js'),
  path.join(browserProviderRegistry, 'registry.js'),
);

console.log(`Built Cloudflare Pages files in ${path.relative(ROOT, DIST)}.`);
