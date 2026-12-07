// Nager.Date's answers for Spain, cut to the holidays that matter in Asturias, as the API gives them.
/** @param {string} date @param {string} localName @param {string[] | null} [counties] */
const h = (date, localName, counties = null) => ({ date, localName, counties, types: ['Public'] });

/** @type {Record<string, any[]>} */
export const NAGER_ES = {
  2026: [
    h('2026-01-01', 'Año Nuevo'),
    h('2026-04-02', 'Jueves Santo', ['ES-AS', 'ES-MD']),
    h('2026-04-03', 'Viernes Santo'),
    h('2026-04-06', 'Lunes de Pascua', ['ES-CT']),
    h('2026-09-08', 'Día de Asturias', ['ES-AS']),
    h('2026-12-07', 'Lunes siguiente al Día de la Constitución Española', ['ES-AS']),
    h('2026-12-08', 'Inmaculada Concepción'),
    h('2026-12-25', 'Navidad'),
    { ...h('2026-12-24', 'Nochebuena'), types: ['Optional'] },
  ],
  2027: [
    h('2027-01-01', 'Año Nuevo'),
    h('2027-01-06', 'Epifanía del Señor'),
    h('2027-03-25', 'Jueves Santo', ['ES-AS']),
    h('2027-08-15', 'Asunción'), // the API's mistake: Asturias moved it to Monday the 16th
  ],
  2028: [h('2028-01-01', 'Año Nuevo')],
};

/**
 * A fetch that answers Nager.Date requests from NAGER_ES and records them.
 * @param {import('node:test').TestContext} t
 */
export const fakeNager = (t) =>
  t.mock.method(globalThis, 'fetch', async (/** @type {string} */ url) => {
    const year = /\/PublicHolidays\/(\d{4})\/ES$/.exec(String(url))?.[1];
    return year && NAGER_ES[year] ? new Response(JSON.stringify(NAGER_ES[year])) : new Response('[]', { status: 404 });
  });
