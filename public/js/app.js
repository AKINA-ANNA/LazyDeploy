/**
 * LazyDeploy AI — wizard controller (choose → scan → read → host).
 */

import {
  getHealth,
  searchHosts,
  getSession,
  signInWithGoogle,
  signOut,
  createSavedReport,
  listSavedReports,
  deleteSavedReport,
} from './api.js';
import {
  loginWithFirebase,
  registerWithFirebase,
  requestFirebasePasswordReset,
} from './firebaseAuth.js';
import { $, $$, clear, el } from './dom.js';
import { renderReport } from './report.js';
import { scoreMarketReach } from './marketScore.js';
import { initWrapped } from './wrapped.js';
import { renderRecommendation } from './spotlight.js';
import { buildQueries, findHosts, normalizeAnswers, projectContext } from './hostFinder.js';
import {
  getProviderForHostId,
  getProviderMetadata,
  listProviderMetadata,
  normalizeProviderKey,
} from '../deployer/providers/registry.js';
import { inspectBrowserFiles } from './browserInspector.js';
import {
  companionRequest,
  detectCompanionBase,
  fetchAuthStatus,
  getCompanionStatus,
  inspectLocalFolderStream,
  normalizeCompanionUrl,
  pairCompanion,
  pickLocalFolder,
  resolveLocalFolder,
  stageBrowserFiles,
  streamAuthLogin,
  streamCompanionJob,
  streamDeploy,
} from './deployerApi.js';
import { deployStaticProject, getStaticSiteFiles } from './staticDeploy.js';
import { initLanding } from './landing.js';

const PHASE_PROGRESS = { init: 6, tree: 32, manifests: 62, env: 86, done: 100 };
const PHASE_ORDER = ['tree', 'manifests', 'env'];
const MIN_SCAN_MS = 900;
const FILE_REVEAL_MS = 1400;
const SEARCH_REVEAL_MS = 1500;
const PENDING_SAVE_KEY = 'lazydeploy.pending-save.v1';
const STATIC_PROVIDER_NAMES = {
  'cloudflare-pages': 'Cloudflare Pages',
  netlify: 'Netlify',
  vercel: 'Vercel',
  fly: 'Fly.io',
  'firebase-hosting': 'Firebase Hosting',
  'github-pages': 'GitHub Pages',
};

const reduceMotion = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  step: 1,
  result: null,
  reach: null,
  scanning: false,
  scanToken: 0,
  selectedFiles: null,
  folderPath: '',
  launchCwd: '',
  companionOnline: false,
  companionBase: 'http://127.0.0.1:4322',
  companionHealth: null,
  companionPolling: false,
  companionPollTimer: 0,
  hosted: false,
  user: null,
  authMode: 'login',
  savedReports: [],
  searching: false,
  searchToken: 0,
  lastSearch: null,
  selectedHost: null,
  deployPrepared: false,
  deploy: {
    base: 'http://127.0.0.1:4322',
    token: null,
    projectChoices: [],
    projectId: null,
    providerId: null,
    providerStatus: null,
    providerMetadata: null,
    providers: [],
    buildPlan: null,
    jobId: null,
    paidConfirmRequired: false,
    directStatic: false,
    staticFiles: [],
    staticTotalBytes: 0,
  },
  launch: {
    online: false,
    base: 'http://127.0.0.1:4322',
    provider: null,
    providerLabel: '',
    loggedIn: false,
    account: null,
    folderPath: '',
    blueprint: null,
    pausedDeployId: null,
    pendingAuth: null,
    busy: false,
  },
};

/* ------------------------------------------------------------------ */
/* elements                                                            */
/* ------------------------------------------------------------------ */

const ui = {
  healthPill: $('#health-pill'),
  healthText: $('#health-text'),
  dropzone: $('#dropzone'),
  browseBtn: $('#browse-btn'),
  folderInput: $('#folder-input'),
  scanTarget: $('#scan-target'),
  scanStage: $('.scan-stage'),
  explorerTitle: $('#explorer-title'),
  explorerCount: $('#explorer-count'),
  explorerPath: $('#explorer-path'),
  explorerList: $('#explorer-list'),
  progress: $('#progress'),
  progressBar: $('#progress-bar'),
  progressPhase: $('#progress-phase'),
  progressPct: $('#progress-pct'),
  scanActions: $('#scan-actions'),
  scanBack: $('#scan-back'),
  scanRetry: $('#scan-retry'),
  log: $('#log'),
  copyReport: $('#copy-report'),
  restart: $('#restart'),
  cut: $('#cut'),
  toast: $('#toast'),
  quiz: $('#quiz'),
  quizForm: $('#quiz-form'),
  searchBtn: $('#search-btn'),
  hunt: $('#hunt'),
  huntStatus: $('#hunt-status'),
  huntQueries: $('#hunt-queries'),
  huntNote: $('#hunt-note'),
  huntRetry: $('#hunt-retry'),
  hostResult: $('#host-result'),
  launchCta: $('#launch-cta'),
  continueLaunch: $('#continue-launch'),
  launchCtaTitle: $('#launch-cta-title'),
  launchCtaNote: $('#launch-cta-note'),
  companionBanner: $('#companion-banner'),
  companionBannerStatus: $('#companion-banner-status'),
  companionBannerEndpoint: $('#companion-banner-endpoint'),
  companionBannerCopy: $('#companion-banner-copy'),
  companionBannerCmd: $('#companion-banner-cmd'),
  launchCwd: $('#launch-cwd'),
  launchCwdPath: $('#launch-cwd-path'),
  launchCwdScan: $('#launch-cwd-scan'),
  accountBtn: $('#account-btn'),
  authModal: $('#auth-modal'),
  authClose: $('#auth-close'),
  authForm: $('#auth-form'),
  authTitle: $('#auth-title'),
  authGoogle: $('#google-signin'),
  authDivider: $('.auth-divider'),
  authEmailField: $('#auth-email-field'),
  authEmail: $('#auth-email'),
  authPasswordField: $('#auth-password-field'),
  authPassword: $('#auth-password'),
  authConfirmField: $('#auth-confirm-field'),
  authConfirm: $('#auth-confirm'),
  authSubmit: $('#auth-submit'),
  authForgot: $('#auth-forgot'),
  authModeToggle: $('#auth-mode-toggle'),
  authMessage: $('#auth-message'),
  savedScansBtn: $('#saved-scans-btn'),
  saveReportBtn: $('#save-report'),
  savedModal: $('#saved-modal'),
  savedClose: $('#saved-close'),
  savedList: $('#saved-list'),
  footerRuntime: $('#footer-runtime'),
  deploySummary: $('#deploy-summary'),
  companionUrl: $('#companion-url'),
  companionCode: $('#companion-code'),
  companionConnect: $('#companion-connect'),
  companionStatus: $('#companion-status'),
  companionMessage: $('#companion-message'),
  deployBillingLink: $('#deploy-billing-link'),
  companionCard: $('#companion-card'),
  deployProjectCard: $('#deploy-project-card'),
  deployProjectSelect: $('#deploy-project-select'),
  deployProviderCard: $('#deploy-provider-card'),
  deployProviderStep: $('#deploy-provider-step'),
  deployProviderTitle: $('#deploy-provider-title'),
  deployProviderNote: $('#deploy-provider-note'),
  deployStaticProviderChoice: $('#deploy-static-provider-choice'),
  deployStaticProvider: $('#deploy-static-provider'),
  deployProviderFields: $('#deploy-provider-fields'),
  deployProviderConnect: $('#deploy-provider-connect'),
  deployProviderMessage: $('#deploy-provider-message'),
  deployBuildCard: $('#deploy-build-card'),
  deployBuildPlan: $('#deploy-build-plan'),
  deployOutputDir: $('#deploy-output-dir'),
  deployOutputField: $('#deploy-output-field'),
  deployEnvFields: $('#deploy-env-fields'),
  deployConfirmCard: $('#deploy-confirm-card'),
  deployConfirmStep: $('#deploy-confirm-step'),
  deployTrustProject: $('#deploy-trust-project'),
  deployTrustText: $('#deploy-trust-text'),
  deployPaidRow: $('#deploy-paid-row'),
  deployPaidConfirm: $('#deploy-paid-confirm'),
  deployStart: $('#deploy-start'),
  deployMessage: $('#deploy-message'),
  deployLogCard: $('#deploy-log-card'),
  deployLogTitle: $('#deploy-log-title'),
  deployLogStatus: $('#deploy-log-status'),
  deployLog: $('#deploy-log'),
  deploySuccessCard: $('#deploy-success-card'),
  deployLiveUrl: $('#deploy-live-url'),
  deployVisitUrl: $('#deploy-visit-url'),
  deployCopyUrl: $('#deploy-copy-url'),
  deployHealthMessage: $('#deploy-health-message'),
  launchStage: $('#launch-stage'),
  launchStageHost: $('#launch-stage-host'),
  launchStageNote: $('#launch-stage-note'),
  launchRunwayHost: $('#launch-runway-host'),
  launchRunwayPublish: $('#launch-runway-publish'),
  launchRunwayPublishTitle: $('#launch-runway-publish-title'),
  launchRunwayPublishNote: $('#launch-runway-publish-note'),
  advancedDeploy: $('#advanced-deploy'),
  launchPanel: $('#launch-panel'),
  launchCompanionPill: $('#launch-companion-pill'),
  launchCompanionText: $('#launch-companion-text'),
  launchCompanionSub: $('#launch-companion-sub'),
  launchCompanionOffline: $('#launch-companion-offline'),
  launchCompanionCmd: $('#launch-companion-cmd'),
  launchCopyCmd: $('#launch-copy-cmd'),
  launchCompanionRetry: $('#launch-companion-retry'),
  launchHostTitle: $('#launch-host-title'),
  launchAuthBadge: $('#launch-auth-badge'),
  launchProviderSelect: $('#launch-provider-select'),
  launchFolderSelectWrap: $('#launch-folder-select-wrap'),
  launchFolderSelect: $('#launch-folder-select'),
  launchFolderInputWrap: $('#launch-folder-input-wrap'),
  launchFolderInput: $('#launch-folder-input'),
  launchBlueprintRow: $('#launch-blueprint-row'),
  launchEnvDetails: $('#launch-env-details'),
  launchEnvFields: $('#launch-env-fields'),
  launchConnectRow: $('#launch-connect-row'),
  launchConnectBtn: $('#launch-connect-btn'),
  launchPromptCard: $('#launch-prompt-card'),
  launchPromptLabel: $('#launch-prompt-label'),
  launchAuthUrl: $('#launch-auth-url'),
  launchAuthCodeWrap: $('#launch-auth-code-wrap'),
  launchAuthCodeTitle: $('#launch-auth-code-title'),
  launchAuthCode: $('#launch-auth-code'),
  launchCopyCode: $('#launch-copy-code'),
  launchAuthCodeForm: $('#launch-auth-code-form'),
  launchAuthCodeInputLabel: $('#launch-auth-code-input-label'),
  launchAuthCodeInput: $('#launch-auth-code-input'),
  launchAuthCodeSubmit: $('#launch-auth-code-submit'),
  launchDeployRow: $('#launch-deploy-row'),
  launchDeployBtn: $('#launch-deploy-btn'),
  launchStatusMsg: $('#launch-status-msg'),
  launchOpenManual: $('#launch-open-manual'),
  launchPaywallCard: $('#launch-paywall-card'),
  launchPaywallMsg: $('#launch-paywall-msg'),
  launchPaywallBilling: $('#launch-paywall-billing'),
  launchResumeBtn: $('#launch-resume-btn'),
  launchTerminalCard: $('#launch-terminal-card'),
  launchTerminalTitle: $('#launch-terminal-title'),
  launchTerminalStatus: $('#launch-terminal-status'),
  launchTerminal: $('#launch-terminal'),
  launchSuccessCard: $('#launch-success-card'),
  launchLiveUrl: $('#launch-live-url'),
  launchCopyUrl: $('#launch-copy-url'),
  launchVisitUrl: $('#launch-visit-url'),
  launchHealthMsg: $('#launch-health-msg'),
};

/* ------------------------------------------------------------------ */
/* wizard chrome                                                       */
/* ------------------------------------------------------------------ */

let cutTimer = 0;

function playCut() {
  if (!ui.cut || reduceMotion()) return;
  ui.cut.classList.remove('is-playing');
  void ui.cut.offsetWidth;
  ui.cut.classList.add('is-playing');
  clearTimeout(cutTimer);
  cutTimer = setTimeout(() => ui.cut.classList.remove('is-playing'), 760);
}

function setStep(step, { animate = true } = {}) {
  const next = Math.max(1, Math.min(5, step));
  const previous = state.step;
  state.step = next;

  $$('.view').forEach((view) => {
    const active = Number(view.dataset.view) === next;
    view.hidden = !active;
    view.classList.toggle('is-active', active);
  });

  $$('.step').forEach((item) => {
    const index = Number(item.dataset.step);
    const active = index === next;
    item.classList.toggle('is-active', active);
    item.classList.toggle('is-done', index < next);
    if (active) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');

    const node = item.querySelector('.node');
    if (node) node.textContent = index < next ? '✓' : String(index).padStart(2, '0');
  });

  if (next === 3 && state.reach) {
    initWrapped(state.reach, { animate: !reduceMotion() });
  }

  if (next === 4 && previous !== 4 && previous !== 5) {
    resetHostSearch();
  } else if (next !== 4 && previous === 4) {
    // Leaving the host step invalidates any search still in flight.
    state.searchToken += 1;
    state.searching = false;
  }

  const activeView = $(`.view[data-view="${next}"]`);
  if (activeView && next !== previous) {
    const heading = activeView.querySelector('h1, h2');
    if (heading) {
      heading.setAttribute('tabindex', '-1');
      setTimeout(() => {
        if (state.step === next && !activeView.hidden) heading.focus({ preventScroll: true });
      }, 80);
    }
  }

  if (animate && next !== previous && !reduceMotion()) {
    playCut();
    if (activeView) {
      activeView.classList.remove('is-entering');
      void activeView.offsetWidth;
      activeView.classList.add('is-entering');
      setTimeout(() => activeView.classList.remove('is-entering'), 1000);
    }
  }

  window.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' });
}

function setProgress(percent, label) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  ui.progressBar.style.width = `${value}%`;
  ui.progressPct.textContent = `${value}%`;
  ui.progressPhase.textContent = label;
  ui.progress.setAttribute('aria-valuenow', String(value));
}

function markPhase(phase) {
  const currentIndex = phase === 'done' ? PHASE_ORDER.length : PHASE_ORDER.indexOf(phase);
  $$('#phase-list li').forEach((item) => {
    const index = PHASE_ORDER.indexOf(item.dataset.phase);
    item.classList.toggle('is-done', index < currentIndex);
    item.classList.toggle('is-active', index === currentIndex);
  });
}

let toastTimer = 0;

