import { createReadStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config.js';
import { httpRequest as apiRequest, FETCH_TIMEOUT_MS } from '../integrations/http.js';
import { checkSource } from './content-check.js';
import { sniffFile, textChecker } from './file-type.js';
import { clip, errorText, thousands } from './helpers.js';
import { maskSecrets } from './mask-secrets.js';

/** Longest a file upload to Slack may stall without progress before it is abandoned. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** How long Slack gets to post an uploaded file, and how often Fenix looks. */
const POST_TIMEOUT_MS = 30_000;
const POST_POLL_MS = 1000;
/** How long a resolved display name is reused before asking Slack again. */
const USER_NAME_TTL_MS = 30 * 60_000;

/** A Slack user ID (U… or W…), as Slack writes it in fields and mentions. */
export const USER_ID_RE = /^[UW][A-Z0-9]{6,}$/;
/** A person's mention in message text, `<@U123>` or `<@U123|name>`; the first group is the ID. */
const MENTION_SOURCE = '<@([UW][A-Z0-9]+)(?:\\|[^>]*)?>';
const MENTIONS = () => new RegExp(MENTION_SOURCE, 'g');

/**
 * The people mentioned in a text, each once.
 * @param {string} text
 * @returns {string[]} user IDs
 */
export const mentionedIds = (text) => [...new Set([...text.matchAll(MENTIONS())].map((m) => m[1]))];

/**
 * The user a text names when it is nothing but one mention (`<@U123>`), or a bare user ID.
 * @param {string} text
 * @returns {string | null}
 */
export function userIdIn(text) {
  const t = text.trim();
  return new RegExp(`^${MENTION_SOURCE}$`).exec(t)?.[1] ?? (USER_ID_RE.test(t) ? t : null);
}

/** A channel's mention in message text, `<#C123>` or `<#C123|name>`; Slack may leave the name empty. */
const CHANNEL_MENTION_SOURCE = '<#([CG][A-Z0-9]+)(?:\\|([^>]*))?>';

/**
 * The channel a text names when it is nothing but one mention (`<#C123>`).
 * @param {string} text
 * @returns {string | null} its ID
 */
export const channelIdIn = (text) => new RegExp(`^${CHANNEL_MENTION_SOURCE}$`).exec(text.trim())?.[1] ?? null;

/**
 * A text with each channel's mention replaced.
 * @param {string} text
 * @param {(id: string, name: string) => string} replace - name: as Slack wrote it, maybe empty
 * @returns {string}
 */
export const replaceChannelMentions = (text, replace) =>
  text.replace(new RegExp(CHANNEL_MENTION_SOURCE, 'g'), (_, id, name) => replace(id, name ?? ''));

/**
 * A text with each person's mention replaced.
 * @param {string} text
 * @param {(id: string) => string} replace
 * @returns {string}
 */
export const replaceMentions = (text, replace) => text.replace(MENTIONS(), (_, id) => replace(id));

/**
 * Slack text with its three escaped characters (&, <, >) as people typed them.
 * @param {string} text
 * @returns {string}
 */
export const unescapeSlack = (text) => text.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

/**
 * Text as Slack shows it literally: no mention, link or channel-wide notice can be made of it.
 * @param {string} text
 * @returns {string}
 */
export const escapeSlack = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A message as the person typed it: links as their text, and escaped characters back.
 * @param {string} text
 * @returns {string}
 */
export const typedText = (text) =>
  unescapeSlack(text.replace(/<([^@#!|>][^|>]*)(?:\|([^>]*))?>/g, (_, url, label) => label ?? url));

/**
 * A message a person wrote: no subtype, or `file_share` (a message with uploaded files).
 * Edits, deletions, joins and other subtypes are not.
 * @param {import('@slack/types').MessageEvent} event
 * @returns {event is import('@slack/types').GenericMessageEvent}
 */
export function isUserMessage(event) {
  return !('subtype' in event) || event.subtype === undefined || event.subtype === 'file_share';
}

/**
 * The name people see for a Slack user: real name, then profile name, then handle, then the ID.
 * @param {{ id?: string, name?: string, real_name?: string, profile?: { real_name?: string } } | undefined} user
 * @returns {string | undefined}
 */
export const displayName = (user) => user?.real_name || user?.profile?.real_name || user?.name || user?.id;

/** Messages per page for conversations.replies and conversations.history (Slack's most is 1000; 200 keeps pages quick). */
const MESSAGES_PER_PAGE = 200;
/** Pages a thread or history read stops at unless the caller asks for more: 2000 messages. */
const DEFAULT_MAX_PAGES = 10;

/**
 * The one way Fenix reads a cursor-paginated Slack list: yields every item, page by page, until the list ends
 * or `maxPages` pages were read. Callers stop early with `break`.
 * @param {(args: any) => Promise<any>} call - e.g. `(a) => client.users.list(a)`
 * @param {Record<string, unknown>} args - the call's arguments without `cursor`
 * @param {string} key - the list in each page: 'messages', 'members' or 'channels'
 * @param {{ maxPages?: number }} [options]
 * @returns {AsyncGenerator<any>}
 */
export async function* slackList(call, args, key, { maxPages = Number.POSITIVE_INFINITY } = {}) {
  /** @type {string | undefined} */
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const res = await call({ ...args, cursor });
    yield* res[key] || [];
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor) return;
  }
}

/**
 * Every message of a thread, oldest first (the parent first).
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channel
 * @param {string} threadTs
 * @param {{ maxPages?: number, token?: string }} [options] - token: read as someone else (a user token)
 * @returns {AsyncGenerator<any>}
 */
export const threadMessages = (client, channel, threadTs, { maxPages = DEFAULT_MAX_PAGES, token } = {}) =>
  slackList(
    (a) => client.conversations.replies(a),
    { channel, ts: threadTs, limit: MESSAGES_PER_PAGE, ...(token && { token }) },
    'messages',
    { maxPages },
  );

/**
 * A channel's messages, newest first, within `latest`/`oldest` when given.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ channel: string, latest?: string, oldest?: string, inclusive?: boolean }} range
 * @param {{ maxPages?: number, token?: string }} [options]
 * @returns {AsyncGenerator<any>}
 */
export const channelHistory = (client, range, { maxPages = DEFAULT_MAX_PAGES, token } = {}) =>
  slackList(
    (a) => client.conversations.history(a),
    { ...range, limit: MESSAGES_PER_PAGE, ...(token && { token }) },
    'messages',
    { maxPages },
  );

/**
 * Send the same DM to every owner. Rejects when any of them could not be reached.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ text: string, blocks?: any[], unfurl_links?: boolean }} message
 * @returns {Promise<void>}
 */
export async function dmOwners(client, message) {
  await Promise.all(config.ownerIds.map((owner) => client.chat.postMessage({ channel: owner, ...message })));
}

/**
 * Slack mentions as plain names, so a translation never notifies anyone and the model never sees user IDs:
 * people become "@Name", groups their handle, and @here / @channel / @everyone plain text.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function plainMentions(client, text) {
  const ids = mentionedIds(text);
  const names = new Map(
    await Promise.all(ids.map(async (id) => /** @type {[string, string]} */ ([id, await resolveUserName(client, id)]))),
  );
  return replaceMentions(text, (id) => `@${names.get(id)}`)
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, '$1')
    .replace(/<!subteam\^[A-Z0-9]+>/g, '@group')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1');
}

