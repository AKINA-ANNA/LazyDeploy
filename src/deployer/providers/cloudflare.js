import { resolveOutputDirectory } from '../buildRunner.js';
import { runCli } from '../cliRunner.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
} from './utils.js';

export async function deployCloudflare(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const outputDirectory = blueprint?.outputDirectory || '.';
  const resolvedOutputDir = await resolveOutputDirectory(folderPath, outputDirectory);
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);

  emitLog(`> Preparing Cloudflare Pages project "${slug}"...`);
  const createRes = await runCli(
    'wrangler',
    ['pages', 'project', 'create', slug, '--production-branch=main'],
    {
      cwd: folderPath,
      env,
      secrets,
      packageName: 'wrangler',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    },
  );

  if (createRes.code !== 0) {
    if (isPaywallOutput(createRes.output)) {
      throw new PaywallError('cloudflare', 'Cloudflare billing check required.');
    }
    if (!/already exists|already created|8000007/i.test(createRes.output)) {
      emitLog('> Note: project creation returned a non-zero status; attempting deployment...');
    } else {
      emitLog(`> Project "${slug}" already exists on Cloudflare Pages.`);
    }
  }

  for (const [key, value] of Object.entries(envVars)) {
    emitLog(`> Setting Cloudflare Pages secret ${key}...`);
    const secretRes = await runCli(
      'wrangler',
      ['pages', 'secret', 'put', key, `--project-name=${slug}`],
      {
        cwd: folderPath,
        env,
        secrets,
        stdinInput: value,
        packageName: 'wrangler',
        spawnImpl: options.spawnImpl,
        onLine: (line) => emitLog(line),
      },
    );
    if (secretRes.code !== 0) {
      if (isPaywallOutput(secretRes.output)) {
        throw new PaywallError('cloudflare', 'Cloudflare billing check required while setting secrets.');
      }
      emitLog(`> Warning: could not set secret ${key} (non-Workers static projects ignore Pages secrets).`);
    }
  }

  emitLog(`> Deploying "${outputDirectory}" to Cloudflare Pages (${slug})...`);
  const deployRes = await runCli(
    'wrangler',
    ['pages', 'deploy', resolvedOutputDir, `--project-name=${slug}`],
    {
      cwd: folderPath,
      env,
      secrets,
      packageName: 'wrangler',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    },
  );

  if (deployRes.code !== 0) {
    checkPaywallOrThrow('cloudflare', deployRes.output, 'Cloudflare Pages deployment failed.', deployRes.stderr);
  }

  const liveUrl = extractProviderUrl(deployRes.output, ['pages.dev']);
  if (!liveUrl) {
    const err = new Error('Cloudflare Pages deployment finished, but no *.pages.dev URL was found in CLI output.');
    err.code = 'MISSING_LIVE_URL';
    throw err;
  }

  return { liveUrl };
}
