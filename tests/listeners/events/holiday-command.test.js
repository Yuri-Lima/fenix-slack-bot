import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { after, describe, it, mock } from 'node:test';

const { config, resolvePath } = await import('../../../config.js');
// A folder of its own, so every run starts with nobody's holidays
config.dataDir = `${config.dataDir}/holiday-command-test`;
const { handleHolidayDelete } = await import('../../../listeners/actions/holiday-buttons.js');
const { handleHolidayCommand, parseHolidayCommand } = await import('../../../listeners/events/holiday-command.js');
const { runOwnerCommand } = await import('../../../listeners/events/owner-commands.js');
const { addEntry, holidaysOf, removeEntry, saveSettings, shareHolidays } = await import(
  '../../../utils/holiday-store.js'
);
const { dueReminders, startHolidayReminders } = await import('../../../utils/holiday-reminders.js');
const { createHolidayTools, createSharedHolidayTools } = await import('../../../agent/tools/holidays.js');
const { slackSurface } = await import('../../../chat/slack.js');
/** Agent deps in a Slack conversation. @param {any} d */
const inSlack = (d) => ({ ...d, surface: slackSurface({ ...d, messageTs: d.threadTs }) });
const { isOwner } = await import('../../../utils/input-guard.js');
const { takeAction } = await import('../../../utils/pending-actions.js');
const { fakeNager } = await import('../../fixtures/holidays.js');

const TODAY = '2026-12-07';
const NOW = new Date(`${TODAY}T10:00:00Z`);
const OWNER = 'U0OWNER';
after(() => rmSync(resolvePath(config.dataDir), { recursive: true, force: true }));

describe('parseHolidayCommand', () => {
  const parse = (/** @type {string} */ t) => parseHolidayCommand(t, TODAY);

  it('reads the commands', () => {
    assert.deepStrictEqual(parse('holidays'), { action: 'show' });
    assert.deepStrictEqual(parse('holidays 2027.'), { action: 'show', year: 2027 });
    assert.deepStrictEqual(parse('holiday 21.12. - 31.12.'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-21',
      to: '2026-12-31',
    });
    assert.deepStrictEqual(parse('holiday 28.12.-4.1.'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-28',
      to: '2027-01-04',
    });
    assert.deepStrictEqual(parse('vacaciones 2026-12-24 medio'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-24',
      to: '2026-12-24',
      half: true,
    });
    assert.deepStrictEqual(parse('holiday 28.12. - 5.1. Andorra Family Trip'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-28',
      to: '2027-01-05',
      note: 'Andorra Family Trip',
    });
    assert.deepStrictEqual(parse('holiday 13.1.–21.1. Couple trip to Austria/Saalbach'), {
      action: 'book',
      kind: 'vacation',
      from: '2027-01-13',
      to: '2027-01-21',
      note: 'Couple trip to Austria/Saalbach',
    });
    assert.deepStrictEqual(parse('holiday 24.12. half Nochebuena'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-24',
      to: '2026-12-24',
      half: true,
      note: 'Nochebuena',
    });
    assert.deepStrictEqual(parse('holiday 24.12. halfway home'), {
      action: 'book',
      kind: 'vacation',
      from: '2026-12-24',
      to: '2026-12-24',
      note: 'halfway home',
    });
    assert.deepStrictEqual(
      parse('sick 2.11. to 4.11.'),
      { action: 'book', kind: 'sick', from: '2026-11-02', to: '2026-11-04' },
      'sick leave is noted afterwards',
    );
    assert.deepStrictEqual(parse('holidays calendar 2027'), { action: 'calendar', year: 2027 });
    assert.deepStrictEqual(parse('holidays add 16.8.2027 Lunes siguiente a la Asunción'), {
      action: 'correct',
      day: '2027-08-16',
      name: 'Lunes siguiente a la Asunción',
    });
    assert.deepStrictEqual(parse('holidays remove 15.8.2027'), { action: 'correct', day: '2027-08-15', name: null });
    assert.deepStrictEqual(
      parse(
        'holidays settings 28 days es-as carry 31.03. since 1.3.2024 from 2027 carried 3 in 2027 taken 20 extra 2 workdays mon-fri',
      ),
      {
        action: 'settings',
        changes: {
          daysPerYear: 28,
          region: 'ES-AS',
          carryUntil: '03-31',
          since: '2024-03-01',
          firstYear: 2027,
          carried: { 2027: 3 },
          takenBefore: { 2026: 20 },
          extraDays: { 2026: 2 },
          workdays: [1, 2, 3, 4, 5],
        },
      },
    );
    assert.strictEqual(parse('holidays settings 28 days Oviedo')?.action, 'invalid');
    assert.deepStrictEqual(parse('holidays share <@U0READER|dennes>'), {
      action: 'share',
      readerId: 'U0READER',
      shared: true,
    });
    assert.deepStrictEqual(parse('holidays unshare U0READER'), {
      action: 'share',
      readerId: 'U0READER',
      shared: false,
    });
  });

  it('leaves sentences to the agent', () => {
    for (const t of [
      'holiday season is coming',
      'sick of this build',
      'holidays in Spain next year?',
      'holiday',
      'holiday 24.12. is that a public holiday?',
      'holiday 24.12. <!channel>',
      'holiday 21.12. to Andorra',
      'holidays settings are confusing, can you explain them?',
      'holidays add a reminder for me',
      'holidays share with my boss',
      'holidays add 18.5.2027 <!channel>',
      'holidays 1999',
      `holiday ${' '.repeat(40_000)}x`,
    ]) {
      assert.strictEqual(parse(t), null, t.slice(0, 40));
    }
  });

  it('stays fast on a long message', () => {
    const started = performance.now();
    parse(`holiday ${' '.repeat(40_000)}x`);
    parse(`holidays settings ${'1 '.repeat(20_000)}`);
    parse(`holiday 1${' '.repeat(40_000)}-`);
    assert.ok(performance.now() - started < 100);
  });
});

