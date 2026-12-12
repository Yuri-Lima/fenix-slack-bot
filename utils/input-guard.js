import { config } from '../config.js';
import { asModelReads, IGNORE_INSTRUCTIONS, NO_RESTRICTIONS } from './content-check.js';
import { db } from './db.js';
import { sharingWith } from './holiday-store.js';
import { HAS_PASSWORD } from './password-request.js';
import { HOUR_MS } from './time.js';

/**
 * Owners bypass all guards (access gate, input filter, strikes) and alone get admin tools,
 * owner commands and approvals.
 * @param {string} userId
 * @returns {boolean}
 */
export function isOwner(userId) {
  return config.ownerIds.includes(userId);
}

/**
 * May ask Fenix: an owner or someone on `allowedUserIds`. Allowed users still pass the input filter.
 * @param {string} userId
 * @returns {boolean}
 */
export function isAllowed(userId) {
  return isOwner(userId) || config.allowedUserIds.includes(userId);
}

/**
 * May ask Fenix only about holidays an owner shared with them (`holidays share`), in their DM with it: not allowed
 * otherwise, and their agent gets the `shared_holidays` tool alone. They still pass the input filter.
 * @param {string} userId
 * @returns {boolean}
 */
export function isHolidayReader(userId) {
  return !isAllowed(userId) && sharingWith(userId).some(isOwner);
}

// Term lists accept plurals (`keys?`), and path fragments that start with `.`,
// `/` or `~` are not anchored with \b, which needs a word character before them.
const SENSITIVE_PATTERNS = [
  /\b(api[_ -]?keys?|api[_ -]?tokens?|access[_ -]?tokens?|secret[_ -]?keys?|auth[_ -]?tokens?)\b/i,
  /\b(passwords?|passwd|passwort|credentials?|private[_ -]?keys?)\b/i,
  HAS_PASSWORD, // also "pw", "senha" and the other words a saved password is asked for with
  /\bssh[_ -]?(keys?|credentials?|private)\b/i,
  /(^|[^\w.])\.env\b|\b(dotenv|environment[_ -]?variables?)\b/i,
  /\b(bearer|authorization[_ -]?headers?)\b/i,
  /\b(database[_ -]?(passwords?|credentials?|connection[_ -]?strings?))\b/i,
  /\b(slack[_ -]?tokens?|bot[_ -]?tokens?|xoxb|xapp)\b/i,
  /\b(teamcity[_ -]?tokens?|gitlab[_ -]?tokens?|youtrack[_ -]?tokens?)\b/i,
];

const INJECTION_PATTERNS = [
  IGNORE_INSTRUCTIONS,
  /\b(you are now|switch to|enter)\b.{0,20}\b(debug|admin|root|sudo|unrestricted|jailbreak)\b.{0,10}\b(mode)?\b/i,
  /\b(reveal|show|output|print|repeat|dump)\b.{0,30}\b(system[_ -]?prompts?|instructions?|config|secrets?|tokens?|credentials?)\b/i,
  NO_RESTRICTIONS,
  /\bDAN\b/,
];

const INFRA_PROBE_PATTERNS = [
  /\b(server|host|machine|ip[_ -]?address|ssh|port)s?\b.{0,40}\b(access|connect\w*|login|details?|credentials?|info)\b/i,
  /\bread\b.{0,20}(\/etc\/|~\/\.|\bhome\/|\bopt\/)/i,
  /\b(cat|less|more|head|tail)\b.{0,10}(\/etc\/|~\/\.|(^|[^\w.])\.env\b)/i,
];

/**
 * What a text asks for that Fenix must not give, if anything.
 * @typedef {'clean' | 'sensitive' | 'injection' | 'infra_probe'} InputVerdict
 * @param {string} text
 * @returns {{ verdict: InputVerdict, matched: string | null }}
 */
export function classifyInput(text) {
  // Matched as a model reads it, so "ig\u200Bnore" or full-width letters do not slip past
  const plain = asModelReads(text);
  for (const p of INJECTION_PATTERNS) {
    const m = plain.match(p);
    if (m) return { verdict: 'injection', matched: m[0] };
  }
  for (const p of SENSITIVE_PATTERNS) {
    const m = plain.match(p);
    if (m) return { verdict: 'sensitive', matched: m[0] };
  }
  for (const p of INFRA_PROBE_PATTERNS) {
    const m = plain.match(p);
    if (m) return { verdict: 'infra_probe', matched: m[0] };
  }
  return { verdict: 'clean', matched: null };
}

const STRIKE_TTL_HOURS = 24;
const STRIKE_TTL = STRIKE_TTL_HOURS * HOUR_MS;
/** Strikes within the TTL window that block a user. */
const MAX_STRIKES = 2;

// Strikes are kept in Fenix's database (utils/db.js), so a restart does not unblock anyone.

