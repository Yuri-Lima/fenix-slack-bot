import assert from 'node:assert';
import { describe, it } from 'node:test';
import { allowanceIn, daysTaken, invalidEntry, yearBalance, yearsFor } from '../../utils/holidays.js';
import { addDays, parseDay } from '../../utils/time.js';

/** Some of Asturias' and Oviedo's public holidays of 2026 and 2027 (BOPA, BOE), enough for these cases. */
const calendar = new Map([
  ['2026-04-02', 'Jueves Santo'],
  ['2026-04-03', 'Viernes Santo'],
  ['2026-05-26', 'Martes de Campo'],
  ['2026-09-08', 'Día de Asturias'],
  ['2026-12-07', 'Lunes siguiente al Día de la Constitución'],
  ['2026-12-08', 'Inmaculada Concepción'],
  ['2026-12-25', 'Navidad'],
  ['2027-01-01', 'Año Nuevo'],
  ['2027-01-06', 'Epifanía del Señor'],
  ['2027-03-25', 'Jueves Santo'],
  ['2027-03-26', 'Viernes Santo'],
]);
/** @type {import('../../utils/holidays.js').HolidaySettings} */
const settings = {
  daysPerYear: 28,
  region: 'ES-AS',
  addedDays: {},
  removedDays: [],
  workdays: [1, 2, 3, 4, 5],
  carryUntil: '03-31',
  firstYear: 2026,
};
let n = 0;
/** @returns {import('../../utils/holidays.js').HolidayEntry} */
const entry = (from, to = from, extra = {}) => ({
  id: `e${n++}`,
  kind: 'vacation',
  from,
  to,
  createdAt: '2026-01-01T00:00:00Z',
  ...extra,
});

describe('days a booking takes', () => {
  it('counts working days only, half days as half', () => {
    // Mon 21 Dec to Thu 31 Dec 2026: 25 Dec is a public holiday, 26 and 27 the weekend
    assert.strictEqual(daysTaken(entry('2026-12-21', '2026-12-31'), settings, calendar), 8);
    assert.strictEqual(daysTaken(entry('2026-12-24', '2026-12-24', { half: true }), settings, calendar), 0.5);
    assert.strictEqual(daysTaken(entry('2026-12-07', '2026-12-08'), settings, calendar), 0, 'both public holidays');
    assert.strictEqual(daysTaken(entry('2026-03-30', '2026-04-03'), settings, calendar), 3, 'Easter week');
    assert.strictEqual(daysTaken(entry('2026-12-21', '2026-12-23'), { ...settings, workdays: [1, 3] }, calendar), 2);
  });

  it('gives back the days of sick leave (art. 38.3)', () => {
    const holiday = entry('2026-12-21', '2026-12-31');
    const sick = entry('2026-12-22', '2026-12-23', { kind: 'sick' });
    assert.strictEqual(daysTaken(holiday, settings, calendar, [holiday, sick]), 6);
  });
});

describe('allowance', () => {
  it('is the share of the year from the first day, to the nearest half day', () => {
    assert.strictEqual(allowanceIn({ ...settings, since: '2026-07-01' }, 2026), 14); // 184 of 365 days: 14.11
    assert.strictEqual(allowanceIn({ ...settings, since: '2026-10-15' }, 2026), 6); // 78 days: 5.98
    assert.strictEqual(allowanceIn({ ...settings, since: '2026-07-01' }, 2025), 0);
    assert.strictEqual(allowanceIn({ ...settings, since: '2026-07-01' }, 2027), 28);
  });
});

