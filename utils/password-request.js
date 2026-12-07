// The one way Fenix recognizes a message about saved passwords (listeners/events/password-request.js), without
// AI, so neither a password someone types nor one that was saved ever reaches the model:
//   save a password                              the form to save one
//   passwords                                    the ones saved now
//   password for <name> | what's the <name> password
// Asking works in English, German and Portuguese. A request gets a saved password only when it says that password's
// whole name and asks for nothing else (matchSaved); the caller refuses any other. A message that only talks about
// passwords is left to the agent.

const PASSWORD =
  '(?:passwords?|passwort|passwörter|kennwort|kennwörter|passwd|passcodes?|passphrases?|pwd?|senhas?|passwortes|kennwortes)';
/** Words after "password" that make it about something else. */
const NOT_ONE =
  '(?!\\s+(?:reset|fields?|polic(?:y|ies)|pages?|forms?|tests?|bugs?|issues?|tickets?|specs?|check|validation)\\b)';
/** More of them, for telling whether a password was typed. */
const NOT_VALUE =
  '(?!\\s+(?:reset|fields?|polic(?:y|ies)|pages?|forms?|tests?|bugs?|issues?|tickets?|specs?|checks?|validation|labels?|errors?|dialogs?|rules?|hash(?:es|ing)?|managers?|inputs?|changes?|columns?|requirements?|strength|encryption|generators?|feld|felder|regel|regeln|fehler|campo|campos)(?![\\p{L}\\p{N}]))';
/** Words people start a request with. */
const LEAD =
  "^(?:(?:<@[A-Z0-9]+(?:\\|[^>]*)?>|hi|hey|hello|hallo|please|pls|bitte|por favor|fenix|can|could|would|will|you|i|i[’']d|we|want|like|need|to|kannst|könntest|du|ich|möchte|will|wir|quero|queria|gostaria de|pode|let me)[\\s,:]+)*";