function toast(message, isError = false) {
  ui.toast.textContent = message;
  ui.toast.classList.toggle('is-error', isError);
  ui.toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('is-visible'), isError ? 5200 : 3400);
}

function safeProviderBillingUrl(value, providerId) {
  if (!value) return null;
  const canonical = normalizeProviderKey(providerId) ?? String(providerId ?? '');
  const allowedHosts = {
    cloudflare: ['dash.cloudflare.com'],
    'cloudflare-pages': ['dash.cloudflare.com'],
    netlify: ['app.netlify.com'],
    vercel: ['vercel.com'],
    railway: ['railway.app', 'railway.com'],
    render: ['dashboard.render.com'],
    fly: ['fly.io'],
    firebase: ['console.firebase.google.com', 'firebase.google.com'],
    'firebase-hosting': ['console.firebase.google.com', 'firebase.google.com'],
    'github-pages': ['github.com'],
  }[canonical] ?? [];
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && allowedHosts.includes(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* scan log                                                            */
/* ------------------------------------------------------------------ */

function stamp() {
  return new Date().toLocaleTimeString([], { hour12: false });
}

function logLine(label, detail, kind = 'info') {
  const placeholder = ui.log.querySelector('.log-empty');
  if (placeholder) placeholder.remove();

  const mark = kind === 'err' ? '✕' : kind === 'ok' ? '✓' : kind === 'warn' ? '!' : '▸';
  const line = el(
    'div',
    { class: `log-line is-${kind}` },
    el('span', { class: 'log-time' }, stamp()),
    el('span', { class: 'log-mark', 'aria-hidden': 'true' }, mark),
    el(
      'span',
      { class: 'log-label' },
      label,
      detail ? el('span', { class: 'log-detail' }, ` — ${detail}`) : null,
    ),
  );

  ui.log.append(line);
  ui.log.scrollTop = ui.log.scrollHeight;
}

function resetLog() {
  clear(ui.log);
  ui.log.append(el('div', { class: 'log-empty' }, 'awaiting scanner output…'));
}

/* ------------------------------------------------------------------ */
/* explorer                                                            */
/* ------------------------------------------------------------------ */

function basename(target) {
  return String(target ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() ?? 'project';
}

function parseTree(tree) {
  const lines = String(tree ?? '').split('\n').slice(1);
  const entries = [];

  for (const line of lines) {
    const marker = line.search(/[├└]/);
    const depth = marker === -1 ? 0 : Math.floor(marker / 4);
    const name = line.replace(/^[\s│├└─]+/, '').trim();
    if (!name) continue;
    const isDir = name.endsWith('/');
    entries.push({
      name: isDir ? name.slice(0, -1) : name,
      isDir,
      depth,
      kind: isDir ? 'folder' : fileKind(name),
    });
  }

  return entries;
}

function fileKind(name) {
  const lower = name.toLowerCase();
  if (['package.json', 'vite.config.js', 'next.config.js', 'tsconfig.json'].includes(lower)) return 'config';
  if (lower === 'readme.md' || lower === 'license') return 'doc';
  const ext = lower.includes('.') ? lower.split('.').pop() : '';
  return ext || 'file';
}

function countTree(tree) {
  const lines = String(tree ?? '').split('\n').slice(1).filter(Boolean);
  const dirCount = lines.filter((line) => line.trimEnd().endsWith('/')).length;
  return { fileCount: Math.max(0, lines.length - dirCount), dirCount };
}

function fileIcon(isDir) {
  return el('span', { class: `file-icon ${isDir ? 'is-folder' : 'is-file'}`, 'aria-hidden': 'true' });
}

function resetExplorer(target) {
  const projectName = basename(target);
  if (ui.explorerTitle) ui.explorerTitle.textContent = projectName;
  if (ui.explorerPath) ui.explorerPath.textContent = `/${projectName}`;
  if (ui.explorerCount) ui.explorerCount.textContent = 'Scanning…';
  if (!ui.explorerList) return;

  clear(ui.explorerList);
  for (let index = 0; index < 6; index += 1) {
    ui.explorerList.append(
      el(
        'div',
        { class: 'file-row is-skeleton' },
        el('span', { class: 'file-icon is-file', 'aria-hidden': 'true' }),
        el('span', { class: 'skeleton-line' }),
        el('span', { class: 'skeleton-line short' }),
      ),
    );
  }
}

function revealExplorer(report) {
  const entries = parseTree(report.fileTree);
  const selected = entries.slice(0, 18);
  const { fileCount, dirCount } = countTree(report.fileTree);

  if (ui.explorerCount) {
    ui.explorerCount.textContent = `${fileCount} file${fileCount === 1 ? '' : 's'} · ${dirCount} folder${dirCount === 1 ? '' : 's'}`;
  }

  if (!ui.explorerList) return;
  clear(ui.explorerList);

  if (selected.length === 0) {
    ui.explorerList.append(el('p', { class: 'explorer-empty' }, 'This folder is empty.'));
    return;
  }

  selected.forEach((entry, index) => {
    const row = el(
      'div',
      { class: `file-row${entry.isDir ? ' is-dir' : ''}${entry.depth > 0 ? ' is-nested' : ''}` },
      fileIcon(entry.isDir),
      el('span', { class: 'file-name' }, entry.name),
      el('span', { class: 'file-kind' }, entry.kind),
    );
    row.style.setProperty('--i', String(index));
    row.style.setProperty('--depth', String(entry.depth));
    ui.explorerList.append(row);
  });
}

/* ------------------------------------------------------------------ */
/* scanning                                                            */
/* ------------------------------------------------------------------ */

function cancelScan() {
  state.scanToken += 1;
}

async function resolveOrStageDiskPath(report) {
  const rawRoot = String(state.folderPath || report?.rootPath || '').trim();
  if (rawRoot.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawRoot)) {
    state.folderPath = rawRoot;
    return rawRoot;
  }
  const detected = await detectCompanionBase();
  state.companionOnline = detected.online;
  state.companionBase = detected.base;
  if (!detected.online) return '';

  const folderName = basename(rawRoot);
  try {
    const resolved = await resolveLocalFolder(detected.base, folderName);
    const candidates = resolved?.candidates ?? [];
    if (candidates.length === 1 && candidates[0]?.path) {
      state.folderPath = candidates[0].path;
      return state.folderPath;
    }
  } catch {
    // Fall through to staging.
  }

  if (Array.isArray(state.selectedFiles) && state.selectedFiles.length > 0) {
    try {
      const staged = await stageBrowserFiles(detected.base, folderName, state.selectedFiles);
      if (staged?.folderPath) {
        state.folderPath = staged.folderPath;
        return state.folderPath;
      }
    } catch {
      // Fall back cleanly if staging exceeds size limit or fails.
    }
  }
  return '';
}

async function startDiskScan(folderPath) {
  if (!folderPath || state.scanning) return;
  cancelScan();
  const token = state.scanToken;

  state.scanning = true;
  state.selectedFiles = null;
  state.folderPath = folderPath;
  state.result = null;
  state.reach = null;
  syncAccountUI();

  ui.scanTarget.textContent = folderPath;
  ui.scanActions.hidden = true;
  resetLog();
  resetExplorer(folderPath);
  setProgress(0, 'getting ready');
  ui.progress.classList.remove('is-failed');
  ui.scanStage.classList.remove('is-failed');
  $$('#phase-list li').forEach((item) => item.classList.remove('is-done', 'is-active'));

  setStep(2);
  logLine('Folder selected', folderPath);
  logLine('Reading folder on disk via companion', state.companionBase);

  const startedAt = performance.now();
  try {
    const report = await inspectLocalFolderStream(state.companionBase, folderPath, (event) => {
      if (token !== state.scanToken) return;
      setProgress(PHASE_PROGRESS[event.phase] ?? 50, event.label);
      markPhase(event.phase);
      if (event.phase !== 'init') {
        logLine(event.label, event.detail, event.phase === 'done' ? 'ok' : 'info');
      }
    });
    if (token !== state.scanToken) return;
    if (report?.rootPath) state.folderPath = report.rootPath;
    const wait = Math.max(0, MIN_SCAN_MS - (performance.now() - startedAt));
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (token === state.scanToken) await finishScan(report);
  } catch (error) {
    if (token === state.scanToken) failScan(error.message);
  }
}

function handleBrowseOrDropClick() {
  if (!state.companionOnline) {
    ui.folderInput.click();
    return;
  }
  pickLocalFolder(state.companionBase)
    .then((res) => {
      if (res?.ok && res.folderPath) {
        startDiskScan(res.folderPath);
        return;
      }
      if (res?.cancelled) return;
      ui.folderInput.click();
    })
    .catch(() => {
      ui.folderInput.click();
    });
}

async function startScan(fileList) {
  const files = Array.from(fileList ?? []);
  if (files.length === 0) {
    toast('Choose a project folder first.', true);
    return;
  }
  if (state.scanning) return;

  cancelScan();
  const token = state.scanToken;

  state.scanning = true;
  state.selectedFiles = files;
  state.folderPath = '';
  state.result = null;
  state.reach = null;
  syncAccountUI();

  const target = basename(files[0].webkitRelativePath || files[0].name);
  ui.scanTarget.textContent = target;
  ui.scanActions.hidden = true;
  resetLog();
  resetExplorer(target);
  setProgress(0, 'getting ready');
  ui.progress.classList.remove('is-failed');
  ui.scanStage.classList.remove('is-failed');
  $$('#phase-list li').forEach((item) => item.classList.remove('is-done', 'is-active'));

  setStep(2);
  logLine('Folder selected', target);
  logLine('Reading files in this browser', 'source files are not uploaded');

  const startedAt = performance.now();
  try {
    const report = await inspectBrowserFiles(files, {
      onProgress(event) {
        if (token !== state.scanToken) return;
        setProgress(PHASE_PROGRESS[event.phase] ?? 50, event.label);
        markPhase(event.phase);

        if (event.phase !== 'init') {
          logLine(event.label, event.detail, event.phase === 'done' ? 'ok' : 'info');
        }
      },
    });
    if (token !== state.scanToken) return;
    const wait = Math.max(0, MIN_SCAN_MS - (performance.now() - startedAt));
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (token === state.scanToken) await finishScan(report);
  } catch (error) {
    if (token === state.scanToken) failScan(error.message);
  }
}

async function finishScan(report) {
  state.scanning = false;
  state.result = report;
  const token = state.scanToken;

  setProgress(100, 'complete');
  markPhase('done');
  logLine(
    'Inspection complete',
    `${report.manifests.length} manifests · ${report.detectedEnvVars.length} env vars`,
    'ok',
  );

  try {
    renderReport(report);
    state.reach = scoreMarketReach(report);
    syncAccountUI();
  } catch (error) {
    failScan(`Could not render the report: ${error.message}`);
    return;
  }

  // Resolve real disk path or stage dropped files while user views the explorer reveal.
  void resolveOrStageDiskPath(report);

  revealExplorer(report);

  await new Promise((resolve) => setTimeout(resolve, reduceMotion() ? 300 : FILE_REVEAL_MS));
  if (token !== state.scanToken) return;
  setStep(3);
}

function failScan(message) {
  state.scanning = false;
  setProgress(100, 'failed');
  ui.progress.classList.add('is-failed');
  ui.scanStage.classList.add('is-failed');
  logLine('Scan failed', message, 'err');
  if (ui.explorerCount) ui.explorerCount.textContent = 'Scan failed';
  ui.scanActions.hidden = false;
  toast(message, true);
}

async function filesFromEntry(entry, parentPath = '', counter = { count: 0 }) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    counter.count += 1;
    if (counter.count > 50_000) throw new Error('This folder has too many files to scan in one go.');
    Object.defineProperty(file, 'webkitRelativePath', {
      value: `${parentPath}/${file.name}`,
      configurable: true,
    });
    return [file];
  }

  if (!entry.isDirectory) return [];
  const directoryPath = `${parentPath}/${entry.name}`;
  const reader = entry.createReader();
  const children = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) break;
    children.push(...batch);
    if (children.length > 50_000) throw new Error('This folder has too many files to scan in one go.');
  }
  const nested = await Promise.all(children.map((child) => filesFromEntry(child, directoryPath, counter)));
  return nested.flat();
}