/** A Slack client that records what it posts and updates. */
const fakeClient = () => ({
  chat: {
    postMessage: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
    postEphemeral: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
    update: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
  },
});
const shown = (/** @type {any} */ m) =>
  [m.text, ...(m.blocks ?? []).map((/** @type {any} */ b) => b.text?.text ?? b.elements?.[0]?.text ?? '')].join('\n');

describe('holiday commands', () => {
  const client = fakeClient();
  const reply = mock.fn(async (/** @type {string} */ _t) => {});
  const run = async (/** @type {string} */ text, dm = /** @type {any} */ ({ channel: 'D1' })) => {
    const command = /** @type {any} */ (parseHolidayCommand(text, TODAY));
    await handleHolidayCommand({ client: /** @type {any} */ (client), userId: OWNER, command, dm, reply, now: NOW });
    return shown(client.chat.postMessage.mock.calls.at(-1)?.arguments[0]);
  };

  it('sets up, asks about days already taken, books, and shows the balance in the DM', async (t) => {
    fakeNager(t);
    assert.match(await run('holidays'), /Set up your holidays first/);
    assert.match(await run('holidays settings 28 days ES-XX'), /ES-XX is not a region/);
    const set = await run('holidays settings 28 days ES-AS');
    assert.match(set, /28 working days a year · public holidays of ES-AS · you work Mon, Tue, Wed, Thu, Fri/);
    assert.match(set, /If you already took holidays in 2026, say how many: `holidays settings taken 20`/);
    assert.doesNotMatch(await run('holidays settings taken 20'), /If you already took/);
    assert.match(
      await run('holiday 21.12. - 31.12.'),
      /Booked: Mon 21 Dec – Thu, 31 Dec 2026[\s\S]*\*0 days\* left of 28[\s\S]*Taken 0 days \(and 20 days before Fenix\) · planned 8 days/,
    );
    assert.match(await run('holiday 24.12.'), /overlaps the holiday from 2026-12-21 to 2026-12-31/);
    assert.match(await run('holiday 28.12.2026-8.1.2027'), /overlaps/);
    const card = await run('holidays', null);
    assert.match(
      card,
      /Next public holidays: Mon 7 Dec Lunes siguiente al Día de la Constitución Española · Tue 8 Dec/,
    );
    assert.strictEqual(client.chat.postMessage.mock.calls.at(-1)?.arguments[0].channel, OWNER, 'a DM from a channel');
    assert.strictEqual(reply.mock.calls.at(-1)?.arguments[0], 'I sent it to you in a DM.');
  });

  it('corrects the calendar and shows what was corrected', async (t) => {
    fakeNager(t);
    await run('holidays add 16.8.2027 Lunes siguiente a la Asunción');
    const year = await run('holidays remove 15.8.2027');
    assert.match(year, /Mon 16 Aug · Lunes siguiente a la Asunción _\(added by you\)_/);
    assert.match(year, /~Sun 15 Aug~ _\(no holiday here, removed by you\)_/);
    await run('holidays remove 16.8.2027');
    assert.deepStrictEqual(holidaysOf(OWNER)?.settings.addedDays, {}, 'taking away a day added drops it');
  });

  it('shows a booking that runs into the next year with the days of each', async (t) => {
    fakeNager(t);
    const card = await run('holiday 28.1.2027 - 2.2.2027');
    assert.match(card, /Thu 28 Jan – Tue, 2 Feb 2027 · 4 days/);
    await run('holiday 30.12.2027 - 4.1.2028');
    assert.match(await run('holidays 2027'), /Thu, 30 Dec 2027 – Tue, 4 Jan 2028 · 4 days \(2 days in 2027\)/);
  });

  it('shows this year and the next one, when something is booked in it, each booking with its Delete button', async (t) => {
    fakeNager(t);
    const card = await run('holidays');
    const message = client.chat.postMessage.mock.calls.at(-1)?.arguments[0];
    assert.match(message.text, /^Holidays 2026: .* left · 2027: .* left$/);
    assert.match(
      card,
      /\*Holidays 2026\*[\s\S]*Mon 21 Dec – Thu, 31 Dec 2026[\s\S]*\*Holidays 2027\*[\s\S]*Thu 28 Jan/,
    );
    assert.strictEqual(message.blocks.filter((/** @type {any} */ b) => b.type === 'divider').length, 1);
    const buttons = message.blocks.filter((/** @type {any} */ b) => b.accessory?.action_id === 'holiday_delete');
    assert.strictEqual(buttons.length, 3, 'one in 2026, two in 2027');
    const one = await run('holidays 2027');
    assert.doesNotMatch(one, /Holidays 2026/, 'a year asked for is shown alone');
  });

  it('runs only for owners, through the owner commands', async () => {
    const ran = await runOwnerCommand(
      /** @type {any} */ ({
        client: fakeClient(),
        event: { channel: 'D2', ts: '1.0', user: 'U0ALLOWED', text: 'holidays' },
        logger: {},
        translateScope: null,
        reply: async () => {},
      }),
    );
    assert.strictEqual(ran, false);
  });
});

