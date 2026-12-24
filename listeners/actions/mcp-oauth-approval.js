import { decideAuthorization, listSignIns, revokeSignIn } from '../../mcp/oauth.js';
import { APPROVE_ACTION, buildDecisionBlocks, connectionsList } from '../../views/mcp-oauth-approval-builder.js';
import { ownerDecision } from './owner-decision.js';

/** Approve or deny an MCP sign-in from the buttons an owner gets for its code. Only owners can decide. */
export const handleMcpOAuthDecision = ownerDecision('MCP sign-in', async ({ action, userId }) => {
  const decision = action.action_id === APPROVE_ACTION ? 'approved' : 'denied';
  const request = decideAuthorization(action.value || '', decision, userId);
  const outcome = request ? decision : 'expired';
  return {
    text: `MCP sign-in ${outcome}`,
    blocks: buildDecisionBlocks(request?.clientName || 'The client', outcome, userId),
  };
});

/** Sign an app out, from the `connections` list. Only owners can. */
export const handleMcpSignOut = ownerDecision('MCP sign-ins', async ({ action }) => {
  revokeSignIn(action.value || '');
  return connectionsList(listSignIns());
});