async function handleDrop(event) {
  event.preventDefault();
  ui.dropzone.classList.remove('is-dragover');
  const entry = [...(event.dataTransfer?.items ?? [])]
    .find((item) => item.kind === 'file')
    ?.webkitGetAsEntry?.();
  if (entry?.isDirectory) {
    try {
      const files = await filesFromEntry(entry);
      startScan(files);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }
  if (entry?.isFile) {
    toast('Drop a project folder, not a single file.', true);
    return;
  }
  toast('This browser cannot read dropped folders. Use “select one folder” instead.', true);
}

/* ------------------------------------------------------------------ */
/* host search (step 4)                                                */
/* ------------------------------------------------------------------ */

function readAnswers() {
  const data = new FormData(ui.quizForm);
  return {
    budget: String(data.get('budget') ?? 'free'),
    region: String(data.get('region') ?? 'global'),
    priority: String(data.get('priority') ?? 'simple'),
  };
}

function setHuntStatus(text) {
  if (ui.huntStatus) ui.huntStatus.textContent = text;
}

function resetHostSearch({ scrollToQuiz = false } = {}) {
  state.searching = false;
  state.searchToken += 1;
  state.lastSearch = null;
  state.selectedHost = null;
  state.deployPrepared = false;

  if (ui.quiz) ui.quiz.hidden = false;
  if (ui.hunt) {
    ui.hunt.hidden = true;
    ui.hunt.classList.remove('is-failed', 'is-done');
  }
  if (ui.hostResult) {
    ui.hostResult.hidden = true;
    clear(ui.hostResult);
  }
  if (ui.launchCta) ui.launchCta.hidden = true;
  if (ui.launchPanel) ui.launchPanel.hidden = true;
  if (ui.advancedDeploy) ui.advancedDeploy.open = false;
  if (ui.searchBtn) ui.searchBtn.disabled = false;
  if (ui.huntRetry) ui.huntRetry.hidden = true;
  if (ui.huntQueries) clear(ui.huntQueries);
  if (ui.huntNote) ui.huntNote.textContent = '';
  setHuntStatus('Reading your project…');

  if (scrollToQuiz && ui.quiz) {
    ui.quiz.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
    setTimeout(() => ui.quiz.querySelector('input:checked')?.focus({ preventScroll: true }), 60);
  }
}

async function runHostSearch(event) {
  event?.preventDefault();
  if (state.searching || !state.result) return;

  const token = ++state.searchToken;
  const startedAt = performance.now();
  const answers = readAnswers();
  state.searching = true;

  ui.quiz.hidden = true;
  ui.hostResult.hidden = true;
  clear(ui.hostResult);
  ui.launchCta.hidden = true;
  ui.hunt.hidden = false;
  ui.hunt.classList.remove('is-failed', 'is-done');
  ui.huntRetry.hidden = true;
  clear(ui.huntQueries);
  ui.huntNote.textContent = '';
  ui.searchBtn.disabled = true;
  setHuntStatus('Reading the project signals…');

  const stages = [
    { delay: 500, text: 'Searching the web for hosts…' },
    { delay: 1300, text: 'Comparing free tiers, regions and runtimes…' },
    { delay: 2200, text: 'Looking past the usual suspects…' },
  ];
  const timers = stages.map((stage) => setTimeout(() => {
    if (token === state.searchToken) setHuntStatus(stage.text);
  }, stage.delay));

  try {
    const safeAnswers = normalizeAnswers(answers);
    const queries = buildQueries(projectContext(state.result), safeAnswers);
    const webResponse = await searchHosts({ queries });
    const payload = {
      ...findHosts({ report: state.result, answers: safeAnswers, web: webResponse.web }),
      queries,
      webSearched: webResponse.webSearched,
      notice: webResponse.notice,
    };
    if (token !== state.searchToken) return;

    state.lastSearch = payload;
    state.selectedHost = payload.recommendation;
    timers.forEach(clearTimeout);

    setHuntStatus(
      payload.webSearched
        ? 'Shortlist ready from the live web.'
        : 'Shortlist ready from the local catalogue.',
    );
    ui.hunt.classList.add('is-done');

    if (Array.isArray(payload.queries) && payload.queries.length > 0) {
      for (const query of payload.queries.slice(0, 2)) {
        ui.huntQueries.append(el('li', {}, el('span', { class: 'query-mark' }, '↗'), el('span', {}, query)));
      }
    }

    const checked = payload.evaluatedCount
      ? `Compared ${payload.evaluatedCount} providers against your answers.`
      : 'Compared the catalogue against your answers.';
    ui.huntNote.textContent = payload.notice ? `${checked}\n${payload.notice}` : checked;

    const hold = Math.max(0, SEARCH_REVEAL_MS - (performance.now() - startedAt));
    await new Promise((resolve) => setTimeout(resolve, reduceMotion() ? 0 : hold));
    if (token !== state.searchToken) return;

    ui.hunt.hidden = true;
    const card = renderRecommendation(ui.hostResult, payload, {
      onRetry: () => resetHostSearch({ scrollToQuiz: true }),
      onSelect: selectRecommendedHost,
    });
    if (!card) throw new Error('The search returned no recommendation.');

    // Host recommendations stay on this page. Launch lives on its own step.
    updateLaunchStage(payload.recommendation);
    ui.launchCta.hidden = false;

    if (!reduceMotion()) {
      setTimeout(() => ui.hostResult.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    }
  } catch (error) {
    timers.forEach(clearTimeout);
    if (token !== state.searchToken) return;
    ui.hunt.classList.add('is-failed');
    setHuntStatus('The search could not finish.');
    ui.huntNote.textContent = error.message;
    ui.huntRetry.hidden = false;
    ui.searchBtn.disabled = false;
    toast(error.message, true);
  } finally {
    if (token === state.searchToken) state.searching = false;
  }
}

/* ------------------------------------------------------------------ */
/* step 05 launch & one-click CLI deploy                               */
/* ------------------------------------------------------------------ */

function setLaunchRunwayState(kind, detail = '') {
  const item = ui.launchRunwayPublish;
  if (!item) return;
  const ready = kind === 'online' || kind === 'live' || kind === 'deploying';
  item.classList.toggle('is-ready', ready);
  item.classList.toggle('is-offline', kind === 'offline' || kind === 'error');
  ui.launchStage?.classList.toggle('is-ready', ready);
  ui.launchRunwayPublishTitle.textContent = {
    checking: 'Companion check',
    online: 'Ready to launch',
    offline: 'Companion needed',
    deploying: 'Deploying',
    paused: 'Paused for billing',
    live: 'Live in production',
    error: 'Needs attention',
  }[kind] ?? 'Companion check';
  ui.launchRunwayPublishNote.textContent = detail || ({
    checking: 'Looking for the local companion…',
    online: 'Connected and ready.',
    offline: 'Start it in your terminal to enable launch.',
    deploying: 'Uploading and building on the provider…',
    paused: 'Add billing on the provider, then resume below.',
    live: 'Your project is published.',
    error: 'Read the message below and try again.',
  }[kind] ?? '');
}

function updateLaunchStage(recommendation = state.selectedHost ?? state.lastSearch?.recommendation) {
  if (!recommendation) return;
  const name = recommendation.name ?? 'your host';
  const score = Number.isFinite(Number(recommendation.score)) ? `${recommendation.score}%` : 'a strong';
  if (ui.launchStageHost) ui.launchStageHost.textContent = name;
  if (ui.launchRunwayHost) ui.launchRunwayHost.textContent = `${name} · ${score} match`;
  if (ui.launchStageNote) {
    ui.launchStageNote.textContent = `${name} is your top match. Connect the local companion, sign in and launch when you are ready.`;
  }
  if (ui.launchCtaTitle) ui.launchCtaTitle.textContent = `Launch with ${name}`;
  if (ui.launchCtaNote) {
    ui.launchCtaNote.textContent = `Your top match scored ${score}. Continue to the separate launch page when you are ready.`;
  }
}

async function enterLaunchStep() {
  const recommendation = state.selectedHost ?? state.lastSearch?.recommendation;
  if (!recommendation) {
    toast('Choose a host first.', true);
    return;
  }
  updateLaunchStage(recommendation);
  setLaunchRunwayState('checking');
  if (ui.deploySummary) {
    ui.deploySummary.textContent = `${recommendation.name} is ready. Connect the local companion and launch with one click below.`;
  }
  if (ui.advancedDeploy) ui.advancedDeploy.open = false;
  setStep(5);
  $('.view[data-view="5"]')?.scrollIntoView({
    behavior: reduceMotion() ? 'auto' : 'smooth',
    block: 'start',
  });
  await initStep4LaunchPanel(recommendation);
}

const LAUNCH_PROVIDER_LABELS = {
  cloudflare: 'Cloudflare Pages',
  'cloudflare-pages': 'Cloudflare Pages',
  vercel: 'Vercel',
  netlify: 'Netlify',
  railway: 'Railway',
  render: 'Render',
  fly: 'Fly.io',
  firebase: 'Firebase Hosting',
  'firebase-hosting': 'Firebase Hosting',
  'github-pages': 'GitHub Pages',
};

function launchProviderLabel(provider) {
  const canonical = normalizeProviderKey(provider) ?? provider;
  return getProviderMetadata(canonical)?.label ?? LAUNCH_PROVIDER_LABELS[canonical] ?? LAUNCH_PROVIDER_LABELS[provider] ?? String(provider ?? 'Host');
}

function populateLaunchProviderSelect(providers, selected = state.launch.provider) {
  if (!ui.launchProviderSelect) return;
  const list = Array.isArray(providers) && providers.length > 0
    ? providers
    : listProviderMetadata();
  const previous = normalizeProviderKey(selected) ?? ui.launchProviderSelect.value;
  const seen = new Set();
  clear(ui.launchProviderSelect);
  for (const provider of list) {
    if (!provider || provider.deployable === false) continue;
    const id = normalizeProviderKey(provider.id) ?? provider.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = provider.label ?? launchProviderLabel(id);
    ui.launchProviderSelect.append(el('option', { value: id }, label));
  }
  if (previous && seen.has(previous)) {
    ui.launchProviderSelect.value = previous;
  } else if (state.launch.provider && seen.has(state.launch.provider)) {
    ui.launchProviderSelect.value = state.launch.provider;
  }
  ui.launchProviderSelect.disabled = state.launch.busy;
}

function mapHostToCliProvider(recommendation) {
  const id = String(recommendation?.id ?? recommendation?.hostId ?? '').trim().toLowerCase();
  const name = String(recommendation?.name ?? '').trim().toLowerCase();
  const mapped = getProviderForHostId(id) ?? getProviderMetadata(id);
  if (mapped?.deployable) return mapped.id;
  if (name.includes('cloudflare')) return 'cloudflare';
  if (name.includes('vercel')) return 'vercel';
  if (name.includes('netlify')) return 'netlify';
  if (name.includes('railway')) return 'railway';
  if (name.includes('render')) return 'render';
  if (name.includes('fly.io') || /\bfly\b/.test(name)) return 'fly';
  if (name.includes('firebase')) return 'firebase';
  if (name.includes('github') && name.includes('pages')) return 'github-pages';
  return null;
}

function selectRecommendedHost(host) {
  if (!mapHostToCliProvider(host)) {
    toast(`${host?.name ?? 'This host'} does not have a supported launch flow yet. Use its Open button to visit the provider.`, true);
    return;
  }
  state.selectedHost = host;
  updateLaunchStage(host);
  enterLaunchStep().catch((error) => toast(error.message, true));
}

function deriveProjectBlueprint(report) {
  const manifests = Array.isArray(report?.manifests) ? report.manifests : [];
  const names = new Set(manifests.map((m) => String(m.filename ?? '').toLowerCase()));
  const projectName = String(basename(report?.rootPath) || 'lazydeploy-app')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52) || 'lazydeploy-app';

  const nonNodeBackend = [
    ['requirements.txt', 'python'],
    ['pyproject.toml', 'python'],
    ['pipfile', 'python'],
    ['go.mod', 'go'],
    ['dockerfile', 'docker'],
    ['cargo.toml', 'rust'],
    ['gemfile', 'ruby'],
  ].find(([file]) => names.has(file));

  if (nonNodeBackend) {
    return {
      projectName,
      projectType: 'backend',
      framework: nonNodeBackend[1],
      installCommand: null,
      buildCommand: null,
      outputDirectory: '.',
      startCommand: null,
    };
  }

  const pkgManifest = manifests.find((m) => m.filename === 'package.json');
  if (!pkgManifest) {
    return {
      projectName,
      projectType: 'static',
      framework: 'static',
      installCommand: null,
      buildCommand: null,
      outputDirectory: '.',
      startCommand: null,
    };
  }

  let pkg = {};
  try {
    pkg = JSON.parse(pkgManifest.content);
  } catch {
    pkg = {};
  }

  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const pm = report?.localRuntimes?.packageManager && report.localRuntimes.packageManager !== 'unknown'
    ? report.localRuntimes.packageManager
    : 'npm';
  const hasBuild = Boolean(pkg.scripts && typeof pkg.scripts.build === 'string' && pkg.scripts.build.trim());
  const startCommand = pkg.scripts && typeof pkg.scripts.start === 'string' ? pkg.scripts.start.trim() : null;

  let framework = 'node';
  if (deps.next) framework = 'nextjs';
  else if (deps.nuxt) framework = 'nuxt';
  else if (deps['@sveltejs/kit']) framework = 'sveltekit';
  else if (deps.astro) framework = 'astro';
  else if (deps.vite) framework = 'vite';
  else if (deps['react-scripts']) framework = 'create-react-app';
  else if (deps.express || deps.fastify || deps.koa || deps.hono) framework = 'node-api';

  const isBackendOnly = !hasBuild && (framework === 'node-api' || Boolean(startCommand));
  if (isBackendOnly) {
    return {
      projectName,
      projectType: 'backend',
      framework,
      installCommand: null,
      buildCommand: null,
      outputDirectory: '.',
      startCommand: startCommand || 'node index.js',
    };
  }

  let outputDirectory = '.';
  if (hasBuild) {
    if (deps['react-scripts']) outputDirectory = 'build';
    else if (deps.next) outputDirectory = '.next';
    else outputDirectory = 'dist';
  }

  return {
    projectName,
    projectType: deps.next || deps.nuxt || deps['@sveltejs/kit'] ? 'fullstack' : 'frontend',
    framework,
    installCommand: hasBuild ? `${pm} install` : null,
    buildCommand: hasBuild ? `${pm} run build` : null,
    outputDirectory,
    startCommand,
  };
}

function appendLaunchTerminalLine(line) {
  if (!ui.launchTerminal || !line) return;
  const existing = ui.launchTerminal.textContent ? ui.launchTerminal.textContent.split('\n') : [];
  const next = [...existing, String(line)].slice(-500);
  ui.launchTerminal.textContent = next.join('\n');
  ui.launchTerminal.scrollTop = ui.launchTerminal.scrollHeight;
}

function renderLaunchBlueprintPills(blueprint) {
  if (!ui.launchBlueprintRow || !blueprint) return;
  clear(ui.launchBlueprintRow);
  ui.launchBlueprintRow.append(
    el('span', { class: 'badge badge-soft' }, `Framework: ${blueprint.framework}`),
    el('span', { class: 'badge badge-soft' }, `Type: ${blueprint.projectType}`),
    el('span', { class: 'badge badge-soft' }, blueprint.buildCommand ? `Build: ${blueprint.buildCommand}` : 'No local build'),
    el('span', { class: 'badge badge-soft' }, `Output: ${blueprint.outputDirectory}`),
  );
}

function renderLaunchEnvFields() {
  if (!ui.launchEnvDetails || !ui.launchEnvFields) return;
  clear(ui.launchEnvFields);
  const names = state.result?.detectedEnvVars ?? [];
  if (names.length === 0) {
    ui.launchEnvDetails.hidden = true;
    return;
  }
  ui.launchEnvDetails.hidden = false;
  for (const name of names) {
    const publicValue = /^(?:VITE_|NEXT_PUBLIC_|REACT_APP_)/i.test(name);
    const input = el('input', {
      type: publicValue ? 'text' : 'password',
      autocomplete: 'off',
      dataset: { launchEnv: name },
      placeholder: publicValue ? 'Public build value' : 'Optional secret value',
    });
    ui.launchEnvFields.append(
      el('label', { class: 'deploy-env-field' }, el('span', { class: 'field-label' }, name), input),
    );
  }
}

function readLaunchEnvVars() {
  const vars = {};
  ui.launchEnvFields?.querySelectorAll('[data-launch-env]').forEach((input) => {
    if (input.value) vars[input.dataset.launchEnv] = input.value;
  });
  return vars;
}

function hideLaunchAuthPrompt({ clearInput = true } = {}) {
  if (ui.launchPromptCard) ui.launchPromptCard.hidden = true;
  if (ui.launchAuthUrl) ui.launchAuthUrl.hidden = true;
  if (ui.launchAuthCodeWrap) ui.launchAuthCodeWrap.hidden = true;
  if (ui.launchAuthCodeForm) ui.launchAuthCodeForm.hidden = true;
  if (ui.launchAuthCodeInput) ui.launchAuthCodeInput.disabled = false;
  if (ui.launchAuthCodeSubmit) ui.launchAuthCodeSubmit.disabled = false;
  if (clearInput && ui.launchAuthCodeInput) ui.launchAuthCodeInput.value = '';
}

function syncLaunchAuthUI() {
  const provider = normalizeProviderKey(state.launch.provider) ?? state.launch.provider;
  const label = launchProviderLabel(provider);
  const hasPendingAuth = Boolean(state.launch.pendingAuth);
  state.launch.providerLabel = label;
  if (ui.launchProviderSelect && provider) {
    if ([...ui.launchProviderSelect.options].some((option) => option.value === provider)) {
      ui.launchProviderSelect.value = provider;
    }
    ui.launchProviderSelect.disabled = state.launch.busy;
  }
  ui.launchHostTitle.textContent = `Deploy to ${label}`;
  ui.launchConnectBtn.textContent = hasPendingAuth
    ? `Restart ${label} sign-in ↻`
    : `Connect ${label} Account →`;
  ui.launchDeployBtn.textContent = `⚡ DEPLOY TO ${label.toUpperCase()}`;

  if (!state.launch.online) {
    ui.launchAuthBadge.hidden = true;
    ui.launchConnectRow.hidden = true;
    ui.launchDeployRow.hidden = true;
    return;
  }

  ui.launchAuthBadge.hidden = false;
  if (state.launch.loggedIn) {
    ui.launchAuthBadge.textContent = `✓ Connected as ${state.launch.account || label}`;
    ui.launchAuthBadge.classList.add('is-connected');
    ui.launchConnectRow.hidden = true;
    ui.launchPromptCard.hidden = true;
    ui.launchDeployRow.hidden = false;
    ui.launchDeployBtn.disabled = state.launch.busy;
  } else {
    ui.launchAuthBadge.textContent = hasPendingAuth ? 'Finish signing in' : 'Not signed in';
    ui.launchAuthBadge.classList.remove('is-connected');
    ui.launchConnectRow.hidden = false;
    ui.launchConnectBtn.disabled = state.launch.busy;
    ui.launchDeployRow.hidden = true;
  }
}

async function resolveLaunchFolder(base) {
  const known = String(state.folderPath || state.result?.rootPath || '').trim();
  if (known.startsWith('/') || /^[A-Za-z]:[\\/]/.test(known)) {
    state.folderPath = known;
    state.launch.folderPath = known;
    ui.launchFolderSelectWrap.hidden = true;
    ui.launchFolderInputWrap.hidden = false;
    ui.launchFolderInput.value = known;
    return;
  }

  const folderName = basename(known);
  try {
    const resolved = await resolveLocalFolder(base, folderName);
    const candidates = resolved?.candidates ?? [];
    if (candidates.length === 1) {
      state.folderPath = candidates[0].path;
      state.launch.folderPath = candidates[0].path;
      ui.launchFolderSelectWrap.hidden = true;
      ui.launchFolderInputWrap.hidden = false;
      ui.launchFolderInput.value = candidates[0].path;
      return;
    }
    if (candidates.length > 1) {
      clear(ui.launchFolderSelect);
      for (const item of candidates) {
        ui.launchFolderSelect.append(el('option', { value: item.path }, item.path));
      }
      state.folderPath = candidates[0].path;
      state.launch.folderPath = candidates[0].path;
      ui.launchFolderSelect.value = candidates[0].path;
      ui.launchFolderSelectWrap.hidden = false;
      ui.launchFolderInputWrap.hidden = true;
      return;
    }
  } catch {
    // Fall through to staging or manual path input.
  }

  if (Array.isArray(state.selectedFiles) && state.selectedFiles.length > 0) {
    try {
      const staged = await stageBrowserFiles(base, folderName, state.selectedFiles);
      if (staged?.folderPath) {
        state.folderPath = staged.folderPath;
        state.launch.folderPath = staged.folderPath;
        ui.launchFolderSelectWrap.hidden = true;
        ui.launchFolderInputWrap.hidden = false;
        ui.launchFolderInput.value = staged.folderPath;
        return;
      }
    } catch {
      // Fall back to manual input.
    }
  }

  state.launch.folderPath = known;
  ui.launchFolderSelectWrap.hidden = true;
  ui.launchFolderInputWrap.hidden = false;
  ui.launchFolderInput.value = known;
}

async function refreshLaunchAuthStatus() {
  if (!state.launch.online || !state.launch.provider) {
    syncLaunchAuthUI();
    return;
  }
  ui.launchAuthBadge.hidden = false;
  ui.launchAuthBadge.classList.remove('is-connected');
  ui.launchAuthBadge.textContent = 'Checking account…';
  try {
    const status = await fetchAuthStatus(state.launch.base, state.launch.provider);
    state.launch.loggedIn = Boolean(status.loggedIn);
    state.launch.account = status.account ?? null;
    if (state.launch.loggedIn) {
      state.launch.pendingAuth = null;
      hideLaunchAuthPrompt();
    }
    setDeployMessage(ui.launchStatusMsg, '');
  } catch (error) {
    state.launch.loggedIn = false;
    state.launch.account = null;
    setDeployMessage(ui.launchStatusMsg, error.message, true);
  }
  syncLaunchAuthUI();
}

function companionPort() {
  try {
    const raw = new URLSearchParams(window.location.search).get('companion');
    const port = Number(raw);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 4322;
  } catch {
    return 4322;
  }
}

function companionCommand() {
  const port = companionPort();
  return `npx lazydeploy-ai${port === 4322 ? '' : ` --port ${port}`}`;
}

async function refreshLaunchCompanionAndAuth() {
  ui.launchCompanionPill.classList.remove('is-online', 'is-offline');
  ui.launchCompanionText.textContent = 'Checking local companion…';
  ui.launchCompanionOffline.hidden = true;
  if (ui.launchCompanionCmd) ui.launchCompanionCmd.textContent = companionCommand();
  setLaunchRunwayState('checking');

  const detected = await detectCompanionBase();
  state.launch.online = detected.online;
  state.launch.base = detected.base;
  if (detected.online) {
    state.deploy.base = detected.base;
  }

  if (!detected.online) {
    ui.launchCompanionPill.classList.add('is-offline');
    ui.launchCompanionText.textContent = 'Companion Offline';
    ui.launchCompanionSub.textContent = `Start the local companion on port ${companionPort()} to enable 1-click CLI login & deploy:`;
    ui.launchCompanionOffline.hidden = false;
    setLaunchRunwayState('offline');
    state.launch.loggedIn = false;
    state.launch.account = null;
    syncLaunchAuthUI();
    return;
  }

  ui.launchCompanionPill.classList.add('is-online');
  ui.launchCompanionText.textContent = 'Companion Connected';
  ui.launchCompanionSub.textContent = `Connected to ${detected.base} (${detected.health?.node ?? 'local-companion'}).`;
  ui.launchCompanionOffline.hidden = true;
  setLaunchRunwayState('online', `Connected on ${detected.base.replace(/^http:\/\//, '')}`);

  await resolveLaunchFolder(detected.base);
  await refreshLaunchAuthStatus();
}

async function initStep4LaunchPanel(recommendation) {
  if (!ui.launchPanel) return;
  const mapped = mapHostToCliProvider(recommendation);
  const blueprint = deriveProjectBlueprint(state.result);
  const defaultProvider = mapped ?? (blueprint.projectType === 'backend' ? 'railway' : 'cloudflare');

  state.deployPrepared = false;
  if (ui.advancedDeploy) ui.advancedDeploy.open = false;
  state.launch = {
    ...state.launch,
    provider: defaultProvider,
    providerLabel: launchProviderLabel(defaultProvider),
    loggedIn: false,
    account: null,
    blueprint,
    pausedDeployId: null,
    pendingAuth: null,
    busy: false,
  };
  populateLaunchProviderSelect(listProviderMetadata(), defaultProvider);

  ui.launchPanel.hidden = false;
  hideLaunchAuthPrompt();
  ui.launchPaywallCard.hidden = true;
  ui.launchTerminalCard.hidden = true;
  ui.launchSuccessCard.hidden = true;
  ui.launchTerminal.textContent = '';
  setDeployMessage(ui.launchStatusMsg, '');

  if (!mapped) {
    setDeployMessage(
      ui.launchStatusMsg,
      `${recommendation?.name ?? 'This host'} does not have a local CLI deployer here. Using ${launchProviderLabel(defaultProvider)} CLI.`,
    );
  }

  renderLaunchBlueprintPills(blueprint);
  renderLaunchEnvFields();
  syncLaunchAuthUI();
  await refreshLaunchCompanionAndAuth();
  if (state.launch.online) {
    try {
      const providers = await fetchProviders(state.launch.base, null);
      if (providers) {
        populateLaunchProviderSelect(providers, state.launch.provider);
        populateStaticProviderSelect(providers);
      }
    } catch {
      // Ignore provider fetch failures; the unified registry stays available as a fallback.
    }
  }
}

function applyLaunchLoginPrompt(data) {
  const previous = state.launch.pendingAuth;
  const url = typeof data.url === 'string' && /^https:\/\//i.test(data.url) ? data.url : null;
  const needsCode = Boolean(data.needsCode);
  const sessionId = needsCode && typeof data.sessionId === 'string' ? data.sessionId : '';
  const code = needsCode ? null : (typeof data.code === 'string' ? data.code : null);
  state.launch.pendingAuth = { url, sessionId, needsCode };

  ui.launchPromptCard.hidden = false;
  ui.launchPromptLabel.textContent = needsCode
    ? `Open the ${state.launch.providerLabel} sign-in page, then paste the authorization code it shows you:`
    : `Complete ${state.launch.providerLabel} login in your browser:`;

  if (url) {
    ui.launchAuthUrl.href = url;
    ui.launchAuthUrl.textContent = `Open ${state.launch.providerLabel} Auth Page ↗`;
    ui.launchAuthUrl.hidden = false;
  } else {
    ui.launchAuthUrl.hidden = true;
  }

  const pillCode = needsCode ? sessionId : code;
  if (pillCode) {
    ui.launchAuthCodeTitle.textContent = needsCode ? 'Session ID' : 'Device code';
    ui.launchAuthCode.textContent = pillCode;
    ui.launchAuthCodeWrap.hidden = false;
  } else {
    ui.launchAuthCodeWrap.hidden = true;
  }

  if (needsCode) {
    ui.launchAuthCodeForm.hidden = false;
    ui.launchAuthCodeInputLabel.textContent = `Paste the authorization code shown after you approve ${state.launch.providerLabel}`;
    if (previous?.url !== url) ui.launchAuthCodeInput.value = '';
    ui.launchAuthCodeInput.disabled = false;
    ui.launchAuthCodeSubmit.disabled = false;
  } else {
    ui.launchAuthCodeForm.hidden = true;
  }
}

async function runLaunchAuth({ code = '' } = {}) {
  const loginCode = typeof code === 'string' ? code.trim() : '';
  if (!state.launch.online || !state.launch.provider || state.launch.busy) return;
  if (loginCode && !state.launch.pendingAuth?.needsCode) {
    setDeployMessage(ui.launchStatusMsg, `Start ${state.launch.providerLabel} sign-in first, then paste the code it gives you.`, true);
    return;
  }

  const completing = Boolean(loginCode);
  state.launch.busy = true;
  ui.launchTerminalCard.hidden = false;
  ui.launchTerminalTitle.textContent = completing
    ? `${state.launch.providerLabel} sign-in`
    : `${state.launch.providerLabel} sign-in`;
  ui.launchTerminalStatus.textContent = completing ? 'Completing sign-in…' : 'Signing in…';
  ui.launchTerminal.textContent = '';
  setDeployMessage(ui.launchStatusMsg, '');

  if (completing) {
    ui.launchPromptLabel.textContent = `Completing ${state.launch.providerLabel} sign-in…`;
    if (ui.launchAuthCodeInput) ui.launchAuthCodeInput.disabled = true;
    if (ui.launchAuthCodeSubmit) ui.launchAuthCodeSubmit.disabled = true;
  } else {
    state.launch.pendingAuth = null;
    hideLaunchAuthPrompt();
  }
  syncLaunchAuthUI();

  try {
    const result = await streamAuthLogin(
      state.launch.base,
      state.launch.provider,
      (type, data) => {
        if (type === 'log' && data.message) {
          appendLaunchTerminalLine(data.message);
        } else if (type === 'login_prompt') {
          if (!completing) applyLaunchLoginPrompt(data);
        } else if (type === 'authenticated') {
          state.launch.loggedIn = true;
          state.launch.account = data.account ?? state.launch.providerLabel;
          state.launch.pendingAuth = null;
          hideLaunchAuthPrompt();
          ui.launchTerminalStatus.textContent = 'Connected';
          appendLaunchTerminalLine(`> ✓ Connected as ${state.launch.account}`);
        } else if (type === 'error') {
          ui.launchTerminalStatus.textContent = 'Failed';
          state.launch.pendingAuth = null;
          hideLaunchAuthPrompt({ clearInput: true });
          setDeployMessage(ui.launchStatusMsg, data.message || 'Authentication failed.', true);
        }
      },
      completing ? { code: loginCode } : undefined,
    );
    if (result?.authenticated && !state.launch.loggedIn) {
      state.launch.loggedIn = true;
      state.launch.pendingAuth = null;
      hideLaunchAuthPrompt();
      ui.launchTerminalStatus.textContent = 'Connected';
    } else if (result?.needsCode) {
      ui.launchTerminalStatus.textContent = 'Waiting for code';
    }
  } catch (error) {
    ui.launchTerminalStatus.textContent = 'Failed';
    state.launch.pendingAuth = null;
    hideLaunchAuthPrompt({ clearInput: true });
    setDeployMessage(ui.launchStatusMsg, error.message || 'Authentication failed.', true);
    appendLaunchTerminalLine(`> Error: ${error.message || 'Authentication failed.'}`);
  } finally {
    state.launch.busy = false;
    if (state.launch.pendingAuth?.needsCode && !state.launch.loggedIn) {
      ui.launchPromptLabel.textContent = `Open the ${state.launch.providerLabel} sign-in page, then paste the authorization code it shows you:`;
      if (ui.launchAuthCodeInput) {
        ui.launchAuthCodeInput.disabled = false;
        ui.launchAuthCodeInput.focus();
      }
      if (ui.launchAuthCodeSubmit) ui.launchAuthCodeSubmit.disabled = false;
    }
    syncLaunchAuthUI();
  }
}

async function runLaunchDeploy({ resume = false } = {}) {
  if (!state.launch.online || !state.launch.provider || state.launch.busy) return;
  const folderPath = ui.launchFolderSelectWrap.hidden
    ? ui.launchFolderInput.value.trim()
    : ui.launchFolderSelect.value;
  if (!folderPath) {
    setDeployMessage(ui.launchStatusMsg, 'Choose or enter the local project folder path first.', true);
    return;
  }

  state.launch.folderPath = folderPath;
  state.launch.busy = true;
  syncLaunchAuthUI();
  ui.launchPaywallCard.hidden = true;
  ui.launchSuccessCard.hidden = true;
  ui.launchTerminalCard.hidden = false;
  ui.launchTerminalTitle.textContent = `Deploying to ${state.launch.providerLabel}`;
  ui.launchTerminalStatus.textContent = resume ? 'Resuming…' : 'Deploying…';
  setLaunchRunwayState('deploying', resume ? 'Resuming the paused deployment…' : 'Uploading and building on the provider…');
  if (!resume) ui.launchTerminal.textContent = '';
  setDeployMessage(ui.launchStatusMsg, '');

  const endpoint = resume ? '/api/deploy/resume' : '/api/deploy';
  const payload = resume
    ? {
        deployId: state.launch.pausedDeployId,
        folderPath,
        provider: state.launch.provider,
        blueprint: state.launch.blueprint,
        envVars: readLaunchEnvVars(),
        billingConfirmed: true,
      }
    : {
        folderPath,
        provider: state.launch.provider,
        blueprint: state.launch.blueprint,
        envVars: readLaunchEnvVars(),
      };

  try {
    await streamDeploy(state.launch.base, endpoint, payload, (type, data) => {
      const kind = data?.type ?? type;
      if (kind === 'log' && data.message) {
        appendLaunchTerminalLine(data.message);
      } else if (kind === 'paywall') {
        state.launch.pausedDeployId = data.deployId ?? null;
        ui.launchTerminalStatus.textContent = 'Paused (billing)';
        ui.launchPaywallCard.hidden = false;
        ui.launchPaywallMsg.textContent = data.message || 'Add a billing method on the provider, then resume deployment.';
        setLaunchRunwayState('paused', 'Add billing on the provider, then resume below.');
        const safeBilling = safeProviderBillingUrl(
          data.billingUrl,
          state.launch.provider === 'cloudflare' ? 'cloudflare-pages' : state.launch.provider,
        );
        if (safeBilling) {
          ui.launchPaywallBilling.href = safeBilling;
          ui.launchPaywallBilling.hidden = false;
        } else {
          ui.launchPaywallBilling.hidden = true;
        }
      } else if (kind === 'success') {
        state.launch.pausedDeployId = null;
        ui.launchTerminalStatus.textContent = 'Live';
        ui.launchPaywallCard.hidden = true;
        ui.launchSuccessCard.hidden = false;
        ui.launchLiveUrl.href = data.liveUrl;
        ui.launchLiveUrl.textContent = data.liveUrl;
        ui.launchVisitUrl.href = data.liveUrl;
        ui.launchHealthMsg.textContent = data.health?.message ?? (data.verified ? 'Site is live and verified.' : 'Deployment finished.');
        setLaunchRunwayState('live', data.liveUrl);
      } else if (kind === 'error') {
        ui.launchTerminalStatus.textContent = 'Failed';
        if (data.message) appendLaunchTerminalLine(data.message);
        setDeployMessage(ui.launchStatusMsg, data.message || 'Deployment failed.', true);
        setLaunchRunwayState('error');
      }
    });
  } catch (error) {
    ui.launchTerminalStatus.textContent = 'Failed';
    appendLaunchTerminalLine(error.message);
    setDeployMessage(ui.launchStatusMsg, error.message, true);
    setLaunchRunwayState('error');
  } finally {
    state.launch.busy = false;
    syncLaunchAuthUI();
  }
}

/* ------------------------------------------------------------------ */
/* local deployment companion (step 5)                                 */
/* ------------------------------------------------------------------ */

const DEPLOY_PROVIDER_IDS = new Set([
  'cloudflare-pages',
  'netlify',
  'vercel',
  'railway',
  'render',
  'fly',
  'firebase-hosting',
  'github-pages',
]);

function selectedProvider() {
  const recommendation = state.selectedHost ?? state.lastSearch?.recommendation;
  const id = String(recommendation?.id ?? recommendation?.hostId ?? '').toLowerCase();
  if (DEPLOY_PROVIDER_IDS.has(id)) return { id, name: recommendation.name };

  const name = String(recommendation?.name ?? '').toLowerCase();
  const match = [
    ['cloudflare-pages', 'cloudflare'],
    ['netlify', 'netlify'],
    ['vercel', 'vercel'],
    ['railway', 'railway'],
    ['render', 'render'],
    ['fly', 'fly'],
    ['firebase-hosting', 'firebase'],
    ['github-pages', 'github'],
  ].find(([, needle]) => name.includes(needle));
  return match ? { id: match[0], name: recommendation.name } : null;
}

function setDeployMessage(node, message, isError = false) {
  node.textContent = message;
  node.classList.toggle('is-error', isError);
}

function resetDeployView() {
  state.deploy = {
    ...state.deploy,
    token: null,
    projectChoices: [],
    projectId: null,
    providerStatus: null,
    providerMetadata: null,
    providers: [],
    buildPlan: null,
    jobId: null,
    paidConfirmRequired: false,
    directStatic: false,
    staticFiles: [],
    staticTotalBytes: 0,
  };
  ui.companionCard.hidden = false;
  ui.deployProviderConnect.hidden = false;
  ui.companionStatus.textContent = 'Not connected';
  ui.companionMessage.textContent = '';
  ui.deployProjectCard.hidden = true;
  ui.deployProviderCard.hidden = true;
  ui.deployBuildCard.hidden = true;
  ui.deployConfirmCard.hidden = true;
  ui.deployLogCard.hidden = true;
  ui.deploySuccessCard.hidden = true;
  ui.deployBillingLink.hidden = true;
  ui.deployProviderMessage.textContent = '';
  ui.deployProviderMessage.classList.remove('is-error');
  ui.deployMessage.textContent = '';
  ui.deployMessage.classList.remove('is-error');
  ui.deployHealthMessage.textContent = '';
  ui.deployLog.textContent = '';
  ui.deployTrustProject.checked = false;
  ui.deployPaidConfirm.checked = false;
  ui.deployPaidRow.hidden = true;
  ui.deployStart.disabled = true;
  ui.deployStart.textContent = 'Build and deploy';
  ui.deployBuildPlan.textContent = '';
  ui.deployTrustText.textContent = 'I trust this project and approve starting this deployment. If a local build runs, I approve its install and build scripts.';
  ui.deployProviderStep.textContent = 'Step 3';
  ui.deployConfirmStep.textContent = 'Step 5';
  ui.deployStaticProviderChoice.hidden = true;
  ui.deployStaticProvider.value = 'cloudflare-pages';
  ui.deployStaticProvider.disabled = false;
}

async function fetchProviders(base, token) {
  try {
    const response = await fetch(`${base}/api/providers`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return Array.isArray(payload.providers) ? payload.providers : null;
  } catch {
    return null;
  }
}

function populateStaticProviderSelect(providers) {
  if (!ui.deployStaticProvider || !providers) return;
  const current = ui.deployStaticProvider.value;
  ui.deployStaticProvider.innerHTML = '';
  const staticIds = new Set(['cloudflare-pages', 'netlify', 'vercel', 'github-pages', 'firebase-hosting']);
  const populated = new Set();
  for (const provider of providers) {
    const hostIds = [provider?.hostId, ...(provider?.hostIds ?? [])].filter(Boolean);
    const legacyId = [provider?.id, ...hostIds].find((id) => staticIds.has(id));
    if (!legacyId || populated.has(legacyId)) continue;
    populated.add(legacyId);
    ui.deployStaticProvider.append(
      el('option', { value: legacyId }, provider.label ?? launchProviderLabel(legacyId)),
    );
  }
  if (populated.has(current)) ui.deployStaticProvider.value = current;
}

async function refreshProviderDropdowns() {
  if (!state.deploy.token || !state.deploy.base) return;
  const providers = await fetchProviders(state.deploy.base, state.deploy.token);
  if (providers) {
    state.deploy.providers = providers;
    populateStaticProviderSelect(providers);
    const canonical = normalizeProviderKey(state.deploy.providerId);
    const meta = providers.find((p) => normalizeProviderKey(p.id) === canonical) ?? null;
    state.deploy.providerMetadata = meta;
    const billingUrl = safeProviderBillingUrl(meta?.billingUrl, state.deploy.providerId);
    if (billingUrl) {
      ui.deployBillingLink.href = billingUrl;
      ui.deployBillingLink.hidden = false;
    }
  }
}

function addDeployField(container, { name, label, type = 'text', value = '', required = false, hint = '' }) {
  const input = el('input', {
    type,
    value,
    required,
    autocomplete: type === 'password' ? 'new-password' : 'off',
    dataset: { providerField: name },
  });
  const field = el(
    'label',
    { class: 'field' },
    el('span', { class: 'field-label' }, label),
    input,
  );
  if (hint) field.append(el('small', { class: 'field-help' }, hint));
  container.append(field);
  return input;
}

function renderProviderFields(providerId, directStatic = false) {
  clear(ui.deployProviderFields);
  if (directStatic) {
    addDeployField(ui.deployProviderFields, {
      name: 'apiToken',
      label: `${providerId === 'cloudflare-pages' ? 'Cloudflare' : providerId === 'netlify' ? 'Netlify' : 'Vercel'} API token`,
      type: 'password',
      required: true,
      hint: 'Used only for this upload and cleared when it finishes. It is not saved by LazyDeploy.',
    });
    if (providerId === 'cloudflare-pages') {
      addDeployField(ui.deployProviderFields, {
        name: 'accountId',
        label: 'Cloudflare account ID',
        required: true,
        hint: 'The 32-character ID shown in your Cloudflare account overview.',
      });
      addDeployField(ui.deployProviderFields, {
        name: 'projectName',
        label: 'Pages project name',
        value: String(state.result?.rootPath ?? 'my-static-site').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63),
      });
    } else if (providerId === 'netlify') {
      addDeployField(ui.deployProviderFields, {
        name: 'siteId',
        label: 'Existing Netlify site ID (optional)',
        hint: 'Leave blank to create a site using the site name below.',
      });
      addDeployField(ui.deployProviderFields, {
        name: 'siteName',
        label: 'New Netlify site name',
        value: String(state.result?.rootPath ?? 'my-static-site').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60),
      });
    } else {
      addDeployField(ui.deployProviderFields, {
        name: 'projectName',
        label: 'Vercel project name',
        value: String(state.result?.rootPath ?? 'my-static-site').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 52),
      });
      addDeployField(ui.deployProviderFields, {
        name: 'teamId',
        label: 'Vercel team ID (optional)',
        hint: 'Leave blank for a personal account.',
      });
    }
    return;
  }
  if (providerId === 'cloudflare-pages') {
    addDeployField(ui.deployProviderFields, {
      name: 'projectName',
      label: 'Cloudflare Pages project name',
      value: String(state.result?.rootPath ?? 'my-project')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60),
    });
  } else if (providerId === 'render') {
    addDeployField(ui.deployProviderFields, {
      name: 'serviceId',
      label: 'Existing Render service ID',
      required: true,
      hint: 'The service must already be connected to your Git repository.',
    });
    addDeployField(ui.deployProviderFields, {
      name: 'apiToken',
      label: 'Render API key',
      type: 'password',
      required: true,
      hint: 'Used only by the local companion and never saved.',
    });
  } else if (providerId === 'fly') {
    addDeployField(ui.deployProviderFields, {
      name: 'appName',
      label: 'Fly.io app name',
      value: String(state.result?.rootPath ?? 'my-app')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'my-app',
      hint: 'Fly.io will create this app when it deploys your folder.',
    });
  } else if (providerId === 'firebase-hosting') {
    addDeployField(ui.deployProviderFields, {
      name: 'projectId',
      label: 'Firebase project ID',
      value: String(state.result?.rootPath ?? 'my-project')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 30) || 'my-project',
      hint: 'Leave blank to use the folder name as the project ID.',
    });
  } else if (providerId === 'netlify') {
    addDeployField(ui.deployProviderFields, {
      name: 'siteId',
      label: 'Netlify site ID',
      required: true,
      hint: 'Find this in your site settings. LazyDeploy uses it to deploy without extra prompts.',
    });
  }
}

