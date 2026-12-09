// The one way Fenix turns an HTML page into the text a person sees on it: scripts, styles, frames, menus, drop-downs
// and elements marked hidden (the hidden attribute, aria-hidden, display:none, visibility:hidden, zero size or
// opacity) are left out, so text hidden from people does not reach a model; headings, list items and paragraphs keep
// their lines. A small scanner, not a browser: nothing on the page runs, and it takes time linear in the page.
// Pure functions, no I/O.

/** Elements without content or end tag. */
const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
/** Elements whose content is raw text up to their end tag, and whether that text is shown. */
const RAW = new Map([
  ['script', false],
  ['style', false],
  ['noscript', false],
  ['iframe', false],
  ['noembed', false],
  ['noframes', false],
  ['xmp', false],
  ['title', false],
  ['textarea', true],
]);
/** Elements left out with everything in them: the head, menus, and what is not text. */
const LEFT_OUT = new Set(['head', 'nav', 'template', 'svg', 'math', 'object', 'canvas', 'select', 'dialog']);
/** Elements that start a new line. */
const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hr',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tr',
  'ul',
]);
/** Styles that hide an element from people. */
const HIDING_STYLE =
  /(?<![\w-])(?:display\s{0,5}:\s{0,5}none|visibility\s{0,5}:\s{0,5}(?:hidden|collapse)|(?:font-size|opacity|max-height|height|width)\s{0,5}:\s{0,5}0(?![.\d]))/;
/** Elements a page's head may hold; any other start tag ends a head whose end tag was left out. */
const HEAD = new Set(['title', 'meta', 'link', 'style', 'script', 'base', 'noscript', 'template']);
/**
 * Elements whose end tag may be left out: the start tags that end one (its next sibling) and the end tags of its parent.
 * @type {Map<string, { siblings: string[], parents: string[] }>}
 */
const OPEN_ENDS = new Map([
  ['li', { siblings: ['li'], parents: ['ul', 'ol', 'menu'] }],
  ['dt', { siblings: ['dt', 'dd'], parents: ['dl'] }],
  ['dd', { siblings: ['dt', 'dd'], parents: ['dl'] }],
  ['td', { siblings: ['td', 'th', 'tr'], parents: ['tr', 'tbody', 'thead', 'tfoot', 'table'] }],
  ['th', { siblings: ['td', 'th', 'tr'], parents: ['tr', 'tbody', 'thead', 'tfoot', 'table'] }],
  ['tr', { siblings: ['tr'], parents: ['tbody', 'thead', 'tfoot', 'table'] }],
]);
/** Elements that hold those: an item inside a nested one is not a sibling. */
const CONTAINERS = new Set(['ul', 'ol', 'menu', 'dl', 'table']);
/** Characters of a tag, beyond which `<` is taken as text. */
const MAX_TAG_CHARS = 4000;
/** A tag's name, after `<` or `</`. */
const TAG_NAME = /^\/?([a-zA-Z][a-zA-Z0-9:-]{0,40})/;
/** Named character references Fenix decodes; others stay as written. */
const ENTITIES = /** @type {Record<string, string>} */ ({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  euro: '€',
  shy: '',
  zwnj: '',
  zwj: '',
});
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,30}));/g;
/** The end tag of each raw-text element. */
const RAW_END = new Map([...RAW.keys()].map((name) => [name, new RegExp(`</${name}[\\s/>]`, 'gi')]));

/**
 * Text with its character references decoded.
 * @param {string} text
 * @returns {string}
 */
export function decodeEntities(text) {
  return text.replace(ENTITY, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : '�';
  });
}

/**
 * A tag's attributes by name (lower case), each value with its character references decoded, as a browser reads it;
 * the first of a name wins.
 * @param {string} text - the tag after its name
 * @returns {Map<string, string>}
 */
