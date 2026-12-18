/**
 * LazyDeploy AI — unified provider registry.
 *
 * Pure ES module with no Node built-ins so it can be shared by the deployer,
 * the host recommender and the browser UI. Every provider in this registry has
 * a real deployer and auth handler in src/deployer/providers/.
 */

export const PROVIDER_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'cloudflare',
    label: 'Cloudflare Pages',
    tier: 'free',
    supportsCliLogin: true,
    billingUrl: 'https://dash.cloudflare.com/?to=/:account/billing',
    hostId: 'cloudflare-pages',
    hostIds: Object.freeze(['cloudflare-pages']),
    deployable: true,
  }),
  Object.freeze({
    id: 'vercel',
    label: 'Vercel',
    tier: 'free',
    supportsCliLogin: true,
    billingUrl: 'https://vercel.com/account/billing',
    hostId: 'vercel',
    hostIds: Object.freeze(['vercel']),
    deployable: true,
  }),
  Object.freeze({
    id: 'netlify',
    label: 'Netlify',
    tier: 'free',
    supportsCliLogin: true,
    billingUrl: 'https://app.netlify.com/billing',
    hostId: 'netlify',
    hostIds: Object.freeze(['netlify']),
    deployable: true,
  }),
  Object.freeze({
    id: 'railway',
    label: 'Railway',
    tier: 'trial/paid',
    supportsCliLogin: true,
    billingUrl: 'https://railway.app/account/billing',
    hostId: 'railway',
    hostIds: Object.freeze(['railway']),
    deployable: true,
  }),
  Object.freeze({
    id: 'render',
    label: 'Render',
    tier: 'trial/paid',
    supportsCliLogin: true,
    billingUrl: 'https://dashboard.render.com/billing',
    hostId: 'render',
    hostIds: Object.freeze(['render']),
    deployable: true,
  }),
  Object.freeze({
    id: 'fly',
    label: 'Fly.io',
    tier: 'trial/paid',
    supportsCliLogin: true,
    billingUrl: 'https://fly.io/dashboard/personal/billing',
    hostId: 'fly',
    hostIds: Object.freeze(['fly', 'flyio', 'fly-io']),
    deployable: true,
  }),
  Object.freeze({
    id: 'firebase',
    label: 'Firebase Hosting',
    tier: 'free',
    supportsCliLogin: true,
    billingUrl: 'https://console.firebase.google.com/',
    hostId: 'firebase-hosting',
    hostIds: Object.freeze(['firebase-hosting', 'firebase']),
    deployable: true,
  }),
  Object.freeze({
    id: 'github-pages',
    label: 'GitHub Pages',
    tier: 'free',
    supportsCliLogin: true,
    billingUrl: 'https://github.com/settings/billing',
    hostId: 'github-pages',
    hostIds: Object.freeze(['github-pages', 'githubpages']),
    deployable: true,
  }),
]);

const ALIASES = Object.freeze({
  cloudflare: 'cloudflare',
  'cloudflare-pages': 'cloudflare',
  'cloudflare_pages': 'cloudflare',
  vercel: 'vercel',
  netlify: 'netlify',
  railway: 'railway',
  'railway-app': 'railway',
  render: 'render',
  'render-com': 'render',
  fly: 'fly',
  flyctl: 'fly',
  flyio: 'fly',
  'fly-io': 'fly',
  'fly.io': 'fly',
  firebase: 'firebase',
  'firebase-hosting': 'firebase',
  firebase_hosting: 'firebase',
  'github-pages': 'github-pages',
  'githubpages': 'github-pages',
  github: 'github-pages',
  gh: 'github-pages',
  'gh-pages': 'github-pages',
});

const BY_ID = new Map(PROVIDER_REGISTRY.map((provider) => [provider.id, provider]));
const BY_HOST_ID = new Map();
for (const provider of PROVIDER_REGISTRY) {
  for (const hostId of provider.hostIds ?? [provider.hostId]) {
    BY_HOST_ID.set(hostId, provider);
  }
}

/** Normalize a provider id, host id or friendly alias to a registry id. */
export function normalizeProviderKey(provider) {
  const raw = String(provider ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (BY_ID.has(raw)) return raw;
  if (ALIASES[raw]) return ALIASES[raw];
  const fromHost = BY_HOST_ID.get(raw);
  return fromHost?.id ?? null;
}

/** Metadata for a provider id/alias, or null when unsupported. */
export function getProviderMetadata(provider) {
  const id = normalizeProviderKey(provider);
  return id ? BY_ID.get(id) ?? null : null;
}

/** Metadata for a hostMatcher/hostFinder host id, or null when no provider exists. */
export function getProviderForHostId(hostId) {
  return BY_HOST_ID.get(String(hostId ?? '').trim().toLowerCase()) ?? null;
}

export function isDeployableProvider(provider) {
  const meta = getProviderMetadata(provider);
  return Boolean(meta?.deployable);
}

export function isDeployableHostId(hostId) {
  return Boolean(getProviderForHostId(hostId)?.deployable);
}

export function getProviderIds() {
  return PROVIDER_REGISTRY.map((provider) => provider.id);
}

export function getBillingUrlForProvider(provider) {
  return getProviderMetadata(provider)?.billingUrl ?? 'https://railway.app/account/billing';
}

/** Public, serialisable provider list for /api/providers and the UI dropdown. */
export function listProviderMetadata() {
  return PROVIDER_REGISTRY.map((provider) => ({
    id: provider.id,
    label: provider.label,
    tier: provider.tier,
    supportsCliLogin: provider.supportsCliLogin,
    billingUrl: provider.billingUrl,
    hostId: provider.hostId,
    hostIds: [...provider.hostIds],
    deployable: provider.deployable,
  }));
}
