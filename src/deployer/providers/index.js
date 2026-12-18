import { normalizeProviderId } from '../authManager.js';
import { deployCloudflare } from './cloudflare.js';
import { deployFirebase } from './firebase.js';
import { deployFly } from './fly.js';
import { deployGitHubPages } from './githubPages.js';
import { deployNetlify } from './netlify.js';
import { deployRailway } from './railway.js';
import { deployRender } from './render.js';
import { deployVercel } from './vercel.js';

const PROVIDER_HANDLERS = {
  cloudflare: deployCloudflare,
  vercel: deployVercel,
  netlify: deployNetlify,
  railway: deployRailway,
  render: deployRender,
  fly: deployFly,
  firebase: deployFirebase,
  'github-pages': deployGitHubPages,
};

export function getProviderDeployer(provider) {
  const canonical = normalizeProviderId(provider);
  if (!canonical || !PROVIDER_HANDLERS[canonical]) {
    const err = new Error(`Unsupported deployment provider: ${provider}`);
    err.code = 'INVALID_PROVIDER';
    throw err;
  }
  const deploy = PROVIDER_HANDLERS[canonical];
  if (!deploy) {
    const err = new Error(`${canonical} does not have a local folder deployer.`);
    err.code = 'INVALID_PROVIDER';
    throw err;
  }
  return { canonical, deploy };
}

export {
  deployCloudflare,
  deployNetlify,
  deployRailway,
  deployRender,
  deployVercel,
  deployFly,
  deployFirebase,
  deployGitHubPages,
};
