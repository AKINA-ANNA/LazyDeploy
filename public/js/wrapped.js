/**
 * The market-reachability "wrapped" report.
 *
 * Three quiet slides: the score, what is working, and what to tighten before
 * launch. Everything is derived from the inspector report — no LLM, no net.
 */

import { $, clear, el } from './dom.js';

const reduceMotion = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const SLIDE_LABELS = ['Readiness score', 'What is working', 'Before launch'];

let current = 0;
let slides = [];
let dots = [];
let reachData = null;
let scorePlayed = false;
let barTimer = 0;

function slideShell(index, ...children) {
  return el('article', { class: 'wrapped-slide', 'data-slide': String(index), role: 'group', 'aria-roledescription': 'slide' }, ...children);
}

function scoreSlide(reach) {
  return slideShell(
    0,
    el('p', { class: 'ws-kicker' }, `Observed launch readiness · ${new Date().getFullYear()}`),
    el(
      'div',
      { class: 'ws-category' },
      el('span', { class: 'ws-pill' }, reach.category.label),
      el('span', { class: 'ws-heat' }, reach.category.confidence >= 2 ? 'clear category match' : 'tentative category match'),
    ),
    el(
      'div',
      { class: 'ws-score-row' },
      el(
        'div',
        { class: 'ws-score-wrap' },
        el('span', { class: 'ws-score', id: 'reach-score' }, '0'),
        el('span', { class: 'ws-denom' }, '/100'),
      ),
      el('span', { class: 'ws-grade' }, reach.grade),
    ),
    el('p', { class: 'ws-summary' }, reach.summary),
    el('p', { class: 'ws-fine' }, 'This score is a rough guide based on the files we could read.'),
  );
}

function workingSlide(reach) {
  return slideShell(
    1,
    el('p', { class: 'ws-kicker' }, 'What is working'),
    el('h3', { class: 'ws-title' }, `${reach.category.label}, for ${reach.category.audience}.`),
    el(
      'div',
      { class: 'ws-bars' },
      ...reach.dimensions.map((dimension) =>
        el(
          'div',
          { class: 'ws-bar', 'data-dimension': dimension.key },
          el(
            'div',
            { class: 'ws-bar-head' },
            el('span', {}, dimension.label),
            el('strong', {}, dimension.score === null ? 'N/A' : String(dimension.score)),
          ),
          el('div', { class: 'ws-track' }, el('i', { class: 'ws-fill', 'data-score': dimension.score === null ? '0' : String(dimension.score) })),
          el('p', { class: 'ws-bar-note' }, dimension.note),
        ),
      ),
    ),
    el(
      'ul',
      { class: 'ws-strengths' },
      ...reach.strengths.map((strength) => el('li', {}, strength)),
    ),
  );
}

function gapsSlide(reach) {
  const recommendationItems = reach.recommendations.map((recommendation, index) => {
    const detailId = `ws-gap-detail-${index + 1}`;
    const detail = el('p', { class: 'ws-gap-detail', id: detailId, hidden: true }, recommendation.detail);
    const toggle = el(
      'button',
      {
        class: 'ws-gap-toggle',
        type: 'button',
        'aria-expanded': 'false',
        'aria-controls': detailId,
        onclick: (event) => {
          const button = event.currentTarget;
          const expanded = button.getAttribute('aria-expanded') === 'true';
          detail.hidden = expanded;
          button.setAttribute('aria-expanded', String(!expanded));
          button.textContent = expanded ? 'Show me how' : 'Hide details';
        },
      },
      'Show me how',
    );

    return el(
      'li',
      {},
      el('span', { class: 'ws-gap-num' }, String(index + 1).padStart(2, '0')),
      el('div', { class: 'ws-gap-content' }, el('p', { class: 'ws-gap-text' }, recommendation.text), toggle, detail),
    );
  });

  return slideShell(
    2,
    el('p', { class: 'ws-kicker' }, 'Before launch'),
    el('h3', { class: 'ws-title' }, 'A few things to improve before launch.'),
    el('ol', { class: 'ws-gaps' }, ...recommendationItems),
    el(
      'p',
      { class: 'ws-final' },
      reach.score >= 80
        ? 'Nice work. Check these last few things before you launch.'
        : reach.score >= 62
          ? 'Fix these next to make your launch stronger.'
          : 'Start with the first item. It is the most useful next step.',
    ),
    el('p', { class: 'ws-fine' }, 'We only checked files in this folder. Some setup may live elsewhere.'),
  );
}

