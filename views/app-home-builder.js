/** What Fenix can do, shown on the Home tab. */
const CAPABILITIES = [
  ':red_circle: *Build failures*: when TeamCity posts a failed build, I reply in its thread with new vs. pre-existing failures, flaky tests, and the likely culprit commits.',
  ':recycle: *Flaky tests*: ask which tests are flaky, what got worse this week, or when a test started failing.',
  ':ticket: *YouTrack*: search, read, create, and update issues. I always confirm before changing anything.',
  ':mag: *Codebase*: search code, read files, and check recent commits.',
  ':desktop_computer: *Servers*: ask what happened on a server, whether it is healthy, or why it went down at a given time. I read its Grafana metrics, logs and alerts, and reply to firing alerts in their thread.',
  ':palm_tree: *Slack status*: for the owner who set it up: set, schedule or clear your status, for example for a vacation.',
  ':label: *Channel topics*: ask for the topic or description of a public channel, or for new ones. I change them after you confirm.',
  ':closed_lock_with_key: *Passwords*: `save a password` keeps one until a time you choose; `passwords` shows the ones saved now.',
];

/**
 * Build the App Home view.
 * @param {string | null} [botUserId] - The bot's user ID for dynamic mentions.
 * @returns {import('@slack/types').HomeView}
 */
export function buildAppHomeView(botUserId = null) {
  const mention = botUserId ? `<@${botUserId}>` : 'me';
  return {
    type: 'home',
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: "Hey there :wave: I'm Fenix, your DevOps assistant.", emoji: true },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: CAPABILITIES.join('\n\n') },
      },
      { type: 'divider' },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `Send me a DM, or mention ${mention} in a channel or thread. In channels I only reply when mentioned. Use \`@Fenix delete\` in a thread to remove my messages from it.`,
          },
        ],
      },
    ],
  };
}