function renderEnvironmentFields() {
  clear(ui.deployEnvFields);
  const names = state.result?.detectedEnvVars ?? [];
  if (names.length === 0) {
    ui.deployEnvFields.append(el('p', { class: 'deploy-note' }, 'No environment variable names were found in the scan.'));
    return;
  }

  ui.deployEnvFields.append(
    el(
      'p',
      { class: 'deploy-env-warning' },
      'The scan found these variable names. If your app depends on one, leaving it blank may stop that feature from working. Values here are used for the local build only; private server values must be added in your hosting provider’s settings.',
    ),
  );

  for (const name of names) {
    const publicValue = /^(?:VITE_|NEXT_PUBLIC_|REACT_APP_)/i.test(name);
    const input = el('input', {
      type: publicValue ? 'text' : 'password',
      autocomplete: 'off',
      dataset: { deployEnv: name },
      placeholder: publicValue ? 'Public build value (not a secret)' : 'Leave empty if not needed',
    });
    const row = el(
      'label',
      { class: 'deploy-env-field' },
      el('span', { class: 'field-label' }, name),
      input,
    );
    if (publicValue) {
      row.append(
        el(
          'p',
          { class: 'deploy-env-warning' },
          'This value is included in the public website after building. Never enter a private key or password here.',
        ),
      );
    }
    ui.deployEnvFields.append(row);
  }
}

