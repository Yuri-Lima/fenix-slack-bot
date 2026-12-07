import { clip } from '../../utils/helpers.js';
import { escapeSlack } from '../../utils/slack.js';
import { dateLabel } from '../../utils/time.js';
import { context, decisionButtons, expiresContext, section } from './blocks.js';
/** @typedef {import('@slack/types').KnownBlock} Block */

export const APPROVE_ACTION = 'mcp_oauth_approve';
export const DENY_ACTION = 'mcp_oauth_deny';
export const SIGN_OUT_ACTION = 'mcp_oauth_sign_out';

/** Sign-ins shown in one list; Slack allows 50 blocks in a message. */
const MAX_LISTED = 40;

/** An app's name, which it chose itself, shown literally. @param {string} name */
const appName = (name) => escapeSlack(clip(name, 40)).replace(/[*_~`\n]/g, ' ');

/**
 * What an owner who sent a sign-in's code decides on.
 * @param {import('../../mcp/oauth.js').PendingRequest} request
 * @returns {Block[]}
 */
export function buildApprovalBlocks(request) {
  const callback = new URL(request.redirectUri).host;
  // For CIMD clients the client_id URL's origin is verified; the name is self-asserted
  const who = request.clientOrigin
    ? `*${appName(request.clientName)}* · verified as \`${new URL(request.clientOrigin).host}\``
    : `*${appName(request.clientName)}* · _the app chose this name; nobody verified it_`;
  return [
    section(
      `:key: ${who}\nwants to connect to Fenix's tools (read-only). Approve only if the code is from a page you opened yourself.`,
    ),
    expiresContext(`Sign-in returns to \`${callback}\``, request.expiresAt, 'in 5 minutes'),
    decisionButtons(request.id, { id: APPROVE_ACTION, text: 'Approve' }, { id: DENY_ACTION, text: 'Deny' }),
  ];
}

/**
 * The DM after a decision (buttons removed).
 * @param {string} clientName
 * @param {'approved' | 'denied' | 'expired'} outcome
 * @param {string} userId
 * @returns {Block[]}
 */
export function buildDecisionBlocks(clientName, outcome, userId) {
  const text =
    outcome === 'approved'
      ? `:white_check_mark: <@${userId}> approved *${appName(clientName)}*. It can now use Fenix's read-only tools.`
      : outcome === 'denied'
        ? `:no_entry: <@${userId}> denied *${appName(clientName)}*.`
        : ':hourglass: This sign-in request expired or was already decided. Start the connection again if needed.';
  return [section(text)];
}

/**
 * The apps signed in to Fenix's tools, each with a Sign out button.
 * @param {import('../../mcp/oauth.js').SignIn[]} signIns
 * @returns {{ text: string, blocks: Block[] }}
 */
export function connectionsList(signIns) {
  const text = signIns.length ? 'Apps signed in to Fenix' : 'No app is signed in to Fenix.';
  const day = (/** @type {number} */ sec) => dateLabel(new Date(sec * 1000), { month: 'long' });
  const more = signIns.length - MAX_LISTED;
  return {
    text,
    blocks: [
      section(`:electric_plug: ${text}`),
      ...signIns.slice(0, MAX_LISTED).map((s) => {
        const who = s.origin ? ` · verified as \`${new URL(s.origin).host}\`` : '';
        const since = s.signedInAt ? ` on ${day(s.signedInAt)}` : '';
        return /** @type {Block} */ ({
          ...section(
            `*${appName(s.name)}*${who}\nApproved by <@${s.approvedBy}>${since}, last renewed ${day(s.lastUsedAt)}`,
          ),
          accessory: {
            type: 'button',
            style: 'danger',
            action_id: SIGN_OUT_ACTION,
            value: s.id,
            text: { type: 'plain_text', text: 'Sign out' },
          },
        });
      }),
      ...(more > 0 ? [context(`${more} more; sign some out to see them.`)] : []),
      ...(signIns.length ? [context('Read-only. A sign-in ends by itself after 90 days.')] : []),
    ],
  };
}