describe('holiday tools of the agent', () => {
  const ME = OWNER;
  const postMessage = mock.fn(async (/** @type {any} */ _m) => ({ ok: true }));
  const inDm = /** @type {any} */ (
    inSlack({ client: { chat: { postMessage } }, channelId: 'D1', threadTs: '1.0', userId: ME })
  );
  const [read, book] = createHolidayTools(inDm, () => true);
  const call = async (/** @type {any} */ tool, /** @type {object} */ args) => {
    const r = await tool.handler(args, {});
    return { text: r.content[0].text, isError: Boolean(r.isError) };
  };
  const lastShown = () => shown(postMessage.mock.calls.at(-1)?.arguments[0]);
  const confirm = () => {
    const blocks = /** @type {any} */ (postMessage.mock.calls.at(-1)).arguments[0].blocks;
    const { value } = blocks.find((/** @type {any} */ b) => b.type === 'actions').elements[0];
    return /** @type {any} */ (takeAction(value, ME)).run();
  };

  it('exist only in the DM', () => {
    assert.deepStrictEqual(
      createHolidayTools(inSlack({ ...inDm, channelId: 'C0PUBLIC' }), () => true),
      [],
    );
  });

  it('book only on the click, showing the working days it takes', async (t) => {
    fakeNager(t);
    const asked = await call(book, { action: 'add', from: '2027-03-22', to: '2027-03-26' });
    assert.match(asked.text, /^Not done yet/);
    assert.match(
      lastShown(),
      /Book a holiday\* Mon 22 Mar – Fri, 26 Mar 2027 · 4 days · \d+(\.5)? days left in 2027 after it/,
    );
    assert.match((await confirm()).content[0].text, /^Booked: Mon 22 Mar/);
    assert.match((await call(read, { year: 2027 })).text, /Mon 22 Mar – Fri, 26 Mar 2027 · 4 days/);
  });

  it('keep a note when they give one, and refuse one that is not plain text', async (t) => {
    fakeNager(t);
    await call(book, { action: 'add', from: '2027-04-12', to: '2027-04-13', note: 'Couple trip to Austria/Saalbach' });
    assert.match(
      lastShown(),
      /Book a holiday\* Mon 12 Apr – Tue, 13 Apr 2027 · Couple trip to Austria\/Saalbach · 2 days/,
    );
    assert.match((await confirm()).content[0].text, /^Booked: .* · Couple trip to Austria\/Saalbach\.$/);
    assert.match(
      (await call(read, { year: 2027 })).text,
      /Tue, 13 Apr 2027 · Couple trip to Austria\/Saalbach · 2 days/,
    );
    const refused = await call(book, { action: 'add', from: '2027-04-19', note: 'see <https://example.com|this>' });
    assert.ok(refused.isError);
    assert.match(refused.text, /A note can have letters/);
  });

  it('delete the kind of booking asked for', async (t) => {
    fakeNager(t);
    await call(book, { action: 'add', kind: 'sick', from: '2027-03-22', to: '2027-03-23' });
    await confirm();
    await call(book, { action: 'delete', kind: 'sick', from: '2027-03-22' });
    assert.match(lastShown(), /\*Delete\* the sick leave Mon 22 Mar/);
    await confirm();
    const left = holidaysOf(ME)
      ?.entries.filter((e) => e.from === '2027-03-22')
      .map((e) => e.kind);
    assert.deepStrictEqual(left, ['vacation']);
  });
});

