// The one way Fenix takes secrets out of text. Two strengths:
//   maskSecrets()  logs, Slack messages and files, tickets, configuration: also whatever follows "password=" and the
//                  like. In source code that would hide `token = getToken()`.
//   maskTokens()   source code and everything else the model reads or writes: what is a secret by its own shape (API
//                  tokens, private keys, JSON web tokens, passwords in URLs) or a literal assigned to a secret's name.
// Every pattern takes time linear in the text (tests/utils/mask-secrets.test.js), so a long line cannot stall Fenix.

const REDACTED = '[redacted]';

/** Secrets recognisable by their own shape, each starting where a word starts. */
const SHAPES = new RegExp(
  `(?<![\\w-])(?:${[
    'gl(?:pat|dt|ptt|rt|cbt|soat|agent|ft|oas)-[\\w-]{10,300}', // GitLab
    'xox[a-z](?:\\.xox[a-z])?-[\\w-]{10,400}', // Slack
    'xapp-[\\w-]{10,400}',
    'gh[oprsu]_\\w{20,300}', // GitHub
    'github_pat_\\w{20,300}',
    'sk-(?=[\\w-]{0,300}\\d)[\\w-]{20,300}', // Anthropic, OpenAI, Stripe-like
    'npm_\\w{30,100}',
    'hf_\\w{30,100}',
    'SG\\.[\\w-]{16,100}\\.[\\w-]{16,100}', // SendGrid
    '(?:AKIA|ASIA)[A-Z0-9]{16}(?!\\w)', // AWS
    'AIza[\\w-]{30,60}', // Google
    'glsa_\\w{20,100}', // Grafana
    'perm[:-][\\w=-]{4,400}\\.[\\w=-]{4,400}\\.[\\w=-]{10,400}', // YouTrack
    'fenix_mcp_[\\w-]{10,100}',
    'eyJ[\\w-]{8,4000}\\.[\\w-]{8,8000}\\.[\\w-]{0,4000}', // JSON web token
  ].join('|')})`,
  'g',
);
const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;
/** "Bearer <token>" and "Basic <credentials>". */
const AUTH_SCHEME = /(?<!\w)(Bearer|Basic)[ \t]{1,20}(?=[\w.~+/-]{0,400}[\d=])[\w.~+/-]{8,}=*/g;
const BEARER = /(?<!\w)Bearer[ \t]{1,20}[\w.~+/-]+=*/g;
/** The password in a URL, with or without a user name. */
const URL_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/[^:/\s@"'`]{0,100}:)[^@/\s"'`]{1,300}@/gi;

/** A Slack webhook, whose URL alone lets anyone post. */
const WEBHOOK = /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]{5,200}/g;

/** A name whose value is a secret; whatever comes before it ("DB_PASSWORD", "clientSecret") may. */
const SECRET_NAME =
  'pass(?:word|wd|wort|phrase|code)|kennwort|(?<![a-z0-9])pwd?|senha|(?:api|access|account|secret|private|signing|encryption)[ _-]?key|secret|token|credentials?|authorization';