export function attributes(text) {
  /** @type {Map<string, string>} */
  const found = new Map();
  const n = text.length;
  const space = (/** @type {number} */ i) => /\s/.test(text[i] ?? '');
  let i = 0;
  while (i < n) {
    while (i < n && (space(i) || text[i] === '/')) i++;
    let start = i;
    while (i < n && !space(i) && text[i] !== '/' && text[i] !== '=') i++;
    const name = text.slice(start, i).toLowerCase();
    while (i < n && space(i)) i++;
    let value = '';
    if (text[i] === '=') {
      i++;
      while (i < n && space(i)) i++;
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        const end = text.indexOf(quote, i + 1);
        const stop = end === -1 ? n : end;
        value = text.slice(i + 1, stop);
        i = stop + 1;
      } else {
        start = i;
        while (i < n && !space(i)) i++;
        value = text.slice(start, i);
      }
    }
    if (name && !found.has(name)) found.set(name, decodeEntities(value));
  }
  return found;
}

/**
 * CSS without its comments.
 * @param {string} css
 * @returns {string}
 */
function withoutComments(css) {
  let kept = '';
  let i = 0;
  for (;;) {
    const open = css.indexOf('/*', i);
    if (open === -1) return kept + css.slice(i);
    kept += css.slice(i, open);
    const close = css.indexOf('*/', open + 2);
    if (close === -1) return kept;
    i = close + 2;
  }
}

/**
 * Whether an element's attributes hide it from people: hidden, aria-hidden="true", or a style that hides it. A style
 * with CSS escapes counts as hiding: they can spell any property, and pages rarely need them inline.
 * @param {Map<string, string>} attrs
 * @returns {boolean}
 */
function hides(attrs) {
  const style = withoutComments((attrs.get('style') ?? '').toLowerCase());
  return (
    attrs.has('hidden') ||
    attrs.get('aria-hidden')?.trim().toLowerCase() === 'true' ||
    style.includes('\\') ||
    HIDING_STYLE.test(style)
  );
}

/**
 * Where a tag that starts at `lt` ends: its `>` outside quoted attribute values, as a browser reads it; -1 when there
 * is none within MAX_TAG_CHARS.
 * @param {string} html
 * @param {number} lt
 * @returns {number}
 */
function tagEnd(html, lt) {
  const stop = Math.min(html.length, lt + MAX_TAG_CHARS);
  let quote = '';
  let afterEquals = false;
  for (let i = lt + 1; i < stop; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '>') return i;
    else if (afterEquals && (c === '"' || c === "'")) quote = c;
    if (c === '=') afterEquals = true;
    else if (!/\s/.test(c)) afterEquals = false;
  }
  return -1;
}

/**
 * The text a person sees on an HTML page, and its title. Throws for a page so broken that reading it would take more
 * than a few passes over it (tags that never end, again and again), which only a page made to slow Fenix down is.
 * @param {string} html
 * @returns {{ title: string | null, text: string }}
 */
