import { runCli } from '../cliRunner.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
} from './utils.js';

export async function deployRailway(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);

  emitLog('> Checking Railway project link status...');
  const statusRes = await runCli('railway', ['status', '--json'], {
    cwd: folderPath,
    env,
    secrets,
    packageName: '@railway/cli',
    spawnImpl: options.spawnImpl,
  });

  if (isPaywallOutput(statusRes.output)) {
    throw new PaywallError('railway', 'Railway requires an active billing plan or card before deploying.');
  }

  const isLinked = statusRes.code === 0 && !/no linked project|not linked|error/i.test(statusRes.output);
  if (!isLinked) {
    emitLog(`> Initializing new Railway project "${slug}"...`);
    const initRes = await runCli('railway', ['init', '--name', slug], {
      cwd: folderPath,
      env,
      secrets,
      packageName: '@railway/cli',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    });
    if (initRes.code !== 0) {
      checkPaywallOrThrow('railway', initRes.output, 'Railway project initialization failed.', initRes.stderr);
    }
  }

  for (const [key, value] of Object.entries(envVars)) {
    emitLog(`> Setting Railway variable ${key}...`);
    const varRes = await runCli(
      'railway',
      ['variables', '--set', `${key}=${value}`, '--skip-deploys'],
      {
        cwd: folderPath,
        env,
        secrets,
        packageName: '@railway/cli',
        spawnImpl: options.spawnImpl,
        onLine: (line) => emitLog(line),
      },
    );
    if (varRes.code !== 0) {
      checkPaywallOrThrow('railway', varRes.output, `Failed to set Railway variable ${key}.`, varRes.stderr);
    }
  }

  emitLog('> Uploading and deploying to Railway (railway up --ci --yes)...');
  const upRes = await runCli('railway', ['up', '--ci', '--yes'], {
    cwd: folderPath,
    env,
    secrets,
    packageName: '@railway/cli',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });

  if (upRes.code !== 0) {
    checkPaywallOrThrow('railway', upRes.output, 'Railway CLI deployment failed.', upRes.stderr);
  }

  emitLog('> Generating public Railway domain...');
  const domainRes = await runCli('railway', ['domain'], {
    cwd: folderPath,
    env,
    secrets,
    packageName: '@railway/cli',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });

  if (domainRes.code !== 0 && isPaywallOutput(domainRes.output)) {
    throw new PaywallError('railway', 'Railway requires billing setup to expose a public domain.');
  }

  const liveUrl = extractProviderUrl(`${upRes.output}\n${domainRes.output}`, ['up.railway.app', 'railway.app']);
  if (!liveUrl) {
    const err = new Error('Railway deployment finished, but no *.up.railway.app URL was found in CLI output.');
    err.code = 'MISSING_LIVE_URL';
    throw err;
  }

  return { liveUrl };
}