describe("someone else's holidays", () => {
  it('can be neither deleted nor reminded of by an owner', async (t) => {
    fakeNager(t);
    const other = 'U0FORMEROWNER';
    saveSettings(other, { daysPerYear: 28, region: 'ES-AS' }, NOW);
    const booked = /** @type {any} */ (
      addEntry(other, { kind: 'vacation', from: '2027-02-01', to: '2027-02-02' }, NOW)
    );
    assert.strictEqual(removeEntry(OWNER, booked.entry.id), null);
    assert.strictEqual(holidaysOf(other)?.entries.length, 1);
    const client = fakeClient();
    clearInterval(startHolidayReminders(/** @type {any} */ (client), { error: () => {} }));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!client.chat.postMessage.mock.calls.some((c) => c.arguments[0].channel === other), 'not an owner');
  });
});

describe('holiday reminders', () => {
  /** @type {import('../../../utils/holiday-store.js').HolidayPerson} */
  const person = {
    settings: {
      daysPerYear: 28,
      region: 'ES-AS',
      addedDays: {},
      removedDays: [],
      workdays: [1, 2, 3, 4, 5],
      carryUntil: '03-31',
      firstYear: 2026,
    },
    entries: [],
    notices: {},
  };
  const keys = (/** @type {string} */ today, p = person) => dueReminders(p, new Map(), today).map((r) => r.key);

  it("are due for unbooked days in autumn, carried days before their deadline, and next year's town days", () => {
    assert.deepStrictEqual(keys('2026-06-01'), []);
    assert.deepStrictEqual(keys('2026-10-02'), ['left:2026:10']);
    assert.deepStrictEqual(keys('2026-12-07'), ['left:2026:12', 'town:2027']);
    assert.deepStrictEqual(keys('2027-02-20'), []);
    assert.deepStrictEqual(keys('2027-03-05'), ['carry30:2027-03-31']);
    assert.deepStrictEqual(keys('2027-03-28'), ['carry7:2027-03-31']);
    assert.deepStrictEqual(keys('2027-04-01'), []);
    assert.deepStrictEqual(keys('2026-12-07', { ...person, settings: { ...person.settings, firstYear: 2027 } }), []);
  });

  it('go to owners only, each once', async (t) => {
    fakeNager(t);
    const client = fakeClient();
    const logger = { error: mock.fn() };
    clearInterval(startHolidayReminders(/** @type {any} */ (client), logger));
    await new Promise((r) => setTimeout(r, 50));
    const sent = client.chat.postMessage.mock.calls.length;
    clearInterval(startHolidayReminders(/** @type {any} */ (client), logger));
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(client.chat.postMessage.mock.calls.length, sent, 'nothing twice');
    assert.ok(client.chat.postMessage.mock.calls.every((c) => c.arguments[0].channel === OWNER));
    assert.strictEqual(logger.error.mock.callCount(), 0);
  });
});

