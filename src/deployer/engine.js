import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runLocalBuild } from './buildRunner.js';
import {
  deletePausedDeployment,
  getBillingUrl,
  getPausedDeployment,
  isPaidTierProvider,
  PaywallError,
  savePausedDeployment,
} from './paywall.js';
import { getProviderDeployer } from './providers/index.js';
import { verifyLiveUrl } from './verifier.js';

function expandHome(input) {
  if (!input || typeof input !== 'string') return '';
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2));
  return input;
}

async function resolveTargetFolder(folderPath, resolveProjectName) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    const err = new Error('A local project folderPath is required.');
    err.code = 'INVALID_PATH';
    throw err;
  }
  const expanded = expandHome(folderPath.trim());
  if (path.isAbsolute(expanded)) {
    let info;
    try {
      info = await stat(expanded);
    } catch {
      const err = new Error(`Project folder not found: ${expanded}`);
      err.code = 'ENOENT';
      throw err;
    }
    if (!info.isDirectory()) {
      const err = new Error(`Project path is not a folder: ${expanded}`);
      err.code = 'ENOTDIR';
      throw err;
    }
    return realpath(expanded);
  }

  const fromCwd = path.resolve(process.cwd(), expanded);
  try {
    if ((await stat(fromCwd)).isDirectory()) {
      return realpath(fromCwd);
    }
  } catch {
    // Fall through to resolver.
  }

  if (typeof resolveProjectName === 'function') {
    const matches = await resolveProjectName(expanded);
    if (typeof matches === 'string' && matches) {
      return realpath(matches);
    }
    if (Array.isArray(matches) && matches.length > 0 && matches[0]?.path) {
      return realpath(matches[0].path);
    }
  }

  const err = new Error(`Could not resolve local folder path for "${folderPath}".`);
  err.code = 'ENOENT';
  throw err;
}

export async function executeDeploy(input = {}, emitEvent = () => {}, options = {}) {
  let payload = { ...input };
  if (payload.deployId) {
    const paused = getPausedDeployment(payload.deployId);
    if (!paused) {
      const err = new Error('Paused deployment state expired or was not found. Start a fresh deploy.');
      err.code = 'DEPLOY_STATE_NOT_FOUND';
      emitEvent({ type: 'error', message: err.message, code: err.code });
      return { ok: false, error: err.message };
    }
    payload = {
      ...paused,
      ...payload,
      billingConfirmed: payload.billingConfirmed ?? true,
    };
    deletePausedDeployment(payload.deployId);
  }

  const emitLog = (message) => {
    const text = String(message ?? '').trimEnd();
    if (text) emitEvent({ type: 'log', message: text });
  };

  let canonical;
  let deployFn;
  try {
    ({ canonical, deploy: deployFn } = getProviderDeployer(payload.provider));
  } catch (error) {
    emitEvent({ type: 'error', message: error.message, code: error.code ?? 'INVALID_PROVIDER' });
    return { ok: false, error: error.message };
  }

  let resolvedFolder;
  try {
    resolvedFolder = await resolveTargetFolder(payload.folderPath, options.resolveProjectName);
  } catch (error) {
    emitEvent({ type: 'error', message: error.message, code: error.code ?? 'INVALID_PATH' });
    return { ok: false, error: error.message };
  }

  const blueprint = payload.blueprint && typeof payload.blueprint === 'object' ? payload.blueprint : {};
  const envVars = payload.envVars && typeof payload.envVars === 'object' ? payload.envVars : {};

  // Pre-flight billing check: free tiers pass immediately; paid/trial tiers pause once unless confirmed.
  if (isPaidTierProvider(canonical) && payload.billingConfirmed !== true) {
    const billingUrl = getBillingUrl(canonical);
    const deployId = savePausedDeployment({
      folderPath: resolvedFolder,
      provider: canonical,
      blueprint,
      envVars,
      siteId: payload.siteId,
    });
    const message = `${canonical === 'railway' ? 'Railway' : canonical} uses paid or trial billing. Add a billing method if needed, then resume deployment.`;
    emitLog(`> Pre-flight paused: ${message}`);
    emitEvent({
      type: 'paywall',
      provider: canonical,
      billingUrl,
      deployId,
      message,
    });
    return { paused: true, deployId, billingUrl };
  }

  try {
    await runLocalBuild(resolvedFolder, blueprint, emitLog, {
      envVars,
      env: options.env,
      spawnImpl: options.spawnImpl,
    });

    const deployResult = await deployFn(resolvedFolder, blueprint, envVars, emitLog, {
      env: options.env,
      spawnImpl: options.spawnImpl,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      siteId: payload.siteId,
      homeDir: options.homeDir,
      accessToken: options.accessToken,
      githubAccessToken: options.githubAccessToken,
      renderApiKey: options.renderApiKey,
    });

    if (deployResult?.manual && deployResult?.blueprintUrl) {
      const blueprintUrl = deployResult.blueprintUrl;
      emitLog(`> Render Blueprint ready: ${blueprintUrl}`);
      emitEvent({
        type: 'success',
        provider: canonical,
        liveUrl: blueprintUrl,
        verified: false,
        manual: true,
        health: {
          verified: false,
          message: 'Render Blueprint is ready — open it and approve the plan to finish creating the service.',
        },
      });
      return { ok: true, liveUrl: blueprintUrl, manual: true, health: { verified: false } };
    }

    const liveUrl = deployResult?.liveUrl;
    if (!liveUrl) {
      const err = new Error(`${canonical} deployment finished without a live URL.`);
      err.code = 'MISSING_LIVE_URL';
      throw err;
    }
    emitLog(`> Verifying live site at ${liveUrl}...`);
    const health = await verifyLiveUrl(liveUrl, {
      ...options.verifyOptions,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      preservePath: canonical === 'github-pages',
    });
    if (health.verified) {
      emitLog(`> ${health.message}`);
    } else {
      emitLog(`> ${health.message}`);
    }

    emitEvent({
      type: 'success',
      provider: canonical,
      liveUrl,
      verified: health.verified,
      health,
    });
    return { ok: true, liveUrl, health };
  } catch (error) {
    if (error instanceof PaywallError) {
      const deployId = savePausedDeployment({
        folderPath: resolvedFolder,
        provider: canonical,
        blueprint,
        envVars,
        siteId: payload.siteId,
      });
      emitLog(`> Deployment paused for billing: ${error.message}`);
      emitEvent({
        type: 'paywall',
        provider: canonical,
        billingUrl: error.billingUrl,
        deployId,
        message: error.message,
      });
      return { paused: true, deployId, billingUrl: error.billingUrl };
    }

    emitLog(`> Error: ${error.message}`);
    emitEvent({
      type: 'error',
      message: error.message || 'Deployment failed.',
      code: error.code ?? 'DEPLOY_FAILED',
    });
    return { ok: false, error: error.message };
  }
}
