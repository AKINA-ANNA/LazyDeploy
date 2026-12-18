/**
 * Landing overview controller.
 *
 * Keeps the editorial landing page independent from the existing 5-step
 * console while handling view switching, the border-draw preloader, video
 * polish, scroll reveals and companion status.
 */

const SEEN_KEY = 'ld_seen';
const VIEW_TRANSITION_MS = 190;

function prefersReducedMotion() {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function hasSeenLanding() {
  try {
    return window.sessionStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markLandingSeen() {
  try {
    window.sessionStorage.setItem(SEEN_KEY, '1');
  } catch {
    // Session storage can be unavailable in private or embedded contexts.
  }
}

function explicitConsoleRequested() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('app') === '1') return true;
  } catch {
    // Fall through to the hash check.
  }
  return window.location.hash === '#app';
}

function setThemeColor(value) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', value);
}

function roundedFramePath(width, height) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const inset = Math.min(24, Math.max(10, Math.min(w, h) * 0.035));
  const radius = Math.min(30, Math.max(10, Math.min(w, h) * 0.075));
  const right = w - inset;
  const bottom = h - inset;
  const r = Math.min(radius, (right - inset) / 2, (bottom - inset) / 2);
  return [
    `M ${inset + r} ${inset}`,
    `H ${right - r}`,
    `A ${r} ${r} 0 0 1 ${right} ${inset + r}`,
    `V ${bottom - r}`,
    `A ${r} ${r} 0 0 1 ${right - r} ${bottom}`,
    `H ${inset + r}`,
    `A ${r} ${r} 0 0 1 ${inset} ${bottom - r}`,
    `V ${inset + r}`,
    `A ${r} ${r} 0 0 1 ${inset + r} ${inset}`,
    'Z',
  ].join(' ');
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  if (!copied) throw new Error('Clipboard unavailable.');
}

