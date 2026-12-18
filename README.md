<!-- Place your final transparent mascot at ./public/logo.png (same filename). -->
<p align="center">
  <img src="./public/logo.png" alt="LazyDeploy mascot" width="128" />
</p>

<h1 align="center">LazyDeploy</h1>

<p align="center">
  <strong>Calm, local-first deploys.</strong><br />
  Inspect a project, find the host that fits, and launch it — without Docker.
</p>

<p align="center">
  <a href="https://lazydeploy.pages.dev/">Live UI</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#privacy--security">Privacy</a>
</p>

---

## Quick start

**Live overview:** <https://lazydeploy.pages.dev/>  
**Console (skip overview):** <https://lazydeploy.pages.dev/?app=1>

Run the local companion from inside the project you want to inspect and deploy:

```bash
npx lazydeploy-ai
```

The command starts a loopback companion on `127.0.0.1:4322`, opens the hosted console with `?app=1`, and exposes the folder you ran it from as the one-click **Current folder** pick. The root URL shows the landing overview first; local `/api/health` with a `launchCwd`, `?app=1` and `#app` open the console directly, and **← Overview** in the console header returns to the landing page.

```text
npx lazydeploy-ai [project-path] [options]

Options
  --local          Open the local console instead of https://lazydeploy.pages.dev/?app=1
  --no-open        Start the companion without opening a browser tab
  --port <number>  Companion port (default 4322)
  --help, -h       Show usage
```

- `project-path` is optional and defaults to the folder where you ran the command.
- If the companion is already running on the port, LazyDeploy prints `LazyDeploy companion is already running` and opens the wizard instead of crashing with `EADDRINUSE`.
- `node server.js [project-path] [--port 4322] [--open]` boots the same local companion directly.
- `--local --port 4322` opens `http://127.0.0.1:4322/`; `--port` on the hosted wizard uses `?companion=<port>` automatically.
- Requires **Node.js 18 or newer**. Runtime dependencies: none.

```bash
# Clone and start directly
npm start                      # node server.js
npm test                       # inspector, deployer, server and frontend checks
```

---

## The wizard

| Step | What happens |
| --- | --- |
| **01 · Choose** | Pick or drop one project folder. When the companion was started in a project, a **Current folder** card offers a one-click scan. |
| **02 · Scan** | The browser maps the file tree and reads manifests, environment-variable names and launch-readiness signals. Project files are not uploaded. |
| **03 · Read** | A collapsible **Project Doctor**, a three-slide market-reach wrapped report, stack, counts, project tree, manifests and referenced env-var names. |
| **04 · Host** | Three short hosting questions, a local catalogue ranking, and optional live web enrichment. Results stay on this page; a **Continue to launch** card leads to its own page. |
| **05 · Launch** | A dedicated launch page with its own reveal animation, flight-plan runway, companion status, one-click CLI sign-in/deploy, paywall pause/resume, and an expandable advanced companion pairing flow. |

The desktop stepper shows all five steps; reduced-motion preferences disable non-essential animations.

---

## How it works

LazyDeploy is a **hybrid**: a static-friendly hosted wizard plus a small loopback-only Node companion.

```text
Hosted UI  (https://lazydeploy.pages.dev/)
   │
   │  browser inspection — files stay on your device
   │  Companion requests → http://127.0.0.1:4322/api/*
   ▼
Local companion  (bin/cli.js → server.js, 127.0.0.1 only)
   │
   ├─ Module 1 · Inspector (Node + browser)
   ├─ Module 2 · Smart Rules, Project Doctor, optional live web search
   └─ Module 3 · Provider CLI auth, local builds, upload and deploy
   ▼
Cloudflare Pages · Netlify · Vercel · Railway
```

The hosted page polls `http://127.0.0.1:4322/api/health` every **3 seconds**. While the companion is offline it shows a **Connect your local companion to build & deploy** card with a copyable command. As soon as the companion starts, the status pill flips to **Companion Connected**, the card disappears and any `launchCwd` from the companion becomes a one-click folder pick.

Package files are always resolved from `server.js` / `import.meta.url`, never from the caller's working directory. The current directory is used only to locate the user's project, and `GET /api/health` returns `launchCwd` only when it points outside LazyDeploy's own package tree (or was supplied by the CLI).

### Module 1 · Inspector

