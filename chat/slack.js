import { confirmMessage } from '../listeners/views/confirm-builder.js';

// A Slack thread as a ChatSurface (chat/surface.js): the reactions, the resolved check mark and the confirmation
// buttons go to the thread through the bot's Web API client.

/**
 * @param {{ client: import('@slack/web-api').WebClient, channelId: string, threadTs: string, messageTs: string }} where
 *   the thread, and the question in it
 * @returns {import('./surface.js').ChatSurface}
 */
export function slackSurface({ client, channelId, threadTs, messageTs }) {
  /** @param {string} name @param {string} timestamp */
  const react = async (name, timestamp) => {
    await client.reactions.add({ channel: channelId, timestamp, name });
  };
  return {
    platform: 'slack',
    direct: channelId.startsWith('D'),
    react: (emoji) => react(emoji, messageTs),
    markResolved: () => react('white_check_mark', threadTs),
    postConfirm: async (action) => {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        unfurl_links: false,
        ...confirmMessage(action),
      });
    },
  };
}