describe('shared holidays', () => {
  const READER = 'U0ALLOWED';
  const postMessage = mock.fn(async (/** @type {any} */ _m) => ({ ok: true }));
  const client = { chat: { postMessage }, users: { info: async () => ({ user: { real_name: 'Yuri' } }) } };
  const readerDm = /** @type {any} */ (inSlack({ client, channelId: 'D9', threadTs: '1.0', userId: READER }));
  const run = async (/** @type {string} */ text) => {
    const command = /** @type {any} */ (parseHolidayCommand(text, TODAY));
    await handleHolidayCommand({
      client: /** @type {any} */ (client),
      userId: OWNER,
      command,
      dm: { channel: 'D1' },
      reply: async () => {},
      now: NOW,
    });
    return postMessage.mock.calls.at(-1)?.arguments[0].text;
  };
  const ask = async (/** @type {object} */ args = {}) => {
    const [tool] = createSharedHolidayTools(readerDm, isOwner);
    const r = await /** @type {any} */ (tool).handler(args, {});
    return { text: r.content[0].text, isError: Boolean(r.isError) };
  };

  it('are shared by the owner, who is told what the person may see', async () => {
    assert.match(await run('holidays share <@U0STRANGER>'), /can now ask Fenix[\s\S]*about nothing else/);
    await run('holidays unshare <@U0STRANGER>');
    assert.match(
      await run(`holidays share <@${READER}>`),
      /Yuri can now ask Fenix, in a DM with it, about your holidays/,
    );
    assert.match(
      await run('holidays settings'),
      /Shared with Yuri: they can ask Fenix about them, never your sick leave/,
    );
    assert.deepStrictEqual(holidaysOf(OWNER)?.settings.sharedWith, [READER]);
    assert.match(await run(`holidays share <@${OWNER}>`), /your own holidays/);
  });

  it('can be read in their DM only, without the sick leave', async (t) => {
    fakeNager(t);
    addEntry(OWNER, { kind: 'sick', from: '2027-03-01', to: '2027-03-02' }, NOW);
    const { text, isError } = await ask({ person: 'yuri', year: 2027 });
    assert.ok(!isError, text);
    assert.match(text, /^Today is \d{4}-\d\d-\d\d\. Sick leave is not shared\./);
    assert.match(text, /Yuri's holidays 2027 \(ES-AS\):[\s\S]*Thu 28 Jan – Tue, 2 Feb 2027 · 4 days/);
    assert.doesNotMatch(text, /Mon 1 Mar|sick leave \d|art\. 38/i);
    assert.match((await ask({ person: 'Dana' })).text, /has not shared their holidays\. Shared with them: Yuri/);
    assert.deepStrictEqual(createSharedHolidayTools(inSlack({ ...readerDm, channelId: 'C0PUBLIC' }), isOwner), []);
    assert.deepStrictEqual(createSharedHolidayTools({ ...readerDm, userId: 'U0OTHER' }, isOwner), []);
  });

  it('stop when unshared, and never come from someone who is not an owner', async () => {
    shareHolidays('U0FORMEROWNER', READER, true);
    await run(`holidays unshare <@${READER}>`);
    assert.deepStrictEqual(createSharedHolidayTools(readerDm, isOwner), [], 'unshared, and the other is no owner');
  });
});

// Last in the file: a failed load is not tried again for some minutes, so it would hold back the tests after it
describe('holiday commands while the public holidays cannot be loaded', () => {
  it("deletes a booking from the card, only the clicker's own, even when the card cannot be drawn", async (t) => {
    const { id } = /** @type {any} */ (holidaysOf(OWNER)).entries[0];
    const updated = fakeClient();
    const click = (/** @type {string} */ user) =>
      handleHolidayDelete(
        /** @type {any} */ ({
          ack: async () => {},
          body: { user: { id: user }, actions: [{ value: id }], channel: { id: 'D1' }, message: { ts: '1.0' } },
          client: updated,
          logger: { error: () => {} },
        }),
      );
    const before = holidaysOf(OWNER)?.entries.length;
    await click('U0ALLOWED');
    assert.strictEqual(holidaysOf(OWNER)?.entries.length, before, 'not an owner');
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    rmSync(`${resolvePath(config.dataDir)}/public-holidays`, { recursive: true, force: true });
    await click(OWNER);
    assert.strictEqual(holidaysOf(OWNER)?.entries.length, /** @type {number} */ (before) - 1);
    assert.match(
      updated.chat.update.mock.calls.at(-1)?.arguments[0].text,
      /Deleted: .* The card could not be drawn again/,
    );
  });

  it('says so', async (t) => {
    const client = fakeClient();
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    const command = /** @type {any} */ (parseHolidayCommand('holidays 2031', TODAY));
    const reply = mock.fn(async (/** @type {string} */ _t) => {});
    await handleHolidayCommand({
      client: /** @type {any} */ (client),
      userId: OWNER,
      command,
      dm: { channel: 'D1' },
      reply,
      now: NOW,
    });
    assert.match(
      shown(client.chat.postMessage.mock.calls.at(-1)?.arguments[0]),
      /Could not load the public holidays of \d{4} \(Nager\.Date API not reachable \(offline\)\)/,
    );
  });
});
