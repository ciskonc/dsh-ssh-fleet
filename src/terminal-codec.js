/**
 * Byte → text decoding for SSH streams (terminal PTY, command stdout/stderr).
 *
 * What this module fixes, and what it deliberately does NOT guess:
 *
 * 1. **A multi-byte character split across two chunks.** `chunk.toString("utf8")`
 *    decodes each chunk on its own, so the first half of a character becomes
 *    U+FFFD and the second half becomes another one — one Chinese character
 *    turns into two replacement characters. The decoder below keeps the tail
 *    of a chunk until the rest of the character arrives.
 *
 * 2. **A cut that lands inside a character.** Every cap (output limits,
 *    journal windows, log pages) now stops on a character boundary.
 *
 * The encoding itself is NOT guessed. Guessing is unsafe: a GBK byte pair
 * such as `c2 a1` happens to be a valid UTF-8 sequence (about a sixth of the
 * common Chinese characters are), so an automatic fallback would lock the
 * whole stream onto the wrong decoding at the first non-ASCII byte and leave
 * the rest of the page unreadable. A stream whose encoding is not UTF-8 is
 * therefore read as UTF-8 with U+FFFD for the bytes that do not fit, unless
 * the operator explicitly asks for another encoding (see `terminalEncoding`).
 * An explicit GB18030/GBK stream is decoded by the platform decoder, which
 * covers the two-byte area and the four-byte area (U+10000..U+10FFFF).
 */

/** Replacement character for bytes that no encoding can explain. */
const REPLACEMENT = "\ufffd";

/** The encoding used when nothing else is configured. */
export const DEFAULT_TERMINAL_ENCODING = "utf-8";

/** Encodings an operator may pick explicitly. */
export const SUPPORTED_TERMINAL_ENCODINGS = Object.freeze(["utf-8", "gb18030", "gbk"]);

/**
 * Normalize a configured encoding name. "gbk" is an alias of GB18030 (a
 * superset), anything unknown falls back to UTF-8 — an unknown name must
 * never change how a stream is read.
 */
export function normalizeTerminalEncoding(value) {
  const name = String(value ?? "").trim().toLowerCase().replace(/[_\s]/g, "-");
  if (name === "utf8" || name === "utf-8") return "utf-8";
  if (name === "gbk" || name === "gb18030" || name === "gb-18030") return "gb18030";
  return DEFAULT_TERMINAL_ENCODING;
}

/**
 * Length of the UTF-8 sequence introduced by `byte`, or 0 when the byte
 * cannot start one (a continuation byte or an invalid lead byte).
 */
function utf8SequenceLength(byte) {
  if (byte < 0x80) return 1;
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 0;
}

/** Coerce any chunk shape into a Buffer without copying when possible. */
function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.alloc(0);
}

/**
 * A streaming byte → text decoder for one SSH stream.
 *
 * `write()` returns the text that is complete; a character split across calls
 * stays pending until the rest arrives. `end()` flushes the tail (an
 * incomplete character becomes U+FFFD) and is idempotent: calling it twice
 * returns the tail only once.
 *
 * @param {{ encoding?: string }} [options] explicit encoding; "utf-8" (default) or "gb18030"/"gbk".
 * @returns {{
 *   write: (chunk: Buffer | Uint8Array | string) => string,
 *   end: () => string,
 *   encoding: () => string
 * }}
 */
export function createByteDecoder({ encoding = DEFAULT_TERMINAL_ENCODING } = {}) {
  const label = normalizeTerminalEncoding(encoding);
  const decoder = new TextDecoder(label);
  let ended = false;

  return {
    write(chunk) {
      if (ended) return "";
      const bytes = toBuffer(chunk);
      if (bytes.length === 0) return "";
      // `stream: true` keeps an incomplete character in the decoder until the
      // rest of it arrives with the next chunk.
      return decoder.decode(bytes, { stream: true });
    },
    end() {
      if (ended) return "";
      ended = true;
      return decoder.decode();
    },
    /** The encoding in use: "utf-8" or "gb18030". */
    encoding() {
      return label;
    }
  };
}

/**
 * Decode a complete byte buffer in one go. Same rules as the streaming
 * decoder, without a pending tail.
 */
export function decodeBytes(bytes, { encoding = DEFAULT_TERMINAL_ENCODING } = {}) {
  const decoder = createByteDecoder({ encoding });
  return decoder.write(bytes) + decoder.end();
}

/**
 * End of the longest prefix of `bytes[0..limit)` that ends on a character
 * boundary. A character cut in half would decode to U+FFFD, so every cut
 * goes through here.
 */
function completePrefixEnd(bytes, limit) {
  const end = Math.min(limit, bytes.length);
  let start = end - 1;
  while (start >= 0 && (bytes[start] & 0xc0) === 0x80) start -= 1;
  if (start < 0) return end; // only continuation bytes: invalid, keep them
  const length = utf8SequenceLength(bytes[start]);
  if (length > 1 && start + length > end) return start; // the last character is incomplete
  return end;
}

/**
 * Cut a byte buffer to `maxBytes` without splitting a UTF-8 character.
 * The result always ends on a code-point boundary.
 */
export function sliceUtf8(bytes, maxBytes) {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : bytes.length;
  if (limit >= bytes.length) return bytes;
  return bytes.subarray(0, completePrefixEnd(bytes, limit));
}

/**
 * Length of the longest prefix of `bytes` that ends on a character
 * boundary. The bytes after it are an incomplete character.
 */
export function completeUtf8Prefix(bytes) {
  return completePrefixEnd(bytes, bytes.length);
}

/**
 * Cut a string to at most `maxBytes` UTF-8 bytes without splitting a
 * character. Returns the head of the string.
 */
export function truncateUtf8Head(text, maxBytes) {
  const source = String(text ?? "");
  const bytes = Buffer.from(source, "utf8");
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : bytes.length;
  if (bytes.length <= limit) return source;
  return sliceUtf8(bytes, limit).toString("utf8");
}

/**
 * Keep the tail of a string within `maxBytes` UTF-8 bytes without splitting
 * a character. Returns the tail of the string.
 */
export function truncateUtf8Tail(text, maxBytes) {
  const source = String(text ?? "");
  const bytes = Buffer.from(source, "utf8");
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : bytes.length;
  if (bytes.length <= limit) return source;
  let start = bytes.length - limit;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  // The first character of the tail may not fit into the budget: dropping it
  // keeps the cap honest instead of returning more bytes than allowed.
  if (bytes.length - start > limit) return "";
  return bytes.subarray(start).toString("utf8");
}

/** Does the text contain the replacement character? */
export function hasReplacement(text) {
  return String(text ?? "").includes(REPLACEMENT);
}
