import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { lastMeaningfulLine, runFirebaseCli, stripAnsi } from '../cliRunner.js';
import { isPaywallOutput, PaywallError } from '../paywall.js';
import { parseFirebaseProjects } from '../authManager.js';
import {
  buildCliEnv,
  checkPaywallOrThrow,
  defaultSlugFromProject,
  extractProviderUrl,
  sanitizeSlug,
} from './utils.js';
import { sanitizeLiveUrl } from '../verifier.js';

function firebaseProjectCandidates(project) {
  return [
    project?.projectId,
    project?.project_id,
    project?.name,
    project?.displayName,
    project?.display_name,
  ]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim());
}

function normalizeFirebaseProjectId(value) {
  let id = sanitizeSlug(value, 30).replace(/-+$/g, '');
  if (!/^[a-z]/.test(id)) id = `app-${id}`.slice(0, 30).replace(/-+$/g, '');
  if (id.length < 6) id = `${id}-app`.slice(0, 30).replace(/-+$/g, '');
  if (id.length < 6) id = 'lazydeploy-app';
  return id;
}

function uniqueFirebaseId(base) {
  const suffix = `-${randomBytes(2).toString('hex')}`;
  const root = base.slice(0, 30 - suffix.length).replace(/-+$/g, '') || 'lazydeploy';
  return `${root}${suffix}`;
}

function shouldAddSpaRewrite(blueprint) {
  const type = String(blueprint?.projectType ?? '').toLowerCase();
  const framework = String(blueprint?.framework ?? '').toLowerCase();
  return blueprint?.spa === true ||
    type === 'spa' ||
    type.includes('spa') ||
    /(?:react|vue|svelte|angular|next|nuxt|vite)/i.test(framework);
}