/** @type {Map<string, { name: string, ts: number }>} one entry per Slack user seen */
const userNames = new Map();

/**
 * Display name for a Slack user (real name, then handle, then the ID itself).
 * Cached per process; lookups that fail fall back to the ID without caching.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string | undefined} userId
 * @returns {Promise<string>}
 */
export async function resolveUserName(client, userId) {
  if (!userId) return 'unknown';
  const cached = userNames.get(userId);
  if (cached && Date.now() - cached.ts < USER_NAME_TTL_MS) return cached.name;
  try {
    const info = await client.users.info({ user: userId });
    const name = displayName(info.user) || userId;
    userNames.set(userId, { name, ts: Date.now() });
    return name;
  } catch {
    return cached?.name || userId;
  }
}

/**
 * Whether a Slack user is a person of the workspace itself: not a guest, a bot, deactivated, or from another company
 * (Slack Connect).
 * @param {any} user - from users.info or users.list
 * @returns {boolean}
 */
export const isFullMember = (user) =>
  !(user.deleted || user.is_bot || user.is_stranger || user.is_restricted || user.is_ultra_restricted);

/**
 * Whether someone is a full member of the workspace: not a guest, a bot, deactivated, or from another company
 * (Slack Connect). Asked fresh each time, so someone removed loses access at once. Rejects when Slack cannot say.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId
 * @param {string | undefined} teamId - the workspace
 * @returns {Promise<boolean>}
 */
