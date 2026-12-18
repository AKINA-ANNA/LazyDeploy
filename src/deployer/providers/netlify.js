import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveOutputDirectory } from '../buildRunner.js';
import { lastMeaningfulLine, runCli } from '../cliRunner.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
} from './utils.js';

function parseSiteId(output) {
  const text = String(output ?? '');
  try {
    const parsed = JSON.parse(text);
    const id = parsed?.site_id ?? parsed?.id ?? parsed?.siteId;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // Not pure JSON; try regex extraction.
  }
  const match =
    text.match(/Site ID:\s*([A-Za-z0-9_-]{6,100})/i) ??
    text.match(/"(?:site_id|siteId|id)"\s*:\s*"([A-Za-z0-9_-]{6,100})"/i);
  return match?.[1] ?? null;
}

async function readLinkedSiteId(folderPath) {
  const stateFile = path.join(folderPath, '.netlify', 'state.json');
  if (!existsSync(stateFile)) return null;
  try {
    const data = JSON.parse(await readFile(stateFile, 'utf8'));
    if (typeof data?.siteId === 'string' && data.siteId.trim()) {
      return data.siteId.trim();
    }
  } catch {
    // Corrupted or unreadable state file.
  }
  return null;
}

async function writeLinkedSiteId(folderPath, siteId) {
  const dir = path.join(folderPath, '.netlify');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({ siteId }, null, 2));
}

async function createNetlifySite(folderPath, slug, env, secrets, emitLog, options) {
  const suffix = randomBytes(4).toString('hex').slice(0, 5);
  const uniqueName = `${slug.slice(0, 57)}-${suffix}`;
  emitLog(`> Creating a unique Netlify site "${uniqueName}"...`);
  const apiRes = await runCli('netlify', [
    'api',
    'createSite',
    '--data',
    JSON.stringify({ name: uniqueName }),
  ], {
    cwd: folderPath,
    env,
    secrets,
    packageName: 'netlify-cli',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });
  if (isPaywallOutput(apiRes.output)) {
    throw new PaywallError('netlify', 'Netlify billing check required while creating site.');
  }
  if (apiRes.code === 0) {
    const siteId = parseSiteId(apiRes.output);
    if (siteId) return siteId;
    const detail = lastMeaningfulLine(apiRes.output);
    const err = new Error(
      detail
        ? `Netlify created a site, but no siteId could be parsed. ${detail}`
        : 'Netlify created a site, but no siteId could be parsed.',
    );
    err.code = 'INVALID_SITE_ID';
    throw err;
  }

  emitLog('> Netlify API site creation failed; retrying with the CLI using the unique name...');
  const cliRes = await runCli('netlify', ['sites:create', '--name', uniqueName], {
    cwd: folderPath,
    env,
    secrets,
    packageName: 'netlify-cli',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });
  if (cliRes.code !== 0) {
    checkPaywallOrThrow(
      'netlify',
      cliRes.output,
      'Could not create a Netlify site non-interactively.',
      cliRes.stderr,
    );
  }
  const siteId = parseSiteId(cliRes.output);
  if (!siteId) {
    const detail = lastMeaningfulLine(cliRes.stderr) ?? lastMeaningfulLine(cliRes.output);
    const err = new Error(
      detail ? `Netlify created a site, but no siteId could be parsed. ${detail}` : 'Netlify created a site, but no siteId could be parsed.',
    );
    err.code = 'INVALID_SITE_ID';
    throw err;
  }
  return siteId;
}

export async function deployNetlify(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const outputDirectory = blueprint?.outputDirectory || '.';
  const resolvedOutputDir = await resolveOutputDirectory(folderPath, outputDirectory);
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);

  let siteId = options.siteId || (await readLinkedSiteId(folderPath));
  if (!siteId) {
    siteId = await createNetlifySite(folderPath, slug, env, secrets, emitLog, options);
    await writeLinkedSiteId(folderPath, siteId);
    emitLog(`> Linked .netlify/state.json (siteId: ${siteId})`);
  } else {
    emitLog(`> Using linked Netlify site (${siteId}).`);
  }

  for (const [key, value] of Object.entries(envVars)) {
    emitLog(`> Setting Netlify env var ${key}...`);
    const envRes = await runCli('netlify', ['env:set', key, value], {
      cwd: folderPath,
      env,
      secrets,
      packageName: 'netlify-cli',
      spawnImpl: options.spawnImpl,
      onLine: (line) => emitLog(line),
    });
    if (envRes.code !== 0) {
      if (isPaywallOutput(envRes.output)) {
        throw new PaywallError('netlify', 'Netlify billing check required.');
      }
      checkPaywallOrThrow('netlify', envRes.output, `Failed to set Netlify variable ${key}.`, envRes.stderr);
    }
  }

  emitLog(`> Deploying "${outputDirectory}" to Netlify...`);
  const deployArgs = ['deploy', '--prod', `--dir=${resolvedOutputDir}`, '--no-build', `--site=${siteId}`];
  const deployRes = await runCli('netlify', deployArgs, {
    cwd: folderPath,
    env,
    secrets,
    packageName: 'netlify-cli',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
  });

  if (deployRes.code !== 0) {
    checkPaywallOrThrow('netlify', deployRes.output, 'Netlify CLI deployment failed.', deployRes.stderr);
  }

  const liveUrl = extractProviderUrl(deployRes.output, ['netlify.app']);
  if (!liveUrl) {
    const err = new Error('Netlify deployment finished, but no *.netlify.app URL was found in CLI output.');
    err.code = 'MISSING_LIVE_URL';
    throw err;
  }

  return { liveUrl };
}
