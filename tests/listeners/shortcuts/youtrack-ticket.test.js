import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

process.env.SLACK_USER_TOKEN = 'xoxp-owner';
const createIssue = mock.fn(async () => ({ idReadable: 'DEV-1' }));
const attachSlackFiles = mock.fn(async () => ({ attached: [], skipped: [] }));
mock.module('../../../integrations/youtrack.js', {
  namedExports: {
    attachSlackFiles,
    createIssue,
    issueUrl: (/** @type {string} */ id) => `https://yt.example/issue/${id}`,
    DEFAULT_PRIORITY: 'Normal',
    DEFAULT_TYPE: 'Task',
    ISSUE_TYPES: ['Task', 'Bug'],
    PRIORITIES: ['Normal', 'Major'],
  },
});

const { handleYouTrackShortcut } = await import('../../../listeners/shortcuts/youtrack-ticket.js');
const { handleYouTrackTicketModal } = await import('../../../listeners/views/youtrack-ticket-modal.js');
const { ACCESS_DENIED_MESSAGE } = await import('../../../utils/input-guard.js');

const logger = { error: mock.fn(), warn: mock.fn(), info: mock.fn() };

/** A thread of `count` long messages, each with a file. */
function fakeClient(count = 0) {
  const messages = Array.from({ length: count }, (_, i) => ({
    user: `U0P${i}`,
    ts: `1.${i}`,
    text: `"quoted"\n${'line '.repeat(80)}`,
    files: [{ name: `f${i}.png`, mimetype: 'image/png', url_private: `https://files.slack.com/f${i}`, size: 10 }],
  }));
  return {
    users: { info: mock.fn(async ({ user }) => ({ user: { real_name: `Name-${user}` } })) },
    conversations: {
      replies: mock.fn(async () => ({ messages })),
      history: mock.fn(async () => ({ messages: [] })),
      open: mock.fn(async () => ({ channel: { id: 'D1' } })),
    },
    chat: { postMessage: mock.fn(async () => ({ ok: true })) },
    views: {
      open: mock.fn(async () => ({ view: { id: 'V1' } })),
      update: mock.fn(async () => ({ ok: true })),
    },
  };
}
/** A conversation the bot cannot read, and the owner's user token can: one message with a screenshot. */
function hidden() {
  const client = fakeClient();
  const read = mock.fn(async (/** @type {any} */ a) => {
    if (!a.token) throw Object.assign(new Error('x'), { data: { error: 'channel_not_found' } });
    const files = [{ name: 'shot.png', mimetype: 'image/png', url_private: 'https://files.slack.com/shot', size: 10 }];
    return { messages: [{ user: 'U0P0', ts: '1.0', text: 'in a DM', files }] };
  });
  Object.assign(client.conversations, { replies: read, history: read });
  return Object.assign(client, { auth: { test: mock.fn(async () => ({ user_id: 'U0OWNER' })) } });
}
const shortcut = (/** @type {string} */ user) => ({
  trigger_id: 'T1',
  user: { id: user },
  channel: { id: 'C1' },
  message: { ts: '1.0', thread_ts: '1.0', user: 'U0P0', text: 'x'.repeat(5000) },
});

