import path from 'node:path';
import { lastMeaningfulLine, sensitiveEnvValues } from '../cliRunner.js';
import { getBillingUrl, isPaywallOutput, PaywallError } from '../paywall.js';
import { sanitizeLiveUrl } from '../verifier.js';

export function sanitizeSlug(input, maxLength = 52) {
  const base = String(input ?? 'lazydeploy-app')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  const trimmed = (base || 'lazydeploy-app').slice(0, maxLength).replace(/-+$/g, '');
  return trimmed || 'lazydeploy-app';
}

export function extractProviderUrl(output, preferredDomains = []) {
  const matches = String(output ?? '').match(/https:\/\/[^\s"'<>`)\]]+/gi) ?? [];
  const candidates = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;\]}!?]+$/g, '');
    const safe = sanitizeLiveUrl(cleaned);
    if (safe) candidates.push(safe);
  }
  if (preferredDomains.length > 0) {
    const preferred = candidates.find((candidate) => {
      const host = new URL(candidate).hostname.toLowerCase();
      return preferredDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
    });
    if (preferred) return preferred;
  }
  return candidates[0] ?? null;
}

export function normalizeEnvVars(envVars) {
  if (!envVars || typeof envVars !== 'object' || Array.isArray(envVars)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(envVars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (typeof value !== 'string' || value.length === 0) continue;
    clean[key] = value;
  }
  return clean;
}

export function buildCliEnv(baseEnv = process.env, envVars = {}) {
  const cleanVars = normalizeEnvVars(envVars);
  const env = { ...baseEnv, ...cleanVars };
  const secrets = [
    ...sensitiveEnvValues(baseEnv),
    ...Object.values(cleanVars),
  ];
  return { env, envVars: cleanVars, secrets };
}

export function checkPaywallOrThrow(provider, output, fallbackMessage, stderr = '') {
  if (isPaywallOutput(output)) {
    throw new PaywallError(
      provider,
      `${provider} requires an active billing method or plan upgrade before continuing.`,
      getBillingUrl(provider),
    );
  }
  const detail = lastMeaningfulLine(stderr) ?? lastMeaningfulLine(output);
  const err = new Error(detail ? `${fallbackMessage} ${detail}` : fallbackMessage);
  err.code = 'DEPLOY_COMMAND_FAILED';
  throw err;
}

export function defaultSlugFromProject(folderPath, blueprint) {
  const candidate = blueprint?.projectName || path.basename(folderPath);
  return sanitizeSlug(candidate);
}
