import { config } from '../config.js';
import { budgetOverrides, removeBudgetOverride, setBudgetOverride } from './budget-overrides-store.js';
import { isActive, parseEnd, untilEnd } from './expiry.js';
import { money } from './helpers.js';
import { isAllowed, isOwner } from './input-guard.js';
import { userIdIn } from './slack.js';
import { dateLabel, endLabel } from './time.js';
import { billedSpend, limitSource, limitsFor, spentBy, teamSpend } from './usage-budget.js';

// Owners change a person's spending limits by asking: the budget_limits agent tool and the `limit` command
// (no AI tokens, so it also works while the API credits are used up) both use these functions, and both
// return the same texts.

/** The most a limit set by asking may be, so a typo cannot open the budget. */
const MAX_LIMIT_USD = 1000;

/** @typedef {(userId: string) => Promise<string>} NameOf - Slack display name for a user ID */
/** @typedef {{ id: string, name: string }} Person */

/** People whose limits matter: the access list, plus anyone who already has their own limits. Never owners. */
function limitablePeople() {
  const ids = [
    ...config.allowedUserIds,
    ...Object.keys(config.usage.budgets.perUser),
    ...Object.keys(budgetOverrides()),
  ];
  return [...new Set(ids)].filter((id) => !isOwner(id));
}

/**
 * The people whose limits matter, with their names.
 * @param {NameOf} nameOf
 * @returns {Promise<Person[]>}
 */
const peopleNamed = (nameOf) => Promise.all(limitablePeople().map(async (id) => ({ id, name: await nameOf(id) })));

/**
 * Find the person meant: a Slack mention (`<@U123>`), a user ID, or part of the name of someone on the access
 * list.
 * @param {string} query
 * @param {NameOf} nameOf
 * @returns {Promise<Person | { candidates: string[] }>} candidates: the names that matched (none, or several)
 */
export async function findPerson(query, nameOf) {
  const q = query.trim().replace(/^@/, '');
  const id = userIdIn(q);
  if (id) return { id, name: await nameOf(id) };
  const people = await peopleNamed(nameOf);
  const needle = q.toLowerCase();
  const hits = people.filter((p) => p.name.toLowerCase().includes(needle));
  if (hits.length === 1) return hits[0];
  const exact = hits.filter((p) => p.name.toLowerCase() === needle);
  return exact.length === 1 ? exact[0] : { candidates: hits.map((p) => p.name) };
}

/** The reply when no single person matched. */
export async function notFoundText(
  /** @type {string} */ query,
  /** @type {string[]} */ candidates,
  /** @type {NameOf} */ nameOf,
) {
  if (candidates.length) return `"${query}" matches several people: ${candidates.join(', ')}. Which one?`;
  const names = await Promise.all(limitablePeople().map(nameOf));
  return `I don't know anyone called "${query}" on Fenix's access list${names.length ? ` (${names.join(', ')})` : ''}.`;
}

/** `$5.00 a day, $30.00 a month` (a null limit reads "no daily limit"). */
const limitsText = (/** @type {{ dailyUsd: number | null, monthlyUsd: number | null }} */ l) =>
  `${l.dailyUsd === null ? 'no daily limit' : `${money(l.dailyUsd)} a day`}, ` +
  `${l.monthlyUsd === null ? 'no monthly limit' : `${money(l.monthlyUsd)} a month`}`;

/**
 * One line about a person: their limits now, where they come from, what follows, and what they used.
 * @param {Person} person
 * @param {Date} [now]
 * @param {Map<string, { dayUsd: number, monthUsd: number }>} [spend] - billed spend (billedSpend), when the caller
 *   already has it
 * @returns {string}
 */
export function describeLimits({ id, name }, now = new Date(), spend = billedSpend().spend) {
  const limits = limitsFor(id, now);
  const src = limitSource(id, now);
  const parts = [];
  if (src.source === 'asked')
    parts.push(`set by ${src.setBy}${src.setAt ? ` on ${dateLabel(new Date(src.setAt))}` : ''}`);
  if (src.source === 'config') parts.push('from fenix.config.json');
  const end = untilEnd(src.until);
  if (end) parts.push(`until ${endLabel(end)}, then ${limitsText(limitsFor(id, end))}`);
  const spent = spentBy(spend, id);
  const access = isAllowed(id) ? '' : ' Not on the access list, so they cannot ask Fenix yet.';
  return (
    `${name}: ${limitsText(limits)}${parts.length ? ` (${parts.join('; ')})` : ' (default)'}. ` +
    `Used ${money(spent.dayUsd)} today, ${money(spent.monthUsd)} this month.${access}`
  );
}