function suggestedStaticOutputDir() {
  const packageManifest = state.result?.manifests?.find((manifest) => manifest.filename === 'package.json');
  if (!packageManifest?.content) return '.';
  try {
    const packageJson = JSON.parse(packageManifest.content);
    const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies };
    return dependencies['react-scripts'] ? 'build' : 'dist';
  } catch {
    return 'dist';
  }
}

function updateDeployStartAvailability() {
  const isStaticProvider = ['cloudflare-pages', 'netlify', 'vercel'].includes(state.deploy.providerId);
  const incompatibleBackend = isStaticProvider && state.deploy.buildPlan?.kind === 'remote-backend';
  const fields = readProviderFields();
  const directFieldsReady = state.deploy.providerId === 'cloudflare-pages'
    ? Boolean(fields.apiToken && /^[a-f0-9]{32}$/i.test(fields.accountId ?? '') && /^[a-z0-9][a-z0-9-]{0,62}$/.test(fields.projectName ?? ''))
    : state.deploy.providerId === 'netlify'
      ? Boolean(fields.apiToken && (fields.siteId || /^[a-z0-9][a-z0-9-]{0,59}$/.test(fields.siteName ?? '')))
      : state.deploy.providerId === 'vercel'
        ? Boolean(fields.apiToken && /^[a-z0-9][a-z0-9-]{0,51}$/.test(fields.projectName ?? ''))
        : state.deploy.providerId === 'fly'
          ? Boolean(fields.appName)
          : state.deploy.providerId === 'firebase-hosting'
            ? Boolean(fields.projectId)
            : state.deploy.providerId === 'github-pages'
              ? true
              : false;
  const ready =
    (state.deploy.directStatic
      ? directFieldsReady
      : Boolean(state.deploy.token) &&
        (Boolean(state.deploy.projectId) || state.deploy.providerId === 'render' || ['fly', 'firebase-hosting', 'github-pages'].includes(state.deploy.providerId)) &&
        Boolean(state.deploy.providerStatus?.authenticated)) &&
    ui.deployTrustProject.checked &&
    (!state.deploy.paidConfirmRequired || ui.deployPaidConfirm.checked) &&
    !incompatibleBackend;
  ui.deployStart.disabled = !ready;
}

