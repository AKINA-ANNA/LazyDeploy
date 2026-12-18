const SECRET_LITERAL =
  /\b(?:api[_-]?key|client[_-]?secret|secret(?:[_-]?key)?|password|token|private[_-]?key|database[_-]?url|connection[_-]?string)\b\s*[:=]\s*(['"])([^'"]{12,})\1/i;
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i;
const PLACEHOLDER =
  /^(?:example|sample|placeholder|your(?:[_ -][\w -]+)?|change[_ -]?me|replace[_ -]?me|process\.env(?:\.\w+)?|import\.meta\.env(?:\.\w+)?|\$\{[^}]+\})$/i;
const LOCAL_ADDRESS = /\b(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::\d+)?\b/i;
const NODE_PORT = /\b(?:[A-Za-z_$][\w$]*\.)?listen\s*\(\s*(\d{2,5})\b/i;
const PYTHON_PORT =
  /\b(?:app|application|uvicorn)\.run\s*\((?:[^)\n]*?\bport\s*=\s*|\s*)(\d{2,5})\b/i;
const GO_PORT = /\bhttp\.ListenAndServe\s*\(\s*['"]:\d{2,5}['"]/i;
const FIXED_PORT_VARIABLE =
  /\b(?:const|let|var)\s+(?:PORT|port)\s*=\s*(\d{2,5})\b/;
const SERVER_LISTENER = /\.listen\s*\(\s*(?:PORT|port)\s*\)/i;
const PORT_FROM_ENV =
  /process\.env\.PORT|os\.(?:getenv|Getenv)\s*\(\s*['"]PORT['"]|os\.environ(?:\.get\s*\(\s*['"]PORT['"]|\s*\[\s*['"]PORT['"])/i;
const CLIENT_ROUTER =
  /\b(?:BrowserRouter|createBrowserRouter|RouterProvider|createWebHistory|createRouter|useRoutes)\b|history\.pushState|window\.onpopstate\b/i;
const HASH_ROUTER = /\bHashRouter\b|createWebHashHistory\b/i;
const SOURCE_TEST_PATH = /(?:^|\/)(?:__tests__|tests?|fixtures?)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;
const DATABASE_FILE = /\.(?:db|sqlite|sqlite3)$/i;
const SQLITE_REFERENCE =
  /\b(?:sqlite3?|better-sqlite3|sqlite:\/\/\/|sqlite3\.connect)\b|provider\s*=\s*['"]sqlite['"]|url\s*=\s*['"]file:[^'"]*\.(?:db|sqlite3?)/i;

function packageInfo(manifests) {
  const manifest = manifests.find((item) => item.filename === 'package.json');
  if (!manifest) return null;
  try {
    return JSON.parse(manifest.content);
  } catch {
    return null;
  }
}

function activeLines(file) {
  return String(file.content ?? '')
    .split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => {
      const trimmed = text.trim();
      return trimmed && !/^(?:\/\/|#|<!--|\*)/.test(trimmed);
    });
}

function isPlaceholder(value) {
  return PLACEHOLDER.test(value) || /^(?:password|secret|token|api[_-]?key|changeme|1234567890+)$/i.test(value);
}

function checkGitignore(path, content) {
  const rules = String(content ?? '')
    .split(/\r?\n/)
    .map((rule) => rule.trim())
    .filter((rule) => rule && !rule.startsWith('#'));
  const name = path.split('/').at(-1);
  let ignored = false;

  for (const rawRule of rules) {
    const negated = rawRule.startsWith('!');
    const rule = (negated ? rawRule.slice(1) : rawRule).replace(/^\//, '');
    const basenamePattern = !rule.includes('/');
    const candidate = basenamePattern ? name : path;
    let pattern = '^';
    for (let index = 0; index < rule.length; index += 1) {
      const character = rule[index];
      if (character === '*' && rule[index + 1] === '*') {
        pattern += '.*';
        index += 1;
      } else if (character === '*') {
        pattern += '[^/]*';
      } else if (character === '?') {
        pattern += '.';
      } else {
        pattern += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      }
    }
    const expression = new RegExp(`${pattern}$`);
    if (expression.test(candidate)) ignored = !negated;
  }

  return ignored;
}

function hasSpaFallback(configFiles) {
  for (const file of configFiles) {
    const name = file.path.split('/').at(-1).toLowerCase();
    const content = String(file.content ?? '');

    if (
      name === '_redirects' &&
      /^\s*\/\*\s+\/(?:index\.html)?\s+200\b/im.test(content)
    ) {
      return true;
    }

    if (name === 'netlify.toml' && /from\s*=\s*['"]\/\*['"]/i.test(content) &&
      /to\s*=\s*['"]\/(?:index\.html)?['"]/i.test(content) && /status\s*=\s*200/i.test(content)) {
      return true;
    }

    if (name === 'vercel.json' || name === 'firebase.json' || name === 'staticwebapp.config.json') {
      try {
        const config = JSON.parse(content);
        const rewrites = [
          ...(Array.isArray(config.rewrites) ? config.rewrites : []),
          ...(Array.isArray(config.routes) ? config.routes : []),
          ...(Array.isArray(config.hosting?.rewrites) ? config.hosting.rewrites : []),
        ];
        if (rewrites.some((rewrite) => {
          const source = String(rewrite.source ?? rewrite.route ?? '');
          const destination = String(rewrite.destination ?? rewrite.rewrite ?? '');
          return /(?:\/\(\.\*\)|\/\*\*|\*\*)/.test(source) && /(?:index\.html|\/$)/i.test(destination);
        })) {
          return true;
        }
      } catch {
        continue;
      }
    }
  }

  return false;
}

function addFinding(findings, seen, finding) {
  const key = `${finding.id}:${finding.file ?? ''}:${finding.line ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push(finding);
}

/** Source text is checked as it is read and is not retained in the result. */
export function createDeployabilityAnalyzer() {
  const findings = [];
  const seen = new Set();
  let scannedSourceFiles = 0;
  let usesClientRouter = false;
  let usesHashRouter = false;
  let sqliteSource;

  function addSource(file) {
    scannedSourceFiles += 1;
    if (SOURCE_TEST_PATH.test(file.path)) return;
    const content = String(file.content ?? '');
    usesClientRouter ||= CLIENT_ROUTER.test(content);
    usesHashRouter ||= HASH_ROUTER.test(content);
    if (!sqliteSource && SQLITE_REFERENCE.test(content)) sqliteSource = file.path;

    for (const { text, line } of activeLines({ content })) {
      const secretMatch = text.match(SECRET_LITERAL);
      if ((secretMatch && !isPlaceholder(secretMatch[2])) || PRIVATE_KEY.test(text)) {
        addFinding(findings, seen, {
          id: 'possible-secret',
          severity: 'warning',
          title: 'Possible secret written in source code',
          detail: 'Move this value into your hosting provider’s secret settings, then remove it from the code.',
          file: file.path,
          line,
        });
      }

      if (LOCAL_ADDRESS.test(text)) {
        addFinding(findings, seen, {
          id: 'localhost',
          severity: 'warning',
          title: 'A link points to your own computer',
          detail: 'Visitors cannot reach your localhost. Use your deployed API address or a setting that changes between development and production.',
          file: file.path,
          line,
        });
      }

      const nodePort = text.match(NODE_PORT);
      const pythonPort = text.match(PYTHON_PORT);
      const fixedPort = nodePort?.[1] ?? pythonPort?.[1];
      if (fixedPort || GO_PORT.test(text)) {
        addFinding(findings, seen, {
          id: 'fixed-port',
          severity: 'warning',
          title: 'The server may be locked to one port',
          detail: 'Some hosts choose the port for you. Read the PORT setting provided by the host instead of always using a number.',
          file: file.path,
          line,
        });
      }

      const fixedPortVariable = text.match(FIXED_PORT_VARIABLE);
      if (
        fixedPortVariable &&
        SERVER_LISTENER.test(content) &&
        !PORT_FROM_ENV.test(content)
      ) {
        addFinding(findings, seen, {
          id: 'fixed-port',
          severity: 'warning',
          title: 'The server may be locked to one port',
          detail: 'Some hosts choose the port for you. Read the PORT setting provided by the host instead of always using a number.',
          file: file.path,
          line,
        });
      }
    }
  }

  function finish({
    configFiles = [],
    manifests = [],
    filePaths = [],
    secretEnvFiles = [],
    gitignore,
    truncated = false,
    scanLimited = false,
  } = {}) {
    const pkg = packageInfo(manifests);
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
    const allConfigFiles = [
      ...configFiles,
      ...manifests.map((item) => ({ path: item.path ?? item.filename, content: item.content })),
    ];
    const usesBrowserRoutes = usesClientRouter && !usesHashRouter;
    const isServerRoutedFramework = ['next', 'nuxt', 'nuxt3', '@sveltejs/kit', '@remix-run/react'].some((name) =>
      Object.hasOwn(deps, name),
    );
    if (usesBrowserRoutes && !isServerRoutedFramework && !hasSpaFallback(allConfigFiles)) {
      addFinding(findings, seen, {
        id: 'spa-fallback',
        severity: 'warning',
        title: 'Refreshing an inside page may show a 404',
        detail: 'This project appears to use browser-based routes. Check that your chosen host sends unknown page addresses to index.html.',
        fix: 'For Netlify or Cloudflare Pages, add `/* /index.html 200` to a file named `_redirects` in the published site folder.',
        example: '/* /index.html 200',
      });
    }

    const envIgnoreResults = secretEnvFiles.map((filePath) => ({
      path: filePath,
      ignored: checkGitignore(filePath, gitignore),
    }));
    const unignoredEnvFiles = envIgnoreResults.filter((item) => !item.ignored);
    if (unignoredEnvFiles.length) {
      addFinding(findings, seen, {
        id: 'env-not-ignored',
        severity: 'warning',
        title: 'A private .env file may be included in an upload',
        detail: 'The file was not opened. Add its name to .gitignore and set its values in your hosting provider’s secret settings.',
        file: unignoredEnvFiles[0].path,
        example: '.env\n.env.*\n!.env.example\n!.env.sample',
      });
    } else if (envIgnoreResults.length) {
      addFinding(findings, seen, {
        id: 'env-ignored',
        severity: 'info',
        title: 'Private .env files are excluded by .gitignore',
        detail: 'Their contents were not opened. Add the same values to your hosting provider’s secret settings.',
      });
    }

    const hasSqlitePackage = Object.keys(deps).some((name) =>
      /^(?:sqlite3?|better-sqlite3|sql\.js|@prisma\/adapter-better-sqlite3)$/.test(name),
    );
    const databaseFile = filePaths.find((filePath) => DATABASE_FILE.test(filePath));
    const sqliteConfig = configFiles.find((file) => SQLITE_REFERENCE.test(file.content));
    const sqliteFile = sqliteSource ?? sqliteConfig?.path;
    if (hasSqlitePackage || databaseFile || sqliteFile) {
      addFinding(findings, seen, {
        id: 'local-database',
        severity: 'warning',
        title: 'Project data may be stored in a local file',
        detail: 'Some hosts erase local files after a restart or new deploy. Before using this with real data, check whether your host keeps files permanently or use a managed database.',
        file: databaseFile ?? sqliteFile,
      });
    }

    const scripts = pkg?.scripts ?? {};
    const buildTools = ['vite', 'react-scripts', 'next', 'nuxt', 'nuxt3', 'astro', '@sveltejs/kit'];
    if (buildTools.some((name) => Object.hasOwn(deps, name)) && !scripts.build) {
      addFinding(findings, seen, {
        id: 'missing-build-script',
        severity: 'warning',
        title: 'No build command was found',
        detail: 'This project uses a framework that usually needs a build step. Check your package scripts and enter the right build command when setting up your host.',
      });
    }

    const startCommand = String(scripts.start ?? '');
    const startMatch = startCommand.match(/\bnode\s+(?:\.\/)?([^\s;&|]+)/);
    if (startMatch && !startMatch[1].startsWith('-') && !truncated && !scanLimited) {
      const entry = startMatch[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const candidates = [entry, `${entry}.js`, `${entry}.mjs`, `${entry}.cjs`, `${entry}.ts`, `${entry}/index.js`];
      if (!filePaths.some((filePath) => candidates.includes(filePath))) {
        addFinding(findings, seen, {
          id: 'missing-start-file',
          severity: 'error',
          title: 'The start command points to a file that was not found',
          detail: `The start command runs “node ${entry}”, but that file is not in the scanned project. Update the command or add the missing file.`,
          file: 'package.json',
        });
      }
    }

    return {
      findings,
      scannedSourceFiles,
      scanLimited: Boolean(scanLimited || truncated),
    };
  }

  return { addSource, finish };
}

/**
 * Run local-only, pattern-based checks. Source text is used transiently and
 * never copied into the returned findings.
 */
export function analyzeDeployability({ sources = [], ...options } = {}) {
  const analyzer = createDeployabilityAnalyzer();
  for (const source of sources) analyzer.addSource(source);
  return analyzer.finish(options);
}