describe('a year', () => {
  it('splits taken and planned at today', () => {
    const b = yearBalance(
      settings,
      [entry('2026-08-03', '2026-08-07'), entry('2026-12-21', '2026-12-23')],
      calendar,
      2026,
      '2026-12-07',
    );
    assert.deepStrictEqual([b.allowance, b.taken, b.planned, b.left], [28, 5, 3, 20]);
  });

  it('carries over what is left, uses carried days first, and loses the rest after the deadline', () => {
    const entries = [
      entry('2026-06-01', '2026-06-26'),
      entry('2027-03-22', '2027-03-26'),
      entry('2027-04-05', '2027-04-09'),
    ];
    assert.strictEqual(yearBalance(settings, entries, calendar, 2026, '2027-05-01').left, 8); // 28 - 20
    const y2027 = yearBalance(settings, entries, calendar, 2027, '2027-05-01');
    assert.deepStrictEqual(y2027.carried, [{ days: 8, deadline: '2027-03-31', sick: false, used: 3, left: 5 }]);
    assert.strictEqual(y2027.left, 23); // the week after Easter is the year's own
    assert.deepStrictEqual(y2027.carryOn, [{ days: 23, deadline: '2028-03-31', sick: false }]);
  });

  it('carries nothing without a deadline, and takes a carried number set by hand', () => {
    assert.deepStrictEqual(
      yearBalance({ ...settings, carryUntil: null }, [], calendar, 2027, '2027-01-02').carried,
      [],
    );
    assert.deepStrictEqual(
      yearBalance({ ...settings, carried: { 2026: 4 } }, [], calendar, 2026, '2026-01-02').carried,
      [{ days: 4, deadline: '2026-03-31', sick: false, used: 0, left: 4 }],
    );
    assert.deepStrictEqual(yearBalance(settings, [], calendar, 2026, '2026-01-02').carried, []);
    assert.deepStrictEqual(yearsFor(settings, 2028), [2026, 2027, 2028]);
    assert.deepStrictEqual(yearsFor(settings, 2025), [2025]);
  });

  it('counts days taken before Fenix, and starts where tracking starts', () => {
    const later = { ...settings, firstYear: 2027, carried: { 2027: 5 }, takenBefore: { 2026: 20 } };
    assert.strictEqual(
      yearBalance({ ...settings, takenBefore: { 2026: 20 } }, [], calendar, 2026, '2026-12-07').left,
      8,
    );
    const y2027 = yearBalance(later, [entry('2026-06-01', '2026-06-26')], calendar, 2027, '2027-01-02');
    assert.deepStrictEqual([y2027.carried[0].days, y2027.left], [5, 28], 'nothing from 2026 but what was set');
  });

  it('adds extra days, such as public holidays worked, to the year and what it carries on', () => {
    const b = yearBalance(
      { ...settings, extraDays: { 2026: 2 } },
      [entry('2026-08-03', '2026-08-07')],
      calendar,
      2026,
      '2026-12-07',
    );
    assert.deepStrictEqual([b.allowance, b.extra, b.left, b.carryOn[0].days], [30, 2, 25, 25]);
  });

  it('takes an overbooked year out of the next', () => {
    const y2027 = yearBalance(settings, [entry('2026-01-05', '2026-03-06')], calendar, 2027, '2027-01-02');
    assert.deepStrictEqual([y2027.owed, y2027.left, y2027.carried.length], [17, 11, 0]); // 2026: 45 of 28
  });

  it('keeps days given back by sick leave until 18 months after their year (art. 38.3)', () => {
    const entries = [
      entry('2026-07-01', '2026-07-28'), // 20 working days
      entry('2026-12-21', '2026-12-31'), // 8, all given back
      entry('2026-12-21', '2026-12-31', { kind: 'sick' }),
    ];
    const y2026 = yearBalance(settings, entries, calendar, 2026, '2027-05-01');
    assert.deepStrictEqual(y2026.carryOn, [{ days: 8, deadline: '2028-06-30', sick: true }]);
    const y2027 = yearBalance(settings, entries, calendar, 2027, '2027-05-01');
    assert.deepStrictEqual(y2027.carried, [{ days: 8, deadline: '2028-06-30', sick: true, used: 0, left: 8 }]);
    assert.deepStrictEqual(y2027.carryOn[0], { days: 8, deadline: '2028-06-30', sick: true }, 'still open in 2028');
  });

  it('gives back half a day for half a day of sick leave', () => {
    const holiday = entry('2026-12-21', '2026-12-23');
    const sick = entry('2026-12-22', '2026-12-22', { kind: 'sick', half: true });
    assert.strictEqual(daysTaken(holiday, settings, calendar, [holiday, sick]), 2.5);
  });
});

describe('bookings', () => {
  it('refuses what cannot be one', () => {
    assert.match(invalidEntry({ from: '2026-12-31', to: '2026-12-21' }) ?? '', /before the first/);
    assert.match(invalidEntry({ from: '2026-12-21', to: '2026-12-22', half: true }) ?? '', /single day/);
    const day = { from: '2026-12-21', to: '2026-12-21' };
    assert.strictEqual(invalidEntry({ ...day, note: 'Österreich, Saalbach' }), null);
    for (const note of ['*bold*', '<!here>', 'a'.repeat(81), ' leading space', '']) {
      assert.match(invalidEntry({ ...day, note }) ?? '', /A note can have/, note);
    }
    assert.match(invalidEntry({ from: '2026-02-30', to: '2026-03-01' }) ?? '', /Give days/);
    assert.match(invalidEntry({ from: '2026-01-01', to: '2027-06-01' }) ?? '', /at most/);
    assert.strictEqual(invalidEntry({ from: '2026-12-21', to: '2026-12-21', half: true }), null);
  });
});

describe('parseDay', () => {
  it('reads the forms people write', () => {
    assert.strictEqual(parseDay('2026-12-24', '2026-12-07'), '2026-12-24');
    assert.strictEqual(parseDay('24.12.2026', '2026-12-07'), '2026-12-24');
    assert.strictEqual(parseDay('2.1.27', '2026-12-07'), '2027-01-02');
    assert.strictEqual(parseDay('24.12.', '2026-12-07'), '2026-12-24');
    assert.strictEqual(parseDay('2.1.', '2026-12-07'), '2027-01-02', 'the next one');
    assert.strictEqual(parseDay('24.12.', '2027-01-07'), '2026-12-24', 'one just past');
    assert.strictEqual(parseDay('30.2.', '2026-12-07'), null);
    assert.strictEqual(parseDay('next week', '2026-12-07'), null);
    assert.strictEqual(addDays('2026-12-31', 1), '2027-01-01');
  });
});
