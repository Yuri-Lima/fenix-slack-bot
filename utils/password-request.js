// The one way Fenix recognizes a message about saved passwords (listeners/events/password-request.js), without
// AI, so neither a password someone types nor one that was saved ever reaches the model:
//   save a password                              the form to save one
//   passwords                                    the ones saved now
//   password for <name> | what's the <name> password
// Asking works in English, German and Portuguese. A request gets a saved password only when it says that password's
// whole name and asks for nothing else (matchSaved); the caller refuses any other. A message that only talks about
// passwords is left to the agent.

const PASSWORD = '(?:passwords?|passwort|passwörter|passphrases?|pwd?|senhas?)';
/** Words after "password" that make it about something else. */
const NOT_ONE =
  '(?!\\s+(?:reset|fields?|polic(?:y|ies)|pages?|forms?|tests?|bugs?|issues?|tickets?|specs?|check|validation)\\b)';
/** Words people start a request with. */
const LEAD =
  '^(?:(?:<@[A-Z0-9]+(?:\\|[^>]*)?>|hi|hey|hello|hallo|please|pls|bitte|por favor|fenix|can|could|would|will|you|i|we|want|like|need|to|kannst|könntest|du|let me)[\\s,:]+)*';
const SAVE = new RegExp(
  `${LEAD}(?:save|store|keep|remember|speicher\\p{L}*|merk\\p{L}*|salv\\p{L}*|guard\\p{L}*)\\s+` +
    // Up to three words before it ("a new staging password"), none of them about other things Fenix saves
    `(?:(?!feedback|ticket|issue|bug)\\S+\\s+){0,3}?${PASSWORD}(?![\\p{L}\\p{N}-])` +
    NOT_ONE,
  'iu',
);
/** "the staging password is …, please save it" */
const SAVE_LATER = new RegExp(
  `(?<![\\p{L}\\p{N}])${PASSWORD}(?![\\p{L}\\p{N}])(?![\\s\\S]*\\b(?:feedback|ticket|issue|bug)\\b)[\\s\\S]*\\b(?:save|store|keep|remember)\\s+(?:it|this|that)\\b`,
  'iu',
);
const LIST = new RegExp(
  `${LEAD}(?:(?:list|show|see|view|which|what)\\s+)?(?:(?:me|all|are|the|our|your|saved|stored)\\s+)*passwords` +
    '(?:\\s+(?:are|do|you|we|have|saved|stored|there|available|now))*$',
  'iu',
);
const SHOW = new RegExp(
  `${LEAD}(?:what|what['’]?s|get|give|show|tell|send|share|find|have|fetch|wie|was|gib|zeig\\p{L}*|brauche|qual|preciso|mostr\\p{L}*|${PASSWORD}\\s+(?:for|of|to|from|für|vom|von|de|do|da))(?![\\p{L}\\p{N}])`,
  'iu',
);
/** "the <name> password", and nothing after it or more being asked, unless it starts with something to do about one. */
const NAME_FIRST = new RegExp(
  `${LEAD}(?!(?:fix|check|why|change|update|reset|test|debug|explain)\\b)(?:[^\\s]+\\s+){1,4}${PASSWORD}(?:$|[\\s,]+(?:and|und|e|plus|also|with|please|bitte|for|für|de|do|da)(?![\\p{L}\\p{N}]))`,
  'iu',
);
/** A message that names a password as one, not a password policy, test or the like; the input guard uses it too. */
export const HAS_PASSWORD = new RegExp(`(?<![\\p{L}\\p{N}])${PASSWORD}(?![\\p{L}\\p{N}])${NOT_ONE}`, 'iu');
const IS_PASSWORD = new RegExp(`^${PASSWORD}$`, 'iu');
/** A longer message is about something else, and left to the input guard and the agent. */
const MAX_REQUEST_WORDS = 12;

/**
 * @typedef {{ kind: 'save' } | { kind: 'list' } | { kind: 'show', text: string }} PasswordRequest
 *   text: the request, for matchSaved()
 */

