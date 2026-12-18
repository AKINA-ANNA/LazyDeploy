/**
 * LazyDeploy AI — questionnaire-driven host finder.
 *
 * 1. Scores a catalogue of hosting providers (including lesser-known ones)
 *    against the project and the user's answers.
 * 2. Optionally enriches the ranking with live Tavily web results so the
 *    recommendation is not limited to the built-in list.
 *
 * The ranking and query helpers are shared by the browser and server. Only
 * searchWeb is called server-side, keeping the Tavily API key private.
 */

import { analyzeProject, evaluateHosts } from './hostMatcher.js';
import { isDeployableHostId } from '../deployer/providers/registry.js';

/* ------------------------------------------------------------------ */
/* provider catalogue                                                  */
/* ------------------------------------------------------------------ */

/**
 * freeTier: generous | limited | trial | paid
 * server:   true (persistent) | 'functions' | false
 * runtimes: which workloads the platform can actually run
 */
export const HOST_CATALOG = [
  {
    id: 'cloudflare-pages',
    name: 'Cloudflare Pages',
    domain: 'cloudflare.com',
    site: 'https://pages.cloudflare.com',
    summary: 'Static builds on a global edge with unlimited free bandwidth.',
    freeTier: 'generous',
    server: 'functions',
    runtimes: ['static'],
    database: false,
    regions: ['global'],
    ease: 4,
    hiddenGem: false,
    maturity: 3,
    tags: ['static', 'edge', 'unlimited bandwidth'],
  },
  {
    id: 'vercel',
    name: 'Vercel',
    domain: 'vercel.com',
    site: 'https://vercel.com',
    summary: 'Zero-config hosting for Next.js, Nuxt and SvelteKit with preview URLs.',
    freeTier: 'limited',
    server: 'functions',
    runtimes: ['node'],
    database: false,
    regions: ['global'],
    ease: 4,
    hiddenGem: false,
    maturity: 3,
    tags: ['next.js', 'ssr', 'preview urls'],
  },
  {
    id: 'netlify',
    name: 'Netlify',
    domain: 'netlify.com',
    site: 'https://www.netlify.com',
    summary: 'Friendly static and SPA hosting with built-in redirects and forms.',
    freeTier: 'limited',
    server: 'functions',
    runtimes: ['node'],
    database: false,
    regions: ['global'],
    ease: 4,
    hiddenGem: false,
    maturity: 3,
    tags: ['spa', 'static', 'forms'],
  },
  {
    id: 'render',
    name: 'Render',
    domain: 'render.com',
    site: 'https://render.com',
    summary: 'Persistent Node, Python and Go services without Docker.',
    freeTier: 'limited',
    server: true,
    runtimes: ['node', 'python', 'go'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 3,
    hiddenGem: false,
    maturity: 3,
    tags: ['backend', 'python', 'managed database'],
  },
  {
    id: 'koyeb',
    name: 'Koyeb',
    domain: 'koyeb.com',
    site: 'https://www.koyeb.com',
    summary: 'Low-latency container hosting for backend microservices.',
    freeTier: 'limited',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu'],
    ease: 2,
    hiddenGem: true,
    maturity: 3,
    tags: ['microservices', 'containers', 'global'],
  },
  {
    id: 'railway',
    name: 'Railway',
    domain: 'railway.app',
    site: 'https://railway.app',
    summary: 'Fullstack monorepos, services and managed databases in one place.',
    freeTier: 'trial',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu'],
    ease: 3,
    hiddenGem: false,
    maturity: 3,
    tags: ['monorepo', 'database', 'services'],
  },
  {
    id: 'fly',
    name: 'Fly.io',
    domain: 'fly.io',
    site: 'https://fly.io',
    summary: 'Run containers in regions close to your users, databases included.',
    freeTier: 'trial',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 2,
    hiddenGem: true,
    maturity: 3,
    tags: ['containers', 'regions', 'database'],
  },
  {
    id: 'deno-deploy',
    name: 'Deno Deploy',
    domain: 'deno.com',
    site: 'https://deno.com/deploy',
    summary: 'Instant edge functions and small APIs with a free tier.',
    freeTier: 'generous',
    server: 'functions',
    runtimes: ['deno', 'static'],
    database: false,
    regions: ['global'],
    ease: 4,
    hiddenGem: true,
    maturity: 2,
    tags: ['edge functions', 'deno', 'free'],
  },
  {
    id: 'github-pages',
    name: 'GitHub Pages',
    domain: 'github.io',
    site: 'https://pages.github.com',
    summary: 'Free static hosting straight from a repository.',
    freeTier: 'generous',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global'],
    ease: 5,
    hiddenGem: false,
    maturity: 3,
    tags: ['static', 'free', 'repository'],
  },
  {
    id: 'surge',
    name: 'Surge',
    domain: 'surge.sh',
    site: 'https://surge.sh',
    summary: 'One-command static publishing with custom domains on the free tier.',
    freeTier: 'generous',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global'],
    ease: 5,
    hiddenGem: true,
    maturity: 2,
    tags: ['static', 'cli', 'custom domain'],
  },
  {
    id: 'neocities',
    name: 'Neocities',
    domain: 'neocities.org',
    site: 'https://neocities.org',
    summary: 'Indie-friendly static hosting for small personal sites.',
    freeTier: 'generous',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global'],
    ease: 5,
    hiddenGem: true,
    maturity: 2,
    tags: ['static', 'personal', 'community'],
  },
  {
    id: 'firebase-hosting',
    name: 'Firebase Hosting',
    domain: 'firebase.google.com',
    site: 'https://firebase.google.com/products/hosting',
    summary: 'Google-backed static hosting with optional cloud functions.',
    freeTier: 'limited',
    server: 'functions',
    runtimes: ['node', 'static'],
    database: true,
    regions: ['global'],
    ease: 3,
    hiddenGem: false,
    maturity: 3,
    tags: ['static', 'functions', 'google'],
  },
  {
    id: 'digitalocean-apps',
    name: 'DigitalOcean App Platform',
    domain: 'digitalocean.com',
    site: 'https://www.digitalocean.com/products/app-platform',
    summary: 'Predictable containers and databases with regional deployments.',
    freeTier: 'trial',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 3,
    hiddenGem: true,
    maturity: 3,
    tags: ['containers', 'database', 'regions'],
  },
  {
    id: 'aws-amplify',
    name: 'AWS Amplify',
    domain: 'amplify.aws',
    site: 'https://aws.amazon.com/amplify',
    summary: 'Frontend hosting plus serverless backends on AWS.',
    freeTier: 'limited',
    server: 'functions',
    runtimes: ['node', 'static'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 2,
    hiddenGem: false,
    maturity: 3,
    tags: ['static', 'serverless', 'aws'],
  },
  {
    id: 'azure-static-apps',
    name: 'Azure Static Web Apps',
    domain: 'azure.microsoft.com',
    site: 'https://azure.microsoft.com/products/app-service/static',
    summary: 'Static frontends with API functions and a free plan.',
    freeTier: 'generous',
    server: 'functions',
    runtimes: ['node', 'static'],
    database: false,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 2,
    hiddenGem: true,
    maturity: 3,
    tags: ['static', 'functions', 'free'],
  },
  {
    id: 'tiiny-host',
    name: 'Tiiny Host',
    domain: 'tiiny.host',
    site: 'https://tiiny.host',
    summary: 'Drag a folder, get a link in seconds. Great for quick launches.',
    freeTier: 'limited',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global'],
    ease: 5,
    hiddenGem: true,
    maturity: 2,
    tags: ['static', 'drag and drop', 'fast'],
  },
  {
    id: 'static-app',
    name: 'Static.app',
    domain: 'static.app',
    site: 'https://static.app',
    summary: 'Painless static hosting with forms and a small free allowance.',
    freeTier: 'limited',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global', 'eu'],
    ease: 5,
    hiddenGem: true,
    maturity: 2,
    tags: ['static', 'forms', 'simple'],
  },
  {
    id: 'val-town',
    name: 'Val Town',
    domain: 'val.town',
    site: 'https://val.town',
    summary: 'Tiny JavaScript endpoints and cron jobs without infrastructure.',
    freeTier: 'generous',
    server: 'functions',
    runtimes: ['node', 'static'],
    database: true,
    regions: ['global'],
    ease: 4,
    hiddenGem: true,
    maturity: 2,
    tags: ['functions', 'javascript', 'tiny apps'],
  },
  {
    id: 'glitch',
    name: 'Glitch',
    domain: 'glitch.com',
    site: 'https://glitch.com',
    summary: 'Friendly fullstack sandboxes for small Node apps and demos.',
    freeTier: 'limited',
    server: true,
    runtimes: ['node'],
    database: true,
    regions: ['global'],
    ease: 4,
    hiddenGem: true,
    maturity: 1,
    tags: ['node', 'fullstack', 'demos'],
  },
  {
    id: 'zeabur',
    name: 'Zeabur',
    domain: 'zeabur.com',
    site: 'https://zeabur.com',
    summary: 'Asia-friendly PaaS with services, databases and simple deploys.',
    freeTier: 'trial',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['apac', 'global'],
    ease: 3,
    hiddenGem: true,
    maturity: 2,
    tags: ['apac', 'containers', 'database'],
  },
  {
    id: 'northflank',
    name: 'Northflank',
    domain: 'northflank.com',
    site: 'https://northflank.com',
    summary: 'Developer-first containers, jobs and databases with a free plan.',
    freeTier: 'limited',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 2,
    hiddenGem: true,
    maturity: 3,
    tags: ['containers', 'database', 'free'],
  },
  {
    id: 'coolify',
    name: 'Coolify',
    domain: 'coolify.io',
    site: 'https://coolify.io',
    summary: 'Self-hosted PaaS on your own server — total control, no platform fee.',
    freeTier: 'paid',
    server: true,
    runtimes: ['node', 'python', 'go', 'containers'],
    database: true,
    regions: ['global', 'us', 'eu', 'apac'],
    ease: 1,
    hiddenGem: true,
    maturity: 2,
    tags: ['self-hosted', 'containers', 'control'],
  },
  {
    id: 'stormkit',
    name: 'Stormkit',
    domain: 'stormkit.io',
    site: 'https://www.stormkit.io',
    summary: 'Small static host with deploy previews and simple pricing.',
    freeTier: 'limited',
    server: false,
    runtimes: ['static'],
    database: false,
    regions: ['global', 'eu'],
    ease: 4,
    hiddenGem: true,
    maturity: 2,
    tags: ['static', 'previews', 'simple'],
  },
];

const BUDGET_LABELS = { free: 'free', cheap: 'cheap', premium: 'premium' };
const REGION_LABELS = {
  global: 'a global audience',
  eu: 'Europe',
  us: 'the United States',
  apac: 'Asia-Pacific',
};
const PRIORITY_LABELS = {
  simple: 'simplicity',
  control: 'full control',
  database: 'a managed database',
};

const NON_PROVIDER_DOMAINS = [
  'reddit.com', 'medium.com', 'dev.to', 'youtube.com', 'wikipedia.org', 'g2.com', 'trustradius.com',
  'stackshare.io', 'producthunt.com', 'news.ycombinator.com', 'x.com', 'twitter.com', 'linkedin.com',
  'facebook.com', 'github.com', 'gitlab.com', 'npmjs.com', 'stackoverflow.com', 'quora.com',
];

function normalizeAnswers(input) {
  return {
    budget: ['free', 'cheap', 'premium'].includes(input?.budget) ? input.budget : 'free',
    region: ['global', 'eu', 'us', 'apac'].includes(input?.region) ? input.region : 'global',
    priority: ['simple', 'control', 'database'].includes(input?.priority) ? input.priority : 'simple',
  };
}

function projectContext(report) {
  const match = evaluateHosts(report);
  const traits = analyzeProject(report);
  const key = match.projectClass;

  const serverNeed =
    key === 'backend' || key === 'microservice' || key === 'fullstack'
      ? 'persistent'
      : key === 'next' || key === 'meta-ssr'
        ? 'ssr'
        : 'none';

  const needsDatabase = key === 'fullstack' || Boolean(traits.hasDatabase);
  const runtime = traits.serverLanguage ?? 'static';

  return {
    match,
    traits,
    classKey: key,
    stackName: match.stack.name,
    serverNeed,
    needsDatabase,
    runtime,
    staticProject: serverNeed === 'none',
  };
}

function buildQueries(project, answers) {
  const year = new Date().getFullYear();
  const workload = project.serverNeed === 'none' ? 'static website' : project.serverNeed === 'ssr' ? 'SSR frontend app' : `${project.runtime} backend`;
  const budget = BUDGET_LABELS[answers.budget];
  const region = REGION_LABELS[answers.region];
  const priority = PRIORITY_LABELS[answers.priority];

  return [
    `best ${budget} hosting for ${project.stackName} ${workload} ${region} ${year}`,
    `hidden gem free web hosting ${workload} ${priority} no credit card ${year}`,
  ];
}

/* ------------------------------------------------------------------ */
/* scoring                                                             */
/* ------------------------------------------------------------------ */

const FREE_TIER_SCORE = { generous: 14, limited: 9, trial: 0, paid: -8 };

function scoreCandidate(candidate, context) {
  const { project, answers, baseline, searchHits } = context;
  let raw = 50;
  const notes = [];

  /* project fit ---------------------------------------------------- */
  if (project.serverNeed === 'persistent') {
    if (candidate.server === true) {
      raw += 18;
      notes.push('hosts persistent servers');
    } else if (candidate.server === 'functions') {
      raw -= 20;
      notes.push('serverless functions only');
    } else {
      raw -= 28;
      notes.push('static files only');
    }

    if (candidate.server === true && project.runtime !== 'static') {
      const compatible =
        candidate.runtimes.includes(project.runtime) || candidate.runtimes.includes('containers');
      raw += compatible ? 7 : -12;
    }
  } else if (project.serverNeed === 'ssr') {
    if (candidate.id === 'vercel') {
      raw += 24;
      notes.push('native SSR support');
    } else if (candidate.server === true) {
      raw += 8;
    } else if (candidate.server === 'functions') {
      raw += 4;
    } else {
      raw -= 20;
    }
  } else {
    // static project
    if (candidate.server === false) raw += 3;
    if (candidate.ease >= 4) raw += 2;

    if (project.classKey === 'spa-router') {
      if (candidate.tags.includes('spa')) raw += 10;
      else if (['cloudflare-pages', 'surge', 'static-app'].includes(candidate.id)) raw += 4;
      else if (['github-pages', 'neocities'].includes(candidate.id)) raw -= 10;
      else raw -= 4;
    }
  }

  if (project.needsDatabase) {
    raw += candidate.database ? 8 : -10;
    if (!candidate.database) notes.push('no managed database');
  }

  if (project.classKey === 'fullstack' && candidate.tags.includes('monorepo')) {
    raw += 8;
    notes.push('handles monorepos');
  }
  if (project.classKey === 'microservice' && candidate.id === 'koyeb') raw += 6;

  /* budget --------------------------------------------------------- */
  raw += FREE_TIER_SCORE[candidate.freeTier] ?? 0;
  if (answers.budget === 'premium' && candidate.freeTier === 'paid') raw += 3;

  /* region --------------------------------------------------------- */
  if (candidate.regions.includes(answers.region)) raw += 6;
  else if (candidate.regions.includes('global')) raw += 4;
  else raw -= 6;

  /* priority ------------------------------------------------------- */
  if (answers.priority === 'simple') {
    raw += candidate.ease * 2.5;
  } else if (answers.priority === 'control') {
    if (candidate.server === true) raw += 5;
    if (candidate.tags.includes('containers') || candidate.tags.includes('self-hosted')) raw += 8;
    raw += candidate.ease * 0.5;
  } else if (answers.priority === 'database') {
    raw += candidate.database ? 12 : -8;
  }

  /* hidden gems, maturity, engine baseline, live search ------------- */
  if (candidate.hiddenGem) raw += 2;
  raw += ((candidate.maturity ?? 2) - 2) * 3;
  if (baseline && Number.isFinite(baseline.score)) {
    raw += Math.max(-4, Math.min(4, (baseline.score - 70) * 0.15));
  }
  if (searchHits.size > 0) {
    raw += 8;
    notes.push('mentioned in current web results');
  }

  return {
    raw,
    score: Math.max(30, Math.min(99, Math.round(raw))),
    notes,
  };
}

function whyFor(candidate, project, answers) {
  const parts = [];

  if (project.classKey === 'next' || project.classKey === 'meta-ssr') {
    parts.push(`You have a ${project.stackName} app with server rendering.`);
  } else if (project.serverNeed === 'persistent') {
    parts.push(`Your ${project.stackName.toLowerCase()} needs a server that stays running.`);
  } else if (project.staticProject) {
    parts.push(
      project.stackName.toLowerCase().startsWith('static')
        ? 'This is a static build, ready to upload.'
        : `Your ${project.stackName.toLowerCase()} compiles to static files.`,
    );
  }

  const tier =
    candidate.freeTier === 'generous'
      ? 'has a genuinely free tier'
      : candidate.freeTier === 'limited'
        ? 'has a free allowance to start on'
        : candidate.freeTier === 'trial'
          ? 'includes trial credit'
          : 'is a paid, self-managed option';

  const regionName = { global: 'a worldwide', eu: 'European', us: 'US', apac: 'Asia-Pacific' }[answers.region];
  const regionFit =
    answers.region === 'global'
      ? 'reaches a worldwide audience'
      : candidate.regions.includes(answers.region)
        ? `has ${regionName} coverage`
        : candidate.regions.includes('global')
          ? `has global coverage for ${regionName} visitors`
          : `serves ${regionName} visitors from its nearest edge`;

  parts.push(
    `${candidate.name} ${tier} and ${regionFit}. It scores well for ${PRIORITY_LABELS[answers.priority]}.`,
  );

  if (candidate.hiddenGem) parts.push('It is one of the quieter picks rather than the usual default.');

  return parts.join(' ');
}

function badgesFor(candidate, answers) {
  const badges = [];
  badges.push(
    candidate.freeTier === 'generous'
      ? 'Free tier'
      : candidate.freeTier === 'limited'
        ? 'Free to start'
        : candidate.freeTier === 'trial'
          ? 'Trial credit'
          : 'Paid',
  );
  badges.push(
    candidate.server === true ? 'Runs a server' : candidate.server === 'functions' ? 'Serverless' : 'Static only',
  );
  if (candidate.database) badges.push('Databases');
  else badges.push(candidate.hiddenGem ? 'Hidden gem' : 'Edge CDN');

  if (candidate.regions.includes(answers.region) && answers.region !== 'global') {
    badges[badges.length - 1] = `${REGION_LABELS[answers.region].replace(/^the /, '')} region`;
  }

  return badges.slice(0, 3);
}

/* ------------------------------------------------------------------ */
/* live web search (Tavily)                                            */
/* ------------------------------------------------------------------ */

/**
 * Query Tavily for each search phrase. Failures are returned as notices
 * rather than thrown, so the UI can always fall back to the catalogue.
 */
export async function searchWeb(queries, apiKey, fetchImpl = globalThis.fetch) {
  if (!apiKey) {
    return {
      mode: 'catalog',
      results: [],
      notice: 'Live web search is off (no TAVILY_API_KEY). Showing curated matches instead.',
    };
  }
  if (typeof fetchImpl !== 'function') {
    return { mode: 'catalog', results: [], notice: 'No fetch implementation available for web search.' };
  }

  const results = [];
  const notices = [];

  const outcomes = await Promise.all(
    queries.map(async (query) => {
      try {
        const response = await fetchImpl('https://api.tavily.com/search', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            api_key: apiKey,
            query,
            search_depth: 'basic',
            max_results: 6,
            include_answer: true,
            topic: 'general',
          }),
          signal: AbortSignal.timeout?.(12000),
        });

        if (!response.ok) {
          return { notice: `Web search returned ${response.status} for one query.` };
        }

        const payload = await response.json();
        return {
          result: {
            query,
            answer: typeof payload.answer === 'string' ? payload.answer.slice(0, 600) : '',
            items: Array.isArray(payload.results)
              ? payload.results.slice(0, 8).map((item) => ({
                  title: String(item.title ?? '').slice(0, 200),
                  url: String(item.url ?? ''),
                  content: String(item.content ?? '').slice(0, 600),
                  score: Number(item.score) || 0,
                }))
              : [],
          },
        };
      } catch (error) {
        return { notice: `Web search failed for one query (${error.message}).` };
      }
    }),
  );

  for (const outcome of outcomes) {
    if (outcome.notice) notices.push(outcome.notice);
    if (outcome.result) results.push(outcome.result);
  }

  if (results.length === 0) {
    return {
      mode: 'catalog',
      results: [],
      notice: notices[0] ?? 'Web search was unavailable — showing curated matches instead.',
    };
  }

  return { mode: 'tavily', results, notice: notices[0] ?? null };
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function domainRoots(results) {
  const hits = new Map();
  for (const query of results) {
    for (const item of query.items) {
      const url = safeUrl(item.url);
      if (!url) continue;
      const hostname = new URL(url).hostname.replace(/^www\./, '');
      for (const candidate of HOST_CATALOG) {
        const domain = candidate.domain.toLowerCase();
        if (hostname === domain || hostname.endsWith(`.${domain}`)) {
          if (!hits.has(candidate.id)) hits.set(candidate.id, []);
          hits.get(candidate.id).push({ title: item.title, url });
        }
      }
    }
  }
  return hits;
}

