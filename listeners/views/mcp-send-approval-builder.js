import { formatBytes } from '../../utils/helpers.js';
import { context, decisionButtons, expiresContext, quote, section, sectionChunks } from './blocks.js';

/** @typedef {import('@slack/types').KnownBlock} Block */

export const SEND_ACTION = 'mcp_send_approve';
export const DISCARD_ACTION = 'mcp_send_discard';

/**
 * What a draft is, to a person: "message to #team", "edit of Fenix's message <link>".
 * @param {import('../../agent/tools/slack.js').SendTarget} target
 */
const draftName = (target) =>
  target.editTs ? `edit of Fenix's message ${target.where}` : `message to *${target.where}*`;

/**
 * The draft's body: its text quoted, and its attachment named (the file itself is previewed just above).
 * @param {import('../../mcp/send-approval.js').Draft} draft
 * @returns {Block[]}
 */
function draftBody(draft) {
  /** @type {Block[]} */
  const blocks = draft.text ? sectionChunks(quote(draft.text)) : [];
  if (draft.target.editTs) {
    const { before } = draft.target;
    const now = before === undefined ? [context('Fenix cannot read the message, so it is not shown here.')] : [];
    blocks.unshift(...now, ...(before ? [context('Now'), ...sectionChunks(quote(before)), context('New')] : []));
  }
  if (draft.attachment) {
    const { kind, filename, size } = draft.attachment;
    const icon = { image: ':frame_with_picture:', video: ':film_frames:', pdf: ':page_facing_up:', text: ':scroll:' }[
      kind
    ];
    const preview = draft.previewFailed ? 'the preview could not be shown' : 'preview above';
    blocks.push(context(`${icon} With ${kind} \`${filename}\` (${formatBytes(size)}) · ${preview}`));
  }
  return blocks;
}

/**
 * DM asking an owner to send or discard a message an MCP client drafted.
 * @param {import('../../mcp/send-approval.js').Draft} draft
 * @returns {Block[]}
 */
export function buildSendApprovalBlocks(draft) {
  return [
    section(
      `:outbox_tray: *${draft.caller}* wants to ${draft.target.editTs ? `change Fenix's message ${draft.target.where}` : `post as Fenix to *${draft.target.where}*`}:`,
    ),
    ...draftBody(draft),
    expiresContext('Nothing happens until you click Send', draft.expiresAt, 'in 30 minutes'),
    decisionButtons(draft.id, { id: SEND_ACTION, text: 'Send' }, { id: DISCARD_ACTION, text: 'Discard' }),
  ];
}

/**
 * The DM after a decision (buttons removed, draft kept for the record).
 * @param {import('../../mcp/send-approval.js').Draft | null} draft - null when expired or already decided
 * @param {'sent' | 'failed' | 'discarded'} outcome
 * @param {string} userId - who decided
 * @param {string} [result] - the post's outcome (link, or why it failed)
 * @returns {Block[]}
 */
export function buildSendDecisionBlocks(draft, outcome, userId, result = '') {
  if (!draft) {
    return [section(':hourglass: This draft expired or was already decided. Nothing was posted.')];
  }
  const head =
    outcome === 'sent'
      ? `:white_check_mark: <@${userId}> sent *${draft.caller}*'s ${draftName(draft.target)}.`
      : outcome === 'failed'
        ? `:warning: <@${userId}> approved *${draft.caller}*'s draft, but it failed.`
        : `:wastebasket: <@${userId}> discarded *${draft.caller}*'s ${draftName(draft.target)}.`;
  /** @type {Block[]} */
  const blocks = [section(head), ...draftBody(draft)];
  if (result) blocks.push(context(result));
  return blocks;
}