/** Between a name and its value: the name's closing quote (escaped or not), then ":", "=" or "=>", not "==". */
const ASSIGN = '\\\\{0,2}["\']?[ \\t]{0,40}(?:=>|:=|[:=](?!=))[ \\t]{0,40}';
/** A quoted value (its quotes escaped or not), to its closing quote or the end of the line. */
const QUOTED = '\\\\{1,2}"[^"\\n]*"?|"(?:[^"\\\\\\n]|\\\\[^\\n])*"?|\'(?:[^\'\\\\\\n]|\\\\[^\\n])*\'?';
/** An unquoted value: to a space or separator; a comma belongs to it unless another name follows. */
const BARE = '(?:[^\\s"\',;&]|,(?=[^\\s"\',;&])(?!\\w{1,40}["\']?[:=]))+';
const ANY_VALUE = new RegExp(
  `(${SECRET_NAME})(${ASSIGN}(?:(?:Bearer|Basic|Token)[ \\t]{1,20})?)(${QUOTED}|${BARE})`,
  'gi',
);
/** The other ways a value follows a secret's name: XML, "key=… value=…", command-line options, a YAML block. */
const XML_VALUE = new RegExp(`(<[\\w:.-]{0,40}(?:${SECRET_NAME})(?:[ \\t][^<>\\n]{0,200})?>)([^<\\n]+)(?=<)`, 'gi');
const VALUE_ATTRIBUTE = new RegExp(`((?:${SECRET_NAME})["'][ \\t]{1,9}value[ \\t]{0,9}=[ \\t]{0,9})(${QUOTED})`, 'gi');
const OPTION_VALUE =
  /((?<![\w-])--?(?:[a-z]{1,20}-)?(?:password|passwd|pass|token|secret|api-key)[ \t]{1,9})(?!-)([^\s"']+|"[^"\n]*"?|'[^'\n]*'?)/gi;
const CURL_USER = /((?<![\w-])(?:-u|--user)[ \t]{1,9}["']?[^\s:"']{1,100}:)([^\s"']+)/g;
const YAML_BLOCK = new RegExp(
  `((?:${SECRET_NAME})[ \\t]{0,9}:[ \\t]{0,9}[|>][+-]?[ \\t]{0,9}\\n[ \\t]{1,60})(\\S[^\\n]*)`,
  'gi',
);
/** In source code: a quoted literal, an environment variable's value, or a bare value no expression looks like. */
const LITERAL_VALUE = new RegExp(`(${SECRET_NAME})(${ASSIGN})(${QUOTED})`, 'gi');
const ENV_VALUE =
  /((?<![A-Za-z0-9])[A-Z0-9_]{0,60}(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY)=)("[^"\n]*"?|'[^'\n]*'?|[^\s"'&;]+)/g;
const SIGNED_VALUE = new RegExp(
  `(${SECRET_NAME})(${ASSIGN})(?=[^\\s"'\`(){}<>$,;]{0,100}\\d)(?=[^\\s"'\`(){}<>$,;]{0,100}[!%^*~§#@])([^\\s"'\`(){}<>$,;]{6,100})(?![(\\w])`,
  'gi',
);

/**
 * A quoted value redacted with its quotes kept, so what is around it stays readable.
 * @param {string} value
 */
function redactValue(value) {
  const open = /^\\{0,2}["']/.exec(value)?.[0];
  if (!open) return REDACTED;
  if (value.length === open.length || value === open + open) return value; // empty
  const close = value.endsWith(open) ? open : value.endsWith(open.slice(-1)) ? open.slice(-1) : '';
  return `${open}${REDACTED}${close}`;
}

/** A value's text without its quotes. @param {string} value */
const unquoted = (value) => value.replace(/^\\{0,2}["']|\\{0,2}["']$/g, '');

/** Whether a value only names where the secret is: `${DB_PASSWORD}`, `$DB_PASSWORD`, `{{ token }}`, `<token>`, `%PW%`. */
const isPlaceholder = (/** @type {string} */ text) =>
  /^(?:\$\{[^}]*\}?|\$\([^)]*\)?|\$[A-Z][A-Z0-9_]*|\{\{?.*|<[^>]*>?|%[A-Z_]+%)$/.test(text);

/**
 * Whether a quoted literal in source code is a reference or a label rather than a secret: a placeholder, up to three
 * characters, one word of letters, a dotted identifier, or words ("enter your password").
 * @param {string} value
 */
function isReference(value) {
  const text = unquoted(value);
  return isPlaceholder(text) || text.length <= 3 || /^[\p{L}_]*$|^[a-z]+(?:\.[a-z][a-z0-9]*)+$| /u.test(text);
}

/**
 * Text without the secrets that are ones by their shape, and without literals assigned to a secret's name.
 * @param {string} text
 * @returns {string}
 */
export function maskTokens(text) {
  return text
    .replace(PRIVATE_KEY, REDACTED)
    .replace(WEBHOOK, REDACTED)
    .replace(SHAPES, REDACTED)
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(URL_PASSWORD, (whole, before) => (/:[$<{%[][^@]*@$/.test(whole) ? whole : `${before}${REDACTED}@`))
    .replace(LITERAL_VALUE, (whole, name, assign, value) =>
      isReference(value) ? whole : `${name}${assign}${redactValue(value)}`,
    )
    .replace(ENV_VALUE, (whole, name, value) =>
      isPlaceholder(unquoted(value)) || /^["']?(?:\d{0,6}|true|false)["']?$/.test(value)
        ? whole
        : `${name}${redactValue(value)}`,
    )
    .replace(SIGNED_VALUE, `$1$2${REDACTED}`);
}

/**
 * Text with its secrets replaced by "[redacted]": everything maskTokens() finds, bearer tokens, and whatever is
 * given as the value of a name like password, token, secret or API key.
 * @param {string} text
 * @returns {string}
 */
export function maskSecrets(text) {
  return maskTokens(text)
    .replace(YAML_BLOCK, `$1${REDACTED}`)
    .replace(XML_VALUE, `$1${REDACTED}`)
    .replace(VALUE_ATTRIBUTE, (_, before, value) => `${before}${redactValue(value)}`)
    .replace(OPTION_VALUE, `$1${REDACTED}`)
    .replace(CURL_USER, `$1${REDACTED}`)
    .replace(ANY_VALUE, (_, name, assign, value) => `${name}${assign}${redactValue(value)}`)
    .replace(BEARER, `Bearer ${REDACTED}`);
}
