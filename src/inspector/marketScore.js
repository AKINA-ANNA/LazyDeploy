/**
 * LazyDeploy AI — market reachability score.
 *
 * A deliberately transparent heuristic: it looks at the metadata, structure
 * and hygiene signals already collected by the inspector and estimates how
 * ready the project is to reach the audience it seems aimed at. No network
 * calls, no LLM, fully deterministic and testable.
 */

import { analyzeProject } from './hostMatcher.js';

/* ------------------------------------------------------------------ */
/* categories                                                          */
/* ------------------------------------------------------------------ */

const CATEGORIES = [
  {
    key: 'commerce',
    label: 'Commerce & storefronts',
    audience: 'shoppers and small merchants',
    pattern: /shop|store|commerce|cart|checkout|marketplace|product|sell|order/,
  },
  {
    key: 'productivity',
    label: 'Productivity tools',
    audience: 'makers and small teams',
    pattern: /note|task|todo|kanban|habit|planner|calendar|workspace|focus|time|organis/,
  },
  {
    key: 'content',
    label: 'Content & publishing',
    audience: 'readers and creators',
    pattern: /blog|news|journal|article|magazine|docs|writing|book|wiki|story/,
  },
  {
    key: 'ai',
    label: 'AI products',
    audience: 'early adopters and teams',
    pattern: /(^|[^a-z])ai([^a-z]|$)|gpt|llm|prompt|agent|neural|machine.?learning|chatbot|generat/,
  },
  {
    key: 'developer',
    label: 'Developer tools',
    audience: 'engineers and technical teams',
    pattern: /api|sdk|cli|deploy|server|backend|analytics|monitor|infra|stack|devtool/,
  },
  {
    key: 'social',
    label: 'Communities & social',
    audience: 'niche communities',
    pattern: /chat|social|forum|community|feed|message|friend|share|club/,
  },
  {
    key: 'portfolio',
    label: 'Portfolios & personal sites',
    audience: 'clients and collaborators',
    pattern: /portfolio|personal|resume|cv|folio|about.?me|homepage|studio|agency|freelanc|designer|photograph|architect/,
  },
  {
    key: 'education',
    label: 'Learning & education',
    audience: 'students and self-learners',
    pattern: /learn|course|quiz|study|school|tutor|lesson|exam|teach/,
  },
  {
    key: 'finance',
    label: 'Finance & budgeting',
    audience: 'individuals and small businesses',
    pattern: /finance|money|budget|expense|invoice|pay|bank|tax|wallet/,
  },
  {
    key: 'health',
    label: 'Health & fitness',
    audience: 'fitness and wellbeing users',
    pattern: /fit|health|workout|gym|meal|calorie|sleep|mind|meditat/,
  },
  {
    key: 'travel',
    label: 'Travel & local',
    audience: 'travellers and locals',
    pattern: /travel|trip|flight|hotel|map|guide|city|tour/,
  },
];