- **Browser inspector** (`public/js/browserInspector.js`) mirrors the Node inspector so hosted scanning needs no server round-trip.
- **Node inspector** (`src/inspector/index.js`) exposes `inspectProject(folder)` and streams progress for the local companion.
- Both skip dependency folders, VCS metadata, build output and secret files, and report environment variables **by name only**.

Output contract:

```js
{
  rootPath: '/path/to/project',
  fileTree: 'my-app/\n├── index.html\n└── src/\n    └── main.js',
  manifests: [{ filename: 'package.json', path: 'package.json', content: '{...}' }],
  detectedEnvVars: ['VITE_API_URL'],
  localRuntimes: { nodeVersion: 'v22.x', hasPython: false, packageManager: 'npm' },
  hasGitIgnore: true,
  hasEnvFile: false
}
```

### Module 2 · Smart Rules / optional AI + Project Doctor

- **Smart Rules** — a 23-provider hosting catalogue ranked locally for the project type and your answers: budget, audience region and priorities. Scoring accounts for free tiers, database/runtime needs, SPA rewrite support, backend fit and portfolio/static patterns.
- **Optional AI / live web enrichment** — set `TAVILY_API_KEY` on the companion (or as a Cloudflare Pages secret for the hosted API) to look beyond the curated catalogue and surface new hosts under **New on the radar**. Without a key, search stays off with the notice `Live web search is off (no TAVILY_API_KEY). Showing curated matches instead.` and curated recommendations still work.
- **Project Doctor** — local, deterministic deployment-health checks and a launch-readiness score: static vs. backend signals, missing SPA fallbacks, framework/build hints, referenced env vars and `.env` safety guidance. Nothing is sent to an AI service to run these checks.

When web search is enabled, only a couple of short host-search phrases derived from the project category and general preferences leave the machine — never file contents, manifests, the project name or env values.

### Module 3 · One-click CLI deploys

Supported automated providers:

| Provider | Sign-in / credentials | Notes |
| --- | --- | --- |
| **Cloudflare Pages** | Official Wrangler CLI browser login | Direct static uploads can pass through the same-origin Cloudflare Pages Function or local companion; larger projects build locally and deploy via Wrangler. |
| **Netlify** | Official Netlify CLI browser login | Creates or reuses a site; builds locally when needed; supports direct static upload. |
| **Vercel** | Official Vercel CLI browser login | Deploys builds or static output; supports team selection. |
| **Railway** | Official Railway CLI login | Builds on Railway; supports **billing paywall pause and resume** without losing deployment state. |
| Render | Official Render CLI login (`render login`) or `RENDER_API_KEY` | Pushes the local source to GitHub, generates `render.yaml`, and creates a static site or web service through the Render API. If no API key is stored, returns a Render Blueprint URL to finish creating the service. |

- **One-click flow** on the Launch page detects the companion, checks provider sign-in, runs the provider CLI through a streaming connection, redacts secrets from logs, and shows a live deploy terminal.
- **Paywall pause/resume** — if a provider reports a billing requirement, the deployment pauses with a card linking to that provider's billing page. After adding billing, **Billing Added — Resume Deploy** continues the same job.
- **Advanced flow** (expandable on the Launch page, or use **Advanced: paste token manually** for a manual token uploader): pair with the companion using the one-time code printed at startup to review build plans, environment variables, trust confirmation and provider consent before deploying.
- Static HTML/CSS/JS sites can also upload directly from the hosted page to Cloudflare Pages, Netlify or Vercel with a provider API token. Tokens are held in memory only and never saved.

---

## Privacy & security

