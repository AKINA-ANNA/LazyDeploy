import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (rel) => readFile(new URL(rel, root), 'utf8');

test('landing overview stays separate from the five-step console and carries SEO metadata', async () => {
  const html = await read('public/index.html');
  const landingIndex = html.indexOf('id="landingView"');
  const consoleIndex = html.indexOf('id="consoleView"');
  assert.ok(landingIndex > 0);
  assert.ok(consoleIndex > landingIndex, 'landing view should precede the console view');
  assert.match(html, /<title>LazyDeploy AI — Drop a folder\. Ship to the cloud\.<\/title>/);
  assert.match(html, /property="og:title" content="LazyDeploy AI — Drop a folder\. Ship to the cloud\."/);
  assert.match(html, /property="og:image" content="https:\/\/lazydeploy\.pages\.dev\/logo\.png"/);
  assert.match(html, /name="description" content="Drop a folder\. Ship to the cloud\./);
  assert.match(html, /rel="icon" type="image\/png" href="\/logo\.png"/);

  for (const id of [
    'ldPreloader',
    'ldPrePath',
    'ldPreCount',
    'ldCompanionStatus',
    'ldDemoVideo',
    'ldUnmuteBtn',
    'ldCopyCmd',
    'ldInstallCmd',
    'overview-btn',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing landing control ${id}`);
  }

  assert.match(html, /id="ldDemoVideo"[\s\S]*?src="\/video\.mp4"[\s\S]*?autoplay[\s\S]*?loop[\s\S]*?muted[\s\S]*?playsinline[\s\S]*?controls/);
  assert.match(html, /“5 Steps to deploy”/);
  assert.equal((html.match(/class="ld-journey-row(?: is-reversed)? ld-reveal"/g) ?? []).length, 3);
  assert.equal((html.match(/class="ld-journey-shot"/g) ?? []).length, 3);
  assert.doesNotMatch(html, /class="ld-step-card/);
  assert.match(html, /<strong>Local-first by design:<\/strong>/);
  assert.match(html, /Browsers can’t run npm builds or provider CLIs/);
  assert.match(html, /<code>npx lazydeploy-ai<\/code> in your terminal \(requires Node\.js\)/);
  assert.match(html, /When you approve a deployment, your chosen host receives the output/);
  assert.match(html, /class="ld-local-flow"[\s\S]*?role="img"/);
  assert.equal((html.match(/class="ld-flow-node(?: ld-flow-node-local)?"/g) ?? []).length, 3);
  assert.equal((html.match(/class="ld-flow-arrow"/g) ?? []).length, 2);
  assert.match(html, /href="#ld-guide">Steps<\/a>/);
  assert.doesNotMatch(html, /href="#ld-demo">Demo<\/a>/);
  for (const asset of [
    'public/video.mp4',
    'public/screenshots/choose-project.png',
    'public/screenshots/project-review.png',
    'public/screenshots/host-match.png',
  ]) {
    const info = await stat(new URL(asset, root));
    assert.ok(info.size > 0, `missing landing asset ${asset}`);
  }
  assert.match(html, /<script src="\/js\/view-boot\.js"><\/script>/);
  assert.match(html, /<span class="ld-companion" id="ldCompanionStatus"/);
  assert.equal((html.match(/data-enter-console/g) ?? []).length, 4);
  assert.equal((html.match(/class="ld-feature-card /g) ?? []).length, 3);
  assert.equal((html.match(/class="ld-host-badge"/g) ?? []).length, 8);
  assert.match(html, /Zero Servers\./);
  assert.match(html, /Sometimes the laziest is the smartest way\./);
  assert.match(html, /id="overview-btn">← Overview/);
});

test('landing boot script and controller implement view bypass, preloader and companion handoff', async () => {
  const boot = await read('public/js/view-boot.js');
  assert.match(boot, /params\.get\('app'\) === '1'/);
  assert.match(boot, /location\.hash === '#app'/);
  assert.match(boot, /sessionStorage\.getItem\('ld_seen'\)/);
  assert.match(boot, /ld-boot-console/);
  assert.match(boot, /ld-boot-preloader/);

  const landing = await read('public/js/landing.js');
  assert.match(landing, /export function initLanding/);
  assert.match(landing, /strokeDashoffset/);
  assert.match(landing, /IntersectionObserver/);
  assert.match(landing, /pointermove/);
  assert.match(landing, /lazydeploy:companion/);
  assert.match(landing, /launchCwd/);
  assert.match(landing, /data-enter-console/);
  assert.match(landing, /prefers-reduced-motion/);

  const app = await read('public/js/app.js');
  assert.match(app, /import \{ initLanding \} from '\.\/landing\.js'/);
  assert.match(app, /lazydeploy:companion/);
  assert.match(app, /initLanding\(\);/);
});
