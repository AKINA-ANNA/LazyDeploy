/**
 * Recommendation reveal for step four.
 *
 * The payload comes from POST /api/search-hosts. Provider copy is treated as
 * plain text; the only URLs we emit are validated http(s) links.
 */

import { clear, el } from './dom.js';

function safeHref(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function externalLink(href, className, ...children) {
  const safe = safeHref(href);
  if (!safe) return el('span', { class: className }, ...children);
  return el('a', { class: className, href: safe, target: '_blank', rel: 'noopener noreferrer' }, ...children);
}

function sourceLinks(sources) {
  const valid = (Array.isArray(sources) ? sources : []).filter((source) => safeHref(source?.url));
  if (valid.length === 0) return null;

  return el(
    'div',
    { class: 'source-block' },
    el('p', { class: 'source-label' }, 'From the search'),
    el(
      'ul',
      { class: 'source-list' },
      ...valid.slice(0, 4).map((source) =>
        el(
          'li',
          {},
          externalLink(source.url, 'source-link', source.title || new URL(source.url).hostname),
        ),
      ),
    ),
  );
}

function webPickRows(picks, onSelect) {
  const rows = (Array.isArray(picks) ? picks : []).filter((pick) => pick?.name);
  if (rows.length === 0) return null;

  return el(
    'div',
    { class: 'alts' },
    el('p', { class: 'alts-label' }, 'New on the radar'),
    el(
      'ul',
      { class: 'alt-list' },
      ...rows.slice(0, 3).map((pick) =>
        el(
          'li',
          { class: 'alt-item' },
          el(
            'button',
            {
              class: 'alt-row',
              type: 'button',
              'aria-label': `Choose ${pick.name} and continue to launch`,
              onclick: () => onSelect?.(pick),
            },
            el('span', { class: 'alt-name' }, pick.name),
            el('span', { class: 'alt-badge' }, pick.badge || 'Web find'),
            el('span', { class: 'alt-score' }, `${pick.score}%`),
          ),
          externalLink(
            pick.site,
            'alt-open',
            'Open',
            el('span', { 'aria-hidden': 'true' }, '↗'),
          ),
        ),
      ),
    ),
  );
}

function alternativeRows(alternatives, onSelect) {
  const rows = (Array.isArray(alternatives) ? alternatives : []).filter(Boolean);
  if (rows.length === 0) return null;

  return el(
    'div',
    { class: 'alts' },
    el('p', { class: 'alts-label' }, 'Also worth a look'),
    el(
      'ul',
      { class: 'alt-list' },
      ...rows.slice(0, 4).map((alt) => {
        return el(
          'li',
          { class: 'alt-item' },
          el(
            'button',
            {
              class: 'alt-row',
              type: 'button',
              'aria-label': `Choose ${alt.name} and continue to launch`,
              onclick: () => onSelect?.(alt),
            },
            el('span', { class: 'alt-name' }, alt.name),
            el('span', { class: 'alt-badge' }, alt.badge || 'Host'),
            el('span', { class: 'alt-score' }, `${alt.score}%`),
          ),
          externalLink(
            alt.site,
            'alt-open',
            'Open',
            el('span', { 'aria-hidden': 'true' }, '↗'),
          ),
        );
      }),
    ),
  );
}

/**
 * @param {HTMLElement} container
 * @param {object} payload
 * @param {{ onRetry?: () => void, onSelect?: (host: object) => void }} [options]
 */
export function renderRecommendation(container, payload, { onRetry, onSelect } = {}) {
  if (!container) return null;
  clear(container);

  const rec = payload?.recommendation;
  if (!rec) return null;

  const chips = [];
  if (rec.hiddenGem) chips.push(el('span', { class: 'chip chip-gem' }, 'Hidden gem'));
  if (rec.discovered) chips.push(el('span', { class: 'chip' }, 'Found on the web'));
  chips.push(el('span', { class: 'chip' }, payload.webSearched ? 'Live web search' : 'Curated search'));

  const card = el(
    'article',
    { class: 'reveal glass' },
    el(
      'header',
      { class: 'reveal-top' },
      el('p', { class: 'eyebrow' }, 'Your best match'),
      el('div', { class: 'chip-row' }, ...chips),
    ),
    el(
      'div',
      { class: 'reveal-hero' },
      el(
        'div',
        { class: 'reveal-name' },
        el('h3', { tabindex: '-1' }, rec.name),
        externalLink(rec.site, 'host-domain', rec.domain),
      ),
      el(
        'div',
        { class: 'host-score' },
        el('strong', {}, String(rec.score)),
        el('small', {}, '% fit'),
      ),
    ),
    el('p', { class: 'host-why' }, rec.why),
    el(
      'div',
      { class: 'host-badges' },
      ...(rec.badges ?? []).map((badge) => el('span', { class: 'badge badge-soft' }, badge)),
    ),
    el('p', { class: 'host-summary' }, rec.summary),
    sourceLinks(rec.sources?.length ? rec.sources : payload.sources),
    payload.webAnswer
      ? el(
          'blockquote',
          { class: 'web-answer' },
          el('p', {}, payload.webAnswer),
          el('cite', {}, 'Tavily search summary'),
        )
      : null,
    webPickRows(payload.webPicks, onSelect),
    alternativeRows(payload.alternatives, onSelect),
    payload.notice ? el('p', { class: 'reveal-note' }, payload.notice) : null,
    el(
      'footer',
      { class: 'reveal-foot' },
      el(
        'div',
        { class: 'reveal-actions' },
        externalLink(rec.site, 'alt-open host-open', 'Open site', el('span', { 'aria-hidden': 'true' }, '↗')),
        el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => onRetry?.() }, 'Search again'),
      ),
      el('p', { class: 'reveal-fine' }, 'Scores combine your answers, the project signals and current search results. Always check the free-tier limits before shipping.'),
    ),
  );

  container.append(card);
  container.hidden = false;

  card.querySelector('h3')?.focus({ preventScroll: true });

  const reveal = () => card.classList.add('is-visible');
  requestAnimationFrame(() => {
    requestAnimationFrame(reveal);
  });
  window.setTimeout(reveal, 420);

  return card;
}