export function htmlText(html) {
  /** @type {string[]} */
  const out = [];
  /** @type {string | null} */
  let title = null;
  /**
   * The element being left out: how deep in elements of its name the scanner is, and in lists or tables inside it.
   * @type {{ name: string, depth: number, nest: number } | null}
   */
  let skip = null;
  let pre = 0;
  let pos = 0;
  /** Characters scanned for tags that did not end, at most a pass over the page and a bit. */
  let wasted = 0;
  const maxWasted = html.length + 100_000;
  /** The last character written: a space or a line already there is not written again. */
  let last = '\n';
  /** @param {string} piece */
  const write = (piece) => {
    if (!piece) return;
    out.push(piece);
    last = piece[piece.length - 1];
  };
  /** A new line, unless the text is at the start of one. */
  const newLine = () => {
    if (last !== '\n') write('\n');
  };
  /** @param {string} text */
  const say = (text) => {
    if (skip || !text) return;
    const decoded = decodeEntities(text);
    if (pre) return write(decoded);
    const collapsed = decoded.replace(/[ \t\n\r\f]+/g, ' ');
    write(last === ' ' || last === '\n' ? collapsed.replace(/^ /, '') : collapsed);
  };
  /** Skip to just after the next `>`, or to the end. @param {number} from */
  const pastGt = (from) => {
    const gt = html.indexOf('>', from);
    return gt === -1 ? html.length : gt + 1;
  };

  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      say(html.slice(pos));
      break;
    }
    say(html.slice(pos, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      pos = end === -1 ? html.length : end + 3;
      continue;
    }
    const next = html[lt + 1] ?? '';
    // Declarations, processing instructions and `</` without a name are comments to a browser
    if (next === '!' || next === '?' || (next === '/' && !/[a-zA-Z]/.test(html[lt + 2] ?? ''))) {
      pos = pastGt(lt + 1);
      continue;
    }
    const named = TAG_NAME.exec(html.slice(lt + 1, lt + 44));
    const gt = named ? tagEnd(html, lt) : -1;
    if (!named || gt === -1) {
      if (named) {
        wasted += Math.min(html.length, lt + MAX_TAG_CHARS) - lt;
        if (wasted > maxWasted) throw new Error('the page is too broken to read safely');
      }
      say('<');
      pos = lt + 1;
      continue;
    }
    const tag = html.slice(lt + 1, gt);
    pos = gt + 1;
    const name = named[1].toLowerCase();
    const closing = tag.startsWith('/');
    const attrs = attributes(tag.slice(named[0].length));
    const heading = /^h([1-6])$/.exec(name);

    if (closing) {
      if (skip) {
        if (name === skip.name) {
          if (CONTAINERS.has(name) && skip.nest > 0) skip.nest--;
          if (--skip.depth === 0) skip = null;
          continue;
        }
        if (CONTAINERS.has(name) && skip.nest > 0) {
          skip.nest--;
          continue;
        }
        // A hidden item or paragraph whose end tag was left out ends with its parent
        const ends = OPEN_ENDS.get(skip.name);
        const parentEnds =
          (ends !== undefined && skip.nest === 0 && ends.parents.includes(name)) ||
          (skip.name === 'p' && skip.depth === 1 && BLOCK.has(name));
        if (!parentEnds) continue;
        skip = null;
      }
      if (name === 'pre' && pre) pre--;
      if (BLOCK.has(name) || heading || name === 'li') newLine();
      continue;
    }

    if (skip) {
      const ends = OPEN_ENDS.get(skip.name);
      // An element whose end tag was left out also ends where its next sibling starts, and a head where the body does
      const ended =
        (skip.name === 'head' && !HEAD.has(name)) ||
        (skip.name === 'p' && skip.depth === 1 && (name === 'p' || BLOCK.has(name) || heading !== null)) ||
        (ends !== undefined && skip.nest === 0 && ends.siblings.includes(name));
      if (!ended) {
        if (RAW.has(name)) {
          const { content, after } = rawEnd(html, name, pos);
          pos = after;
          // The page's title is in its head, which is left out
          if (name === 'title' && title === null && skip.name === 'head') {
            title = decodeEntities(content).replace(/\s+/g, ' ').trim();
          }
          continue;
        }
        if (name === skip.name && !VOID.has(name)) skip.depth++;
        if (CONTAINERS.has(name)) skip.nest++;
        continue;
      }
      skip = null;
    }

    const raw = RAW.get(name);
    if (raw !== undefined) {
      const { content, after } = rawEnd(html, name, pos);
      pos = after;
      if (name === 'title' && title === null) title = decodeEntities(content).replace(/\s+/g, ' ').trim();
      else if (raw && !hides(attrs)) say(content);
      continue;
    }
    if (VOID.has(name)) {
      if (name === 'br' || name === 'hr') write('\n');
      continue;
    }
    if (LEFT_OUT.has(name) || hides(attrs)) {
      skip = { name, depth: 1, nest: 0 };
      continue;
    }
    if (name === 'pre') pre++;
    if (heading || name === 'li') {
      newLine();
      write(heading ? `${'#'.repeat(Number(heading[1]))} ` : '- ');
    } else if (name === 'td' || name === 'th') write(last === '\n' ? '' : ' | ');
    else if (BLOCK.has(name)) newLine();
  }

  const text = out
    .join('')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title: title || null, text };
}

/**
 * The raw text of a script, style, title or the like that starts at `from`, and where the scanner goes on after it.
 * @param {string} html
 * @param {string} name
 * @param {number} from
 * @returns {{ content: string, after: number }}
 */
function rawEnd(html, name, from) {
  const end = /** @type {RegExp} */ (RAW_END.get(name));
  end.lastIndex = from;
  const found = end.exec(html);
  if (!found) return { content: html.slice(from), after: html.length };
  const gt = html.indexOf('>', found.index);
  return { content: html.slice(from, found.index), after: gt === -1 ? html.length : gt + 1 };
}