- **Local by default.** Scanning and host ranking happen in your browser. The companion binds to `127.0.0.1` only and rejects non-local `Host` headers.
- **`.env` files are never read.** The inspector skips `.env`, `.env.*`, key and credential files. It records environment variable **names** from source/config templates and returns only the boolean `hasEnvFile`.
- **No project content in the DOM via HTML injection.** Scanned filenames, manifests, logs and provider text are rendered with `textContent`.
- **Strict browser policy.** The served app and hosted headers set a strict Content-Security-Policy, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, a strict referrer policy and a restrictive permissions policy. Static serving is confined to `public/` plus a small allowlist of shared inspector modules.
- **Strict CORS for companion routes.** Deployer and inspector APIs accept only the local wizard origin, `lazydeploy.pages.dev` (and its preview subdomains), or exact HTTPS origins you explicitly add to `LAZYDEPLOY_ALLOWED_ORIGINS`.
- **Project content stays local.** The hosted page sends only health checks and deployment requests/paths to the loopback companion. The companion reads your project on your machine; the hosted page never uploads file trees, manifest text, env values or absolute paths to LazyDeploy's backend.
- **Direct static uploads are explicit.** If you choose the browser-only static upload path, the selected public files and provider token go only to Cloudflare Pages (via the same-origin Pages Function or local companion forwarding endpoint), Netlify or Vercel for that upload.
- **Optional account saves.** Signing in enables saved scans. A saved report stores only a short summary (project type, scores, selected host recommendation and timestamp) in Cloudflare D1; account identity is handled by Firebase Authentication or Google OAuth. The local wizard proxies these account calls to the hosted account service through loopback and rewrites the session cookie for local HTTP without exposing it to page scripts. Email sign-in and saved reports work from both the hosted and local wizard; Continue with Google starts the hosted Google OAuth flow. Saved reports can be listed and deleted by their owner.
- **Secrets in memory.** CLI tokens, API tokens and deployment env values are used for the active operation, redacted from streamed logs where possible and cleared when the operation finishes. Put runtime secrets in the hosting provider's own settings; only variables with public prefixes such as `VITE_`, `NEXT_PUBLIC_` and `REACT_APP_` belong in browser build output.
- **Reduced motion.** All non-essential animation is disabled under `prefers-reduced-motion: reduce`.

---

## Configuration

| Variable | Used by | Purpose |
| --- | --- | --- |
| `TAVILY_API_KEY` | Companion server or Cloudflare Pages Functions | Enables optional live host web search. Server-side only. |
| `LAZYDEPLOY_ALLOWED_ORIGINS` | Companion server | Comma-separated exact HTTPS origins allowed to call deployer/inspector routes in addition to `lazydeploy.pages.dev`. |
| `LAZYDEPLOY_ACCOUNT_ORIGIN` | Companion server | Optional account-service origin for self-hosting; defaults to `https://lazydeploy.pages.dev`. Loopback HTTP origins are accepted for local testing. |
| `GITHUB_CLIENT_ID` | Companion server | Optional override for the built-in GitHub Device Flow client ID. |
| `PORT` | `node server.js` | Default port fallback when `--port` is not passed. |

Hosted components (Cloudflare Pages Functions, D1 and Firebase Auth) are configured through Wrangler bindings; see `wrangler.toml` and `migrations/`.

### GitHub Pages device login

GitHub Pages deployment does not require the `gh` executable or extra environment setup. LazyDeploy uses its built-in public Device Flow client ID by default. You can override it with `GITHUB_CLIENT_ID` if you use your own GitHub OAuth App with **Device Flow** enabled:

```bash
GITHUB_CLIENT_ID=your-oauth-app-client-id npm start
```

The client ID is public; do not put an OAuth client secret in the browser or project. GitHub Device Flow does not use a redirect callback. LazyDeploy keeps the resulting access token in companion-process memory and uses GitHub's REST API to create/update a public repository and publish its static output to the `gh-pages` branch. Restarting the companion clears that session.

### “5 Steps to deploy” to Cloudflare Pages

1. **Prepare the project.** Use Node.js 18 or newer, clone this repository, and install its Wrangler development dependency:

   ```bash
   npm install
   ```

2. **Sign in to Cloudflare.** Wrangler opens its official sign-in flow; complete it once for this machine:

   ```bash
   npx wrangler login
   ```

3. **Check the Pages configuration.** `wrangler.toml` sets the project name to `lazydeploy`, publishes `dist/`, and declares the D1 binding. Configure any additional Pages secrets or bindings your environment needs in the Cloudflare dashboard.

4. **Run checks and build the site.**

   ```bash
   npm test
   npm run build:pages
   ```

5. **Publish and verify.** Deploy the generated `dist/` folder, then open the Pages URL printed by Wrangler:

   ```bash
   npm run deploy:pages
   ```

   The deploy script builds `dist/` again before publishing, so it is safe to run on its own after the checks pass.

---

## Project layout

```text
bin/cli.js           executable npx entry point
server.js            local companion server (exports startServer)
public/              wizard UI and assets: index.html, styles.css, js/, video.mp4, screenshots/
src/inspector/       Node inspector, host catalogue, scoring and tests
src/deployer/        auth manager, providers, build runner, engine and tests
functions/           Cloudflare Pages Functions (health, auth, reports, static deploy)
migrations/          D1 schema migrations
scripts/build-pages.js  builds dist/ for Cloudflare Pages
wrangler.toml        Pages project configuration
```

## License

[MIT](./LICENSE)
