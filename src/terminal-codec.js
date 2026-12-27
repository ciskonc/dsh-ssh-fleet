/**
 * Byte → text decoding for SSH streams (terminal PTY, command stdout/stderr).
 *
 * Chinese output breaks in two different ways, and both end up as U+FFFD:
 *
 * 1. **A multi-byte character split across two chunks.** `chunk.toString("utf8")`
 *    decodes each chunk on its own, so the first half of a character becomes
 *    U+FFFD and the second half becomes another one. One Chinese character
 *    turns into two replacement characters. This decoder keeps the tail of a
 *    chunk until the rest of the character arrives.
 *
 * 2. **A remote that does not speak UTF-8.** A Chinese Windows host (or a
 *    zh_CN.GBK Linux box) answers with CP936 bytes; decoded as UTF-8 they
 *    collapse into a row of U+FFFD — which a GBK console then prints back as
 *    the famous "锟斤拷". Evidence: this machine's own session logs
 *    (~/.dsh/ssh-fleet-logs) contain `Microsoft Windows [锟芥本 10.0...]`.
 *    When the first non-ASCII byte of a stream cannot start a valid UTF-8
 *    sequence, the stream is read as GB18030 (a superset of GBK/CP936)
 *    instead of being mangled.
 *
 * Bytes that are neither stay U+FFFD: a bad byte must never crash a session,
 * and the substitution keeps the rest of the stream readable.
 *
 * The wire format is unchanged: the browser and the agent always receive
 * UTF-8 text (base64 of UTF-8), so nothing downstream has to know which
 * encoding the remote used.
 */

/** Replacement character for bytes that no encoding can explain. */
const REPLACEMENT = "\ufffd";

/** Legacy encoding used when a stream is clearly not UTF-8. */
export const DEFAULT_FALLBACK_ENCODING = "gb18030";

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

/** Are the `length` bytes at `offset` one well-formed UTF-8 sequence? */
function isValidUtf8Sequence(bytes, offset, length) {
  if (offset + length > bytes.length) return false;
  const lead = bytes[offset];
  const first = bytes[offset + 1];
  if (first < 0x80 || first > 0xbf) return false;
  if (length === 2) return true;
  const second = bytes[offset + 2];
  if (second < 0x80 || second > 0xbf) return false;
  if (length === 3) {
    // Overlong forms and UTF-16 surrogates are not valid UTF-8.
    if (lead === 0xe0 && first < 0xa0) return false;
    if (lead === 0xed && first > 0x9f) return false;
    return true;
  }
  const third = bytes[offset + 3];
  if (third < 0x80 || third > 0xbf) return false;
  if (lead === 0xf0 && first < 0x90) return false;
  if (lead === 0xf4 && first > 0x8f) return false;
  return true;
}

/** Coerce any chunk shape into a Buffer without copying when possible. */
function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.alloc(0);
}

/** Can this byte start a two-byte GB18030 character? */
function isLegacyLead(byte) {
  return byte >= 0x81 && byte <= 0xfe;
}

/** Does the text contain a character a Chinese legacy encoding would use? */
const LEGACY_HINT = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * A streaming byte → text decoder for one SSH stream.
 *
 * `write()` returns the text that is complete; a character split across calls
 * stays pending until the rest arrives. `end()` flushes the tail (an
 * incomplete character becomes U+FFFD).
 *
 * The encoding is decided once per stream, at the first non-ASCII byte:
 * a valid UTF-8 sequence means UTF-8, anything else means the fallback
 * encoding. A pure ASCII stream is UTF-8 by definition and is unaffected.
 *
 * @param {{ fallbackEncoding?: string }} [options]
 * @returns {{
 *   write: (chunk: Buffer | Uint8Array | string) => string,
 *   end: () => string,
 *   encoding: () => string
 * }}
 */
export function createByteDecoder({ fallbackEncoding = DEFAULT_FALLBACK_ENCODING } = {}) {
  /** null = no non-ASCII byte seen yet, otherwise the chosen encoding. */
  let mode = null;
  /** Bytes seen before the encoding was decided (starts at a non-ASCII byte). */
  let pending = Buffer.alloc(0);
  const utf8 = new TextDecoder("utf-8");
  const fallback = new TextDecoder(fallbackEncoding);

  function decide() {
    const lead = pending[0];
    const length = utf8SequenceLength(lead);
    if (length >= 1 && pending.length >= length) {
      if (isValidUtf8Sequence(pending, 0, length)) return "utf-8";
    } else if (length >= 2) {
      return null; // the character may still complete with the next chunk
    }
    if (!isLegacyLead(lead)) {
      // Garbage in UTF-8 and in the legacy encoding too: keep UTF-8 and let
      // the byte become a replacement character.
      return "utf-8";
    }
    // The byte cannot start a UTF-8 character. Read it with the legacy
    // encoding — but only when that yields clean Chinese; a byte that no
    // encoding explains stays a replacement character.
    const probe = new TextDecoder(fallbackEncoding).decode(pending, { stream: true });
    if (probe === "" && pending.length < 4) return null; // wait for more bytes
    if (!probe.includes(REPLACEMENT) && LEGACY_HINT.test(probe)) return fallbackEncoding;
    return "utf-8";
  }

  return {
    write(chunk) {
      const bytes = toBuffer(chunk);
      if (bytes.length === 0) return "";
      if (mode === null) {
        pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
        // Everything before the first non-ASCII byte is plain ASCII.
        let index = 0;
        while (index < pending.length && pending[index] < 0x80) index += 1;
        const head = index > 0 ? pending.subarray(0, index).toString("latin1") : "";
        pending = pending.subarray(index);
        if (pending.length === 0) return head;
        const decision = decide();
        if (decision === null) return head; // wait for the rest of the character
        mode = decision;
        const decoder = mode === "utf-8" ? utf8 : fallback;
        const text = decoder.decode(pending, { stream: true });
        pending = Buffer.alloc(0);
        return head + text;
      }
      const decoder = mode === "utf-8" ? utf8 : fallback;
      return decoder.decode(bytes, { stream: true });
    },
    end() {
      if (mode === null) {
        // The encoding was never decided. Read the tail as UTF-8, so an
        // incomplete character becomes a replacement character instead of
        // latin1 debris.
        const tail = pending;
        pending = Buffer.alloc(0);
        return tail.length === 0 ? "" : utf8.decode(tail);
      }
      const decoder = mode === "utf-8" ? utf8 : fallback;
      return decoder.decode();
    },
    /** The encoding in use: "utf-8" (also for pure ASCII streams) or the fallback. */
    encoding() {
      return mode ?? "utf-8";
    }
  };
}

/**
 * Decode a complete byte buffer in one go. Same rules as the streaming
 * decoder, without a pending tail.
 */
export function decodeBytes(bytes, { fallbackEncoding = DEFAULT_FALLBACK_ENCODING } = {}) {
  const decoder = createByteDecoder({ fallbackEncoding });
  return decoder.write(bytes) + decoder.end();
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
