import { decideAuthorization } from '../../mcp/oauth.js';
import { APPROVE_ACTION, buildDecisionBlocks } from '../views/mcp-oauth-approval-builder.js';
import { ownerDecision } from './owner-decision.js';

/** Approve or deny an MCP sign-in from the DM buttons. Only owners can decide. */
export const handleMcpOAuthDecision = ownerDecision('MCP sign-in', async ({ action, userId }) => {
  const decision = action.action_id === APPROVE_ACTION ? 'approved' : 'denied';
  const request = decideAuthorization(action.value || '', decision, userId);
  const outcome = request ? decision : 'expired';
  return {
    text: `MCP sign-in ${outcome}`,
    blocks: buildDecisionBlocks(request?.clientName || 'The client', outcome, userId),
  };
});