function paintScore(target, value) {
  const duration = reduceMotion() ? 0 : 1100;
  const started = performance.now();
  const easing = (t) => 1 - Math.pow(1 - t, 3);

  if (duration === 0) {
    target.textContent = String(value);
    return;
  }

  const finish = () => {
    if (target.textContent !== String(value)) target.textContent = String(value);
  };

  const tick = (now) => {
    const progress = Math.min(1, (now - started) / duration);
    target.textContent = String(Math.round(value * easing(progress)));
    if (progress < 1) requestAnimationFrame(tick);
    else finish();
  };
  requestAnimationFrame(tick);
  setTimeout(finish, duration + 250);
}

function fillBars(slide) {
  if (!slide) return;
  clearTimeout(barTimer);
  const fills = [...slide.querySelectorAll('.ws-fill')];

  for (const fill of fills) fill.style.width = '0%';

  barTimer = window.setTimeout(
    () => {
      for (const fill of fills) fill.style.width = `${fill.dataset.score}%`;
    },
    reduceMotion() ? 0 : 140,
  );
}

function updateDots() {
  dots.forEach((dot, index) => {
    const active = index === current;
    dot.classList.toggle('is-active', active);
    dot.setAttribute('aria-selected', String(active));
    dot.tabIndex = active ? 0 : -1;
  });
}

function show(index, { animate = true } = {}) {
  const bounded = Math.max(0, Math.min(slides.length - 1, index));
  current = bounded;

  slides.forEach((slide, slideIndex) => {
    slide.classList.toggle('is-active', slideIndex === bounded);
    slide.classList.toggle('is-before', slideIndex < bounded);
    slide.classList.toggle('is-after', slideIndex > bounded);
    slide.setAttribute('aria-hidden', String(slideIndex !== bounded));
  });

  updateDots();

  const prev = $('#wrapped-prev');
  const next = $('#wrapped-next');
  if (prev) prev.disabled = bounded === 0;
  if (next) next.disabled = bounded === slides.length - 1;

  const active = slides[bounded];
  if (!active) return;

  if (bounded === 0 && animate && !scorePlayed) {
    scorePlayed = true;
    const target = $('#reach-score');
    if (target && reachData) paintScore(target, reachData.score);
  }

  if (bounded === 1) fillBars(active);
}

function buildDots() {
  const container = $('#wrapped-dots');
  if (!container) return;
  clear(container);
  dots = slides.map((_, index) => {
    const dot = el('button', {
      class: 'wrapped-dot',
      type: 'button',
      role: 'tab',
      'aria-label': `Slide ${index + 1}: ${SLIDE_LABELS[index] ?? ''}`,
      onclick: () => show(index),
    });
    container.append(dot);
    return dot;
  });
}

/**
 * Render the wrapped report and play the score animation.
 *
 * @param {ReturnType<import('./marketScore.js').scoreMarketReach>} reach
 * @param {{ animate?: boolean }} [options]
 */
export function initWrapped(reach, { animate = true } = {}) {
  const container = $('#wrapped-slides');
  if (!container) return;

  reachData = reach;
  scorePlayed = false;
  current = 0;

  clear(container);
  slides = [scoreSlide(reach), workingSlide(reach), gapsSlide(reach)];
  const fragment = document.createDocumentFragment();
  for (const slide of slides) fragment.append(slide);
  container.append(fragment);

  buildDots();

  const prev = $('#wrapped-prev');
  const next = $('#wrapped-next');
  if (prev) prev.onclick = () => show(current - 1);
  if (next) next.onclick = () => show(current + 1);

  const root = $('#wrapped');
  if (root && !root.dataset.wired) {
    root.dataset.wired = 'true';
    root.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        show(current - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        show(current + 1);
      }
    });
  }

  show(0, { animate });

  if (!animate) {
    const target = $('#reach-score');
    if (target) target.textContent = String(reach.score);
    scorePlayed = true;
  }
}

export function goToWrappedSlide(index) {
  show(index);
}