export async function isWorkspaceMember(client, userId, teamId) {
  const user = /** @type {any} */ ((await client.users.info({ user: userId })).user);
  if (!user || !teamId || !isFullMember(user)) return false;
  return user.team_id === teamId || Boolean(user.enterprise_user?.teams?.includes(teamId));
}

/** Files read from one message; the rest are named as skipped. */
export const MAX_FILES_PER_MESSAGE = 4;

/** Slack's limit for a modal's `private_metadata`, in characters. */
const PRIVATE_METADATA_MAX = 3000;

/**
 * The one way a modal keeps text in its `private_metadata`: `data` with its `key` text cut from the end until the
 * JSON fits Slack's 3000 characters (escaped quotes and line breaks make the JSON longer than the text). Adds
 * `cut: true` when anything was cut, so the modal can say so.
 * @template {Record<string, unknown>} T
 * @param {T} data
 * @param {keyof T & string} key - the text field that may be cut
 * @param {{ maxChars?: number }} [options] - keep at most this many characters of the text even when more would fit
 * @returns {T & { cut?: true }}
 */
export function fitMetadata(data, key, { maxChars = Number.POSITIVE_INFINITY } = {}) {
  const full = String(data[key] ?? '');
  let text = full.slice(0, maxChars);
  while (text && JSON.stringify({ ...data, [key]: text, cut: true }).length > PRIVATE_METADATA_MAX) {
    text = text.slice(0, -100);
  }
  return { ...data, [key]: text, ...(text.length < full.length && { cut: /** @type {const} */ (true) }) };
}
/** Largest image the Claude API accepts. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Largest PDF read: each page costs text plus a page image in tokens, so this keeps one reply affordable. */
const MAX_PDF_BYTES = 5 * 1024 * 1024;
/** Largest text file downloaded; only its end is read (see MAX_TEXT_CHARS). */
const MAX_TEXT_DOWNLOAD_BYTES = 10 * 1024 * 1024;
/** Characters of a text file the model reads (about 50k tokens): the end, where a log's latest lines are. */
export const MAX_TEXT_CHARS = 200_000;
/** Image types the Claude API reads. */
const READABLE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Slack file types that are text even when the MIME type does not say so (snippets, code, logs, data). */
const TEXT_FILETYPES = new Set([
  'text',
  'log',
  'csv',
  'tsv',
  'json',
  'yaml',
  'xml',
  'markdown',
  'post',
  'diff',
  'shell',
]);
/** The bot token is only ever sent to Slack's own file host. */
const SLACK_FILE_URL = /^https:\/\/files\.slack\.com\//;
const MB = 1024 * 1024;

/**
 * A file from a Slack message, ready for the model: images and PDFs as base64, text as (masked) text.
 * @typedef {Object} SlackAttachment
 * @property {string} name
 * @property {'image' | 'pdf' | 'text'} kind
 * @property {string} mediaType
 * @property {string} data - base64 for images and PDFs, the text itself for text
 * @property {string} [note] - what was left out, e.g. the start of a long log
 * @property {string} [safety] - for images and PDFs, what the file check found (agent/file-scan.js)
 */

/**
 * @typedef {{ id?: string, name?: string, title?: string, mimetype?: string, filetype?: string, size?: number, url_private?: string, url_private_download?: string }} SlackFileInfo
 */

/** @typedef {{ name: string, mimetype?: string, url: string, size?: number }} SlackFileRef */

/** Longest file name kept; the one Slack shows is far shorter. */
const MAX_FILE_NAME_CHARS = 150;

/**
 * The one way Fenix refers to a Slack file it will download: the name people see (falling back to its title or
 * ID) on one line, and the download link (`url_private_download`, else `url_private`; '' when Slack gave neither).
 * @param {SlackFileInfo} f
 * @returns {SlackFileRef}
 */
export const slackFileRef = (f) => ({
  name: clip((f.name || f.title || f.id || 'file').replace(/\s+/g, ' '), MAX_FILE_NAME_CHARS),
  mimetype: f.mimetype,
  url: f.url_private_download || f.url_private || '',
  size: f.size,
});