/** @param {string} text */
const wordsOf = (text) =>
  text
    .normalize('NFC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The words of a name or request: lowercase, without punctuation and words for "password".
 * @param {string} text
 * @returns {string[]}
 */
export const nameWords = (text) => wordsOf(text).filter((w) => !IS_PASSWORD.test(w));

/**
 * What a message asks about saved passwords, or null when it does not.
 * @param {string} text - message text with Fenix's mention removed
 * @returns {PasswordRequest | null}
 */
export function parsePasswordRequest(text) {
  const t = text.normalize('NFC').trim();
  if (SAVE.test(t) || SAVE_LATER.test(t)) return { kind: 'save' };
  const asked = t.replace(/[\s?.!]+$/, '');
  if (LIST.test(asked)) return { kind: 'list' };
  if (!HAS_PASSWORD.test(asked)) return null;
  if (asked.split(/\s+/).length > MAX_REQUEST_WORDS) return null;
  return SHOW.test(asked) || NAME_FIRST.test(asked) ? { kind: 'show', text: asked } : null;
}

/**
 * Whether a message asks to save a password, and so may have the password typed in it: its text is never read by
 * the model, translated or quoted.
 * @param {string} text
 * @returns {boolean}
 */
export const asksToSavePassword = (text) => parsePasswordRequest(text)?.kind === 'save';

/** Words a request for a password is made of, next to its name; any other word asks for something more. */
const REQUEST_WORDS = new Set(
  (
    'a an the this that to for of from is are was in on at my our your me us i you we it s whats please pls thanks hi ' +
    'hey hello fenix can could would will do does have has need want like get give show tell send share find fetch ' +
    'what which where let know still saved stored now again and ' +
    'bitte hallo der die das den dem für von vom ist wie lautet was wo mir uns ich du wir hast haben habt gib zeig ' +
    'zeige brauche kannst könntest noch und ' +
    'o os de do da dos para qual é e eu você tem preciso mostra mostre por favor dá'
  ).split(' '),
);

/** @param {string} text */
const passwordWords = (text) => wordsOf(text).filter((w) => IS_PASSWORD.test(w)).length;

/**
 * The saved passwords a request names, by their whole name, and what else it says. A name inside a longer one that
 * was said too ("Staging" in "Staging DB") is not meant.
 * @template {{ name: string }} T
 * @param {string} text - the request
 * @param {T[]} saved
 * @returns {{ found: T[], rest: string, more: boolean }} rest: the request's words that are neither a found name nor
 *   part of asking; more: it asks for more passwords than were found
 */
export function matchSaved(text, saved) {
  const words = nameWords(text);
  const asked = new Set(words);
  const whole = saved
    .map((p) => ({ p, name: nameWords(p.name) }))
    .filter(({ name }) => name.every((w) => asked.has(w)));
  const found = whole.filter(
    ({ name }) => !whole.some((o) => o.name.length > name.length && name.every((w) => o.name.includes(w))),
  );
  const named = new Set(found.flatMap(({ name }) => name));
  const allowed = found.reduce((n, { p }) => n + 1 + passwordWords(p.name), 0);
  return {
    found: found.map(({ p }) => p),
    rest: words.filter((w) => !named.has(w) && !REQUEST_WORDS.has(w)).join(' '),
    more: passwordWords(text) > allowed,
  };
}

/**
 * A message that is a request only because of what is saved: a word for "password", the whole name of one or more
 * saved passwords, and nothing but words of asking. People copy a name from the list as it is, however long.
 * @param {string} text - message text with Fenix's mention removed
 * @param {{ name: string }[]} saved
 * @returns {PasswordRequest | null}
 */
export function bareNameRequest(text, saved) {
  if (!passwordWords(text)) return null;
  const { found, rest, more } = matchSaved(text, saved);
  return found.length && !rest && !more ? { kind: 'show', text } : null;
}
