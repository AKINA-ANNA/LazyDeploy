import { randomBytes } from 'node:crypto';

export const BILLING_URLS = Object.freeze({
  railway: 'https://railway.app/account/billing',
  render: 'https://dashboard.render.com/billing',
  fly: 'https://fly.io/dashboard/personal/billing',
  vercel: 'https://vercel.com/account/billing',
  netlify: 'https://app.netlify.com/billing',
  cloudflare: 'https://dash.cloudflare.com/?to=/:account/billing',
  'cloudflare-pages': 'https://dash.cloudflare.com/?to=/:account/billing',
  firebase: 'https://console.firebase.google.com/',
  'github-pages': 'https://github.com/settings/billing',
});

const FREE_TIER_PROVIDERS = new Set(['cloudflare', 'cloudflare-pages', 'vercel', 'netlify', 'firebase', 'github-pages']);
const PAID_TIER_PROVIDERS = new Set(['railway', 'render', 'fly']);

const PAYWALL_PATTERNS = [
  /payment required/i,
  /add a (?:credit |debit )?card/i,
  /credit card/i,
  /\bbilling\b(?:\s+(?:required|error|issue|limit|method|account|setup|plan|details|expired|disabled))?/i,
  /trial(?:\s+has)?\s+(?:expired|ended|limit)/i,
  /upgrade\s+(?:your\s+)?(?:plan|account)/i,
  /\b(?:http\s*)?402\b/i,
  /no active (?:plan|subscription|billing)/i,
];

export class PaywallError extends Error {
  constructor(provider, message, billingUrl = null) {
    super(message);
    this.name = 'PaywallError';
    this.code = 'PAYWALL_REQUIRED';
    this.provider = provider;
    this.billingUrl = billingUrl ?? getBillingUrl(provider);
  }
}

export function getBillingUrl(provider) {
  const key = String(provider ?? '').toLowerCase();
  return BILLING_URLS[key] ?? 'https://railway.app/account/billing';
}

export function isPaidTierProvider(provider) {
  const key = String(provider ?? '').toLowerCase();
  if (FREE_TIER_PROVIDERS.has(key)) return false;
  return PAID_TIER_PROVIDERS.has(key);
}

export function isPaywallOutput(text) {
  const value = String(text ?? '');
  if (!value) return false;
  return PAYWALL_PATTERNS.some((pattern) => pattern.test(value));
}

const PAUSED_DEPLOYMENTS = new Map();
const PAUSED_TTL_MS = 60 * 60 * 1000;

export function savePausedDeployment(payload) {
  const now = Date.now();
  for (const [id, entry] of PAUSED_DEPLOYMENTS) {
    if (entry.expiresAt <= now) PAUSED_DEPLOYMENTS.delete(id);
  }
  const deployId = randomBytes(12).toString('base64url');
  PAUSED_DEPLOYMENTS.set(deployId, {
    ...payload,
    deployId,
    createdAt: now,
    expiresAt: now + PAUSED_TTL_MS,
  });
  return deployId;
}

export function getPausedDeployment(deployId) {
  if (typeof deployId !== 'string' || !deployId) return null;
  const entry = PAUSED_DEPLOYMENTS.get(deployId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    PAUSED_DEPLOYMENTS.delete(deployId);
    return null;
  }
  return entry;
}

export function deletePausedDeployment(deployId) {
  if (typeof deployId === 'string') PAUSED_DEPLOYMENTS.delete(deployId);
}