/**
 * Download a file from Slack with the bot token (needs the files:read scope). The token is only ever sent to
 * Slack's own file host; anything else is refused before a request is made.
 * @param {string} token - the bot token
 * @param {string} url - the file's url_private or url_private_download
 * @returns {Promise<{ data: Buffer, contentType: string }>}
 */
export async function downloadSlackFile(token, url) {
  if (!SLACK_FILE_URL.test(url)) throw new Error('not a Slack file link');
  // Files can be large, so downloads get longer than API calls
  const res = await apiRequest('Slack', url, {
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs: 2 * FETCH_TIMEOUT_MS,
  });
  return { data: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? '' };
}

/**
 * What a Slack file claims to be, from its metadata, before downloading it.
 * @param {SlackFileInfo} f
 * @returns {'image' | 'pdf' | 'text' | 'video' | null}
 */
function claimedKind(f) {
  const mime = f.mimetype ?? '';
  if (READABLE_IMAGE_TYPES.has(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'video';
  if (mime.startsWith('text/') || /^application\/(json|x-ndjson|x-yaml|yaml|xml)$/.test(mime)) return 'text';
  if (TEXT_FILETYPES.has(f.filetype ?? '')) return 'text';
  return null;
}

/**
 * Download the files attached to a Slack message that the model can read (needs the files:read scope):
 * images, PDFs, and text files such as logs. Each file's type is checked from its bytes, not trusted from Slack;
 * text must be valid UTF-8, has its secrets masked, is labelled when it looks like instructions to an AI
 * (checkSource()), and only its last MAX_TEXT_CHARS characters are read.
 * Videos, other files, oversized ones, those beyond the per-message limit and failed downloads are listed in
 * `skipped` with the reason.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackFileInfo[]} [files]
 * @param {{ token?: string }} [options] - token: download as someone else (the user token, see utils/user-token.js)
 * @returns {Promise<{ attachments: SlackAttachment[], skipped: string[] }>}
 */
export async function readSlackFiles(client, files = [], { token } = {}) {
  /** @type {SlackAttachment[]} */
  const attachments = [];
  /** @type {string[]} */
  const skipped = [];
  for (const f of files) {
    const { name, url } = slackFileRef(f);
    const kind = claimedKind(f);
    const size = f.size ?? 0;
    if (kind === 'video') {
      skipped.push(`${name} (${f.filetype || f.mimetype}: Fenix cannot watch videos or listen to audio)`);
    } else if (!kind) {
      skipped.push(`${name} (${f.filetype || f.mimetype || 'unknown type'}: not an image, PDF or text file)`);
    } else if (attachments.length >= MAX_FILES_PER_MESSAGE) {
      skipped.push(`${name} (only the first ${MAX_FILES_PER_MESSAGE} files are read)`);
    } else if (kind === 'image' && size > MAX_IMAGE_BYTES) {
      skipped.push(`${name} (images over ${MAX_IMAGE_BYTES / MB} MB are not read)`);
    } else if (kind === 'pdf' && size > MAX_PDF_BYTES) {
      skipped.push(`${name} (PDFs over ${MAX_PDF_BYTES / MB} MB are not read)`);
    } else if (kind === 'text' && size > MAX_TEXT_DOWNLOAD_BYTES) {
      skipped.push(`${name} (text files over ${MAX_TEXT_DOWNLOAD_BYTES / MB} MB are not read)`);
    } else if (!SLACK_FILE_URL.test(url)) {
      skipped.push(`${name} (no Slack download link)`);
    } else {
      try {
        const { data, contentType } = await downloadSlackFile(/** @type {string} */ (token ?? client.token), url);
        const read = toAttachment(name, kind, data, contentType, f.mimetype ?? '');
        if (read) attachments.push(read);
        else
          skipped.push(
            `${name} (could not be read as ${kind === 'image' ? 'an image' : kind === 'pdf' ? 'a PDF' : 'text'})`,
          );
      } catch (e) {
        skipped.push(`${name} (download failed: ${errorText(e)})`);
      }
    }
  }
  return { attachments, skipped };
}

/**
 * A downloaded file as an attachment for the model, or null when its bytes are not what Slack said.
 * A missing files:read scope returns Slack's HTML sign-in page, which is caught here too.
 * @param {string} name
 * @param {'image' | 'pdf' | 'text'} kind
 * @param {Buffer} data
 * @param {string} served - the download's content type
 * @param {string} claimed - the file's MIME type in Slack
 * @returns {SlackAttachment | null}
 */
function toAttachment(name, kind, data, served, claimed) {
  if (kind !== 'text') {
    const type = sniffFile(data);
    const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_PDF_BYTES;
    if (type?.kind !== kind || data.length > limit) return null;
    return { name, kind, mediaType: type.mimeType, data: data.toString('base64') };
  }
  if (served.startsWith('text/html') && !claimed.startsWith('text/html')) return null; // the sign-in page
  const check = textChecker();
  if (!check.feed(data) || !check.end()) return null;
  const text = data.toString('utf-8');
  const cut = text.length > MAX_TEXT_CHARS;
  return {
    name,
    kind,
    mediaType: 'text/plain',
    data: /** @type {string} */ (checkSource(maskSecrets(cut ? text.slice(-MAX_TEXT_CHARS) : text), 'file').text),
    ...(cut && {
      note: `only the last ${thousands(MAX_TEXT_CHARS)} of ${thousands(text.length)} characters`,
    }),
  };
}

/**
 * A file on disk to post in Slack; `alt` describes an image and is left out for any other file.
 * @typedef {{ path: string, size: number, filename: string, mimeType: string, alt?: string }} SlackFile
 */

/**
 * Upload a file from disk to a conversation, streamed (never held in memory), with an optional
 * comment posted with it in one message. Uses Slack's external upload flow: get an upload URL,
 * send the bytes there, then complete the upload into the conversation. Slack posts the message only after it has
 * processed the file, and reports no error when it never does, so this waits until the message is there.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ channel: string, threadTs?: string, comment?: string, file: SlackFile }} options - channel must be a conversation ID
 * @returns {Promise<string>} the message's ts
 */
export async function uploadFileToSlack(client, { channel, threadTs, comment, file }) {
  const target = await client.files.getUploadURLExternal({
    filename: file.filename,
    length: file.size,
    // Images only: Slack accepts a video with alt_txt but then never processes or posts it
    ...(file.alt && file.mimeType.startsWith('image/') ? { alt_txt: file.alt } : {}),
  });
  await streamFile(/** @type {string} */ (target.upload_url), file);
  // Slack's types want thread_ts either set or absent, not undefined
  /** @type {any} */
  const args = {
    files: [{ id: target.file_id, title: file.filename }],
    channel_id: channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(comment ? { initial_comment: comment } : {}),
  };
  await client.files.completeUploadExternal(args);
  return postedFileTs(client, /** @type {string} */ (target.file_id), channel);
}

/**
 * Wait until Slack has posted an uploaded file in a conversation.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} fileId
 * @param {string} channel
 * @param {{ timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<string>} the ts of the message it is in; throws when there is none in time
 */
export async function postedFileTs(
  client,
  fileId,
  channel,
  { timeoutMs = POST_TIMEOUT_MS, pollMs = POST_POLL_MS } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let problem = '';
  for (;;) {
    try {
      /** @type {any} */
      const { file } = await client.files.info({ file: fileId });
      const ts = (file?.shares?.public?.[channel] || file?.shares?.private?.[channel])?.[0]?.ts;
      if (ts) return ts;
      problem = '';
    } catch (e) {
      problem = ` (${errorText(e)})`; // the file is with Slack already, so a failed look is not a failed send
    }
    if (Date.now() + pollMs > deadline) break;
    await sleep(pollMs);
  }
  throw new Error(
    `Slack took the file, but no message with it appeared within ${Math.round(timeoutMs / 1000)} seconds${problem}. ` +
      'Look in the conversation before sending it again.',
  );
}

/**
 * POST a file's bytes to an upload URL, streamed from disk with its exact length.
 * @param {string} url
 * @param {SlackFile} file
 * @returns {Promise<void>}
 */
function streamFile(url, file) {
  const target = new URL(url);
  const send = target.protocol === 'http:' ? httpRequest : httpsRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      target,
      { method: 'POST', headers: { 'Content-Type': file.mimeType, 'Content-Length': file.size } },
      (res) => {
        res.resume();
        res.on('end', () =>
          res.statusCode && res.statusCode < 300
            ? resolve()
            : reject(new Error(`Slack file upload failed (HTTP ${res.statusCode})`)),
        );
      },
    );
    req.setTimeout(UPLOAD_TIMEOUT_MS, () => req.destroy(new Error('Slack file upload timed out')));
    req.on('error', reject);
    pipeline(createReadStream(file.path), req).catch(reject);
  });
}
