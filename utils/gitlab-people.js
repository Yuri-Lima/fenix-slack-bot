import { config } from '../config.js';
import { isFullMember } from './slack.js';

// The one way Fenix tells which Slack person a GitLab user is: gitlab.people in the config, else the member whose
// Slack handle is the GitLab user name. Never by display name, which anyone can change to someone else's, nor by
// e-mail, which GitLab hides.

/** Statuses that say someone is not working: Slack's own holiday and sick ones, and how people write them. */
const OFF_WORK =
  /:(palm_tree|desert_island|beach_with_umbrella|face_with_thermometer|sick|hospital):|\b(vacation|holidays?|urlaub|sick|krank|férias|vacaciones)\b/i;

/**
 * GitLab's own users for access tokens, which are nobody.
 * @param {string} username
 * @returns {boolean}
 */
export const isTokenUser = (username) => /^(project|group)_\d+_bot(_|$)/.test(username);

/**
 * @param {import('../agent/tools/slack.js').SlackDirectory} directory
 * @param {string} username - GitLab user name
 * @returns {Promise<any | null>} the Slack member; null when nobody matches
 */
export async function slackMember(directory, username) {
  const members = await directory.members();
  const id = config.gitlab.people[username];
  if (id) return members.find((m) => m.id === id) ?? null;
  // Guests and people of other workspaces are never matched by handle
  return members.find((m) => m.name?.toLowerCase() === username.toLowerCase() && isFullMember(m)) ?? null;
}

/**
 * Who is told in place of a GitLab user who is not in Slack: their manager, by gitlab.managers in the config.
 * @param {import('../agent/tools/slack.js').SlackDirectory} directory
 * @param {string} username - GitLab user name
 * @returns {Promise<any | null>} the Slack member; null when none is set
 */
export async function managerOf(directory, username) {
  const id = config.gitlab.managers[username];
  return (id && (await directory.members()).find((m) => m.id === id)) || null;
}

/**
 * Whether someone's Slack status says they are on holiday or sick. Being away does not count: most people show as
 * away for much of a working day.
 * @param {any} member
 * @returns {boolean}
 */
export const isOffWork = (member) =>
  OFF_WORK.test(`${member.profile?.status_emoji ?? ''} ${member.profile?.status_text ?? ''}`);
