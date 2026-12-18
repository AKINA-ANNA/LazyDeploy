import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveOutputDirectory } from '../buildRunner.js';
import { runCli } from '../cliRunner.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
} from './utils.js';

export async function deployVercel(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);
  const hasPackageJson = existsSync(path.join(folderPath, 'package.json'));
  const outputDirectory = blueprint?.outputDirectory || '.';
  const projectSlug = defaultSlugFromProject(folderPath, blueprint);

  let deployDir = folderPath;
  if (!hasPackageJson && outputDirectory !== '.') {
    deployDir = await resolveOutputDirectory(folderPath, outputDirectory);
  }

  if (!existsSync(path.join(deployDir, '.vercel', 'project.json'))) {
    emitLog(`> Linking Vercel project "${projectSlug}"...`);
    const linkRes = await runCli('vercel', ['link', '--yes', '--project', projectSlug], {
      cwd: deployDir,
      env,
      secrets,
      packageName: 'vercel',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    });
    if (linkRes.code !== 0) {
      checkPaywallOrThrow('vercel', linkRes.output, 'Vercel project linking failed.', linkRes.stderr);
    }
  }

  const args = [
    'deploy',
    '--prod',
    '--yes',
    '--project',
    projectSlug,
    '--create-if-missing',
  ];
  for (const [key, value] of Object.entries(envVars)) {
    args.push('--env', `${key}=${value}`);
    if (blueprint?.buildCommand) {
      args.push('--build-env', `${key}=${value}`);
    }
  }

  emitLog('> Deploying non-interactively to Vercel (--prod --yes)...');
  const deployRes = await runCli('vercel', args, {
    cwd: deployDir,
    env,
    secrets,
    packageName: 'vercel',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });

  if (deployRes.code !== 0) {
    checkPaywallOrThrow('vercel', deployRes.output, 'Vercel CLI deployment failed.', deployRes.stderr);
  }

  const liveUrl = extractProviderUrl(deployRes.output, ['vercel.app']);
  if (!liveUrl) {
    const err = new Error('Vercel deployment finished, but no *.vercel.app URL was found in CLI output.');
    err.code = 'MISSING_LIVE_URL';
    throw err;
  }

  return { liveUrl };
}