describe('handleYouTrackShortcut', () => {
  it('shows the access-denied notice to people who may not use Fenix, without reading the conversation', async () => {
    const client = fakeClient(3);
    await handleYouTrackShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0STRANGER'), client, logger }),
    );
    assert.strictEqual(client.views.open.mock.callCount(), 1);
    assert.strictEqual(client.views.open.mock.calls[0].arguments[0].view.blocks[0].text.text, ACCESS_DENIED_MESSAGE);
    assert.strictEqual(client.conversations.replies.mock.callCount(), 0);
    assert.strictEqual(client.views.update.mock.callCount(), 0);
  });

  it('keeps private_metadata and the preview within Slack limits on a long thread', async () => {
    const client = fakeClient(50);
    await handleYouTrackShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0ALLOWED'), client, logger }),
    );
    const { view } = client.views.update.mock.calls[0].arguments[0];
    assert.ok(view.private_metadata.length <= 3000, `metadata is ${view.private_metadata.length} characters`);
    assert.ok(view.blocks[0].text.text.length <= 3000, `preview is ${view.blocks[0].text.text.length} characters`);
    const source = JSON.parse(view.private_metadata);
    assert.strictEqual(source.cut, true);
    assert.deepStrictEqual([source.channelId, source.threadTs], ['C1', '1.0']);
  });

  it("reads a conversation Fenix is not in with the user token only for the token's owner", async () => {
    const tokensUsed = (/** @type {any} */ client) =>
      client.conversations.replies.mock.calls.map((/** @type {any} */ c) => c.arguments[0].token ?? 'bot');

    const forAllowed = hidden();
    await handleYouTrackShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0ALLOWED'), client: forAllowed, logger }),
    );
    assert.ok(
      tokensUsed(forAllowed).every((t) => t === 'bot'),
      `read with ${tokensUsed(forAllowed)} for someone else`,
    );

    const forOwner = hidden();
    await handleYouTrackShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0OWNER'), client: forOwner, logger }),
    );
    assert.ok(tokensUsed(forOwner).includes('xoxp-owner'));
    assert.match(forOwner.views.update.mock.calls[0].arguments[0].view.blocks[0].text.text, /in a DM/);
  });
});

describe('handleYouTrackTicketModal', () => {
  const view = {
    private_metadata: JSON.stringify({
      channelId: 'C1',
      messageTs: '1.0',
      threadTs: '1.0',
      messageUser: 'U0P0',
      messageText: 'cut',
    }),
    state: {
      values: {
        summary_block: { summary_input: { value: 'Broken build' } },
        type_block: { type_select: { selected_option: { value: 'Bug' } } },
        priority_block: { priority_select: { selected_option: { value: 'Major' } } },
      },
    },
  };

  it('copies the files with the token that read the conversation', async () => {
    /** The token the ticket's files were downloaded with. @param {any} client @param {string} user */
    const filesTokenFor = async (client, user) => {
      attachSlackFiles.mock.resetCalls();
      await handleYouTrackTicketModal(
        /** @type {any} */ ({
          ack: async () => {},
          body: { user: { id: user }, view },
          client,
          context: { botToken: 'xoxb-bot' },
          logger,
        }),
      );
      return attachSlackFiles.mock.calls[0]?.arguments[0];
    };
    assert.strictEqual(await filesTokenFor(hidden(), 'U0OWNER'), 'xoxp-owner', 'a DM Fenix is not in, for its owner');
    assert.strictEqual(await filesTokenFor(fakeClient(2), 'U0ALLOWED'), 'xoxb-bot', 'a thread Fenix can read');
  });

  it('creates nothing for people who may not use Fenix', async () => {
    createIssue.mock.resetCalls();
    const client = fakeClient(2);
    await handleYouTrackTicketModal(
      /** @type {any} */ ({
        ack: async () => {},
        body: { user: { id: 'U0STRANGER' }, view },
        client,
        context: {},
        logger,
      }),
    );
    assert.strictEqual(createIssue.mock.callCount(), 0);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('builds the description from the whole thread, gathered again on submit', async () => {
    createIssue.mock.resetCalls();
    const client = fakeClient(50);
    await handleYouTrackTicketModal(
      /** @type {any} */ ({
        ack: async () => {},
        body: { user: { id: 'U0ALLOWED' }, view },
        client,
        context: {},
        logger,
      }),
    );
    const [{ description }] = /** @type {any} */ (createIssue.mock.calls[0].arguments);
    assert.ok(description.includes('**Name-U0P49:**'), 'the last message of the thread is in the ticket');
  });
});

describe('a ticket from a message with a password', () => {
  it('leaves its text out, also when Fenix cannot read the conversation', async () => {
    const client = fakeClient();
    const sc = shortcut('U0OWNER');
    sc.message.text = 'Passwort für Staging: Geheim1';
    await handleYouTrackShortcut(/** @type {any} */ ({ ack: async () => {}, shortcut: sc, client, logger }));
    const shown = JSON.stringify(client.views.update.mock.calls.map((c) => c.arguments));
    assert.match(shown, /may have a password typed in it/);
    assert.ok(!shown.includes('Geheim1'));
  });
});