const DEFAULT_CATEGORY = {
  key: 'general',
  label: 'Web apps',
  audience: 'your target users',
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function parsePackage(report) {
  const manifest = report?.manifests?.find?.((item) => item?.filename === 'package.json');
  if (!manifest) return null;
  try {
    const pkg = JSON.parse(manifest.content);
    return pkg && typeof pkg === 'object' ? pkg : null;
  } catch {
    return null;
  }
}

function treeNames(report) {
  const files = new Set();
  const dirs = new Set();
  for (const raw of String(report?.fileTree ?? '').split('\n').slice(1)) {
    const name = raw.replace(/^[\s│├└─]+/, '').trim();
    if (!name) continue;
    if (name.endsWith('/')) dirs.add(name.slice(0, -1).toLowerCase());
    else files.add(name.toLowerCase());
  }
  return { files, dirs };
}

function htmlSignals(html) {
  const source = String(html ?? '');
  const lower = source.toLowerCase();
  const match = (pattern) => {
    const found = source.match(pattern);
    return found ? found[1]?.trim() ?? '' : '';
  };

  const title = match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const description =
    match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i) ||
    match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i);

  const imageCount = (lower.match(/<img\b/g) ?? []).length;
  const imageAltCount = (lower.match(/<img\b[^>]*\balt=/g) ?? []).length;

  return {
    title,
    description,
    hasHtml: source.length > 0,
    hasViewport: /<meta[^>]+name=["']viewport["']/i.test(source),
    hasLang: /<html[^>]+lang=["'][a-z-]+["']/i.test(source),
    hasOgTitle: /property=["']og:title["']/i.test(source),
    hasOgDescription: /property=["']og:description["']/i.test(source),
    hasOgImage: /property=["']og:image["']/i.test(source),
    hasTwitterCard: /name=["']twitter:card["']/i.test(source),
    hasCanonical: /rel=["']canonical["']/i.test(source),
    hasFavicon: /rel=["'][^"']*icon[^"']*["']/i.test(source),
    hasThemeColor: /name=["']theme-color["']/i.test(source),
    hasStructuredData: /application\/ld\+json/i.test(source),
    hasH1: /<h1[\s>]/i.test(source),
    hasForm: /<form[\s>]/i.test(source),
    hasAria: /aria-[a-z]+=/i.test(source),
    imageCount,
    imageAltCount,
  };
}

function scoreCategory(text, name) {
  let best = DEFAULT_CATEGORY;
  let bestScore = 0;

  for (const category of CATEGORIES) {
    const haystack = text.toLowerCase();
    const matches = (haystack.match(new RegExp(category.pattern.source, 'g')) ?? []).length;
    const nameBonus = category.pattern.test(name.toLowerCase()) ? 2 : 0;
    const score = matches + nameBonus;
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }

  return { ...best, confidence: Math.min(3, bestScore) };
}

function clamp(value) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function pick(list, limit) {
  return list.filter(Boolean).slice(0, limit);
}

/* ------------------------------------------------------------------ */
/* scoring                                                             */
/* ------------------------------------------------------------------ */

/**
 * @param {object} report ProjectMetadata from inspectProject()
 * @returns {{
 *   score: number,
 *   grade: string,
 *   category: { key: string, label: string, audience: string, confidence: number },
 *   projectType: string,
 *   dimensions: Array<{ key: string, label: string, score: number | null, note: string }>,
 *   strengths: string[],
 *   gaps: string[],
 *   recommendations: Array<{ text: string, detail: string }>,
 *   summary: string
 * }}
 */
export function scoreMarketReach(report) {
  const pkg = parsePackage(report);
  const traits = analyzeProject(report);
  const { files, dirs } = treeNames(report);
  const html = report?.manifests?.find?.((item) => item?.filename === 'index.html')?.content ?? '';
  const signals = htmlSignals(html);

  const projectName = String(pkg?.name ?? report?.rootPath ?? 'project').split(/[\\/]/).pop();
  const deps = Object.keys({
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  });
  const manifestText = (report?.manifests ?? [])
    .map((item) => String(item?.content ?? '').slice(0, 1200))
    .join(' ');
  const category = scoreCategory(
    `${projectName} ${deps.join(' ')} ${signals.title} ${signals.description} ${manifestText}`,
    projectName,
  );

  const hasEnvTemplate = Boolean(report?.manifests?.some?.((item) => item?.filename === '.env.example' || item?.filename === '.env.sample'));
  const hasReadme = files.has('readme.md') || files.has('readme');
  const hasLicense = files.has('license') || files.has('license.md') || files.has('license.txt');
  const hasTests =
    [...files].some(
      (name) =>
        /^(?:test(?:[-_].+)?|.+\.(?:test|spec))\.[cm]?[jt]sx?$/.test(name) ||
        /^(?:test(?:[-_].+)?|.+_test)\.py$/.test(name),
    ) ||
    dirs.has('__tests__') ||
    dirs.has('tests') ||
    dirs.has('test');
  const hasCi = dirs.has('.github') || files.has('.gitlab-ci.yml') || files.has('circle.yml') || files.has('azure-pipelines.yml');
  const hasRobots = files.has('robots.txt');
  const hasSitemap = files.has('sitemap.xml');
  const hasPackageEntry = Boolean(pkg?.bin || pkg?.main || pkg?.exports || pkg?.module);
  const isPackageProject = !traits.hasFrontend && !traits.serverRuntime && hasPackageEntry;
  const projectType =
    traits.hasFrontend && traits.serverRuntime
      ? 'full-stack web app'
      : traits.hasFrontend
        ? 'web app'
        : traits.serverRuntime
          ? 'backend service'
          : isPackageProject
            ? pkg?.bin
              ? 'CLI package'
              : 'code package'
            : 'project';

  const altCoverage = signals.imageCount === 0 ? 0 : signals.imageAltCount / signals.imageCount;

  /* discoverability ------------------------------------------------ */
  const discoverability = clamp(
    signals.hasHtml
      ? (signals.title.length >= 4 ? 12 : 0) +
          (signals.description.length >= 20 ? 16 : signals.description ? 8 : 0) +
          (signals.hasViewport ? 8 : 0) +
          (signals.hasLang ? 5 : 0) +
          (signals.hasOgTitle ? 7 : 0) +
          (signals.hasOgDescription ? 7 : 0) +
          (signals.hasOgImage ? 6 : 0) +
          (signals.hasTwitterCard ? 6 : 0) +
          (signals.hasCanonical ? 6 : 0) +
          (signals.hasFavicon ? 6 : 0) +
          (signals.hasThemeColor ? 3 : 0) +
          (signals.hasStructuredData ? 8 : 0) +
          (hasRobots ? 5 : 0) +
          (hasSitemap ? 5 : 0)
      : 0,
  );

  /* product -------------------------------------------------------- */
  const product = clamp(
    (signals.hasHtml && signals.title.length >= 4 ? 15 : 0) +
      (signals.hasHtml && signals.description.length >= 20 ? 20 : signals.hasHtml && signals.description ? 10 : 0) +
      (signals.hasH1 ? 15 : 0) +
      (signals.hasForm ? 5 : 0) +
      (traits.hasFrontend ? 15 : 0) +
      (traits.hasApiRoutes ? 10 : 0) +
      (traits.serverRuntime ? 10 : 0) +
      (hasReadme ? 10 : 0) +
      (String(pkg?.description ?? '').trim().length >= 20 ? 10 : 0) +
      (isPackageProject ? 5 : 0) +
      (traits.envCount > 0 && hasEnvTemplate ? 5 : 0) +
      (signals.imageCount > 0 && altCoverage >= 0.8 ? 5 : 0),
  );

  /* craft ---------------------------------------------------------- */
  const craft = clamp(
    (report?.hasGitIgnore ? 10 : 0) +
      (hasLicense ? 8 : 0) +
      (traits.envCount > 0 && hasEnvTemplate ? 10 : 0) +
      (hasTests ? 18 : 0) +
      (hasCi ? 12 : 0) +
      (traits.hasFrontend && signals.hasHtml && signals.hasViewport ? 10 : 0) +
      (traits.hasFrontend &&
      signals.hasHtml &&
      (signals.hasAria || signals.imageCount === 0 || altCoverage >= 0.8)
        ? 10
        : 0) +
      (hasReadme ? 10 : 0) +
      (traits.serverRuntime && traits.portListening ? 12 : 0),
  );

  const discoverabilityAssessed = traits.hasFrontend && signals.hasHtml;
  const weights = discoverabilityAssessed
    ? { discoverability: 0.4, product: 0.35, craft: 0.25 }
    : traits.hasFrontend
      ? { discoverability: 0, product: 0.583, craft: 0.417 }
      : isPackageProject || traits.serverRuntime
        ? { discoverability: 0, product: 0.45, craft: 0.55 }
        : { discoverability: 0, product: 0.4, craft: 0.6 };
  const applicableWeight = (discoverabilityAssessed ? weights.discoverability : 0) + weights.product + weights.craft;
  const score = clamp(
    ((discoverabilityAssessed ? discoverability * weights.discoverability : 0) +
      product * weights.product +
      craft * weights.craft) /
      applicableWeight,
  );

  const grade =
    score >= 80 ? 'Strong signal' : score >= 62 ? 'Promising' : score >= 42 ? 'Early stage' : 'Just getting started';

  const strengths = pick(
    [
      signals.title.length >= 4 && signals.description.length >= 20 ? 'A page title and substantial description are present in the scanned HTML.' : null,
      signals.hasOgTitle && signals.hasOgImage ? 'Open Graph title and preview image are configured in the scanned HTML.' : null,
      traits.hasFrontend && signals.hasViewport ? 'A mobile viewport is configured.' : null,
      traits.serverRuntime && traits.portListening ? 'A backend framework or server entry point was detected.' : null,
      hasTests || hasCi ? 'Test files or CI configuration were detected.' : null,
      hasLicense ? 'A license file is present.' : null,
      hasReadme ? 'A README is present for people who need project context.' : null,
      report?.hasGitIgnore ? 'A .gitignore file is present.' : null,
    ],
    3,
  );

  const gapCandidates = [];
  const suggest = (priority, text, detail) => gapCandidates.push({ priority, text, detail });
  const isBackend = traits.serverRuntime && !traits.hasFrontend;
  const envNames = [...new Set((report?.detectedEnvVars ?? []).map(String))];

  if (traits.hasFrontend) {
    if (signals.hasHtml) {
      if (signals.title.length < 4) {
        suggest(
          8,
          'Give your page a clear name in the browser.',
          'We checked the root index.html and did not find a clear page title. Add a <title> inside its <head>, or check whether your app sets the title when the page loads.',
        );
      }
      if (signals.description.length < 20) {
        suggest(
          9,
          signals.description
            ? 'Make your page summary clearer for search.'
            : 'Tell Google what your page is about.',
          signals.description
            ? 'The summary in your root index.html is very short. Expand it with one plain sentence about what visitors can do on this page.'
            : 'We did not find a page summary in the root index.html. Add a short description there, or check whether your app sets it when the page loads.',
        );
      }
      if (!signals.hasViewport) {
        suggest(
          8,
          'Make your page fit phone screens.',
          'Add the standard mobile viewport line inside the <head> of your root index.html. This tells phones to use the page width instead of shrinking a desktop-sized page.',
        );
      }
      if (signals.imageCount > signals.imageAltCount) {
        const missingAlt = signals.imageCount - signals.imageAltCount;
        suggest(
          8,
          'Describe your images for people who can’t see them.',
          `We found ${missingAlt} image${missingAlt === 1 ? '' : 's'} without alt text in the root page. Add a short description to each meaningful image; leave alt text empty for purely decorative images.`,
        );
      }
      const missingSocial = [];
      if (!signals.hasOgTitle) missingSocial.push('a share title');
      if (!signals.hasOgImage) missingSocial.push('a preview image');
      if (!signals.hasOgDescription) missingSocial.push('a share description');
      if (missingSocial.length > 0) {
        suggest(
          6,
          'Make links to your site look better when shared.',
          `The scanned page is missing ${missingSocial.join(', ')}. Add these details to the page settings so chat and social apps can show a useful preview.`,
        );
      }
      if (!hasRobots || !hasSitemap) {
        const missing = [];
        if (!hasRobots) missing.push('robots.txt');
        if (!hasSitemap) missing.push('sitemap.xml');
        suggest(
          4,
          'Help search sites find your pages.',
          `If you want this site in search results, add ${missing.join(' and ')} to the website’s public folder. These files help search sites find and list your pages.`,
        );
      }
      if (!signals.hasFavicon) {
        suggest(
          3,
          'Add a small icon for your browser tab.',
          'Add an icon file to the site and link to it from the <head> of the root index.html.',
        );
      }
    } else {
      suggest(
        9,
        'Check how your page title and summary are set.',
        `We found ${traits.frontendFramework ?? 'a web app'} but no root index.html to inspect. Set the page title and summary in the framework’s route or layout settings, then check that they appear on the finished page.`,
      );
    }

    if (!hasReadme) {
      suggest(
        4,
        'Explain what your app does and how to run it.',
        'Add a README file with a short description, the command to run the app, and any setup steps someone needs.',
      );
    }
  } else if (isBackend) {
    if (!hasReadme) {
      suggest(
        10,
        'Explain how to run and use your service.',
        `Add a README with what the ${traits.serverLabel ?? 'service'} does, how to start it, and examples of the requests it accepts.`,
      );
    }
    if (!traits.portListening) {
      suggest(
        9,
        'Make sure your service works on your hosting provider.',
        'The scan did not find a familiar port setting or server start file. Check that the service reads the PORT value provided by the host and listens on it.',
      );
    }
  } else if (isPackageProject) {
    if (!hasReadme) {
      suggest(
        10,
        'Show people how to install and use your tool.',
        pkg?.bin
          ? 'Your package.json declares a command-line tool. Add the install command, one example command, and the options people can use.'
          : 'Add a README with the install command and a short code example showing how to use the package.',
      );
    }
    if (String(pkg?.description ?? '').trim().length < 20) {
      suggest(
        8,
        'Add a short description of your package.',
        'Write one clear sentence in the description field of package.json explaining what this package helps people do.',
      );
    }
  } else if (!hasReadme) {
    suggest(
      8,
      'Explain what this project does and how to use it.',
      'Add a README file with a short description and the steps someone needs to open, run, or use the project.',
    );
  }

  if (traits.envCount > 0 && !hasEnvTemplate) {
    suggest(
      10,
      'List the settings your app needs.',
      `These names were found in project files: ${envNames.join(', ')}. Check which ones the app actually needs, then list those in a .env.example file with blank values.`,
    );
  }
  if (!hasTests) {
    suggest(
      isBackend ? 9 : 7,
      'Add a quick check that the main part of your app works.',
      'No test files were found in the folders the scan checked. Add one small test for the main page, command, or service request.',
    );
  } else if (!hasCi) {
    suggest(
      5,
      'Run your checks automatically before each release.',
      'Test files were found, but no automatic build check was detected. Set up your code host to run the tests when changes are submitted.',
    );
  }
  if (!hasLicense) {
    suggest(
      2,
      'Choose a license if you plan to share this code.',
      'A license file was not found. If you want others to use or change this code, choose a license and add it as LICENSE in the project folder.',
    );
  }
  if (!report?.hasGitIgnore) {
    suggest(
      5,
      'Keep local and generated files out of shared code.',
      'Add a .gitignore file to list files that should stay on your computer, such as build output and local settings.',
    );
  }
  if (!traits.hasFrontend && !traits.serverRuntime && !isPackageProject) {
    suggest(
      9,
      'Explain how someone can open or run this project.',
      'The scan could not identify a website, service, or installable package. Add a README that tells people where to start.',
    );
  }

  const recommendations = gapCandidates
    .sort((left, right) => right.priority - left.priority)
    .slice(0, 3)
    .map(({ text, detail }) => ({ text, detail }));
  if (recommendations.length === 0) {
    recommendations.push({
      text: 'No obvious changes found.',
      detail: 'The scan did not find any of its usual launch checks to recommend. It only checks the files and signals listed in the report.',
    });
  }
  const gaps = recommendations.map(({ text }) => text);

  const dimensions = [
    {
      key: 'discoverability',
      label: 'Discoverability',
      score: discoverabilityAssessed ? discoverability : null,
      note: discoverabilityAssessed
        ? 'Page metadata, sharing previews and crawlability detected in the root HTML.'
        : traits.hasFrontend
          ? 'Not assessed: no root index.html was available to inspect page metadata.'
          : 'Not applicable: no browser-facing page was detected.',
    },
    {
      key: 'product',
      label: 'Product signal',
      score: product,
      note: traits.hasFrontend && signals.hasHtml
        ? 'Page title, heading, visible structure and project context detected in the scanned HTML.'
        : traits.hasFrontend
          ? 'Framework and project context detected; page copy was not inspected.'
        : traits.serverRuntime
          ? 'Service entry point, API routes and project context detected by the scan.'
          : isPackageProject
            ? 'Package description, entry point and project context detected by the scan.'
            : 'Project entry points and context detected by the scan.',
    },
    {
      key: 'craft',
      label: 'Launch craft',
      score: craft,
      note: 'Detected tests, documentation, configuration, licensing and release signals.',
    },
  ];

  return {
    score,
    grade,
    category,
    projectType,
    dimensions,
    strengths,
    gaps,
    recommendations,
    summary: `${category.label} for ${category.audience}.`,
  };
}