function staticProviderNote(providerId) {
  return providerId === 'cloudflare-pages'
    ? 'Enter a Cloudflare API token with Pages Write permission. Selected public files and the token pass through LazyDeploy’s Pages Function to Cloudflare and are not stored.'
    : 'Enter a provider API token. The selected public files are uploaded directly to this provider; your token is used only for this upload and is not saved.';
}

function updateStaticProviderChoice() {
  const providerId = ui.deployStaticProvider.value;
  state.deploy.providerId = providerId;
  const providerName = STATIC_PROVIDER_NAMES[providerId];
  ui.deployProviderTitle.textContent = `Upload to ${providerName}`;
  ui.deployProviderNote.textContent = staticProviderNote(providerId);
  renderProviderFields(providerId, true);
  ui.deployTrustText.textContent = `I trust this static site and approve uploading ${state.deploy.staticFiles.length} files (${(state.deploy.staticTotalBytes / (1024 * 1024)).toFixed(1)} MiB) to ${providerName}. Secret environment/key files and common hidden development folders are excluded.`;
  updateDeployStartAvailability();
}

function prepareDeployStep() {
  if (!state.result || !state.lastSearch?.recommendation) {
    toast('Choose a host first.', true);
    return false;
  }

  resetDeployView();
  const recommendedProvider = selectedProvider();
  let staticSite = null;
  let staticSiteError = '';
  if (!state.result.truncated) {
    try {
      staticSite = getStaticSiteFiles(state.selectedFiles);
    } catch (error) {
      staticSiteError = error.message;
    }
  }
  const useDirectStatic = Boolean(staticSite);
  const staticCandidate = useDirectStatic || Boolean(staticSiteError);
  const provider = staticCandidate && !STATIC_PROVIDER_NAMES[recommendedProvider?.id]
    ? { id: 'cloudflare-pages', name: STATIC_PROVIDER_NAMES['cloudflare-pages'] }
    : recommendedProvider;
  const recommendedName = String((state.selectedHost ?? state.lastSearch.recommendation)?.name ?? '');
  state.deploy.providerId = provider?.id ?? null;
  state.deploy.directStatic = Boolean(staticSite);
  state.deploy.staticFiles = staticSite?.files ?? [];
  state.deploy.staticTotalBytes = staticSite?.totalBytes ?? 0;
  state.deploy.paidConfirmRequired = state.deploy.directStatic || ['fly', 'firebase-hosting', 'github-pages'].includes(state.deploy.providerId);
  ui.companionCard.hidden = state.deploy.directStatic;
  ui.deployProjectCard.hidden = true;
  ui.deploySummary.textContent = state.deploy.directStatic
    ? useDirectStatic && !STATIC_PROVIDER_NAMES[recommendedProvider?.id] && recommendedName
      ? `Static site detected. ${recommendedName} needs manual setup here; choose Cloudflare Pages, Netlify, or Vercel below to upload without a companion.`
      : `Static site detected. Upload directly to ${provider.name} without entering a companion address or pairing code.`
    : provider
      ? provider.id === 'render'
        ? 'Render can only trigger an existing Git-connected service. It will not use or upload the local folder.'
        : `Selected host: ${provider.name}. Builds and provider commands run on your computer.`
      : 'This host does not have an automated deploy connection yet.';
  ui.deployProviderTitle.textContent = provider
    ? state.deploy.directStatic
      ? `Upload to ${provider.name}`
      : `Connect ${provider.name}`
    : 'Automated deployment is not available for this host';
  ui.deployProviderNote.textContent = provider
    ? state.deploy.directStatic
      ? staticProviderNote(provider.id)
      : provider.id === 'render'
        ? 'Render can only redeploy an existing Git-connected service. It cannot upload this local folder. Billing status is not verified; review the service plan before continuing.'
        : provider.id === 'railway'
          ? 'Railway builds the selected source on its platform. Billing status is not verified; review its usage pricing before continuing.'
          : provider.id === 'fly'
            ? 'Fly.io builds and deploys your folder using flyctl. Billing status is not verified; review Fly.io pricing before continuing.'
            : provider.id === 'firebase-hosting'
              ? 'Firebase Hosting deploys your static build directory. A generous free Spark tier is available; review Firebase pricing before continuing.'
              : provider.id === 'github-pages'
                ? 'GitHub Pages publishes your build output to the gh-pages branch. Free for public repositories; no billing method required.'
                : 'LazyDeploy checks your saved CLI login. If you are signed out, it starts the provider’s official login. Billing status is not verified, so review the provider’s terms before continuing.'
    : 'Choose Cloudflare Pages, Netlify, Vercel, Railway, Render, Fly.io, Firebase Hosting, or GitHub Pages to use the automated deploy flow.';
  if (staticSiteError && !state.deploy.directStatic) {
    setDeployMessage(ui.companionMessage, `${staticSiteError} The local companion can deploy larger folders.`, true);
  }
  ui.deployProviderCard.hidden = !provider;
  ui.deployStaticProviderChoice.hidden = !state.deploy.directStatic;
  if (state.deploy.directStatic) ui.deployStaticProvider.value = state.deploy.providerId;
  ui.deployProviderStep.textContent = state.deploy.directStatic ? 'Step 1' : 'Step 3';
  ui.deployProviderConnect.hidden = state.deploy.directStatic;
  if (provider && !state.deploy.directStatic) renderProviderFields(provider.id);
  ui.deployBuildCard.hidden = state.deploy.directStatic;
  ui.deployConfirmCard.hidden = !state.deploy.directStatic;
  ui.deployConfirmStep.textContent = state.deploy.directStatic ? 'Step 2' : 'Step 5';
  ui.deployPaidRow.hidden = !state.deploy.directStatic;
  if (state.deploy.directStatic) {
    updateStaticProviderChoice();
    ui.deployLogCard.hidden = false;
    ui.deployLogTitle.textContent = 'Static upload progress';
    ui.deployLogStatus.textContent = 'Waiting for details';
    ui.deployLog.textContent = '';
  } else {
    ui.deployTrustText.textContent = 'I trust this project and approve starting this deployment. If a local build runs, I approve its install and build scripts.';
    renderEnvironmentFields();
  }
  ui.companionUrl.value = state.deploy.base;
  updateDeployStartAvailability();
  return true;
}

function openDeployStep() {
  if (!prepareDeployStep()) return;
  state.deployPrepared = true;
  if (ui.advancedDeploy) ui.advancedDeploy.open = true;
  setStep(5);
}

async function connectDeploymentCompanion() {
  if (!state.result) throw new Error('Scan a project before connecting the companion.');
  const base = normalizeCompanionUrl(ui.companionUrl.value);
  if (state.deploy.token && base !== state.deploy.base) {
    state.deploy.token = null;
    state.deploy.projectId = null;
  }
  const code = ui.companionCode.value.trim();
  if (!state.deploy.token && !code) throw new Error('Enter the one-time code shown in the companion terminal.');
  ui.companionConnect.disabled = true;
  ui.companionStatus.textContent = state.deploy.token ? 'Connected' : 'Connecting…';
  setDeployMessage(
    ui.companionMessage,
    state.deploy.token ? 'Retrying local project lookup…' : 'Checking the local companion…',
  );

  try {
    if (!state.deploy.token) {
      await getCompanionStatus(base);
      const paired = await pairCompanion(base, code);
      if (!paired?.token) throw new Error('The companion did not return a connection token.');
      state.deploy.base = base;
      state.deploy.token = paired.token;
      ui.companionUrl.value = base;
      ui.companionCode.value = '';
    }
    ui.companionStatus.textContent = 'Connected';
    setDeployMessage(ui.companionMessage, 'Connected. Looking for the project folder on this computer…');

    if (state.deploy.providerId === 'render') {
      state.deploy.projectChoices = [];
      state.deploy.projectId = null;
      ui.deployProjectCard.hidden = true;
    } else {
      const resolved = await companionRequest(base, state.deploy.token, '/api/deployer/projects/resolve', {
        projectName: basename(state.folderPath || state.result.rootPath),
      });
      const projects = resolved.candidates ?? [];
      if (projects.length === 0) {
        throw new Error('No matching local folder was found. Start the companion with your project folder selected, then connect again.');
      }
      state.deploy.projectChoices = projects;
      clear(ui.deployProjectSelect);
      for (const project of projects) {
        ui.deployProjectSelect.append(
          el('option', { value: project.id }, project.displayName ?? state.result.rootPath),
        );
      }
      state.deploy.projectId = projects[0].id;
      ui.deployProjectSelect.value = state.deploy.projectId;
      ui.deployProjectCard.hidden = false;
    }
    ui.deployProviderCard.hidden = !state.deploy.providerId;
    const providerResponse = await companionRequest(base, state.deploy.token, '/api/deployer/providers');
    state.deploy.providers = providerResponse.providers ?? [];
    state.deploy.providerMetadata = state.deploy.providers.find((item) => item.id === state.deploy.providerId) ?? null;
    populateStaticProviderSelect(state.deploy.providers);
    const billingUrl = safeProviderBillingUrl(state.deploy.providerMetadata?.billingUrl, state.deploy.providerId);
    if (billingUrl) {
      ui.deployBillingLink.href = billingUrl;
      ui.deployBillingLink.hidden = false;
    }
    setDeployMessage(
      ui.companionMessage,
      state.deploy.providerId === 'render'
        ? 'Companion connected. Render will redeploy the Git-connected service you enter below; it will not upload this local folder.'
        : 'Companion connected. Confirm the local folder, then check your hosting account.',
    );
  } catch (error) {
    ui.companionStatus.textContent = state.deploy.token ? 'Connected' : 'Not connected';
    setDeployMessage(ui.companionMessage, error.message, true);
    throw error;
  } finally {
    ui.companionConnect.disabled = false;
  }
}

function readProviderFields() {
  const values = {};
  ui.deployProviderFields.querySelectorAll('[data-provider-field]').forEach((input) => {
    values[input.dataset.providerField] = input.value.trim();
  });
  return values;
}

async function loadDeploymentBuildPlan() {
  const staticProviders = ['cloudflare-pages', 'netlify', 'vercel'];
  const needsBuildPlan = staticProviders.includes(state.deploy.providerId);
  ui.deployBuildCard.hidden = !needsBuildPlan;
  ui.deployOutputField.hidden = state.deploy.providerId === 'vercel';
  renderEnvironmentFields();
  if (!needsBuildPlan || !state.deploy.projectId) {
    state.deploy.buildPlan = null;
    updateDeployStartAvailability();
    return;
  }

  state.deploy.buildPlan = null;
  updateDeployStartAvailability();
  const plan = await companionRequest(
    state.deploy.base,
    state.deploy.token,
    `/api/deployer/build-plan?candidateId=${encodeURIComponent(state.deploy.projectId)}`,
  );
  state.deploy.buildPlan = plan;
  if (plan.kind === 'remote-backend') {
    ui.deployOutputDir.value = '.';
    ui.deployBuildPlan.textContent = `${plan.reason} Static providers cannot deploy this backend.`;
  } else if (plan.supported && plan.hasBuildScript) {
    ui.deployOutputDir.value = suggestedStaticOutputDir();
    const build = plan.commands?.build;
    const install = plan.commands?.install;
    ui.deployBuildPlan.textContent = `Detected ${plan.packageManager}. LazyDeploy will ${install ? `install packages with ${install.executable} ${install.args.join(' ')} and ` : ''}run ${build?.executable ?? plan.packageManager} ${build?.args?.join(' ') ?? 'build'} before deployment.`;
  } else {
    ui.deployOutputDir.value = '.';
    ui.deployBuildPlan.textContent = plan.reason ?? 'No supported package build script was found. The chosen output folder will be deployed as it is.';
  }
  updateDeployStartAvailability();
}

async function streamDeployJob(jobId, { login = false } = {}) {
  state.deploy.jobId = jobId;
  ui.deployLogCard.hidden = false;
  ui.deployLogStatus.textContent = login ? 'Waiting for account login' : 'In progress';
  let completion = null;
  await streamCompanionJob(state.deploy.base, state.deploy.token, jobId, (event, payload) => {
    if (event === 'info' || event === 'warning' || event === 'error' || event === 'progress') {
      const line = String(payload.message ?? payload.line ?? payload.label ?? '');
      if (line) {
        const lines = [...ui.deployLog.textContent.split('\n').filter(Boolean), line].slice(-500);
        ui.deployLog.textContent = lines.join('\n');
        ui.deployLog.scrollTop = ui.deployLog.scrollHeight;
      }
      if (payload.status) ui.deployLogStatus.textContent = payload.status;
      if (event === 'error') setDeployMessage(ui.deployMessage, line || 'The operation failed.', true);
      return;
    }

    if (event === 'complete') {
      completion = payload;
      const job = payload.job;
      state.deploy.jobId = null;
      ui.deployLogStatus.textContent = job?.status === 'succeeded' ? 'Complete' : 'Stopped';
      if (job?.status !== 'succeeded') {
        const message = job?.error?.message ?? 'The operation did not complete successfully.';
        setDeployMessage(ui.deployMessage, message, true);
        if (login) ui.deployProviderMessage.textContent = message;
      } else if (login) {
        ui.deployProviderMessage.textContent = 'Account login finished. Checking it now…';
      }
      if (job?.result?.url) showDeploySuccess(job.result.url, payload.health);
      else if (job?.status === 'succeeded' && !login) {
        setDeployMessage(
          ui.deployMessage,
          job.result?.warning ?? 'Deployment finished, but the provider did not return a site URL.',
        );
      }
      return;
    }

    if (event === 'failure') {
      state.deploy.jobId = null;
      ui.deployLogStatus.textContent = 'Stopped';
      setDeployMessage(ui.deployMessage, payload.message ?? 'The operation could not finish.', true);
      ui.deployProviderMessage.textContent = payload.message ?? '';
    }
  });
  return completion;
}

