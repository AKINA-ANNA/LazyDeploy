import { existsSync } from 'node:fs';
import path from 'node:path';
import { runFlyCli } from '../cliRunner.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
} from './utils.js';
import { sanitizeLiveUrl } from '../verifier.js';

const FLY_BILLING_URL = 'https://fly.io/dashboard/personal/billing';

export async function deployFly(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);

  const flyToml = path.join(folderPath, 'fly.toml');
  if (!existsSync(flyToml)) {
    emitLog(`> Creating Fly.io app "${slug}" (flyctl launch --no-deploy)...`);
    const launchRes = await runFlyCli(['launch', '--no-deploy', '--yes', '--name', slug], {
      cwd: folderPath,
      env,
      secrets,
      packageName: 'flyctl',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    });
    if (launchRes.code !== 0) {
      if (isPaywallOutput(launchRes.output)) {
        throw new PaywallError('fly', 'Fly.io requires a billing method or plan upgrade before creating an app.', FLY_BILLING_URL);
      }
      checkPaywallOrThrow('fly', launchRes.output, 'Fly.io app creation failed.', launchRes.stderr);
    }
    emitLog(`> Fly.io app "${slug}" created.`);
  }

  for (const [key, value] of Object.entries(envVars)) {
    emitLog(`> Setting Fly.io secret ${key}...`);
    const secretRes = await runFlyCli(['secrets', 'set', `${key}=${value}`, '--stage'], {
      cwd: folderPath,
      env,
      secrets,
      packageName: 'flyctl',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    });
    if (secretRes.code !== 0) {
      if (isPaywallOutput(secretRes.output)) {
        throw new PaywallError('fly', 'Fly.io billing check required while setting secrets.', FLY_BILLING_URL);
      }
      checkPaywallOrThrow('fly', secretRes.output, `Failed to set Fly.io secret ${key}.`, secretRes.stderr);
    }
  }

  emitLog(`> Deploying to Fly.io (flyctl deploy --yes)...`);
  const deployRes = await runFlyCli(['deploy', '--yes'], {
    cwd: folderPath,
    env,
    secrets,
    packageName: 'flyctl',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });

  if (deployRes.code !== 0) {
    if (isPaywallOutput(deployRes.output)) {
      throw new PaywallError('fly', 'Fly.io requires an active billing method or plan upgrade before deploying.', FLY_BILLING_URL);
    }
    checkPaywallOrThrow('fly', deployRes.output, 'Fly.io CLI deployment failed.', deployRes.stderr);
  }

  const liveUrl = extractProviderUrl(deployRes.output, ['fly.dev']);
  if (!liveUrl) {
    const fallback = sanitizeLiveUrl(`https://${slug}.fly.dev`);
    if (!fallback) {
      const err = new Error('Fly.io deployment finished, but no *.fly.dev URL was found in CLI output.');
      err.code = 'MISSING_LIVE_URL';
      throw err;
    }
    return { liveUrl: fallback };
  }

  return { liveUrl };
}
