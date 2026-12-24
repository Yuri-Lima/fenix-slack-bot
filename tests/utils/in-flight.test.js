import assert from 'node:assert';
import { describe, it } from 'node:test';
import { App } from '@slack/bolt';
import { drain, track } from '../../utils/in-flight.js';

/** Work that ends when told to. */
function open() {
  /** @type {(value?: any) => void} */
  let end = () => {};
  const work = new Promise((resolve) => {
    end = resolve;
  });
  return { work, end };
}

describe('drain', () => {
  it('is done at once when nothing runs', async () => {
    assert.strictEqual(await drain(10_000), 0);
  });

  it('waits for running work, failed work and what starts meanwhile', async () => {
    const first = open();
    const second = open();
    /** @type {string[]} */
    const done = [];
    void track(first.work.then(() => done.push('first')));
    await assert.rejects(track(Promise.reject(new Error('no'))), /no/);
    setTimeout(() => {
      void track(second.work.then(() => done.push('second')));
      first.end();
      setTimeout(second.end, 10);
    }, 10);
    assert.strictEqual(await drain(10_000), 0);
    assert.deepStrictEqual(done, ['first', 'second']);
  });

  it('gives up when the time is over and says how much is left', async () => {
    const stuck = open();
    void track(stuck.work);
    assert.strictEqual(await drain(10), 1);
    stuck.end();
    assert.strictEqual(await drain(10_000), 0);
  });

  it("covers a Slack listener's whole work, as app.js tracks it", async () => {
    const app = new App({
      receiver: { init() {}, start: async () => {}, stop: async () => {} },
      authorize: async () => ({ botToken: 'xoxb-test', botUserId: 'U0BOT', botId: 'B0BOT' }),
    });
    const answer = open();
    const started = open();
    let answered = false;
    app.use(({ next }) => track(next()));
    app.event('app_mention', async () => {
      started.end();
      await answer.work;
      answered = true;
    });
    void app.processEvent({
      body: { type: 'event_callback', team_id: 'T1', event: { type: 'app_mention', user: 'U1', channel: 'C1' } },
      ack: async () => {},
    });
    await started.work;
    assert.strictEqual(await drain(10), 1);
    answer.end();
    assert.strictEqual(await drain(10_000), 0);
    assert.ok(answered);
  });
});