async function connectDeploymentProvider() {
  if (
    !state.deploy.token ||
    (state.deploy.providerId !== 'render' && !state.deploy.projectId) ||
    !state.deploy.providerId
  ) {
    throw new Error('Connect the companion and choose the matching local project first.');
  }
  if (!state.deploy.providerMetadata) throw new Error('The local companion did not provide account and billing details for this host.');
  ui.deployProviderConnect.disabled = true;
  ui.deployProviderMessage.textContent = 'Checking the saved account login…';
  ui.deployProviderMessage.classList.remove('is-error');
  try {
    const fields = readProviderFields();
    const credentials = state.deploy.providerId === 'render' ? { apiToken: fields.apiToken } : {};
    let result = await companionRequest(
      state.deploy.base,
      state.deploy.token,
      `/api/deployer/providers/${encodeURIComponent(state.deploy.providerId)}/auth`,
      { credentials },
    );
    if (!result.authenticated && state.deploy.providerId !== 'render') {
      ui.deployProviderMessage.textContent = result.message ?? 'Starting the provider’s official sign-in…';
      const loginJob = await companionRequest(
        state.deploy.base,
        state.deploy.token,
        `/api/deployer/providers/${encodeURIComponent(state.deploy.providerId)}/login`,
        {},
      );
      const completion = await streamDeployJob(loginJob.id, { login: true });
      if (completion?.job?.status !== 'succeeded') {
        throw new Error(completion?.job?.error?.message ?? 'Provider login did not complete.');
      }
      result = await companionRequest(
        state.deploy.base,
        state.deploy.token,
        `/api/deployer/providers/${encodeURIComponent(state.deploy.providerId)}/auth`,
        { credentials: {} },
      );
    }
    state.deploy.providerStatus = result;
    if (!result.authenticated) throw new Error(result.message ?? 'The provider account could not be confirmed.');
    state.deploy.paidConfirmRequired = Boolean(state.deploy.providerMetadata?.paidConfirmationRequired);
    ui.deployPaidRow.hidden = !state.deploy.paidConfirmRequired;
    ui.deployProviderMessage.textContent = [
      result.message ?? 'Account connected.',
      state.deploy.providerMetadata?.tierSignal,
    ].filter(Boolean).join(' ');
    await loadDeploymentBuildPlan();
    ui.deployConfirmCard.hidden = false;
    updateDeployStartAvailability();
  } finally {
    ui.deployProviderConnect.disabled = false;
  }
}

function readDeploymentEnvironment() {
  const values = {};
  ui.deployEnvFields.querySelectorAll('[data-deploy-env]').forEach((input) => {
    if (input.value) values[input.dataset.deployEnv] = input.value;
  });
  return values;
}

function clearDeploymentEnvironment() {
  ui.deployEnvFields.querySelectorAll('[data-deploy-env]').forEach((input) => {
    input.value = '';
  });
}

async function startDirectStaticDeployment() {
  if (!state.deploy.providerId || state.deploy.staticFiles.length === 0) {
    throw new Error('Choose a supported provider and scan a static site first.');
  }
  if (!ui.deployTrustProject.checked) {
    throw new Error('Confirm that you trust this site and approve uploading its public files.');
  }
  if (state.deploy.paidConfirmRequired && !ui.deployPaidConfirm.checked) {
    throw new Error('Review the provider pricing and confirm possible charges before continuing.');
  }
  const fields = readProviderFields();
  ui.deployStart.disabled = true;
  ui.deployStaticProvider.disabled = true;
  ui.deployProviderFields.querySelectorAll('input, select').forEach((field) => {
    field.disabled = true;
  });
  ui.deployStart.textContent = 'Uploading…';
  ui.deployConfirmCard.hidden = false;
  ui.deployLogCard.hidden = false;
  ui.deploySuccessCard.hidden = true;
  ui.deployLog.textContent = '';
  ui.deployLogStatus.textContent = 'Starting';
  setDeployMessage(ui.deployMessage, '');

  try {
    const result = await deployStaticProject({
      provider: state.deploy.providerId,
      files: state.deploy.staticFiles,
      fields,
      onProgress(message) {
        const lines = [...ui.deployLog.textContent.split('\n').filter(Boolean), message].slice(-200);
        ui.deployLog.textContent = lines.join('\n');
        ui.deployLog.scrollTop = ui.deployLog.scrollHeight;
        ui.deployLogStatus.textContent = 'Uploading';
      },
    });
    if (!result.url) throw new Error('The provider accepted the upload but did not return a site URL.');
    ui.deployLogStatus.textContent = 'Published';
    showDeploySuccess(result.url, {
      healthy: false,
      message: 'The provider accepted the upload. The site may take a short time to become available.',
    });
  } finally {
    const tokenField = ui.deployProviderFields.querySelector('[data-provider-field="apiToken"]');
    if (tokenField) tokenField.value = '';
    ui.deployStaticProvider.disabled = false;
    ui.deployProviderFields.querySelectorAll('input, select').forEach((field) => {
      field.disabled = false;
    });
    ui.deployStart.textContent = 'Build and deploy';
    updateDeployStartAvailability();
  }
}

async function startDeployment() {
  if (state.deploy.directStatic) {
    return startDirectStaticDeployment();
  }
  if (
    !state.deploy.token ||
    (state.deploy.providerId !== 'render' && !state.deploy.projectId) ||
    !state.deploy.providerId
  ) {
    throw new Error('Connect the companion, project and provider first.');
  }
  if (!ui.deployTrustProject.checked) {
    throw new Error('Confirm that you trust this project before running its build.');
  }
  if (state.deploy.paidConfirmRequired && !ui.deployPaidConfirm.checked) {
    throw new Error('Confirm that you accept possible provider charges before continuing.');
  }

  ui.deployStart.disabled = true;
  ui.deployStart.textContent = 'Starting…';
  ui.deployConfirmCard.hidden = false;
  ui.deployLogCard.hidden = false;
  ui.deploySuccessCard.hidden = true;
  ui.deployLog.textContent = '';
  setDeployMessage(ui.deployMessage, '');
  try {
    const fields = readProviderFields();
    if (state.deploy.providerId === 'netlify' && !/^[A-Za-z0-9_-]{4,100}$/.test(fields.siteId ?? '')) {
      throw new Error('Enter the Netlify site ID before deploying.');
    }
    if (state.deploy.providerId === 'render' && (!fields.serviceId || !fields.apiToken)) {
      throw new Error('Enter the existing Render service ID and API key before deploying.');
    }
    const environment = readDeploymentEnvironment();
    const buildLocally =
      ['cloudflare-pages', 'netlify', 'vercel'].includes(state.deploy.providerId) &&
      state.deploy.buildPlan?.supported &&
      state.deploy.buildPlan.hasBuildScript;

    if (buildLocally) {
      ui.deployLogStatus.textContent = 'Building project';
      const buildJob = await companionRequest(state.deploy.base, state.deploy.token, '/api/deployer/build', {
        candidateId: state.deploy.projectId,
        trustProject: true,
        install: true,
        env: environment,
      });
      const buildCompletion = await streamDeployJob(buildJob.id);
      if (buildCompletion?.job?.status !== 'succeeded') {
        throw new Error(buildCompletion?.job?.error?.message ?? 'The local build did not finish.');
      }
    }

    ui.deployLogStatus.textContent = 'Deploying';
    const result = await companionRequest(state.deploy.base, state.deploy.token, '/api/deployer/start', {
      provider: state.deploy.providerId,
      candidateId: state.deploy.projectId,
      trustProject: true,
      allowPaid: ui.deployPaidConfirm.checked,
      outputDir: ui.deployOutputDir.value.trim(),
      projectName: fields.projectName ?? String(state.result.rootPath).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60),
      siteId: fields.siteId,
      serviceId: fields.serviceId,
      apiToken: fields.apiToken,
      env: {},
    });
    clearDeploymentEnvironment();
    const apiTokenField = ui.deployProviderFields.querySelector('[data-provider-field="apiToken"]');
    if (apiTokenField) apiTokenField.value = '';
    await streamDeployJob(result.id);
  } finally {
    ui.deployStart.textContent = 'Build and deploy';
    updateDeployStartAvailability();
  }
}

function showDeploySuccess(url, health = {}) {
  let liveUrl;
  try {
    liveUrl = new URL(url);
  } catch {
    setDeployMessage(ui.deployMessage, 'The provider returned an invalid site URL.', true);
    return;
  }
  const allowedDomains = {
    'cloudflare-pages': ['pages.dev'],
    netlify: ['netlify.app'],
    vercel: ['vercel.app'],
    railway: ['up.railway.app', 'railway.app'],
    render: ['onrender.com'],
    fly: ['fly.dev'],
    'firebase-hosting': ['web.app', 'firebaseapp.com'],
    'github-pages': ['github.io'],
  }[state.deploy.providerId] ?? [];
  const safeHost = allowedDomains.some((domain) => liveUrl.hostname === domain || liveUrl.hostname.endsWith(`.${domain}`));
  if (liveUrl.protocol !== 'https:' || !safeHost || liveUrl.username || liveUrl.password) {
    setDeployMessage(ui.deployMessage, 'The provider did not return a recognized HTTPS site URL.', true);
    return;
  }
  ui.deploySuccessCard.hidden = false;
  ui.deployLiveUrl.href = liveUrl.href;
  ui.deployLiveUrl.textContent = liveUrl.href;
  ui.deployVisitUrl.href = liveUrl.href;
  ui.deployHealthMessage.textContent = health?.healthy
    ? 'The live site responded successfully.'
    : health?.message ?? 'Deployment finished. The site may need a little time to start.';
}

/* ------------------------------------------------------------------ */
/* clipboard                                                           */
/* ------------------------------------------------------------------ */

function currentSavedSummary() {
  return {
    projectName: String(state.result?.rootPath ?? 'Project').slice(0, 100),
    score: state.reach.score,
    grade: state.reach.grade,
    category: state.reach.category.label,
    summary: state.reach.summary,
    recommendations: state.reach.recommendations.slice(0, 5).map(({ text }) => text),
  };
}

function syncAccountUI() {
  ui.accountBtn.hidden = false;
  ui.accountBtn.textContent = state.user ? 'Sign out' : 'Sign in';
  ui.savedScansBtn.hidden = false;
  ui.saveReportBtn.hidden = false;
  ui.saveReportBtn.disabled = !state.result || !state.reach;
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isLogin = mode === 'login';
  const isRegister = mode === 'register';
  const isForgot = mode === 'forgot';

  ui.authTitle.textContent = {
    login: 'Sign in to LazyDeploy',
    register: 'Create your account',
    forgot: 'Reset your password',
  }[mode];
  ui.authSubmit.textContent = {
    login: 'Sign in',
    register: 'Create account',
    forgot: 'Send reset link',
  }[mode];
  ui.authEmailField.hidden = false;
  ui.authEmail.required = true;
  ui.authPasswordField.hidden = isForgot;
  ui.authPassword.required = !isForgot;
  ui.authPassword.autocomplete = isLogin ? 'current-password' : 'new-password';
  ui.authPassword.minLength = isRegister ? 12 : 0;
  ui.authConfirmField.hidden = !isRegister;
  ui.authConfirm.required = isRegister;
  ui.authGoogle.hidden = isForgot;
  ui.authDivider.hidden = isForgot;
  ui.authForgot.hidden = !isLogin;
  ui.authModeToggle.hidden = false;
  ui.authModeToggle.textContent = isRegister
    ? 'Already have an account? Sign in'
    : isForgot
      ? 'Back to sign in'
      : 'Create an account';
}

function openAuthModal(mode = 'login', message = '') {
  setAuthMode(mode);
  ui.authMessage.textContent = message;
  ui.authModal.hidden = false;
  document.body.classList.add('modal-open');
  ui.authEmail.focus();
}

function closeAuthModal() {
  ui.authModal.hidden = true;
  document.body.classList.remove('modal-open');
  ui.authForm.reset();
  if (!ui.accountBtn.hidden) ui.accountBtn.focus();
}

async function saveSummary(summary) {
  await createSavedReport(summary);
  try {
    sessionStorage.removeItem(PENDING_SAVE_KEY);
  } catch (error) {
    toast(`Saved, but this tab could not clear the pending copy: ${error.message}`, true);
    return;
  }
  toast('Scan summary saved to your account.');
}

async function initializeAccount() {
  const { user } = await getSession();
  state.user = user ?? null;
  syncAccountUI();

  if (!state.user) return;
  const pending = sessionStorage.getItem(PENDING_SAVE_KEY);
  if (!pending) return;
  const summary = JSON.parse(pending);
  await saveSummary(summary);
}

async function completeAuth() {
  const { user } = await getSession();
  state.user = user ?? null;
  syncAccountUI();
  if (!state.user) throw new Error('Sign-in did not finish. Please try again.');
  closeAuthModal();
  try {
    await initializeAccount();
  } catch (error) {
    toast(`Signed in, but could not load your account data: ${error.message}`, true);
  }
}

async function processAuthLink() {
  const url = new URL(window.location.href);
  const action = url.searchParams.get('emailAction');
  if (!action) return;

  url.searchParams.delete('emailAction');
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);

  const messages = {
    verified: 'Email confirmed. Sign in to continue.',
    'password-reset': 'Password updated. Sign in with your new password.',
  };
  openAuthModal('login', messages[action] ?? '');
}

async function submitAuth(event) {
  event.preventDefault();
  ui.authMessage.textContent = '';
  ui.authSubmit.disabled = true;
  try {
    const email = ui.authEmail.value.trim();
    const password = ui.authPassword.value;
    if (state.authMode === 'login') {
      await loginWithFirebase(email, password);
      await completeAuth();
      toast('Signed in.');
    } else if (state.authMode === 'register') {
      if (password !== ui.authConfirm.value) {
        throw new Error('Those passwords do not match.');
      }
      const message = await registerWithFirebase(email, password);
      ui.authMessage.textContent = message;
      ui.authForm.reset();
    } else if (state.authMode === 'forgot') {
      const message = await requestFirebasePasswordReset(email);
      ui.authMessage.textContent = message;
      ui.authForm.reset();
    }
  } catch (error) {
    ui.authMessage.textContent = error.message;
  } finally {
    ui.authSubmit.disabled = false;
  }
}

function renderSavedReports(reports) {
  clear(ui.savedList);
  if (reports.length === 0) {
    ui.savedList.append(el('div', { class: 'browser-empty' }, 'No saved scans yet.'));
    return;
  }

  for (const report of reports) {
    const card = el(
      'article',
      { class: 'saved-report' },
      el(
        'div',
        { class: 'saved-report-head' },
        el('strong', {}, report.projectName),
        el('span', { class: 'badge' }, `${report.score}% · ${report.grade}`),
      ),
      el('p', {}, `${report.category} · ${report.summary}`),
      el('small', {}, `Saved ${new Date(report.createdAt).toLocaleDateString()}`),
      el(
        'ul',
        {},
        ...(Array.isArray(report.recommendations)
          ? report.recommendations.map((recommendation) => el('li', {}, recommendation))
          : []),
      ),
      el(
        'button',
        {
          class: 'btn btn-ghost',
          type: 'button',
          onclick: async () => {
            try {
              await deleteSavedReport(report.id);
              state.savedReports = state.savedReports.filter((item) => item.id !== report.id);
              renderSavedReports(state.savedReports);
              toast('Saved scan deleted.');
            } catch (error) {
              toast(error.message, true);
            }
          },
        },
        'Delete',
      ),
    );
    ui.savedList.append(card);
  }
}

async function openSavedReports() {
  try {
    const { reports } = await listSavedReports();
    state.savedReports = reports;
    renderSavedReports(reports);
    ui.savedModal.hidden = false;
    document.body.classList.add('modal-open');
    ui.savedClose.focus();
  } catch (error) {
    toast(error.message, true);
  }
}

function closeSavedReports() {
  ui.savedModal.hidden = true;
  document.body.classList.remove('modal-open');
  ui.savedScansBtn.focus();
}

