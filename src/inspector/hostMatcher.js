/**
 * LazyDeploy AI — dynamic host match engine.
 *
 * Pure ES module with no Node built-ins so the exact same code runs in the
 * inspector process (API / tests) and in the browser UI.
 *
 * Input: the ProjectMetadata report returned by inspectProject().
 * Output: every host in the registry scored 0-100, one winner, and a
 * human-readable justification + evaluation log.
 */

/* ------------------------------------------------------------------ */
/* registry                                                            */
/* ------------------------------------------------------------------ */

import { isDeployableHostId } from '../deployer/providers/registry.js';

const DEPLOYABLE_HOSTS = [
  {
    id: 'cloudflare-pages',
    name: 'Cloudflare Pages',
    monogram: 'CF',
    bestFor: 'Static sites, Vite builds and plain HTML / JS.',
    badges: ['Free unlimited bandwidth', 'Zero cold starts', 'Global edge CDN'],
  },
  {
    id: 'vercel',
    name: 'Vercel',
    monogram: 'VE',
    bestFor: 'Next.js, Nuxt, SvelteKit and React apps with SSR or API routes.',
    badges: ['Zero-config Next.js', 'Preview URL on every push', 'SSR + edge functions'],
  },
  {
    id: 'netlify',
    name: 'Netlify',
    monogram: 'NE',
    bestFor: 'Single-page apps with client-side routing, forms and simple builds.',
    badges: ['Zero-config SPA routing', 'Instant rollbacks', 'Generous free tier'],
  },
  {
    id: 'render',
    name: 'Render',
    monogram: 'RE',
    bestFor: 'Node and Python web services that stay running on a port.',
    badges: ['Persistent web services', 'No Docker required', 'Free TLS included'],
  },
  {
    id: 'railway',
    name: 'Railway',
    monogram: 'RA',
    bestFor: 'Fullstack monorepos with backends and databases.',
    badges: ['Monorepo native', 'Managed databases', 'Shared env variables'],
  },
  {
    id: 'fly',
    name: 'Fly.io',
    monogram: 'FY',
    bestFor: 'Fullstack apps that need a global edge, persistent services and edge functions.',
    badges: ['Global edge deployment', 'Persistent services', 'Docker-native'],
  },
  {
    id: 'firebase-hosting',
    name: 'Firebase Hosting',
    monogram: 'FB',
    bestFor: 'Static sites and SPAs that pair with Firebase Auth, Firestore and Functions.',
    badges: ['Generous free Spark tier', 'Global CDN', 'Zero-config SPA hosting'],
  },
  {
    id: 'github-pages',
    name: 'GitHub Pages',
    monogram: 'GH',
    bestFor: 'Static sites, project docs and SPA builds hosted directly from a GitHub repo.',
    badges: ['Free for public repos', 'Built into GitHub', 'Custom domain support'],
  },
];

export const HOSTS = DEPLOYABLE_HOSTS.filter((host) => isDeployableHostId(host.id));

const HOST_IDS = HOSTS.map((host) => host.id);

/* ------------------------------------------------------------------ */
/* scoring tables                                                      */
/* ------------------------------------------------------------------ */

const SCORES = {
  next: { vercel: 100, netlify: 82, 'cloudflare-pages': 74, render: 58, railway: 54, fly: 76, 'firebase-hosting': 52, 'github-pages': 44 },
  'meta-ssr': { vercel: 100, netlify: 90, 'cloudflare-pages': 80, render: 60, railway: 56, fly: 70, 'firebase-hosting': 50, 'github-pages': 42 },
  fullstack: { railway: 100, render: 89, fly: 88, 'cloudflare-pages': 50, vercel: 68, netlify: 62, 'firebase-hosting': 44, 'github-pages': 38 },
  microservice: { fly: 95, railway: 88, render: 86, 'cloudflare-pages': 26, vercel: 24, netlify: 20, 'firebase-hosting': 18, 'github-pages': 14 },
  backend: { fly: 92, render: 100, railway: 89, vercel: 42, netlify: 38, 'cloudflare-pages': 32, 'firebase-hosting': 28, 'github-pages': 24 },
  'spa-router': { netlify: 100, 'cloudflare-pages': 95, vercel: 86, 'firebase-hosting': 80, 'github-pages': 74, render: 46, railway: 42, fly: 40 },
  'spa-static': { 'cloudflare-pages': 100, netlify: 96, vercel: 88, 'firebase-hosting': 84, 'github-pages': 78, render: 44, railway: 40, fly: 36 },
  'static-build': { 'cloudflare-pages': 100, netlify: 93, vercel: 86, 'firebase-hosting': 82, 'github-pages': 76, render: 36, railway: 34, fly: 30 },
  static: { 'cloudflare-pages': 100, netlify: 92, vercel: 82, 'firebase-hosting': 80, 'github-pages': 74, render: 32, railway: 30, fly: 26 },
  unknown: { 'cloudflare-pages': 88, netlify: 78, vercel: 72, fly: 64, render: 38, railway: 36, 'firebase-hosting': 54, 'github-pages': 48 },
};

