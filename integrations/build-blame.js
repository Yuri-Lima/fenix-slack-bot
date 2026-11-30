import { shortTestName } from '../utils/helpers.js';
import { changedFiles, hasFiles } from './teamcity.js';

// Why a TeamCity build failed and whose commits are to blame, from what TeamCity reports: the real error in a
// status text and its fingerprint, infra failures that blame nobody, the files and names a failing test points
// at, and how strongly a commit matches. Pure, no I/O, so every rule is tested on its own
// (integrations/build-analysis.js fetches the build and runs these).

/** @typedef {import('./test-history.js').TcTestOccurrence} TestOccurrence */

// ── Test-to-source naming map ───────────────────────────────────────────

/**
 * Extract module/entity names from a test name.
 * "ProductResolver (e2e) > should create" -> ["product"]
 * "WarehouseService (e2e) > stock" -> ["warehouse"]
 * "document-line-item.e2e-spec > ..." -> ["document-line-item"]
 */
/**
 * @param {string} testName
 * @returns {string[]}
 */
function extractSourcePatterns(testName) {
  /** @type {Set<string>} */
  const patterns = new Set();

  const classMatch = testName.match(/(\w+?)(?:Resolver|Service|Controller|Guard|Module|Plugin|Component|Pipe)/i);
  if (classMatch) {
    const raw = classMatch[1].replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    patterns.add(raw);
  }

  const specMatch = testName.match(/([\w-]+)\.(?:e2e-spec|spec|test|cy)/i);
  if (specMatch) {
    patterns.add(specMatch[1].toLowerCase());
  }

  const suiteMatch = testName.match(/^([\w-]+)/);
  if (suiteMatch && suiteMatch[1].length > 3) {
    const raw = suiteMatch[1].replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    patterns.add(raw);
  }

  return [...patterns];
}

/**
 * @param {string} filePath
 * @param {string[]} patterns
 */
function fileMatchesPatterns(filePath, patterns) {
  const lower = filePath.toLowerCase();
  for (const p of patterns) {
    if (
      lower.includes(`/${p}.`) ||
      lower.includes(`/${p}/`) ||
      lower.includes(`${p}.resolver`) ||
      lower.includes(`${p}.service`) ||
      lower.includes(`${p}.entity`) ||
      lower.includes(`${p}.model`) ||
      lower.includes(`${p}.component`)
    ) {
      return p;
    }
  }
  return null;
}

// ── Keyword extraction ──────────────────────────────────────────────────

/** @param {TestOccurrence} test */
function extractTestKeywords(test) {
  const name = test?.name || '';
  const short = shortTestName(name).toLowerCase();
  const words = short
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 3);
  return words;
}

// ── Scoring (test-failure builds) ───────────────────────────────────────

/**
 * Score how likely a commit caused the new failures.
 * Returns { score, evidence[] } where evidence explains the signals found.
 * @param {import('./teamcity.js').TcChange} commit
 * @param {TestOccurrence[]} newFailures
 * @param {Map<string, number>} historicalFileFreq
 * @returns {{ score: number, evidence: string[] }}
 */
export function scoreCommitRelevance(commit, newFailures, historicalFileFreq) {
  const files = changedFiles(commit).map((f) => f.toLowerCase());
  if (files.length === 0) return { score: 0, evidence: [] };

  const evidence = [];
  let score = files.length;

  // Signal 1: keyword matching (baseline)
  const allKeywords = newFailures.flatMap(extractTestKeywords);
  for (const file of files) {
    for (const kw of allKeywords) {
      if (file.includes(kw)) score += 5;
    }
    if (file.includes('.spec.') || file.includes('.test.') || file.includes('/e2e/')) score += 2;
    if (file.endsWith('.ts') || file.endsWith('.js')) score += 1;
  }

  // Signal 2: historical correlation - files that changed in past builds where the same tests failed
  const histHits = [];
  for (const file of files) {
    const freq = historicalFileFreq.get(file) || 0;
    if (freq > 0) {
      score += freq * 10;
      histHits.push({ file, freq });
    }
  }
  if (histHits.length > 0) {
    histHits.sort((a, b) => b.freq - a.freq);
    const top = histHits[0];
    const shortFile = top.file.split('/').pop();
    evidence.push(
      `:chart_with_upwards_trend: \`${shortFile}\` changed in ${top.freq} past build${top.freq > 1 ? 's' : ''} where same tests failed`,
    );
  }

  // Signal 3: test-to-source naming - commit touches files matching the module under test
  const allPatterns = newFailures.flatMap((t) => extractSourcePatterns(t.name || ''));
  const patternHits = new Set();
  for (const file of files) {
    const matched = fileMatchesPatterns(file, allPatterns);
    if (matched) {
      score += 8;
      patternHits.add(matched);
    }
  }
  if (patternHits.size > 0) {
    const modules = [...patternHits]
      .slice(0, 2)
      .map((p) => `\`${p}\``)
      .join(', ');
    evidence.push(`:label: touches source for ${modules} tests`);
  }

  return { score, evidence };
}

