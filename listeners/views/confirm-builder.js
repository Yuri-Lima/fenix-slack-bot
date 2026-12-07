import { decisionButtons, expiresContext, section, sectionChunks } from './blocks.js';

/** @typedef {import('@slack/types').KnownBlock} Block */
/** @typedef {import('../../utils/pending-actions.js').PendingAction} PendingAction */

export const CONFIRM_ACTION = 'agent_confirm';
export const CANCEL_ACTION = 'agent_cancel';

/**
 * A change the agent wants to make, with the buttons that decide it.
 * @param {PendingAction} action
 * @returns {{ text: string, blocks: Block[] }}
 */
export const confirmMessage = (action) => ({
  text: 'Please confirm this change.',
  blocks: [
    ...sectionChunks(`:raised_hand: <@${action.userId}>, please confirm:\n${action.what}`),
    expiresContext('Nothing is changed until you click Confirm', action.expiresAt, 'in 30 minutes'),
    decisionButtons(action.id, { id: CONFIRM_ACTION, text: 'Confirm' }, { id: CANCEL_ACTION, text: 'Cancel' }),
  ],
});

/**
 * The same message after the decision, without its buttons.
 * @param {string} text - the outcome (mrkdwn)
 * @returns {{ text: string, blocks: Block[] }}
 */
export const confirmedMessage = (text) => ({ text, blocks: [section(text)] });