/** Short, calm explanation shown next to every host that did not win. */
const REASONS = {
  next: {
    netlify: 'Runs Next.js, but Vercel needs no adapter',
    'cloudflare-pages': 'Next.js SSR needs an extra adapter here',
    render: 'No standalone server — Next.js handles rendering itself',
    railway: 'No monorepo or database to manage',
    fly: 'Good for edge, but Vercel builds Next.js with zero config',
    'firebase-hosting': 'Next.js SSR needs adapters on Firebase Hosting',
    'github-pages': 'Static hosting only — no Next.js SSR',
  },
  'meta-ssr': {
    netlify: 'Strong runner-up, but Vercel is the zero-config default',
    'cloudflare-pages': 'Server rendering needs extra adapters',
    render: 'No standalone server — the framework renders itself',
    railway: 'No monorepo or database to manage',
    fly: 'Strong edge runner, but Vercel is the default for SSR',
    'firebase-hosting': 'Server rendering needs extra adapters',
    'github-pages': 'Static hosting only — no SSR',
  },
  fullstack: {
    render: 'Good for services, but no managed database bundle',
    railway: 'Railway covers services and databases in one project',
    vercel: 'Needs a persistent server, not serverless functions',
    netlify: 'Needs a persistent server and a database',
    'cloudflare-pages': 'Needs a long-running server runtime',
    fly: 'Great fullstack edge option — Railway edges it on databases',
    'firebase-hosting': 'Needs a persistent backend server',
    'github-pages': 'Static hosting only — no backend or database',
  },
  microservice: {
    railway: 'No monorepo or database to manage',
    render: 'Containerised service — Fly runs it globally',
    fly: 'Strong contender — Koyeb runs it lighter',
    'cloudflare-pages': 'Needs a running container, not static files',
    vercel: 'Needs a long-running container, not functions',
    netlify: 'Needs a running container, not static files',
    'firebase-hosting': 'Needs a persistent container runtime',
    'github-pages': 'Needs a running container, not static files',
  },
  backend: {
    railway: 'No monorepo or database signals',
    render: 'No container config — Render runs it natively',
    fly: 'Great global backend option — Render runs it natively',
    vercel: 'Needs a persistent server — functions time out',
    netlify: 'Needs a persistent server, not static hosting',
    'cloudflare-pages': 'Needs a long-running server runtime',
    'firebase-hosting': 'Needs a persistent backend server',
    'github-pages': 'Static hosting only — no persistent backend',
  },
  'spa-router': {
    'cloudflare-pages': 'Needs SPA redirects, which Netlify ships built in',
    vercel: 'Great host, but Netlify handles SPA redirects zero-config',
    render: 'No server runtime — this is a static client bundle',
    railway: 'No backend or database to host',
    fly: 'Works, but Netlify ships SPA redirects zero-config',
    'firebase-hosting': 'Strong SPA option — Netlify handles redirects built in',
    'github-pages': 'Works for SPAs — Netlify handles redirects built in',
  },
  'spa-static': {
    netlify: 'Static bundle with no SPA rewrites — Cloudflare is simpler',
    vercel: 'Static output only — no server functions needed',
    render: 'No server runtime — this is a static client bundle',
    railway: 'No backend or database to host',
    fly: 'Works, but Cloudflare Pages is simpler for static',
    'firebase-hosting': 'Great SPA option — Cloudflare Pages is simpler',
    'github-pages': 'Great static option — Cloudflare Pages is simpler',
  },
  'static-build': {
    netlify: 'Pre-built static output — Cloudflare adds free bandwidth',
    vercel: 'Static output only — no SSR or functions needed',
    render: 'No server runtime detected',
    railway: 'No backend or database to host',
    fly: 'Works, but Cloudflare Pages adds free bandwidth',
    'firebase-hosting': 'Great static option — Cloudflare Pages is simpler',
    'github-pages': 'Great static option — Cloudflare Pages is simpler',
  },
  static: {
    netlify: 'Pure static site — Cloudflare adds unlimited free bandwidth',
    vercel: 'No build step or server functions to justify Vercel',
    render: 'Project has no server runtime',
    railway: 'No backend or database to host',
    fly: 'Works, but Cloudflare Pages is free and simpler',
    'firebase-hosting': 'Works, but Cloudflare Pages is free and simpler',
    'github-pages': 'Works, but Cloudflare Pages is free and simpler',
  },
  unknown: {
    netlify: 'No SPA, forms or build config to use Netlify features',
    vercel: 'No framework or server functions detected',
    render: 'Project has no server runtime',
    railway: 'No backend or database to host',
    fly: 'Works globally, but Cloudflare Pages is the safest default',
    'firebase-hosting': 'Works, but Cloudflare Pages is the safest default',
    'github-pages': 'Works, but Cloudflare Pages is the safest default',
  },
};