export function initLanding() {
  const landing = document.getElementById('landingView');
  const consoleView = document.getElementById('consoleView');
  if (!landing || !consoleView) return null;

  const root = document.documentElement;
  const preloader = document.getElementById('ldPreloader');
  const prePath = document.getElementById('ldPrePath');
  const preCount = document.getElementById('ldPreCount');
  const overviewBtn = document.getElementById('overview-btn');
  const copyBtn = document.getElementById('ldCopyCmd');
  const installCmd = document.getElementById('ldInstallCmd');
  const video = document.getElementById('ldDemoVideo');
  const videoFallback = document.getElementById('ldVideoFallback');
  const unmuteBtn = document.getElementById('ldUnmuteBtn');
  const companionDot = document.getElementById('ldCompanionStatus');
  const tiltEl = document.getElementById('ldVideoTilt');
  const hero = landing.querySelector('.ld-hero');

  let currentView = explicitConsoleRequested() ? 'console' : 'landing';
  let autoOpened = false;
  let userNavigated = false;
  let transitioning = false;
  let transitionTimer = 0;
  let preloaderToken = 0;
  let preloaderFrame = 0;
  let copyResetTimer = 0;
  let tiltFrame = 0;

  /* ------------------------------------------------------------------ */
  /* preloader                                                          */
  /* ------------------------------------------------------------------ */

  function updatePreloaderPath() {
    if (!prePath) return 0;
    prePath.setAttribute('d', roundedFramePath(window.innerWidth, window.innerHeight));
    let length = 0;
    try {
      length = prePath.getTotalLength();
    } catch {
      length = Math.max(window.innerWidth, window.innerHeight) * 4;
    }
    prePath.style.strokeDasharray = String(length);
    prePath.style.strokeDashoffset = String(length);
    return length;
  }

  function cancelPreloader() {
    preloaderToken += 1;
    if (preloaderFrame) window.cancelAnimationFrame(preloaderFrame);
    if (preloader) {
      preloader.classList.remove('is-active', 'is-done');
      preloader.hidden = true;
    }
    root.classList.remove('ld-boot-preloader');
  }

  function finishLandingEntry() {
    root.classList.remove('ld-boot-preloader');
    landing.classList.remove('is-entering');
    landing.classList.add('is-hero-ready');
    if (preloader) preloader.hidden = true;
  }

  function runPreloader() {
    if (!preloader || !prePath || !preCount) return Promise.resolve();
    const token = ++preloaderToken;
    const reduced = prefersReducedMotion();
    const duration = reduced ? 0 : 820;

    preloader.hidden = false;
    preloader.classList.remove('is-done');
    preloader.classList.add('is-active');
    root.classList.remove('ld-boot-preloader');
    landing.classList.add('is-entering');

    const length = updatePreloaderPath();
    prePath.style.transition = 'none';
    void prePath.getBoundingClientRect();

    if (duration > 0) {
      prePath.style.transition = `stroke-dashoffset ${duration}ms cubic-bezier(0.65, 0, 0.35, 1)`;
      window.requestAnimationFrame(() => {
        if (token !== preloaderToken) return;
        prePath.style.strokeDashoffset = '0';
      });
    } else {
      prePath.style.strokeDashoffset = '0';
    }

    const started = performance.now();
    return new Promise((resolve) => {
      const tick = (now) => {
        if (token !== preloaderToken) return;
        const progress = duration === 0 ? 1 : Math.min(1, (now - started) / duration);
        preCount.textContent = `${Math.round(progress * 100)}%`;
        if (progress < 1) {
          preloaderFrame = window.requestAnimationFrame(tick);
          return;
        }
        preCount.textContent = '100%';
        window.setTimeout(() => {
          if (token !== preloaderToken) return;
          preloader.classList.add('is-done');
          window.setTimeout(() => {
            if (token !== preloaderToken) return;
            preloader.hidden = true;
            preloader.classList.remove('is-active', 'is-done');
            resolve();
          }, duration === 0 ? 0 : 240);
        }, duration === 0 ? 0 : 60);
      };
      preloaderFrame = window.requestAnimationFrame(tick);
    });
  }

  /* ------------------------------------------------------------------ */
  /* view switching                                                     */
  /* ------------------------------------------------------------------ */

  function writeViewUrl(view) {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('app');
      if (view === 'console') {
        url.hash = 'app';
      } else if (url.hash === '#app') {
        url.hash = '';
      }
      window.history.replaceState(null, '', url);
    } catch {
      // URL updates are a convenience; view switching still works.
    }
  }

  function applyView(view, { enter = false, finishEntry = true } = {}) {
    currentView = view;
    window.clearTimeout(transitionTimer);

    if (view === 'console') {
      landing.hidden = true;
      landing.classList.remove('ld-view-leaving', 'ld-view-enter');
      consoleView.hidden = false;
      consoleView.classList.remove('ld-view-leaving');
      if (enter && !prefersReducedMotion()) {
        consoleView.classList.remove('ld-view-enter');
        void consoleView.offsetWidth;
        consoleView.classList.add('ld-view-enter');
        window.setTimeout(() => consoleView.classList.remove('ld-view-enter'), 420);
      } else {
        consoleView.classList.remove('ld-view-enter');
      }
      root.classList.remove('ld-landing-mode', 'ld-boot-console');
      setThemeColor('#eef1f7');
      window.scrollTo(0, 0);
      return;
    }

    consoleView.hidden = true;
    consoleView.classList.remove('ld-view-enter', 'ld-view-leaving');
    landing.hidden = false;
    landing.classList.remove('ld-view-leaving');
    if (enter && !prefersReducedMotion()) {
      landing.classList.remove('ld-view-enter');
      void landing.offsetWidth;
      landing.classList.add('ld-view-enter');
      window.setTimeout(() => landing.classList.remove('ld-view-enter'), 420);
    } else {
      landing.classList.remove('ld-view-enter');
    }
    root.classList.add('ld-landing-mode');
    root.classList.remove('ld-boot-console');
    setThemeColor('#070709');
    if (finishEntry) finishLandingEntry();
    window.scrollTo(0, 0);
  }

  function switchView(nextView, { instant = false, updateUrl = true, enter = true } = {}) {
    if (currentView === nextView || transitioning) return;

    if (nextView === 'console') {
      cancelPreloader();
      finishLandingEntry();
    }

    if (instant || prefersReducedMotion()) {
      applyView(nextView, { enter: false });
      if (updateUrl) writeViewUrl(nextView);
      return;
    }

    transitioning = true;
    const leaving = nextView === 'console' ? landing : consoleView;
    leaving.classList.add('ld-view-leaving');
    transitionTimer = window.setTimeout(() => {
      transitioning = false;
      applyView(nextView, { enter });
      if (updateUrl) writeViewUrl(nextView);
    }, VIEW_TRANSITION_MS);
  }

  function openConsoleFromUser() {
    userNavigated = true;
    autoOpened = true;
    switchView('console', { enter: true, updateUrl: true });
  }

  function showLandingFromUser() {
    userNavigated = true;
    autoOpened = true;
    switchView('landing', { enter: true, updateUrl: true });
    if (preloader) preloader.hidden = true;
  }

  /* ------------------------------------------------------------------ */
  /* companion status + launchCwd auto-entry                            */
  /* ------------------------------------------------------------------ */

  function handleCompanion(event) {
    const detail = event?.detail ?? {};
    const online = Boolean(detail.online);
    const health = detail.health ?? null;

    if (companionDot) {
      companionDot.dataset.state = online ? 'online' : 'offline';
      const label = online ? 'Local companion connected' : 'Local companion offline';
      companionDot.setAttribute('aria-label', label);
      companionDot.title = label;
    }

    const launchCwd = typeof health?.launchCwd === 'string' ? health.launchCwd.trim() : '';
    if (launchCwd && !autoOpened && !userNavigated && currentView === 'landing') {
      autoOpened = true;
      switchView('console', { instant: true, updateUrl: true, enter: false });
    }
  }

  /* ------------------------------------------------------------------ */
  /* reveal + video + interactions                                      */
  /* ------------------------------------------------------------------ */

  function initReveal() {
    const nodes = Array.from(landing.querySelectorAll('.ld-reveal'));
    if (prefersReducedMotion() || !('IntersectionObserver' in window)) {
      nodes.forEach((node) => node.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      },
      { threshold: 0.12, rootMargin: '0px 0px -6% 0px' },
    );
    nodes.forEach((node) => observer.observe(node));
  }

  function initVideo() {
    if (!video) return;
    const showFallback = () => {
      if (videoFallback) videoFallback.hidden = false;
      video.classList.add('is-unavailable');
      if (unmuteBtn) unmuteBtn.hidden = true;
    };
    const showVideo = () => {
      if (videoFallback) videoFallback.hidden = true;
      video.classList.remove('is-unavailable');
      if (unmuteBtn) unmuteBtn.hidden = false;
    };

    video.addEventListener('error', showFallback);
    video.addEventListener('loadeddata', showVideo);
    video.addEventListener('canplay', () => {
      showVideo();
      if (video.paused) video.play().catch(() => {});
    });
    if (video.error) showFallback();
    else if (video.readyState >= 2) showVideo();

    unmuteBtn?.addEventListener('click', () => {
      if (video.muted) {
        video.muted = false;
        video.volume = 1;
        try {
          video.currentTime = 0;
        } catch {
          // Metadata may not be ready yet.
        }
        const playback = video.play();
        if (playback?.catch) playback.catch(() => {});
        unmuteBtn.innerHTML = '<span aria-hidden="true">🔇</span> Mute Demo';
        unmuteBtn.setAttribute('aria-label', 'Mute demo');
      } else {
        video.muted = true;
        unmuteBtn.innerHTML = '<span aria-hidden="true">🔊</span> Unmute Demo';
        unmuteBtn.setAttribute('aria-label', 'Unmute demo');
      }
    });
  }

  function initTilt() {
    if (!hero || !tiltEl) return;
    if (prefersReducedMotion()) return;
    if (typeof window.matchMedia !== 'function') return;
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;

    hero.addEventListener('pointermove', (event) => {
      if (currentView !== 'landing') return;
      const rect = hero.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = (event.clientX - rect.left) / rect.width - 0.5;
      const y = (event.clientY - rect.top) / rect.height - 0.5;
      window.cancelAnimationFrame(tiltFrame);
      tiltFrame = window.requestAnimationFrame(() => {
        tiltEl.style.setProperty('--ld-ry', `${(x * 7).toFixed(2)}deg`);
        tiltEl.style.setProperty('--ld-rx', `${(-y * 6).toFixed(2)}deg`);
      });
    });
    hero.addEventListener('pointerleave', () => {
      tiltEl.style.setProperty('--ld-ry', '0deg');
      tiltEl.style.setProperty('--ld-rx', '0deg');
    });
  }

  function initCopy() {
    copyBtn?.addEventListener('click', async () => {
      const text = installCmd?.textContent?.trim() || 'npx lazydeploy-ai';
      try {
        await copyToClipboard(text);
        copyBtn.textContent = 'Copied!';
        copyBtn.classList.add('is-copied');
      } catch {
        copyBtn.textContent = 'Press Ctrl+C';
      }
      window.clearTimeout(copyResetTimer);
      copyResetTimer = window.setTimeout(() => {
        copyBtn.textContent = 'Copy';
        copyBtn.classList.remove('is-copied');
      }, 1700);
    });
  }

  function initEvents() {
    landing.querySelectorAll('[data-enter-console]').forEach((button) => {
      button.addEventListener('click', openConsoleFromUser);
    });
    overviewBtn?.addEventListener('click', showLandingFromUser);

    document.addEventListener('lazydeploy:companion', handleCompanion);

    window.addEventListener('resize', () => {
      if (!preloader?.hidden && preloader?.classList.contains('is-active')) {
        updatePreloaderPath();
      }
    });

    window.addEventListener('hashchange', () => {
      if (window.location.hash === '#app' && currentView === 'landing') {
        userNavigated = true;
        autoOpened = true;
        switchView('console', { instant: false, enter: true, updateUrl: false });
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* boot                                                               */
  /* ------------------------------------------------------------------ */

  initEvents();
  initReveal();
  initVideo();
  initTilt();
  initCopy();

  if (explicitConsoleRequested()) {
    autoOpened = true;
    cancelPreloader();
    root.classList.remove('ld-landing-mode');
    applyView('console', { enter: false });
    return { openConsole: openConsoleFromUser, showLanding: showLandingFromUser };
  }

  root.classList.remove('ld-boot-console');
  applyView('landing', { enter: false, finishEntry: false });

  if (prefersReducedMotion() || hasSeenLanding()) {
    cancelPreloader();
    finishLandingEntry();
  } else {
    markLandingSeen();
    runPreloader().then(() => {
      if (currentView === 'landing') finishLandingEntry();
    });
  }

  return { openConsole: openConsoleFromUser, showLanding: showLandingFromUser };
}