async function handleSaveSummary() {
  if (!state.result || !state.reach) return;
  const summary = currentSavedSummary();
  if (!state.user) {
    try {
      sessionStorage.setItem(PENDING_SAVE_KEY, JSON.stringify(summary));
      openAuthModal();
    } catch (error) {
      toast(`Could not prepare the sign-in flow: ${error.message}`, true);
    }
    return;
  }
  try {
    await saveSummary(summary);
  } catch (error) {
    if (error.status === 401) {
      state.user = null;
      syncAccountUI();
      try {
        sessionStorage.setItem(PENDING_SAVE_KEY, JSON.stringify(summary));
        openAuthModal('login', 'Your sign-in expired. Sign in again to save this scan.');
      } catch (storageError) {
        toast(`Your sign-in expired, and this tab could not keep the summary: ${storageError.message}`, true);
      }
      return;
    }
    toast(error.message, true);
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copied to clipboard.`);
  } catch {
    toast('Clipboard blocked — select the text and copy manually.', true);
  }
}

function resetWizardToChoose() {
  cancelScan();
  state.result = null;
  state.reach = null;
  state.scanning = false;
  state.selectedFiles = null;
  state.folderPath = '';
  state.deployPrepared = false;
  resetHostSearch();
  syncAccountUI();
  resetLog();
  setStep(1);
  ui.dropzone.focus();
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

function wireEvents() {
  ui.dropzone.addEventListener('click', (event) => {
    if (event.target === ui.browseBtn) return;
    handleBrowseOrDropClick();
  });

  ui.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handleBrowseOrDropClick();
    }
  });

  ui.browseBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    handleBrowseOrDropClick();
  });
  ui.folderInput.addEventListener('change', () => {
    startScan(ui.folderInput.files);
    ui.folderInput.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    ui.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      ui.dropzone.classList.add('is-dragover');
    });
  }

  ui.dropzone.addEventListener('dragleave', (event) => {
    if (ui.dropzone.contains(event.relatedTarget)) return;
    ui.dropzone.classList.remove('is-dragover');
  });

  ui.dropzone.addEventListener('drop', handleDrop);

  ui.scanBack.addEventListener('click', () => {
    cancelScan();
    state.scanning = false;
    setStep(1);
    ui.dropzone.focus();
  });

  ui.scanRetry.addEventListener('click', () => {
    state.scanning = false;
    if (state.folderPath && !state.selectedFiles) startDiskScan(state.folderPath);
    else startScan(state.selectedFiles);
  });

  ui.restart.addEventListener('click', resetWizardToChoose);

  ui.copyReport.addEventListener('click', () => {
    if (!state.result) return;
    copyText(JSON.stringify(state.result, null, 2), 'Report');
  });

  $$('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => {
      if (!state.result) return;
      if (button.dataset.copy === 'tree') copyText(state.result.fileTree, 'File tree');
    });
  });

  $$('[data-goto]').forEach((button) => {
    button.addEventListener('click', () => {
      const target = Number(button.dataset.goto);
      if (target === 5) {
        enterLaunchStep().catch((error) => toast(error.message, true));
        return;
      }
      if (target === 1) {
        resetWizardToChoose();
        return;
      }
      if (target === 4 && !state.result) {
        toast('Run an inspection first.', true);
        return;
      }
      setStep(target);
    });
  });

  ui.quizForm.addEventListener('submit', runHostSearch);
  ui.huntRetry.addEventListener('click', () => resetHostSearch({ scrollToQuiz: true }));

  ui.continueLaunch?.addEventListener('click', () => {
    enterLaunchStep().catch((error) => toast(error.message, true));
  });

  ui.advancedDeploy?.addEventListener('toggle', () => {
    if (!ui.advancedDeploy.open) return;
    if (!state.result || !state.lastSearch?.recommendation) return;
    if (state.deployPrepared) return;
    if (prepareDeployStep()) state.deployPrepared = true;
  });

  ui.companionBannerCopy?.addEventListener('click', () => {
    copyText(ui.companionBannerCmd.textContent, 'Command');
  });

  ui.launchCwdScan?.addEventListener('click', () => {
    if (!state.launchCwd) return;
    if (!state.companionOnline) {
      toast('Start the local companion first.', true);
      return;
    }
    startDiskScan(state.launchCwd);
  });

  ui.launchCopyCmd?.addEventListener('click', () => {
    copyText(ui.launchCompanionCmd.textContent, 'Command');
  });
  ui.launchCompanionRetry?.addEventListener('click', () => {
    refreshLaunchCompanionAndAuth().catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchProviderSelect?.addEventListener('change', () => {
    const next = normalizeProviderKey(ui.launchProviderSelect.value) ?? ui.launchProviderSelect.value;
    if (!next || next === state.launch.provider) return;
    state.launch.provider = next;
    state.launch.providerLabel = launchProviderLabel(next);
    state.launch.loggedIn = false;
    state.launch.account = null;
    state.launch.pendingAuth = null;
    state.launch.pausedDeployId = null;
    hideLaunchAuthPrompt();
    ui.launchPaywallCard.hidden = true;
    ui.launchSuccessCard.hidden = true;
    ui.launchTerminalCard.hidden = true;
    setDeployMessage(ui.launchStatusMsg, '');
    syncLaunchAuthUI();
    refreshLaunchAuthStatus().catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchFolderSelect?.addEventListener('change', () => {
    state.folderPath = ui.launchFolderSelect.value;
    state.launch.folderPath = ui.launchFolderSelect.value;
  });
  ui.launchFolderInput?.addEventListener('input', () => {
    state.folderPath = ui.launchFolderInput.value.trim();
    state.launch.folderPath = state.folderPath;
  });
  ui.launchConnectBtn?.addEventListener('click', () => {
    runLaunchAuth().catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchCopyCode?.addEventListener('click', () => {
    if (ui.launchAuthCode.textContent) {
      copyText(ui.launchAuthCode.textContent, ui.launchAuthCodeTitle?.textContent || 'Device code');
    }
  });
  ui.launchAuthCodeForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = ui.launchAuthCodeInput.value.trim();
    if (!code) {
      setDeployMessage(ui.launchStatusMsg, 'Paste the authorization code from the sign-in page first.', true);
      ui.launchAuthCodeInput.focus();
      return;
    }
    runLaunchAuth({ code }).catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchAuthCodeInput?.addEventListener('input', () => {
    if (ui.launchStatusMsg.classList.contains('is-error')) {
      setDeployMessage(ui.launchStatusMsg, '');
    }
  });
  ui.launchDeployBtn?.addEventListener('click', () => {
    runLaunchDeploy({ resume: false }).catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchResumeBtn?.addEventListener('click', () => {
    runLaunchDeploy({ resume: true }).catch((error) => {
      setDeployMessage(ui.launchStatusMsg, error.message, true);
    });
  });
  ui.launchCopyUrl?.addEventListener('click', () => {
    if (ui.launchLiveUrl.href && ui.launchLiveUrl.href !== window.location.href) {
      copyText(ui.launchLiveUrl.href, 'Live URL');
    }
  });
  ui.launchOpenManual?.addEventListener('click', () => {
    openDeployStep();
  });

  ui.companionConnect.addEventListener('click', () => {
    connectDeploymentCompanion().catch((error) => {
      if (ui.companionMessage.textContent !== error.message) {
        setDeployMessage(ui.companionMessage, error.message, true);
      }
    });
  });
  ui.deployProjectSelect.addEventListener('change', () => {
    state.deploy.projectId = ui.deployProjectSelect.value || null;
    updateDeployStartAvailability();
    if (state.deploy.providerStatus?.authenticated) {
      loadDeploymentBuildPlan().catch((error) => {
        setDeployMessage(ui.deployProviderMessage, error.message, true);
      });
    }
  });
  ui.deployProviderConnect.addEventListener('click', () => {
    connectDeploymentProvider().catch((error) => {
      ui.deployProviderMessage.textContent = error.message;
      ui.deployProviderMessage.classList.add('is-error');
    });
  });
  ui.deployProviderFields.addEventListener('input', updateDeployStartAvailability);
  ui.deployStaticProvider.addEventListener('change', updateStaticProviderChoice);
  ui.deployTrustProject.addEventListener('change', updateDeployStartAvailability);
  ui.deployPaidConfirm.addEventListener('change', updateDeployStartAvailability);
  ui.deployStart.addEventListener('click', () => {
    startDeployment().catch((error) => {
      setDeployMessage(ui.deployMessage, error.message, true);
      ui.deployStart.textContent = 'Build and deploy';
      updateDeployStartAvailability();
    });
  });
  ui.deployCopyUrl.addEventListener('click', () => {
    if (ui.deployLiveUrl.href && ui.deployLiveUrl.href !== window.location.href) {
      copyText(ui.deployLiveUrl.href, 'Link');
    }
  });

  ui.accountBtn.addEventListener('click', async () => {
    if (!state.user) {
      openAuthModal();
      return;
    }
    try {
      await signOut();
      state.user = null;
      syncAccountUI();
      toast('Signed out.');
    } catch (error) {
      toast(error.message, true);
    }
  });
  ui.authForm.addEventListener('submit', submitAuth);
  ui.authGoogle.addEventListener('click', signInWithGoogle);
  ui.authClose.addEventListener('click', closeAuthModal);
  document.querySelector('[data-close-auth]').addEventListener('click', closeAuthModal);
  ui.authForgot.addEventListener('click', () => setAuthMode('forgot'));
  ui.authModeToggle.addEventListener('click', () => {
    if (state.authMode === 'register') setAuthMode('login');
    else if (state.authMode === 'forgot') setAuthMode('login');
    else setAuthMode('register');
  });
  ui.savedScansBtn.addEventListener('click', () => {
    if (!state.user) {
      openAuthModal('login', 'Sign in to view your saved scans.');
      return;
    }
    openSavedReports();
  });
  ui.saveReportBtn.addEventListener('click', handleSaveSummary);
  ui.savedClose.addEventListener('click', closeSavedReports);
  document.querySelector('[data-close-saved]').addEventListener('click', closeSavedReports);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!ui.authModal.hidden) closeAuthModal();
    else if (!ui.savedModal.hidden) closeSavedReports();
  });
}

function applyLaunchCwd(value) {
  const cwd = typeof value === 'string' ? value.trim() : '';
  if (!cwd) {
    clearLaunchCwd();
    return;
  }
  state.launchCwd = cwd;
  if (ui.launchCwd) ui.launchCwd.hidden = false;
  if (ui.launchCwdPath) ui.launchCwdPath.textContent = cwd;
}

function clearLaunchCwd() {
  state.launchCwd = '';
  if (ui.launchCwd) ui.launchCwd.hidden = true;
}

function applyCompanionState(detected) {
  const online = Boolean(detected?.online);
  const base = detected?.base ?? `http://127.0.0.1:${companionPort()}`;
  const health = detected?.health ?? null;

  state.companionOnline = online;
  state.companionBase = base;
  state.companionHealth = health;

  if (ui.companionBannerCmd) ui.companionBannerCmd.textContent = companionCommand();
  if (ui.companionBannerEndpoint) {
    ui.companionBannerEndpoint.textContent = `http://127.0.0.1:${companionPort()}`;
  }
  if (ui.companionBannerStatus) ui.companionBannerStatus.textContent = online ? 'Companion connected' : 'Waiting for companion';
  const bannerPill = ui.companionBanner?.querySelector('.pill');
  if (bannerPill) {
    bannerPill.classList.toggle('is-offline', !online);
    bannerPill.classList.toggle('is-online', online);
  }

  document.dispatchEvent(
    new CustomEvent('lazydeploy:companion', {
      detail: { online, base, health },
    }),
  );

  if (online) {
    applyLaunchCwd(health?.launchCwd);
    ui.healthPill.classList.remove('is-offline');
    ui.healthPill.classList.add('is-online');
    ui.healthText.textContent = 'Companion Connected';
    if (ui.companionBanner) ui.companionBanner.hidden = true;
    return;
  }

  clearLaunchCwd();
  ui.healthPill.classList.remove('is-online');
  ui.healthPill.classList.add('is-offline');
  ui.healthText.textContent = 'Browser scan';
  if (ui.companionBanner) ui.companionBanner.hidden = !state.hosted;
}

async function pollCompanionState() {
  if (state.companionPolling) return;
  state.companionPolling = true;
  try {
    const detected = await detectCompanionBase();
    applyCompanionState(detected);
  } finally {
    state.companionPolling = false;
  }
}

function startCompanionPolling() {
  window.clearInterval(state.companionPollTimer);
  state.companionPollTimer = window.setInterval(() => {
    pollCompanionState().catch(() => {});
  }, 3000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.hosted) pollCompanionState().catch(() => {});
  });
  pollCompanionState().catch(() => {});
}

async function checkHealth() {
  let info = null;
  try {
    info = await getHealth();
  } catch {
    // A hosted page keeps working in browser-only mode if health is unavailable.
  }

  if (info) {
    if (info.mode === 'local-companion') {
      state.hosted = false;
      ui.footerRuntime.textContent = `LazyDeploy v${info.version}`;
      applyCompanionState({ online: true, base: window.location.origin, health: info });
      syncAccountUI();
      initializeAccount().catch((error) => {
        if (error?.status !== 404 && error?.status !== 502) {
          toast(`Could not load your account: ${error.message}`, true);
        }
      });
      return;
    }
    state.hosted = info.provider === 'cloudflare';
    ui.footerRuntime.textContent = `LazyDeploy v${info.version}`;
  } else {
    // A static or hosted preview without /api/health is still the hosted
    // wizard: keep browser scanning, show the companion composer and poll.
    state.hosted = true;
    ui.footerRuntime.textContent = 'LazyDeploy';
  }

  syncAccountUI();

  if (state.hosted) {
    // Show the composer immediately; polling flips it to Connected as soon as
    // the loopback companion answers (every 3 seconds, no reload needed).
    if (ui.companionBannerCmd) ui.companionBannerCmd.textContent = companionCommand();
    if (ui.companionBannerEndpoint) ui.companionBannerEndpoint.textContent = `http://127.0.0.1:${companionPort()}`;
    if (ui.companionBanner) ui.companionBanner.hidden = false;
    if (ui.healthText) ui.healthText.textContent = 'Checking companion…';
    startCompanionPolling();
    try {
      await initializeAccount();
    } catch (error) {
      // Static/offline previews have no account backend; that should not add
      // a toast to the calm first screen.
      if (error?.status !== 404) toast(`Could not load your account: ${error.message}`, true);
    }
    return;
  }

  if (ui.healthPill) ui.healthPill.classList.add('is-offline');
  if (ui.healthText) ui.healthText.textContent = 'Browser scan';
  if (ui.companionBanner) ui.companionBanner.hidden = true;
}

function boot() {
  initLanding();
  wireEvents();
  resetLog();
  resetExplorer('project');
  setProgress(0, 'idle');
  setStep(1, { animate: false });
  syncAccountUI();
  processAuthLink();
  checkHealth();
}

boot();