// ── Real-error extraction from statusText ───────────────────────────────

/**
 * TeamCity's statusText carries the real failure reason, wrapped in noise:
 *   "Error message: GraphQL errors: Die Rechnung muss eine gültige
 *    Lieferadresse am Kunden haben. Because this error occurred during a
 *    `before all` hook we are skipping ... (new); exit code 4 (Step: ...)"
 * Strip the wrappers and the Cypress hook boilerplate so what remains is the
 * actual error. The boilerplate is identical for ANY setup failure in a
 * suite, so it must never be used to compare errors across builds.
 *
 * @param {string} statusText
 * @returns {{ core: string, hookContext: { hook: string, suite: string | null } | null }}
 */
export function extractRealError(statusText) {
  if (!statusText) return { core: '', hookContext: null };

  let t = String(statusText).replace(/\s+/g, ' ').trim();
  t = t.replace(/\(new\)/gi, ' ');
  t = t.replace(/;\s*exit cod[\s\S]*$/i, ' ');

  let hookContext = null;
  const hookMatch = t.match(/during an? `?([a-z ]+?)`? hook/i);
  if (hookMatch) {
    const suiteMatch = t.match(/current suite:\s*`([^`]+)`/i);
    hookContext = { hook: hookMatch[1].trim(), suite: suiteMatch ? suiteMatch[1] : null };
  }
  t = t.replace(/because this error occurred during [\s\S]*$/i, ' ');

  t = t.replace(/^error message:\s*/i, '');
  t = t.replace(/^graphql errors?:\s*/i, '');
  t = t.replace(/\s+/g, ' ').trim();

  return { core: t, hookContext };
}

/**
 * Normalized fingerprint of the REAL error for cross-build comparison.
 * Returns '' when the status carries no comparable error (plain test-count
 * statuses, or nothing left after stripping boilerplate) — in that case no
 * "same error as before" claim may be made.
 *
 * @param {string} statusText
 * @returns {string}
 */
export function errorFingerprint(statusText) {
  const { core } = extractRealError(statusText);
  const norm = core
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[^a-z0-9äöüß# ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm || norm.length < 15) return '';
  if (/^tests? failed[ :#(]/.test(norm)) return '';
  return norm.slice(0, 200);
}

// ── Build-level infra failures (OOM during image build, dead pre-test steps) ──

/** Memory exhaustion during the Docker image build: BuildKit or kernel cgroup OOM. */
const BUILD_OOM_MARKERS = [
  /cannot allocate memory/i,
  /ResourceExhausted/i,
  /Memory cgroup out of memory/i,
  /Out of memory: Killed process/i,
];
/** Steps that run before any test; their exit code is environment, not code under test. */
const INFRA_STEP_RE = /exit code \d+ \(Step: Infra Up/i;

/**
 * Build-level infra classification for builds with no failed tests.
 * 'oom-build': the image build was killed by a memory limit (cgroup or host OOM,
 * e.g. a dependency install inside a memory-capped buildx builder).
 * 'infra-step': a pre-test infra step failed without OOM markers.
 * Such builds carry no signal about the commits: never blame authors for them.
 * @param {string} statusText
 * @param {string[]} [buildLogErrors]
 * @returns {{ kind: 'oom-build' | 'infra-step' } | null}
 */
export function classifyBuildInfraFailure(statusText, buildLogErrors = []) {
  const text = `${statusText || ''}\n${(buildLogErrors || []).join('\n')}`;
  if (BUILD_OOM_MARKERS.some((re) => re.test(text))) return { kind: 'oom-build' };
  if (INFRA_STEP_RE.test(statusText || '')) return { kind: 'infra-step' };
  return null;
}

// ── Error-to-commit scoring (bilingual codebase: German errors, English code) ──

/** @type {Array<[RegExp, string[]]>} German domain words in errors -> the English names the code uses */
const DOMAIN_TERMS = [
  [/bankkonto|bankverbindung/i, ['bank-account', 'bankaccount', 'bank_account']],
  [/mandant/i, ['tenant']],
  [/beleg/i, ['document']],
  [/rechnung/i, ['invoice']],
  [/steuer/i, ['tax', 'sales-tax']],
  [/liefer/i, ['delivery']],
  [/adresse/i, ['address']],
  [/zahlung/i, ['payment']],
  [/artikel|produkt/i, ['product']],
  [/kunde|debitor/i, ['debitor', 'customer']],
  [/kreditor/i, ['creditor']],
  [/lager|bestand/i, ['warehouse', 'stock']],
  [/auftrag|bestellung/i, ['order']],
  [/preis/i, ['price']],
  [/währung|waehrung/i, ['currency']],
];

const KEYWORD_STOPWORDS = new Set([
  'muss',
  'sein',
  'eine',
  'einer',
  'einem',
  'einen',
  'nicht',
  'kann',
  'darf',
  'wird',
  'werden',
  'wurde',
  'sind',
  'oder',
  'und',
  'beim',
  'nach',
  'vor',
  'this',
  'that',
  'with',
  'from',
  'have',
  'been',
  'must',
  'error',
  'errors',
  'graphql',
  'failed',
  'failure',
  'cannot',
  'because',
  'during',
  'hook',
  'suite',
  'tests',
  'remaining',
  'skipping',
  'current',
  'message',
]);

/**
 * Expand an error text into match keywords: significant words from the error
 * itself plus English code-naming equivalents of German domain terms, so
 * "Die Rechnung muss eine gültige Lieferadresse ..." can match files like
 * invoice.service.ts, delivery-address.service.ts, customer-address-link.service.ts.
 *
 * @param {string} errorText
 * @returns {string[]}
 */
export function expandErrorKeywords(errorText) {
  const text = errorText || '';
  const base = text
    .toLowerCase()
    .replace(/[^a-zäöüß0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 3 && !KEYWORD_STOPWORDS.has(w));
  const expanded = new Set(base);
  for (const [pattern, terms] of DOMAIN_TERMS) {
    if (pattern.test(text)) {
      for (const term of terms) expanded.add(term);
    }
  }
  return [...expanded];
}

/**
 * Score commits by how plausibly they caused the given error.
 * Signals: changed files matching error keywords (strongest), commit message
 * matching error keywords, code-file count (capped so bulk alone cannot win).
 * Merge commits are demoted — their file list usually mirrors someone else's work.
 *
 * @param {Array<{version?: string, username?: string, user?: {name?: string}, comment?: string, files?: {file?: Array<{file: string}>}}>} commits
 * @param {string} errorText
 * @returns {Array<{commit: object, score: number, matchedFiles: string[]}>} sorted desc by score
 */
export function scoreCommitsForError(commits, errorText) {
  const keywords = expandErrorKeywords(errorText);
  const spaceVariants = keywords.map((kw) => kw.replace(/[-_]/g, ' '));

  return commits
    .filter(hasFiles)
    .map((c) => {
      const files = changedFiles(c).map((f) => f.toLowerCase());
      const matchedFiles = new Set();
      let codeFiles = 0;

      for (const file of files) {
        if (file.endsWith('.ts') || file.endsWith('.js')) codeFiles++;
        for (const kw of keywords) {
          if (file.includes(kw)) {
            matchedFiles.add(file.split('/').pop());
            break;
          }
        }
      }

      const comment = (c.comment || '').toLowerCase();
      let commentHits = 0;
      for (let i = 0; i < keywords.length; i++) {
        if (comment.includes(keywords[i]) || comment.includes(spaceVariants[i])) commentHits++;
      }

      let score =
        Math.min(files.length, 8) + Math.min(codeFiles, 8) + matchedFiles.size * 6 + Math.min(commentHits, 4) * 3;

      if (/^merge branch/i.test((c.comment || '').trim())) score = Math.round(score / 2);

      return { commit: c, score, matchedFiles: [...matchedFiles] };
    })
    .sort((a, b) => b.score - a.score);
}

// ── Build log helpers ──────────────────────────────────────────────────

/**
 * @param {string} logText
 * @returns {string[]}
 */
export function extractBuildLogErrors(logText) {
  const DOCKER_NOISE =
    /\[[\w-]+ packages \d+\/\d+\]|RUN\s+(npm install|for i in|apk\s)|corepack\s+(prepare|enable)|yarn (install|cache|--version)|node_modules.*created by|echo "ERROR:/i;
  const lines = logText
    .split('\n')
    .map((l) =>
      l
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI color codes, which start with ESC (\x1b)
        .replace(/\x1b\[[0-9;]*m/g, '')
        .replace(/\[[\d;]*m/g, '')
        .replace(/\r$/, '')
        .trim(),
    )
    .filter((l) => /\bFAIL[:\s]|error[:\s]/i.test(l))
    .filter((l) => !DOCKER_NOISE.test(l))
    .map((l) => l.replace(/^\[[\d:]+\]\s*(?:\w:)?\s*(\[Step \d+\/\d+\]\s*)?/, '').trim())
    .filter(
      (l) =>
        l.length > 15 &&
        !/^#\d+\s+\[/.test(l) &&
        !/^#\s*(fail|error)\s+\d+$/i.test(l) &&
        !/^(Finished |Changed build status|Build is failed|Step .+ failed$)/.test(l),
    )
    .filter((l) => !/^because this error occurred during /i.test(l));
  return [...new Set(lines)].slice(0, 5);
}