/* ------------------------------------------------------------------ */
/* project signals                                                     */
/* ------------------------------------------------------------------ */

const PY_MANIFESTS = new Set(['requirements.txt', 'Pipfile', 'pyproject.toml']);
const NODE_SERVER_DEPS = [
  'express', 'fastify', 'koa', 'hono', '@nestjs/core', 'restify', 'polka', '@hapi/hapi', 'hapi', 'micro',
];
const DB_DEPS = [
  'prisma', '@prisma/client', 'drizzle-orm', 'mongoose', 'sequelize', 'pg', 'postgres', 'mysql', 'mysql2',
  'better-sqlite3', 'sqlite3', 'redis', 'ioredis', 'knex', 'typeorm', '@mikro-orm/core', 'mongodb',
  '@supabase/supabase-js', 'firebase-admin',
];
const CLIENT_ROUTER_DEPS = ['react-router-dom', 'react-router', '@tanstack/react-router', 'wouter', '@reach/router'];

function parsePackage(manifests) {
  const manifest = manifests.find((item) => item?.filename === 'package.json');
  if (!manifest) return null;
  try {
    const pkg = JSON.parse(manifest.content);
    return pkg && typeof pkg === 'object' ? pkg : null;
  } catch {
    return null; // truncated or invalid JSON — fall back to tree signals
  }
}

/** Flatten the ASCII tree into basenames; directories keep a trailing slash. */
function treeEntries(fileTree) {
  const entries = [];
  for (const raw of String(fileTree ?? '').split('\n').slice(1)) {
    const name = raw.replace(/^[\s│├└─]+/, '').trim();
    if (!name) continue;

    // Symlinks are rendered as "name -> target": register the link itself.
    const arrow = name.indexOf(' -> ');
    if (arrow > 0) {
      entries.push(name.slice(0, arrow).trim());
    } else {
      entries.push(name);
    }
  }
  return entries;
}