function discoveredCandidates(results) {
  const knownDomains = new Set(HOST_CATALOG.map((host) => host.domain.toLowerCase()));
  const discovered = new Map();

  for (const query of results) {
    for (const item of query.items) {
      const url = safeUrl(item.url);
      if (!url) continue;
      const hostname = new URL(url).hostname.replace(/^www\./, '');
      if (knownDomains.has(hostname)) continue;
      if (NON_PROVIDER_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) continue;

      const text = `${item.title} ${item.content}`.toLowerCase();
      if (!/host|deploy|server|platform|static|cloud/.test(text)) continue;

      const name =
        item.title
          .split(/[|\-–—:]/)[0]
          .replace(/\b(best|top|free|hosting|host|for|202\d)\b/gi, '')
          .trim()
          .slice(0, 40) || hostname;

      if (!discovered.has(hostname)) {
        discovered.set(hostname, {
          id: `web-${hostname.replace(/[^a-z0-9]+/g, '-')}`,
          name,
          domain: hostname,
          site: `https://${hostname}`,
          summary: item.content.slice(0, 140) || `Mentioned in current web results.`,
          freeTier: /free tier|free plan|free forever/.test(text) ? 'limited' : 'trial',
          server: /backend|server|node|python|docker/.test(text) ? true : 'functions',
          runtimes: ['node', 'static'],
          database: /database|postgres|mysql|mongo/.test(text),
          regions: ['global'],
          ease: 3,
          hiddenGem: true,
          tags: ['discovered'],
          discovered: true,
          sources: [],
        });
      }

      const entry = discovered.get(hostname);
      if (entry.sources.length < 2) entry.sources.push({ title: item.title, url });
    }
  }

  return [...discovered.values()].slice(0, 3);
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Recommend hosts for a project + questionnaire answers.
 *
 * @param {object} options
 * @param {object} options.report ProjectMetadata
 * @param {{ budget: string, region: string, priority: string }} [options.answers]
 * @param {{ mode: string, results: Array, notice: string|null }} [options.web]
 * @returns {object}
 */
export function findHosts({ report, answers: rawAnswers, web = null }) {
  const answers = normalizeAnswers(rawAnswers);
  const project = projectContext(report);
  const baselineById = new Map(project.match.evaluated.map((entry) => [entry.id, entry]));
  const searchHits = web?.mode === 'tavily' ? domainRoots(web.results ?? []) : new Map();

  const pool = HOST_CATALOG.filter((candidate) => isDeployableHostId(candidate.id)).map((candidate) => {
    const scored = scoreCandidate(candidate, {
      project,
      answers,
      baseline: baselineById.get(candidate.id),
      searchHits: searchHits.get(candidate.id) ?? new Set(),
    });

    return {
      ...candidate,
      raw: scored.raw,
      score: scored.score,
      notes: scored.notes,
      sources: (searchHits.get(candidate.id) ?? []).slice(0, 2),
      discovered: false,
    };
  });

  // Surface genuinely new providers found by the web search.
  for (const candidate of discoveredCandidates(web?.results ?? [])) {
    const scored = scoreCandidate(candidate, {
      project,
      answers,
      baseline: null,
      searchHits: new Map([[candidate.id, candidate.sources ?? []]]),
    });
    pool.push({
      ...candidate,
      raw: scored.raw,
      score: scored.score,
      notes: [...scored.notes, 'found by web search'],
      sources: candidate.sources ?? [],
    });
  }

  pool.sort((a, b) => b.raw - a.raw || a.name.localeCompare(b.name));
  const winner = pool[0];

  const sources = [];
  for (const candidate of pool.slice(0, 3)) {
    for (const source of candidate.sources ?? []) {
      if (!sources.some((entry) => entry.url === source.url)) sources.push(source);
    }
  }
  for (const query of web?.results ?? []) {
    for (const item of query.items) {
      const url = safeUrl(item.url);
      if (!url) continue;
      const hostname = new URL(url).hostname.replace(/^www\./, '');
      if (NON_PROVIDER_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) continue;
      if (sources.length < 6 && !sources.some((entry) => entry.url === url)) {
        sources.push({ title: item.title, url });
      }
    }
  }

  const recommendation = {
    id: winner.id,
    name: winner.name,
    domain: winner.domain,
    site: winner.site,
    summary: winner.summary,
    score: winner.score,
    hiddenGem: winner.hiddenGem,
    discovered: Boolean(winner.discovered),
    badges: badgesFor(winner, answers),
    why: whyFor(winner, project, answers),
    labels: {
      freeTier: winner.freeTier,
      server: winner.server,
      database: winner.database,
      ease: winner.ease,
    },
    sources: (winner.sources ?? []).slice(0, 3),
  };

  const alternatives = pool
    .filter((candidate) => candidate.id !== winner.id && !candidate.discovered)
    .slice(0, 4)
    .map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      site: candidate.site,
      score: candidate.score,
      summary: candidate.summary,
      hiddenGem: candidate.hiddenGem,
      badge: candidate.freeTier === 'generous' ? 'Free tier' : candidate.freeTier === 'limited' ? 'Free to start' : candidate.freeTier === 'trial' ? 'Trial' : 'Paid',
    }));

  const webPicks = pool
    .filter((candidate) => candidate.discovered && candidate.id !== winner.id)
    .sort((a, b) => b.raw - a.raw)
    .slice(0, 3)
    .map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      site: candidate.site,
      score: candidate.score,
      summary: candidate.summary,
      badge: 'Web find',
    }));

  return {
    answers,
    stack: project.match.stack,
    queries: web?.results?.map((entry) => entry.query) ?? [],
    mode: web?.mode === 'tavily' ? 'tavily' : 'catalog',
    notice: web?.notice ?? null,
    webAnswer: web?.results?.find((entry) => entry.answer)?.answer ?? '',
    recommendation,
    alternatives,
    webPicks,
    sources: sources.slice(0, 6),
    evaluatedCount: pool.length,
    searchedAt: new Date().toISOString(),
  };
}

export { normalizeAnswers, buildQueries, projectContext };
