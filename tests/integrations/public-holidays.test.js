import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';

const { config, resolvePath } = await import('../../config.js');
// A folder of its own: the saved years are part of what is tested
config.dataDir = `${config.dataDir}/public-holidays-test`;
const { holidayCalendar, knownRegion } = await import('../../integrations/public-holidays.js');
const { fakeNager } = await import('../fixtures/holidays.js');

const settings = { region: 'ES-AS', addedDays: { '2026-05-26': 'Martes de Campo' }, removedDays: [] };
const DAY_MS = 86_400_000;
const NOW = new Date('2026-12-07T10:00:00Z');
after(() => rmSync(resolvePath(config.dataDir), { recursive: true, force: true }));

describe('holidayCalendar', () => {
  it("has the country's and the region's public days off, no other region's or optional ones, and the town's", async (t) => {
    fakeNager(t);
    const calendar = await holidayCalendar(settings, [2026], NOW);
    assert.strictEqual(calendar.get('2026-04-02'), 'Jueves Santo');
    assert.strictEqual(calendar.get('2026-12-07'), 'Lunes siguiente al Día de la Constitución Española');
    assert.strictEqual(calendar.get('2026-05-26'), 'Martes de Campo');
    assert.ok(!calendar.has('2026-04-06'), 'Catalonia only');
    assert.ok(!calendar.has('2026-12-24'), 'not a public one');
  });

  it("takes the person's corrections of what the API has wrong", async (t) => {
    fakeNager(t);
    const fixed = {
      ...settings,
      addedDays: { '2027-08-16': 'Lunes siguiente a la Asunción' },
      removedDays: ['2027-08-15'],
    };
    const calendar = await holidayCalendar(fixed, [2027], NOW);
    assert.ok(calendar.has('2027-08-16') && !calendar.has('2027-08-15'));
  });

  it('asks the API once a month for a current year, never again for a past one, and falls back on what it saved', async (t) => {
    const fetchMock = fakeNager(t);
    await holidayCalendar(settings, [2026], NOW);
    assert.strictEqual(fetchMock.mock.callCount(), 0, 'saved by the tests before');
    await holidayCalendar(settings, [2026], new Date('2028-06-01T00:00:00Z'));
    assert.strictEqual(fetchMock.mock.callCount(), 0, 'a past year');
    await holidayCalendar(settings, [2027], NOW);
    const fetched = fetchMock.mock.callCount();
    fetchMock.mock.mockImplementation(async () => {
      throw new Error('offline');
    });
    const later = new Date(NOW.getTime() + 40 * DAY_MS);
    assert.ok((await holidayCalendar(settings, [2027], later)).has('2027-01-06'), 'out of date, but there');
    await holidayCalendar(settings, [2027], new Date(later.getTime() + 60_000));
    assert.strictEqual(fetchMock.mock.callCount(), fetched + 1, 'a failure is not tried again at once');
    await assert.rejects(
      holidayCalendar(settings, [2030], later),
      /Could not load the public holidays of 2030 \(Nager\.Date API not reachable \(offline\)\)/,
    );
    const tries = fetchMock.mock.callCount();
    await assert.rejects(holidayCalendar(settings, [2030], new Date(later.getTime() + 60_000)), /tried again in a few/);
    assert.strictEqual(fetchMock.mock.callCount(), tries, 'a year never saved is not tried again at once either');
  });

  it('knows which regions exist', async (t) => {
    fakeNager(t);
    assert.strictEqual(await knownRegion('ES-AS', 2026, NOW), true);
    assert.strictEqual(await knownRegion('ES', 2026, NOW), true);
    assert.strictEqual(await knownRegion('ES-XX', 2026, NOW), false);
  });
});
