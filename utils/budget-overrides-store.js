import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { jsonStore } from './json-file.js';

// Spending limits that owners set for a person by asking Fenix (the budget_limits tool or the `limit`
// command). They live in data/, which deploys never overwrite, and take precedence over the person's
// entry in fenix.config.json (usage.budgets.perUser). utils/usage-budget.js limitsFor() combines both.

/**
 * @typedef {Object} BudgetOverride
 * @property {number} [dailyUsd]
 * @property {number} [monthlyUsd]
 * @property {string} [until] - When it stops applying: an ISO instant (older entries: a last day "YYYY-MM-DD",
 *   through its end in config.timeZone; see utils/expiry.js)
 * @property {string} setBy - Who asked (Slack name)
 * @property {string} setAt - ISO time
 */

const store = jsonStore(
  join(resolvePath(config.dataDir), 'budget-overrides.json'),
  () => /** @type {Record<string, BudgetOverride>} */ ({}),
  { key: 'overrides' },
);

/** @returns {Record<string, BudgetOverride>} Slack user ID -> override */
export const budgetOverrides = () => store.get();

/**
 * Set (replace) a person's override.
 * @param {string} userId
 * @param {BudgetOverride} override - already validated
 * @returns {void}
 */
export function setBudgetOverride(userId, override) {
  store.set({ ...budgetOverrides(), [userId]: override });
}

/**
 * Remove a person's override. Returns false if they had none.
 * @param {string} userId
 * @returns {boolean}
 */
export function removeBudgetOverride(userId) {
  const { [userId]: removed, ...rest } = budgetOverrides();
  if (!removed) return false;
  store.set(rest);
  return true;
}
