import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

function isPublicIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized === '::' || normalized === '::1' || normalized.startsWith('fc') ||
      normalized.startsWith('fd') || normalized.startsWith('ff') || /^fe[89ab]/.test(normalized)) {
      return false;
    }
    const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicIp(mapped[1]);
    return true;
  }
  return false;
}

export function sanitizeLiveUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname.includes('.') || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
      return null;
    }
    if (net.isIP(hostname) && !isPublicIp(hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export async function verifyLiveUrl(liveUrl, options = {}) {
  const safeOrigin = sanitizeLiveUrl(liveUrl);
  if (!safeOrigin) {
    return {
      healthy: false,
      verified: false,
      status: null,
      attempts: 0,
      url: liveUrl,
      message: 'Returned URL is not a valid public HTTPS URL.',
    };
  }
  const path = options.preservePath ? new URL(liveUrl).pathname : '';
  const safeUrl = `${safeOrigin}${path}`;

  const attempts = Number.isInteger(options.attempts) ? Math.min(10, Math.max(1, options.attempts)) : 5;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 2000;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(500, options.timeoutMs) : 5000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const lookup = options.lookup ?? dnsLookup;
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const hostname = new URL(safeUrl).hostname.replace(/^\[|\]$/g, '');
  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (!Array.isArray(addresses) || addresses.length === 0 ||
      addresses.some((entry) => !entry?.address || !isPublicIp(entry.address))) {
      return {
        healthy: false,
        verified: false,
        status: null,
        attempts: 0,
        url: safeUrl,
        message: 'Live URL resolved to a non-public address.',
      };
    }
  } catch {
    // DNS propagation for brand-new subdomains can take a second; proceed to poll.
  }

  let lastStatus = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(safeUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = response.status;
      if (response.status < 400) {
        return {
          healthy: true,
          verified: true,
          status: response.status,
          attempts: attempt,
          url: safeUrl,
          message: `Site is live (HTTP ${response.status}).`,
        };
      }
    } catch {
      lastStatus = null;
    }
    if (attempt < attempts && delayMs > 0) {
      await wait(delayMs);
    }
  }

  return {
    healthy: false,
    verified: false,
    status: lastStatus,
    attempts,
    url: safeUrl,
    message: lastStatus
      ? `Deployment accepted, but site returned HTTP ${lastStatus} after ${attempts} checks.`
      : `Deployment accepted, but DNS/TLS is still propagating after ${attempts} checks.`,
  };
}
