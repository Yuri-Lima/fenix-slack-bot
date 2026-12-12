// The one description of a conversation Fenix answers in, whatever the chat platform: what an agent run may do in
// it besides answering (react, mark it resolved, ask for a confirmation). Each platform has its own implementation
// (chat/slack.js); the agent and its tools only ever use this.

/**
 * @typedef {Object} ChatSurface
 * @property {'slack'} platform - where the conversation is; tools that only work there check it
 * @property {boolean} direct - a one-to-one conversation with Fenix (a DM), where personal tools are offered
 * @property {(emoji: string) => Promise<void>} react - an emoji reaction on the question
 * @property {() => Promise<void>} markResolved - mark the conversation's request as resolved
 * @property {(action: import('../utils/pending-actions.js').PendingAction) => Promise<void>} postConfirm - show a held
 *   change with Confirm and Cancel buttons in the conversation (agent/tools/confirmed.js)
 */

export {};