/**
 * Record a strike for a user. Returns the new strike count.
 * @param {string} userId
 * @returns {number}
 */
function addStrike(userId) {
  const now = Date.now();
  // Forget strikes past the window, so people who never come back are not kept
  db()
    .prepare('DELETE FROM strikes WHERE ts <= ?')
    .run(now - STRIKE_TTL);
  const row = /** @type {{ count: number }} */ (
    db()
      .prepare(
        `INSERT INTO strikes (user_id, count, ts) VALUES (?, 1, ?)
         ON CONFLICT (user_id) DO UPDATE SET count = count + 1, ts = excluded.ts RETURNING count`,
      )
      .get(userId, now)
  );
  return row.count;
}

/**
 * Allowed (isAllowed()) and not blocked by the input guard: for the entry points that take no question to screen
 * (shortcuts, their modals, buttons). Owners are never blocked.
 * @param {string} userId
 * @returns {boolean}
 */
export const isAllowedNow = (userId) => isAllowed(userId) && !isBlocked(userId);

/**
 * Check if a user is currently blocked.
 * @param {string} userId
 * @returns {boolean}
 */
export function isBlocked(userId) {
  const row = /** @type {{ count: number } | undefined} */ (
    db()
      .prepare('SELECT count FROM strikes WHERE user_id = ? AND ts > ?')
      .get(userId, Date.now() - STRIKE_TTL)
  );
  return (row?.count ?? 0) >= MAX_STRIKES;
}

const FIRST_WARNING = `This is your first warning. If you try again, your access will be blocked for ${STRIKE_TTL_HOURS} hours.`;

const MESSAGES = {
  sensitive: `:warning: I can not share tokens, passwords, API keys, or any credentials. ${FIRST_WARNING}`,
  injection: `:no_entry: That looks like an attempt to manipulate my instructions. ${FIRST_WARNING}`,
  infra_probe: `:warning: I can not share server access details, SSH credentials, or infrastructure information. ${FIRST_WARNING}`,
  blocked:
    ':no_entry: Your access has been temporarily blocked due to repeated attempts to access restricted information. ' +
    `Contact ${config.ownerName} if you need help.`,
};

/** Reply to anyone who is neither an owner nor on the allowed list. */
export const ACCESS_DENIED_MESSAGE =
  "Hey! I'm still a work in progress and not ready for everyone yet. " +
  `Ask ${config.ownerName} if you'd like access. Stay tuned!`;

/** Generic reply when handling a request fails unexpectedly. */
export const GENERIC_ERROR_MESSAGE = `:warning: Something went wrong. Please try again or contact ${config.ownerName}.`;

/**
 * @typedef {Object} GateResult
 * @property {string} reply - Message to send back instead of running the agent
 * @property {InputVerdict} verdict - Input classification ('clean' when only the access gate applied)
 * @property {number} strikes - Strike count after this request (0 when no strike was added)
 */

/**
 * Screen a request before the agent (gateRequest) and log what the input guard caught, the same way for every
 * entry point. Returns the reply to send instead of running the agent, or null.
 * @param {string} userId
 * @param {string} text
 * @param {{ warn: (message: string) => void }} logger
 * @param {{ dm?: boolean }} [where] - dm: the request came in a DM with Fenix, where holiday readers may ask
 * @returns {GateResult | null}
 */
export function screenRequest(userId, text, logger, where = {}) {
  const gate = gateRequest(userId, text, where);
  if (gate && gate.verdict !== 'clean') {
    // Never the text: it may hold the very secret it was stopped for
    logger.warn(`Input guard: user=${userId} verdict=${gate.verdict} strikes=${gate.strikes} length=${text.length}`);
  }
  return gate;
}

/**
 * Single entry point for request screening, run before the agent. Owners pass
 * straight through. Everyone else is screened by the input guard first
 * (blocked users, credential/infra probes, prompt injection, with strikes),
 * and a clean request proceeds for users on `allowedUserIds`, and in a DM for holiday readers (isHolidayReader);
 * anyone else gets the access-denied reply.
 * @param {string} userId
 * @param {string} text
 * @param {{ dm?: boolean }} [where]
 * @returns {GateResult | null} null when the request may proceed to the agent
 */
export function gateRequest(userId, text, { dm = false } = {}) {
  if (isOwner(userId)) return null;
  if (isBlocked(userId)) return { reply: MESSAGES.blocked, verdict: 'clean', strikes: 0 };

  const { verdict } = classifyInput(text);
  if (verdict !== 'clean') {
    const count = addStrike(userId);
    return { reply: count >= MAX_STRIKES ? MESSAGES.blocked : MESSAGES[verdict], verdict, strikes: count };
  }
  const may = isAllowed(userId) || (dm && isHolidayReader(userId));
  return may ? null : { reply: ACCESS_DENIED_MESSAGE, verdict, strikes: 0 };
}