/** "save the staging password …" */
const SAVE = new RegExp(
  `${LEAD}(?:save|store|keep|remember|speicher\\p{L}*|merk\\p{L}*|salv\\p{L}*|guard\\p{L}*)\\s+` +
    // Up to three words before it ("a new staging password"), none of them about other things Fenix saves
    `(?:(?!feedback|ticket|issue|bug)\\S+\\s+){0,3}?${PASSWORD}(?![\\p{L}\\p{N}-])${NOT_VALUE}`,
  'iu',
);
/** "the staging password is …, please save it" */
const SAVE_LATER = new RegExp(
  `(?<![\\p{L}\\p{N}])${PASSWORD}(?![\\p{L}\\p{N}])(?![\\s\\S]*\\b(?:feedback|ticket|issue|bug)\\b)[\\s\\S]*\\b(?:save|store|keep|remember)\\s+(?:it|this|that)\\b`,
  'iu',
);
/** "Bitte das neue Passwort … speichern": the verb last, and one password, not "wo wir Passwörter speichern". */
const SAVE_LAST = new RegExp(
  `${LEAD}(?:(?:das|dieses|folgendes|mein|unser|ein|neue[rs]?|o|a|essa|esta|nov[ao])\\s+){1,3}(?:\\S+\\s+){0,2}?` +
    `(?:passwort|kennwort|senha|pwd?)(?![\\p{L}\\p{N}-])${NOT_VALUE}[^?]*?` +
    '(?<!\\p{L})(?:(?:ab)?speichern|hinterlegen|merken|aufbewahren|salvar|guardar)(?:$|[\\s:,.!])',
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
/** A word for "password" that may come with one: not part of a file or other name, not "password reset". */
const MAY_HAVE_VALUE = `(?<![\\p{L}\\p{N}._/-])${PASSWORD}(?![\\p{L}\\p{N}]|[-._/][\\p{L}\\p{N}])${NOT_VALUE}`;
const IS_MENTIONED = new RegExp(MAY_HAVE_VALUE, 'iu');
const IS_PASSWORD = new RegExp(`^${PASSWORD}$`, 'iu');
/** A longer message is about something else, and left to the input guard and the agent. */
const MAX_REQUEST_WORDS = 12;
/** Nobody asks for a password in more text than this; it keeps the patterns above fast on anything sent. */
const MAX_REQUEST_CHARS = 2000;
/** Words between "password" and its value: "for the staging db", "on web-01". */
const FOR_WHAT =
  '(?:[ \\t]{1,9}(?:for|of|on|to|from|für|vom|von|auf|zu|zum|de|do|da|para)(?:[ \\t]{1,9}[^\\s:=]{1,40}){1,5}?)?';
/** A password given with its value: "password: x", "password for the db: x", "Passwort lautet x", "senha é x". */
const VALUE_GIVEN = new RegExp(
  `${MAY_HAVE_VALUE}${FOR_WHAT}(?:` +
    '(?:[ \\t]{1,9}[^\\s:=]{1,40}){0,2}?[ \\t]{0,9}[:=](?!=|//)[ \\t]{0,20}[^\\s[]|' +
    // Not "password is wrong"
    '[ \\t]{1,9}(?:is|ist|lautet|é)[ \\t]{1,9}' +
    '(?!(?:wrong|not|no|missing|broken|invalid|expired|required|empty|too|correct|ok|set|saved|stored|the|a|falsch|nicht|kein|abgelaufen|leer|zu|korrekt|richtig|ungültig|das|ein|errada|inválida|[a-zé]+(?:ed|en))(?!\\p{L}))\\S)',
  'iu',
);
/** A word of letters and digits right after "password": "the pw hunter2". */
const VALUE_NEXT = new RegExp(
  `${MAY_HAVE_VALUE}[ \\t]{1,9}["'\`]?(?!(?:sha\\d+|md5|oauth2?|v\\d+|base64|utf-?8)(?![\\p{L}\\p{N}]))(?=\\p{L}{0,60}\\d)(?=\\d{0,60}\\p{L})[\\p{L}\\d]{5,60}(?![\\p{L}\\d./-])`,
  'iu',
);

/**
 * Whether a word looks like a typed password: letters and digits, and a sign or both cases. Links, mentions, paths,
 * file names, e-mail addresses, commits and ticket IDs are not.
 * @param {string} word
 */
function looksTyped(word) {
  const w = word.replace(/^["'`(*_]+|["'`)*_.,;:?]+$/g, '');
  if (w.length < 6 || w.length > 100) return false;
  if (/^[<@#]|^https?:|\/|\.\p{L}{1,5}$|^[0-9a-f]+$|^[A-Z]+-\d+$/u.test(w)) return false;
  return /\p{L}/u.test(w) && /\d/.test(w) && (/[!$%&*+=^~§#@]/.test(w) || (/\p{Ll}/u.test(w) && /\p{Lu}/u.test(w)));
}

/** A mark (accent) after this many on one letter adds nothing, and normalizing long runs of them is slow. */
const MARK_RUN = /(\p{M}{4})\p{M}+/gu;
/**
 * Text with its accents in one form, in time linear in its length.
 * @param {string} text
 */
const normal = (text) => text.replace(MARK_RUN, '$1').normalize('NFC');

/**
 * @typedef {{ kind: 'save' } | { kind: 'list' } | { kind: 'show', text: string }} PasswordRequest
 *   text: the request, for matchSaved()
 */

/** @param {string} text */
const wordsOf = (text) =>
  normal(text)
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
  if (text.length > MAX_REQUEST_CHARS) return null;
  const t = normal(text).trim();
  if (SAVE.test(t) || SAVE_LATER.test(t) || SAVE_LAST.test(t)) return { kind: 'save' };
  const asked = t.replace(/[\s?.!]+$/, '');
  if (LIST.test(asked)) return { kind: 'list' };
  if (!HAS_PASSWORD.test(asked)) return null;
  if (asked.split(/\s+/).length > MAX_REQUEST_WORDS) return null;
  return SHOW.test(asked) || NAME_FIRST.test(asked) ? { kind: 'show', text: asked } : null;
}

/**
 * Whether a message gives a password: a value for it, or a word that looks like one.
 * @param {string} text
 * @returns {boolean}
 */
function givesPassword(text) {
  const t = normal(text);
  if (!IS_MENTIONED.test(t)) return false;
  return VALUE_GIVEN.test(t) || VALUE_NEXT.test(t) || t.split(/\s+/).some(looksTyped);
}

/**
 * Whether a message may have a password typed in it: it asks to save one or gives one. Its text is never sent to a
 * model, translated, forwarded, quoted or put in a ticket. Linear in the text, whatever its length.
 * @param {string} text
 * @returns {boolean}
 */
export const mayHoldPassword = (text) => givesPassword(text) || parsePasswordRequest(text)?.kind === 'save';

/** What stands in for the text of a message that may have a password typed in it. */
export const PASSWORD_TEXT = '(not read: this message may have a password typed in it)';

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
  if (text.length > MAX_REQUEST_CHARS || !passwordWords(text)) return null;
  const { found, rest, more } = matchSaved(text, saved);
  return found.length && !rest && !more ? { kind: 'show', text } : null;
}
