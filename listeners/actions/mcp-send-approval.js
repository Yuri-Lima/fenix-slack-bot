import { deliverMessage } from '../../agent/tools/slack.js';
import { takeDraft } from '../../mcp/send-approval.js';
import { slackDirectory } from '../../utils/slack-directory.js';
import { recordUsage, ruleBasedRun } from '../../utils/usage-store.js';
import { buildSendDecisionBlocks, SEND_ACTION } from '../../views/mcp-send-approval-builder.js';
import { ownerDecision } from './owner-decision.js';

/** Send (or make the edit of) or discard a message an MCP client drafted, from the DM buttons. Only owners can decide. */
export const handleMcpSendDecision = ownerDecision('MCP send approval', async ({ action, userId, client }) => {
  const startedAt = Date.now();
  const draft = takeDraft(action.value || '');
  /** @type {'sent' | 'failed' | 'discarded'} */
  let outcome = 'discarded';
  let result = '';
  if (draft && action.action_id === SEND_ACTION) {
    try {
      const posted = await deliverMessage(client, slackDirectory(client), draft.target, draft.text, draft.attachment);
      outcome = posted.isError ? 'failed' : 'sent';
      result = posted.content[0].text;
    } finally {
      draft.attachment?.release();
    }
  } else {
    draft?.attachment?.release();
  }
  if (draft) {
    // The client's tool call was logged when it drafted; this records the owner's decision
    recordUsage({
      ...ruleBasedRun(
        'mcp',
        `${draft.target.editTs ? 'slack_edit_message' : 'slack_send_message'} ${outcome}`,
        startedAt,
      ),
      outcome: outcome === 'failed' ? 'error' : 'ok',
      userId,
      userName: draft.caller,
    });
  }
  return {
    text: draft ? `MCP message ${outcome}` : 'MCP draft expired',
    blocks: buildSendDecisionBlocks(draft, outcome, userId, result),
  };
});