/** @typedef {{ dailyUsd?: number, monthlyUsd?: number, until?: string }} LimitChange - until: what the owner wrote */

/**
 * Whether setLimits() would make a change, before anyone confirms it: why not, or the end it would have.
 * @param {Person} person
 * @param {LimitChange} change
 * @param {Date} [now]
 * @returns {{ error: string } | { until: Date | undefined }}
 */
export function checkLimitChange(person, { dailyUsd, monthlyUsd, until }, now = new Date()) {
  if (isOwner(person.id)) return { error: `${person.name} is an owner; owners have no spending limits.` };
  if (dailyUsd === undefined && monthlyUsd === undefined) {
    return { error: 'Give a daily and/or a monthly limit in USD, e.g. 5 a day.' };
  }
  for (const v of [dailyUsd, monthlyUsd]) {
    if (v !== undefined && !(Number.isFinite(v) && v > 0 && v <= MAX_LIMIT_USD)) {
      return { error: `A limit must be more than $0 and at most ${money(MAX_LIMIT_USD)}.` };
    }
  }
  const end = until === undefined ? undefined : parseEnd(until, now);
  if (end && 'error' in end) return { error: end.error };
  return { until: end?.until };
}

/**
 * Set a person's daily and/or monthly limit. Fields not given keep the limit an owner set before (while it
 * applies). Returns the reply, or an error text.
 * @param {Person} person
 * @param {LimitChange} change
 * @param {string} setBy
 * @param {Date} [now]
 * @returns {{ ok: boolean, text: string }}
 */
export function setLimits(person, { dailyUsd, monthlyUsd, until }, setBy, now = new Date()) {
  const end = checkLimitChange(person, { dailyUsd, monthlyUsd, until }, now);
  if ('error' in end) return { ok: false, text: end.error };

  const before = budgetOverrides()[person.id];
  const kept = isActive(before, now) ? before : undefined;
  setBudgetOverride(person.id, {
    ...(kept?.dailyUsd !== undefined && { dailyUsd: kept.dailyUsd }),
    ...(kept?.monthlyUsd !== undefined && { monthlyUsd: kept.monthlyUsd }),
    ...(dailyUsd !== undefined && { dailyUsd }),
    ...(monthlyUsd !== undefined && { monthlyUsd }),
    ...(end.until ? { until: end.until.toISOString() } : kept?.until && { until: kept.until }),
    setBy,
    setAt: now.toISOString(),
  });
  return { ok: true, text: `Done. ${describeLimits(person, now)}` };
}

/**
 * Remove the limits an owner set by asking, so the person's config entry or the defaults apply again.
 * @param {Person} person
 * @param {Date} [now]
 * @returns {{ ok: boolean, text: string }}
 */
export function resetLimits(person, now = new Date()) {
  if (!removeBudgetOverride(person.id)) return { ok: false, text: nothingToReset(person) ?? '' };
  return { ok: true, text: `Reset. ${describeLimits(person, now)}` };
}

/**
 * Why resetLimits() would change nothing, or null when the person has limits set by asking.
 * @param {Person} person
 * @returns {string | null}
 */
export function nothingToReset(person) {
  if (budgetOverrides()[person.id]) return null;
  return config.usage.budgets.perUser[person.id]
    ? `${person.name} has no limits set by asking; theirs come from fenix.config.json (usage.budgets.perUser).`
    : `${person.name} already has the default limits.`;
}

/**
 * The defaults and everyone's limits and spend.
 * @param {NameOf} nameOf
 * @param {Date} [now]
 * @returns {Promise<string>}
 */
export async function listLimits(nameOf, now = new Date()) {
  const b = config.usage.budgets;
  const { spend } = billedSpend();
  const teamUsd = teamSpend(spend);
  const header =
    `Defaults: ${limitsText({ dailyUsd: b.userDailyUsd, monthlyUsd: b.userMonthlyUsd })} per person; ` +
    `team ${b.teamMonthlyUsd === null ? 'no limit' : `${money(b.teamMonthlyUsd)} a month`} (used ${money(teamUsd)}); ` +
    `${b.threadMaxUsd === null ? 'no thread limit' : `${money(b.threadMaxUsd)} a thread`}; ` +
    `${b.replyMaxUsd === null ? 'no reply cap' : `${money(b.replyMaxUsd)} a reply`}. Owners have no limits.`;
  const people = await peopleNamed(nameOf);
  const lines = people.sort((a, c) => a.name.localeCompare(c.name)).map((p) => `• ${describeLimits(p, now, spend)}`);
  return [header, ...lines].join('\n');
}
