// The one way Fenix tells what a file is from its bytes, whatever its name says: a supported image, video or PDF
// from its first bytes, or plain UTF-8 text checked as it streams. Used for MCP uploads and for files read from
// Slack. Pure functions, no I/O.

/** @typedef {'image' | 'video' | 'pdf' | 'text'} FileKind */
/** @typedef {{ mimeType: string, ext: string, kind: FileKind }} FileType */

/** Bytes needed to recognise a format. */
export const SNIFF_BYTES = 64;

/** Brands of ISO media files that are still images (AVIF, HEIC), not video. */
const IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1']);

/**
 * The type of a binary file from its first bytes: a supported image, video or PDF, else null. Text files have
 * no signature; check them with textChecker().
 * @param {Buffer} data - at least the first SNIFF_BYTES bytes when available
 * @returns {FileType | null}
 */
export function sniffFile(data) {
  const hex = data.subarray(0, 12).toString('hex');
  if (data.subarray(0, 5).toString('latin1') === '%PDF-')
    return { mimeType: 'application/pdf', ext: 'pdf', kind: 'pdf' };
  if (hex.startsWith('89504e470d0a1a0a')) return { mimeType: 'image/png', ext: 'png', kind: 'image' };
  if (hex.startsWith('ffd8ff')) return { mimeType: 'image/jpeg', ext: 'jpg', kind: 'image' };
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) {
    return { mimeType: 'image/gif', ext: 'gif', kind: 'image' };
  }
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') {
    return { mimeType: 'image/webp', ext: 'webp', kind: 'image' };
  }
  // MP4 and QuickTime: an 'ftyp' box at offset 4, then the major brand
  if (data.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = data.subarray(8, 12).toString('latin1');
    if (IMAGE_BRANDS.has(brand)) return null;
    return brand === 'qt  '
      ? { mimeType: 'video/quicktime', ext: 'mov', kind: 'video' }
      : { mimeType: 'video/mp4', ext: 'mp4', kind: 'video' };
  }
  // WebM: an EBML header whose DocType is "webm" (Matroska .mkv is not played inline by Slack)
  if (hex.startsWith('1a45dfa3') && data.subarray(0, SNIFF_BYTES).includes('webm', 0, 'latin1')) {
    return { mimeType: 'video/webm', ext: 'webm', kind: 'video' };
  }
  return null;
}

/** Extensions a text file keeps; any other becomes .txt (so nothing arrives as .html or .svg). */
const TEXT_EXTS = new Set(['txt', 'log', 'csv', 'json', 'ndjson', 'md', 'yaml', 'yml']);

/**
 * The type for a text file named `filename`.
 * @param {string | null} filename
 * @returns {FileType}
 */
export function textType(filename) {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename || '')?.[1]?.toLowerCase() ?? '';
  return { mimeType: 'text/plain', ext: TEXT_EXTS.has(ext) ? ext : 'txt', kind: 'text' };
}

/**
 * Checks, chunk by chunk, that a file is plain text: valid UTF-8 (split characters across chunks are fine)
 * and no NUL bytes, which binary files have and text never does.
 * @returns {{ feed: (chunk: Buffer) => boolean, end: () => boolean }} each returns false once it is not text
 */
export function textChecker() {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let ok = true;
  /** @param {() => void} check */
  const run = (check) => {
    if (!ok) return false;
    try {
      check();
    } catch {
      ok = false;
    }
    return ok;
  };
  return {
    feed: (chunk) =>
      run(() => {
        if (chunk.includes(0)) throw new Error('NUL byte');
        decoder.decode(chunk, { stream: true });
      }),
    end: () => run(() => decoder.decode()),
  };
}
