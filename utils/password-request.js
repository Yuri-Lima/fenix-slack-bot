// The one way Fenix recognizes a message about saved passwords (listeners/events/password-request.js), without
// AI, so neither a password someone types nor one that was saved ever reaches the model:
//   save a password                              the form to save one
//   passwords                                    the ones saved now
//   password for <name> | what's the <name> password
// Asking works in English, German and Portuguese. A message that only talks about passwords is left to the agent.

const PASSWORD = '(?:passwords?|passwort|passwörter|passphrases?|pwd?|senhas?)';
/** Words people start a request with. */
const LEAD =
  '^(?:(?:<@[A-Z0-9]+(?:\\|[^>]*)?>|hi|hey|hello|hallo|please|pls|bitte|por favor|fenix|can|could|would|will|you|i|we|want|like|need|to|kannst|könntest|du|let me)[\\s,:]+)*';
const SAVE = new RegExp(
  `${LEAD}(?:save|store|keep|remember|speicher\\p{L}*|merk\\p{L}*|salv\\p{L}*|guard\\p{L}*)\\s+` +
    // Up to three words before it ("a new staging password"), none of them about other things Fenix saves
    `(?:(?!feedback|ticket|issue|bug)\\S+\\s+){0,3}?${PASSWORD}(?![\\p{L}\\p{N}-])` +
    '(?!\\s+(?:reset|field|policy|page|form|test|tests|bug|issue|ticket)\\b)',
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
/** "the <name> password" and nothing else. */
const NAME_FIRST = new RegExp(`${LEAD}(?:[^\\s]+\\s+){1,4}${PASSWORD}$`, 'iu');
const HAS_PASSWORD = new RegExp(`(?<![\\p{L}\\p{N}])${PASSWORD}(?![\\p{L}\\p{N}])`, 'iu');
const IS_PASSWORD = new RegExp(`^${PASSWORD}$`, 'iu');
/** A request longer than this is more likely about something else, so only a full name in it counts. */
const SHORT_WORDS = 10;

/**
 * @typedef {{ kind: 'save' } | { kind: 'list' } | { kind: 'show', words: string[], short: boolean }} PasswordRequest
 *   words: the message's words, to find the name in; short: a short request, so part of a name is enough
 */

/**
 * The words of a name or request: lowercase, without punctuation and words for "password".
 * @param {string} text
 * @returns {string[]}
 */
export const nameWords = (text) =>
  (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).filter((w) => !IS_PASSWORD.test(w));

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
  const short = asked.split(/\s+/).length <= SHORT_WORDS;
  if (!SHOW.test(asked) && !(short && NAME_FIRST.test(asked))) return null;
  return { kind: 'show', words: nameWords(asked), short };
}

/**
 * Whether a message asks to save a password, and so may have the password typed in it: its text is never read by
 * the model, translated or quoted.
 * @param {string} text
 * @returns {boolean}
 */
export const asksToSavePassword = (text) => parsePasswordRequest(text)?.kind === 'save';

/** Words too common to find a password by. */
const COMMON = new Set(
  'a an the to for of from is in on at my our your me us i you we please what s whats get give show tell send der die das für de do da o'.split(
    ' ',
  ),
);

/**
 * The saved passwords a request names: those whose whole name is in it, else (for a short request) those sharing a
 * word with it.
 * @template {{ name: string }} T
 * @param {{ words: string[], short: boolean }} request
 * @param {T[]} saved
 * @returns {T[]}
 */
export function findByName({ words, short }, saved) {
  const asked = new Set(words);
  const whole = saved.filter((p) => nameWords(p.name).every((w) => asked.has(w)));
  if (whole.length || !short) return whole;
  return saved.filter((p) => nameWords(p.name).some((w) => !COMMON.has(w) && asked.has(w)));
}
