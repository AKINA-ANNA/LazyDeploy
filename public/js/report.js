/**
 * Renders the project report (step 3): stats, manifests, env names, tree and
 * checks. The market score and host choice live in their own modules.
 *
 * Everything derived from project files is inserted with textContent — file
 * contents are untrusted input and must never be parsed as HTML.
 */

import { $, clear, el } from './dom.js';

/* ------------------------------------------------------------------ */
/* stack detection                                                     */
/* ------------------------------------------------------------------ */

function entry(name, language, kind, note) {
  return { name, language, kind, note };
}

function parsePackageJson(manifests) {
  const manifest = manifests.find((item) => item.filename === 'package.json');
  if (!manifest) return null;
  try {
    return JSON.parse(manifest.content);
  } catch {
    return null; // truncated or invalid JSON
  }
}

function renderDeploymentHealth(report) {
  const findings = (report.deploymentHealth?.findings ?? []).filter((finding) =>
    finding.severity === 'error' || finding.severity === 'warning',
  );
  const card = $('#deployment-card');
  const banner = $('#deployment-banner');
  const hint = $('#deployment-hint');
  const list = $('#deployment-findings');
  const badge = $('#deployment-badge');
  const limits = $('#deployment-limits');
  clear(list);

  const errors = findings.filter((finding) => finding.severity === 'error').length;
  const warnings = findings.filter((finding) => finding.severity === 'warning').length;
  const problemCount = errors + warnings;
  banner.textContent = problemCount
    ? `${problemCount} problem${problemCount === 1 ? '' : 's'} detected`
    : 'No common problems detected';
  hint.textContent = problemCount
    ? 'Click to see the problems and how to fix them.'
    : 'Click to see what was checked.';
  badge.textContent = String(problemCount);
  card.classList.toggle('has-problems', problemCount > 0);
  card.open = false;

  if (findings.length === 0) {
    list.append(
      el(
        'li',
        { class: 'deployment-empty' },
        'No common deployment problems were found in the files checked.',
      ),
    );
  }

  for (const finding of findings) {
    const severity = finding.severity === 'error' ? 'error' : finding.severity;
    const icon = severity === 'error' ? '!' : severity === 'warning' ? '!' : 'i';
    const body = el(
      'div',
      { class: 'deployment-finding-copy' },
      el('strong', {}, finding.title),
      el('p', {}, finding.detail),
    );
    if (finding.file) {
      body.append(
        el(
          'small',
          { class: 'deployment-location' },
          `${finding.file}${finding.line ? `:${finding.line}` : ''}`,
        ),
      );
    }
    if (finding.fix) body.append(el('p', { class: 'deployment-fix' }, finding.fix));
    if (finding.example) {
      body.append(
        el(
          'pre',
          { class: 'deployment-example' },
          el('code', {}, finding.example),
        ),
      );
    }
    list.append(
      el(
        'li',
        { class: `deployment-finding is-${severity}` },
        el('span', { class: 'deployment-icon', 'aria-hidden': 'true' }, icon),
        body,
      ),
    );
  }

  const scannedCount = report.deploymentHealth?.scannedSourceFiles ?? 0;
  limits.textContent = [
    `Checked ${scannedCount} source files in this browser.`,
    report.deploymentHealth?.scanLimited ? 'Some files were skipped because of scan limits.' : '',
    'This check cannot run your app, test every dependency for known issues, or prove that it is secure. Test it on your chosen host.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function detectStack(report) {
  const manifests = Array.isArray(report?.manifests) ? report.manifests : [];
  const pkg = parsePackageJson(manifests);
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const has = (name) => Object.prototype.hasOwnProperty.call(deps, name);

  const pythonSource = manifests
    .filter((item) => ['requirements.txt', 'Pipfile', 'pyproject.toml'].includes(item.filename))
    .map((item) => item.content.toLowerCase())
    .join('\n');

  const hasGoMod = manifests.some((item) => item.filename === 'go.mod');
  const hasIndexHtml = manifests.some((item) => item.filename === 'index.html');

  // JavaScript / TypeScript frameworks first
  if (has('next')) {
    return entry('Next.js', 'JavaScript', 'next', 'Server-rendered React');
  }
  if (has('nuxt') || has('nuxt3')) {
    return entry('Nuxt', 'JavaScript', 'ssr', 'Vue with server rendering');
  }
  if (has('@sveltejs/kit')) {
    return entry('SvelteKit', 'JavaScript', 'ssr', 'Svelte with server routes');
  }
  if (has('astro')) {
    return entry('Astro', 'JavaScript', 'static', 'Content-first static output');
  }
  if (has('vite') && has('react')) {
    return entry('React + Vite', 'JavaScript', 'frontend', 'Client-side React bundle');
  }
  if (has('vite') && has('vue')) {
    return entry('Vue + Vite', 'JavaScript', 'frontend', 'Client-side Vue bundle');
  }
  if (has('svelte')) {
    return entry('Svelte', 'JavaScript', 'frontend', 'Compiled Svelte bundle');
  }
  if (has('react')) {
    return entry('React', 'JavaScript', 'frontend', 'Client-side React app');
  }
  if (has('vue')) {
    return entry('Vue', 'JavaScript', 'frontend', 'Client-side Vue app');
  }
  if (has('express') || has('fastify') || has('koa') || has('hono')) {
    return entry('Node API', 'JavaScript', 'server', 'Long-running HTTP server');
  }

  // Go
  if (hasGoMod) {
    return entry('Go service', 'Go', 'server', 'Compiled Go binary');
  }

  // Python
  if (pythonSource.includes('fastapi')) {
    return entry('FastAPI', 'Python', 'python', 'Async Python API');
  }
  if (pythonSource.includes('django')) {
    return entry('Django', 'Python', 'python', 'Full-stack Python app');
  }
  if (pythonSource.includes('flask')) {
    return entry('Flask', 'Python', 'python', 'Lightweight Python app');
  }
  if (pythonSource) {
    return entry('Python', 'Python', 'python', 'Python service');
  }

  // Fallbacks
  if (pkg) {
    const hasStart = Boolean(pkg.scripts?.start || pkg.main);
    return hasStart
      ? entry('Node project', 'JavaScript', 'server', 'Node entry point detected')
      : entry('Node project', 'JavaScript', 'static', 'No server entry point');
  }
  if (hasIndexHtml) {
    return entry('Static site', 'HTML / CSS / JS', 'static', 'Plain HTML site');
  }

  return entry('Unknown', 'Unmapped', 'unknown', 'No manifest found');
}

/* ------------------------------------------------------------------ */
/* report rendering                                                    */
/* ------------------------------------------------------------------ */

function countTree(tree) {
  const lines = String(tree ?? '').split('\n').slice(1).filter(Boolean);
  const dirCount = lines.filter((line) => line.trimEnd().endsWith('/')).length;
  const fileCount = Math.max(0, lines.length - dirCount);
  return { fileCount, dirCount };
}

export function renderReport(report) {
  const stack = detectStack(report);
  const { fileCount, dirCount } = countTree(report.fileTree);

  $('#stat-stack').textContent = stack.name;
  $('#stat-stack-sub').textContent = stack.note;
  $('#stat-files').textContent = String(fileCount);
  $('#stat-files-sub').textContent = `${dirCount} folder${dirCount === 1 ? '' : 's'} · max depth 4`;
  $('#stat-env').textContent = String(report.detectedEnvVars.length);
  $('#stat-runtime').textContent = 'In browser';
  $('#stat-runtime-sub').textContent = 'Project files stay on this device';

  $('#report-summary').textContent = `${stack.name} · ${report.rootPath}`;
  $('#tree-badge').textContent = `${fileCount} files`;
  $('#tree-view').textContent = report.fileTree;

  renderManifests(report.manifests);
  renderEnv(report.detectedEnvVars);
  renderChecks(report);
  renderDeploymentHealth(report);

  return stack;
}

function renderManifests(manifests) {
  const tabs = $('#manifest-tabs');
  const view = $('#manifest-view');
  const count = $('#manifest-count');

  clear(tabs);
  count.textContent = String(manifests.length);

  if (manifests.length === 0) {
    view.classList.add('manifest-empty');
    view.textContent =
      'No dependency manifest found in the project root.\nStatic HTML projects are fine — the deployer will treat this as a static site.';
    return;
  }

  view.classList.remove('manifest-empty');

  const select = (index) => {
    const manifest = manifests[index];
    view.textContent = manifest.content;
    view.scrollTop = 0;
    [...tabs.children].forEach((tab, tabIndex) => {
      const active = tabIndex === index;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
  };

  manifests.forEach((manifest, index) => {
    const tab = el(
      'button',
      {
        class: 'tab',
        type: 'button',
        role: 'tab',
        'aria-selected': 'false',
        'aria-controls': 'manifest-view',
        id: `manifest-tab-${index}`,
        title: manifest.path,
        onclick: () => select(index),
      },
      manifest.filename,
    );
    tabs.append(tab);
  });

  select(0);

  tabs.onkeydown = (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const current = [...tabs.children].indexOf(document.activeElement);
    if (current === -1) return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = (current + delta + manifests.length) % manifests.length;
    select(next);
    tabs.children[next].focus();
  };
}

function renderEnv(vars) {
  const list = $('#env-list');
  clear(list);
  $('#env-count').textContent = String(vars.length);

  if (vars.length === 0) {
    list.append(el('p', { class: 'env-empty' }, 'No environment references found in the scanned code.'));
    return;
  }

  for (const name of vars) {
    list.append(el('span', { class: 'env-chip', title: name }, name));
  }
}

function buildChecks(report) {
  const checks = [];

  checks.push(
    report.hasGitIgnore
      ? { status: 'info', title: '.gitignore detected', detail: 'Check that it excludes private .env files and generated folders.' }
      : {
          status: 'warn',
          title: 'No .gitignore',
          detail: 'Add one so .env and node_modules are never committed.',
        },
  );

  checks.push(
    report.hasEnvFile
      ? {
          status: 'warn',
          title: 'Local .env found',
          detail: 'Contents were not read or uploaded.',
        }
      : { status: 'ok', title: 'No private .env in the project root', detail: 'Add any required values to your hosting provider’s secret settings.' },
  );

  checks.push({
    status: report.manifests.length > 0 ? 'ok' : 'warn',
    title:
      report.manifests.length > 0
        ? `${report.manifests.length} manifest${report.manifests.length === 1 ? '' : 's'} detected`
        : 'No manifest detected',
    detail:
      report.manifests.length > 0
        ? report.manifests.map((manifest) => manifest.filename).join(', ')
        : 'A static HTML project is assumed.',
  });

  checks.push({
    status: report.detectedEnvVars.length > 0 ? 'info' : 'ok',
    title:
      report.detectedEnvVars.length > 0
        ? `${report.detectedEnvVars.length} env vars referenced in code`
        : 'No environment references found',
    detail:
      report.detectedEnvVars.length > 0
        ? 'Only names were found. Secret values are never read.'
        : 'Nothing to configure before shipping.',
  });

  checks.push({
    status: 'ok',
    title: 'Files stayed in your browser',
    detail: 'Only a short report summary is sent if you choose to save it.',
  });

  return checks;
}

function renderChecks(report) {
  const list = $('#checks');
  clear(list);

  for (const check of buildChecks(report)) {
    const icon = check.status === 'ok' ? '✓' : check.status === 'warn' ? '!' : 'i';
    list.append(
      el(
        'li',
        { class: `check is-${check.status}` },
        el('span', { class: 'check-icon', 'aria-hidden': 'true' }, icon),
        el(
          'span',
          { class: 'check-body' },
          el('strong', {}, check.title),
          el('small', {}, check.detail),
        ),
      ),
    );
  }
}