function clampScore(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function pickAttr(value) {
  return value && typeof value === 'object' ? value : {};
}

/**
 * Turn an inspector report into the signals the matcher scores against.
 * Everything here is derived from manifests and the (already sanitised)
 * file tree — no extra file reads happen.
 */
export function analyzeProject(report) {
  const manifests = Array.isArray(report?.manifests) ? report.manifests : [];
  const envVars = Array.isArray(report?.detectedEnvVars) ? report.detectedEnvVars.map(String) : [];

  const entries = treeEntries(report?.fileTree);
  const files = new Set(entries.filter((name) => !name.endsWith('/')));
  const dirs = new Set(entries.filter((name) => name.endsWith('/')).map((name) => name.slice(0, -1)));

  const pkg = parsePackage(manifests);
  const deps = {
    ...pickAttr(pkg?.dependencies),
    ...pickAttr(pkg?.devDependencies),
    ...pickAttr(pkg?.peerDependencies),
    ...pickAttr(pkg?.optionalDependencies),
  };
  const hasDep = (name) => Object.prototype.hasOwnProperty.call(deps, name);

  const scripts = pickAttr(pkg?.scripts);
  const startCandidate = String(scripts.start ?? scripts.serve ?? '').trim().toLowerCase();
  const startCommand = startCandidate.split(/\s+/)[0] ?? '';

  const pyText = manifests
    .filter((item) => PY_MANIFESTS.has(item?.filename))
    .map((item) => String(item?.content ?? '').toLowerCase())
    .join('\n');
  const nextConfig = String(
    manifests.find((item) => item?.filename === 'next.config.js' || item?.filename === 'next.config.mjs')?.content ?? '',
  ).toLowerCase();

  /* front-end frameworks ------------------------------------------- */
  const isNext = hasDep('next') || files.has('next.config.js') || files.has('next.config.mjs');
  const isNuxt = hasDep('nuxt') || hasDep('nuxt3') || files.has('nuxt.config.js') || files.has('nuxt.config.ts');
  const isSvelteKit = hasDep('@sveltejs/kit') || files.has('svelte.config.js');
  const isRemix = hasDep('@remix-run/react') || hasDep('@remix-run/node') || hasDep('@remix-run/dev');
  const isAstro = hasDep('astro') || files.has('astro.config.mjs') || files.has('astro.config.js') || files.has('astro.config.ts');
  const isGatsby = hasDep('gatsby');
  const isVite =
    hasDep('vite') || files.has('vite.config.js') || files.has('vite.config.ts') || files.has('vite.config.mjs');
  const isCra = hasDep('react-scripts');
  const isReact = hasDep('react') || hasDep('react-dom');
  const isVue = hasDep('vue');
  const isSvelte = hasDep('svelte');
  const isAngular = hasDep('@angular/core');

  let frontendFramework = null;
  if (isNext) frontendFramework = 'Next.js';
  else if (isNuxt) frontendFramework = 'Nuxt';
  else if (isSvelteKit) frontendFramework = 'SvelteKit';
  else if (isRemix) frontendFramework = 'Remix';
  else if (isAstro) frontendFramework = 'Astro';
  else if (isGatsby) frontendFramework = 'Gatsby';
  else if (isVite && isReact) frontendFramework = 'React + Vite';
  else if (isVite && isVue) frontendFramework = 'Vue + Vite';
  else if (isVite && isSvelte) frontendFramework = 'Svelte + Vite';
  else if (isVite && isAngular) frontendFramework = 'Angular + Vite';
  else if (isCra) frontendFramework = 'React (CRA)';
  else if (isVite) frontendFramework = 'Vite';
  else if (isReact) frontendFramework = 'React';
  else if (isVue) frontendFramework = 'Vue';
  else if (isSvelte) frontendFramework = 'Svelte';
  else if (isAngular) frontendFramework = 'Angular';

  const reactRouter = isReact && CLIENT_ROUTER_DEPS.some(hasDep);
  const vueRouter = isVue && hasDep('vue-router');
  const hasClientRouter = Boolean(reactRouter || vueRouter || isAngular);
  const routerName = reactRouter ? 'React Router' : vueRouter ? 'Vue Router' : isAngular ? 'Angular Router' : '';

  const hasIndexHtml =
    manifests.some((item) => item?.filename === 'index.html') || files.has('index.html');

  const hasApiRoutes =
    isNext &&
    (dirs.has('api') || files.has('route.js') || files.has('route.ts') || files.has('route.jsx') || files.has('route.mjs') || /\/api\b/.test(nextConfig));

  /* server runtimes ------------------------------------------------ */
  const hasNodeServerDep = NODE_SERVER_DEPS.some(hasDep);
  const isServerCommand =
    ['node', 'nodemon', 'tsx', 'ts-node', 'bun', 'deno'].includes(startCommand) &&
    !/vite|next|nuxt|astro|remix|svelte-kit|react-scripts/.test(startCandidate);
  const hasNodeServer = hasNodeServerDep || isServerCommand;

  const hasPythonServer =
    /\b(fastapi|flask|django|uvicorn|gunicorn|starlette|tornado|aiohttp|sanic|bottle|quart|hypercorn|daphne)\b/.test(pyText) ||
    files.has('manage.py');
  const hasGoServer = manifests.some((item) => item?.filename === 'go.mod');

  const serverRuntime = hasNodeServer || hasPythonServer || hasGoServer;
  const serverLanguage = hasNodeServer ? 'node' : hasPythonServer ? 'python' : hasGoServer ? 'go' : null;

  let serverLabel = null;
  if (hasNodeServer) {
    serverLabel = hasDep('express')
      ? 'Express'
      : hasDep('fastify')
        ? 'Fastify'
        : hasDep('koa')
          ? 'Koa'
          : hasDep('hono')
            ? 'Hono'
            : hasDep('@nestjs/core')
              ? 'NestJS'
              : 'Node';
  } else if (hasPythonServer) {
    serverLabel = /fastapi/.test(pyText)
      ? 'FastAPI'
      : /django/.test(pyText) || files.has('manage.py')
        ? 'Django'
        : /flask/.test(pyText)
          ? 'Flask'
          : 'Python';
  } else if (hasGoServer) {
    serverLabel = 'Go';
  }

  const hasServerEntry = ['server.js', 'server.mjs', 'server.cjs', 'main.py', 'app.py', 'main.go', 'manage.py', 'Procfile', 'Dockerfile'].some(
    (name) => files.has(name),
  );
  const portListening =
    serverRuntime && (envVars.some((name) => name.toUpperCase() === 'PORT') || hasServerEntry || Boolean(scripts.start));

  /* databases, monorepos, containers ------------------------------- */
  const pyDb = /\b(sqlalchemy|psycopg2?|pymongo|mysqlclient|asyncpg|peewee|tortoise-orm|django)\b/.test(pyText);
  const envDb = envVars.some((name) =>
    /^(DATABASE_URL|DB_URL|POSTGRES_URL|POSTGRES_PRISMA_URL|MYSQL_URL|MONGO_URL|MONGODB_URI|REDIS_URL|SUPABASE_URL)$/i.test(name),
  );
  const hasDatabase = DB_DEPS.some(hasDep) || pyDb || envDb;

  const workspacesField = Boolean(pkg?.workspaces && (Array.isArray(pkg.workspaces) || typeof pkg.workspaces === 'object'));
  const monorepo =
    workspacesField ||
    files.has('pnpm-workspace.yaml') ||
    files.has('turbo.json') ||
    files.has('nx.json') ||
    files.has('lerna.json') ||
    (dirs.has('apps') && dirs.has('packages'));

  const containerized =
    files.has('Dockerfile') || files.has('docker-compose.yml') || files.has('fly.toml') || files.has('render.yaml');

  const hasFrontend = Boolean(frontendFramework) || hasIndexHtml;

  return {
    // frameworks
    isNext, isNuxt, isSvelteKit, isRemix, isAstro, isGatsby,
    isVite, isCra, isReact, isVue, isSvelte, isAngular,
    frontendFramework,
    hasClientRouter,
    routerName,
    hasApiRoutes,
    hasIndexHtml,
    hasFrontend,
    // server
    serverRuntime,
    serverLanguage,
    serverLabel,
    portListening,
    // structural signals
    hasDatabase,
    monorepo,
    containerized,
    // raw-ish
    dependencyCount: Object.keys(deps).length,
    fileCount: files.size,
    dirCount: dirs.size,
    envCount: envVars.length,
  };
}

/* ------------------------------------------------------------------ */
/* classification                                                      */
/* ------------------------------------------------------------------ */

/**
 * Map the raw signals onto one project class. The order matters:
 * a Next.js app with an Express dependency is still a Next.js app.
 */
export function classifyProject(traits) {
  const t = traits ?? {};

  if (t.isNext) {
    return {
      key: 'next',
      name: 'Next.js',
      detail: t.hasApiRoutes ? 'SSR + API routes' : 'SSR / hybrid React',
    };
  }
  if (t.isNuxt) return { key: 'meta-ssr', name: 'Nuxt', detail: 'SSR Vue framework' };
  if (t.isSvelteKit) return { key: 'meta-ssr', name: 'SvelteKit', detail: 'SSR Svelte framework' };
  if (t.isRemix) return { key: 'meta-ssr', name: 'Remix', detail: 'SSR React framework' };

  if (t.serverRuntime && t.hasFrontend && (t.monorepo || t.hasDatabase)) {
    return {
      key: 'fullstack',
      name: t.monorepo ? 'Fullstack monorepo' : 'Fullstack app',
      detail: `${t.serverLabel ?? 'Node'} backend + frontend${t.hasDatabase ? ' + database' : ''}`,
    };
  }

  if (t.serverRuntime) {
    if (t.containerized && !t.hasDatabase && !t.monorepo) {
      return {
        key: 'microservice',
        name: `${t.serverLabel ?? 'Node'} microservice`,
        detail: 'Containerised backend service',
      };
    }
    return {
      key: 'backend',
      name: `${t.serverLabel ?? 'Node'} backend`,
      detail: t.portListening ? 'Persistent service listening on PORT' : 'Persistent server runtime',
    };
  }

  if (t.isAstro) return { key: 'static-build', name: 'Astro', detail: 'Static-first site generator' };
  if (t.isGatsby) return { key: 'static-build', name: 'Gatsby', detail: 'Static site generator' };

  const isClientFramework =
    Boolean(t.frontendFramework) && !t.isNext && !t.isNuxt && !t.isSvelteKit && !t.isRemix && !t.isAstro && !t.isGatsby;
  if (isClientFramework) {
    if (t.hasClientRouter) {
      return {
        key: 'spa-router',
        name: `${t.frontendFramework} SPA`,
        detail: `${t.routerName || 'Client-side'} routing`,
      };
    }
    return { key: 'spa-static', name: t.frontendFramework, detail: 'Static client bundle' };
  }

  if (t.hasIndexHtml) {
    return { key: 'static', name: 'Static HTML site', detail: 'Plain HTML / CSS / JS' };
  }

  return { key: 'unknown', name: 'Unmapped project', detail: 'No manifest, build tool or server runtime' };
}

/* ------------------------------------------------------------------ */
/* winner explanation                                                  */
/* ------------------------------------------------------------------ */

function justifyWinner(key, t) {
  switch (key) {
    case 'next':
      return `Detected Next.js${t.hasApiRoutes ? ' with API routes' : ' with server-side rendering'}. Vercel builds it with zero config, gives every push a preview URL, and runs SSR and API routes as native functions.`;
    case 'meta-ssr': {
      const name = t.isNuxt ? 'Nuxt' : t.isSvelteKit ? 'SvelteKit' : 'Remix';
      return `Detected ${name} with server-side rendering. Vercel runs SSR and server routes with zero config, gives every push a preview URL, and caches static assets on the edge.`;
    }
    case 'fullstack':
      return `Detected a fullstack ${t.monorepo ? 'monorepo' : 'app'} with a ${t.serverLabel ?? 'Node'} backend, a frontend${t.hasDatabase ? ' and a database' : ''}. Railway deploys services and managed databases in one project, with shared variables and monorepo-aware builds.`;
    case 'microservice':
      return `Detected a containerised ${t.serverLabel ?? 'Node'} microservice with no database or monorepo overhead. Koyeb runs lightweight services close to users with low-latency global routing and simple scaling.`;
    case 'backend':
      return `Detected a ${t.serverLabel ?? 'Node'} server${t.portListening ? ' listening on PORT' : ''} — a persistent service, not a static bundle. Render runs it natively without Docker, with free TLS and simple Git deploys.`;
    case 'spa-router':
      return `Detected a ${t.frontendFramework} app with ${t.routerName || 'client-side'} routing. Netlify ships zero-config SPA redirects so deep links never 404, plus instant rollbacks and deploy previews.`;
    case 'spa-static':
      return `Detected ${t.frontendFramework} compiled to static assets with no client-side router. Cloudflare Pages serves the bundle from its global edge with unlimited free bandwidth, zero cold starts and free TLS.`;
    case 'static-build':
      return `Detected ${t.isAstro ? 'Astro' : t.isGatsby ? 'Gatsby' : 'a static build'} that compiles to pre-built assets. Cloudflare Pages serves the output from its global edge with unlimited free bandwidth and zero cold starts.`;
    case 'static':
      return `Detected a plain HTML / CSS / JS site with no build step or server runtime. Cloudflare Pages serves it from a global edge with unlimited free bandwidth, zero cold starts and free TLS.`;
    default:
      return `No manifest, build tool or server runtime was detected. Cloudflare Pages is the safest default for an unmapped folder — confirm the project type before shipping.`;
  }
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Score every host in the registry against an inspector report.
 *
 * @param {object} report ProjectMetadata from inspectProject()
 * @returns {{
 *   projectClass: string,
 *   stack: { name: string, detail: string, label: string },
 *   winner: { hostId: string, name: string, score: number, compatibility: number, badges: string[], bestFor: string, justification: string, runnerUp: { hostId: string, name: string, score: number } | null },
 *   evaluated: Array<{ id: string, rank: number, name: string, score: number, matched: boolean, reason: string, host: object }>
 * }}
 */
export function evaluateHosts(report) {
  const traits = analyzeProject(report);
  const profile = classifyProject(traits);
  const scores = SCORES[profile.key] ?? SCORES.unknown;
  const reasons = REASONS[profile.key] ?? REASONS.unknown;

  const rows = HOSTS.map((host, index) => ({
    id: host.id,
    host,
    score: clampScore(scores[host.id]),
    index,
    matched: false,
    reason: '',
  }));

  // Highest score wins; ties keep registry order, so results are deterministic.
  rows.sort((a, b) => b.score - a.score || a.index - b.index);

  const evaluated = rows.map((row, position) => {
    const matched = position === 0;
    return {
      id: row.id,
      rank: position + 1,
      name: row.host.name,
      score: row.score,
      matched,
      reason: matched ? 'Highest score for this project' : reasons[row.id] ?? 'Lower overall fit for this stack',
      host: row.host,
    };
  });

  const top = evaluated[0];
  const runnerUp = evaluated[1] ?? null;

  return {
    projectClass: profile.key,
    stack: {
      name: profile.name,
      detail: profile.detail,
      label: `${profile.name} · ${profile.detail}`,
    },
    winner: {
      hostId: top.id,
      name: top.name,
      score: top.score,
      compatibility: top.score,
      badges: [...top.host.badges],
      bestFor: top.host.bestFor,
      justification: justifyWinner(profile.key, traits),
      runnerUp: runnerUp ? { hostId: runnerUp.id, name: runnerUp.name, score: runnerUp.score } : null,
    },
    evaluated,
  };
}

/** Convenience wrapper: just the winning host entry plus its rationale. */
export function matchHost(report) {
  return evaluateHosts(report).winner;
}

/**
 * Build the short evaluation sequence the UI animates through.
 * If `overrideHostId` is given (and is not the automatic winner) the final
 * line records the manual choice instead.
 */
export function buildEvalStream(match, overrideHostId = null) {
  const total = match.evaluated.length;
  const lines = [{ tone: 'cmd', text: `Evaluating project against ${total} cloud hosts` }];

  // evaluated is best → worst, so reverse it: weakest eliminated first.
  for (const entry of [...match.evaluated].reverse()) {
    if (entry.matched) continue;
    lines.push({ tone: 'skip', text: `Skipped ${entry.name} — ${entry.reason.toLowerCase()}` });
  }

  const runnerUp = match.winner.runnerUp;
  if (runnerUp) {
    lines.push({
      tone: 'info',
      text: `Final two: ${match.winner.name} ${match.winner.score}% vs ${runnerUp.name} ${runnerUp.score}%`,
    });
  }

  const override = overrideHostId
    ? match.evaluated.find((entry) => entry.id === overrideHostId && !entry.matched)
    : null;

  if (override) {
    lines.push({
      tone: 'match',
      text: `Your pick: ${override.name} (${override.score}% match) over ${match.winner.name} (${match.winner.score}%)`,
    });
  } else {
    lines.push({
      tone: 'match',
      text: `Match confirmed: ${match.winner.name} — ${match.winner.score}% compatibility`,
    });
  }

  return lines;
}

export { HOST_IDS };