export async function deployFirebase(folderPath, blueprint = {}, rawEnvVars = {}, emitLog = () => {}, options = {}) {
  const slug = defaultSlugFromProject(folderPath, blueprint);
  const outputDirectory = blueprint?.outputDirectory || '.';
  const requestedProjectId = normalizeFirebaseProjectId(blueprint?.projectId ?? slug);
  const displayName = String(blueprint?.projectName || slug || 'LazyDeploy App').slice(0, 60);
  const { env, envVars, secrets } = buildCliEnv(options.env ?? process.env, rawEnvVars);

  const runFirebase = (args, runnerOptions = {}) => runFirebaseCli(args, {
    cwd: folderPath,
    env,
    secrets,
    packageName: 'firebase-tools',
    spawnImpl: options.spawnImpl,
    onLine: (line) => emitLog(line),
    ...runnerOptions,
  });

  emitLog('> Checking Firebase account and projects...');
  const listRes = await runFirebase(['projects:list', '--json']);

  let pickedProjectId = requestedProjectId;
  let listSucceeded = false;
  if (listRes.code === 0) {
    listSucceeded = true;
    const projects = parseFirebaseProjects(listRes.output) ?? [];
    const existing = projects.find((project) =>
      firebaseProjectCandidates(project).some((value) =>
        value === requestedProjectId || value === slug || value === displayName),
    ) ?? null;
    if (existing) {
      pickedProjectId = firebaseProjectCandidates(existing)[0] ?? requestedProjectId;
      emitLog(`> Using Firebase project "${pickedProjectId}".`);
    } else if (projects.length > 0) {
      pickedProjectId = firebaseProjectCandidates(projects[0])[0] ?? requestedProjectId;
      emitLog(`> No exact match for "${requestedProjectId}"; using Firebase project "${pickedProjectId}".`);
    } else {
      // A signed-in account can have zero projects. Create one instead of
      // failing later with "Failed to get Firebase project".
      emitLog(`> No Firebase projects found; creating "${requestedProjectId}" for this account...`);
      let createdProjectId = null;
      let lastCreateRes = null;
      const baseId = normalizeFirebaseProjectId(slug);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const candidate = attempt === 0 ? requestedProjectId : uniqueFirebaseId(baseId);
        emitLog(`> Creating Firebase project "${candidate}"...`);
        const createRes = await runFirebase([
          'projects:create',
          candidate,
          '--display-name',
          displayName,
          '--non-interactive',
        ]);
        if (createRes.code === 0) {
          createdProjectId = candidate;
          pickedProjectId = candidate;
          emitLog(`> Created Firebase project "${candidate}".`);
          break;
        }
        lastCreateRes = createRes;
        if (isPaywallOutput(createRes.output)) {
          throw new PaywallError('firebase', 'Firebase billing check required before creating a project.', 'https://console.firebase.google.com/');
        }
        const detail = stripAnsi(`${createRes.output}\n${createRes.stderr ?? ''}`);
        const idUnavailable = /already exists|already in use|not available|taken|globally unique|invalid.*(?:id|name)|project id/i.test(detail);
        const hardFailure = /authentication|not authenticated|permission|forbidden|quota|billing|organization|folder/i.test(detail);
        if (!idUnavailable || hardFailure) break;
        emitLog(`> Firebase project ID "${candidate}" is unavailable; trying another.`);
      }
      if (!createdProjectId) {
        checkPaywallOrThrow(
          'firebase',
          lastCreateRes?.output ?? '',
          'Firebase project creation failed.',
          lastCreateRes?.stderr ?? '',
        );
      }
    }
  } else {
    emitLog(`> Could not list Firebase projects; deploying as "${pickedProjectId}".`);
  }

  const firebaseJsonPath = path.join(folderPath, 'firebase.json');
  if (!existsSync(firebaseJsonPath)) {
    const hosting = {
      public: outputDirectory,
      ignore: ['firebase.json', '**/.*', '**/node_modules/**'],
    };
    if (shouldAddSpaRewrite(blueprint)) {
      hosting.rewrites = [{ source: '**', destination: '/index.html' }];
    }
    await mkdir(path.dirname(firebaseJsonPath), { recursive: true });
    await writeFile(firebaseJsonPath, JSON.stringify({ hosting }, null, 2));
    emitLog('> Generated firebase.json pointing at the build output directory.');
  }

  let hostingSiteId = pickedProjectId;
  const deployArgs = () => [
    'deploy',
    '--only',
    'hosting',
    `--project=${pickedProjectId}`,
    '--non-interactive',
  ];

  emitLog(`> Deploying to Firebase Hosting (project ${pickedProjectId}, non-interactive)...`);
  let deployRes = await runFirebase(deployArgs());

  // A newly-created (or older) Firebase project may not have a default Hosting
  // site yet. Create the site once and retry the same non-interactive deploy.
  if (deployRes.code !== 0 && /no hosting site|there is no hosting site/i.test(deployRes.output)) {
    emitLog('> No Hosting site exists for this project; creating one...');
    let siteRes = await runFirebase([
      'hosting:sites:create',
      hostingSiteId,
      `--project=${pickedProjectId}`,
      '--non-interactive',
    ]);
    if (siteRes.code !== 0 && /already exists|already in use|not available|taken|globally unique/i.test(siteRes.output)) {
      hostingSiteId = uniqueFirebaseId(pickedProjectId);
      siteRes = await runFirebase([
        'hosting:sites:create',
        hostingSiteId,
        `--project=${pickedProjectId}`,
        '--non-interactive',
      ]);
    }
    if (siteRes.code !== 0) {
      checkPaywallOrThrow('firebase', siteRes.output, 'Firebase Hosting site creation failed.', siteRes.stderr);
    } else {
      emitLog(`> Created Firebase Hosting site "${hostingSiteId}".`);
      emitLog(`> Retrying Firebase Hosting deploy (project ${pickedProjectId}, non-interactive)...`);
      deployRes = await runFirebase(deployArgs());
    }
  }

  if (deployRes.code !== 0) {
    if (isPaywallOutput(deployRes.output)) {
      throw new PaywallError('firebase', 'Firebase billing check required before deploying.', 'https://console.firebase.google.com/');
    }
    const detail = lastMeaningfulLine(deployRes.stderr) ?? lastMeaningfulLine(deployRes.output);
    const notInitialized = /firebase\.json/i.test(deployRes.output) && /not.*(?:init|found)|could not find|no configuration/i.test(detail ?? '');
    if (notInitialized) {
      const err = new Error(`Firebase Hosting deployment failed. ${detail}`);
      err.code = 'FIREBASE_NOT_INITIALIZED';
      throw err;
    }
    checkPaywallOrThrow('firebase', deployRes.output, 'Firebase Hosting deployment failed.', deployRes.stderr);
  }

  const liveUrl = extractProviderUrl(deployRes.output, ['web.app', 'firebaseapp.com']);
  if (!liveUrl) {
    const fallback = sanitizeLiveUrl(`https://${hostingSiteId}.web.app`);
    if (!fallback) {
      const err = new Error('Firebase Hosting deployment finished, but no *.web.app URL was found in CLI output.');
      err.code = 'MISSING_LIVE_URL';
      throw err;
    }
    return { liveUrl: fallback };
  }

  return { liveUrl };
}
