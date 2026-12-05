/**
 * Minimal SCP legacy-protocol helpers. The panel channel buffers one regular
 * file in memory; the agent-tool channel (scpUploadFromFile / scpDownloadToFile)
 * streams straight to disk so large files never sit in the heap. Directory
 * traversal and metadata preservation remain SFTP jobs.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { shellQuote } from "./safety.js";

const CONTROL_CHAR_RE = /[\0\r\n]/;
const DEFAULT_SCP_TIMEOUT_MS = 120000;
// Windows-shaped remote paths: drive letter (`C:\x`, `C:/x`) or UNC (`\\srv\share`).
const WINDOWS_REMOTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/;

/**
 * Quote a remote path for the scp server-side command line. POSIX remotes get
 * the usual single quotes. Windows OpenSSH hands the command to cmd.exe (its
 * default DefaultShell), which does not strip single quotes — scp.exe would
 * receive a quoted literal and report "No such file or directory" for files
 * that exist. Windows-shaped paths (drive letter / UNC, a shape POSIX paths
 * cannot have) switch to double quotes, honored by both cmd.exe and the MSVC
 * CRT that tokenizes scp.exe's argv. `%VAR%` still expands under cmd even
 * inside quotes; that is a documented limitation, not a quoting bug.
 */
export function scpShellQuote(remotePath) {
  if (WINDOWS_REMOTE_PATH_RE.test(remotePath)) {
    // Windows filenames cannot contain '"', and a trailing separator would
    // collide with the closing quote under CRT rules — reject both shapes.
    if (remotePath.endsWith("\\") || remotePath.endsWith("/")) {
      throw new Error("SCP remote path must not end with a path separator");
    }
    return `"${remotePath.replace(/"/g, '\\"')}"`;
  }
  return shellQuote(remotePath);
}

export function scpCommand(direction, remotePath) {
  if (typeof remotePath !== "string" || remotePath.length === 0 || CONTROL_CHAR_RE.test(remotePath)) {
    throw new Error("SCP remote path must be non-empty and contain no NUL or line breaks");
  }
  if (direction !== "f" && direction !== "t") throw new Error(`unsupported SCP direction: ${direction}`);
  return `scp -${direction} -- ${scpShellQuote(remotePath)}`;
}

export function scpFileName(remotePath) {
  const name = remotePath.replace(/\/+$/, "").split("/").at(-1);
  if (!name || name === "." || name === ".." || CONTROL_CHAR_RE.test(name)) {
    throw new Error("SCP upload requires a complete remote file path");
  }
  return name;
}

class ScpReader {
  constructor(stream, timeoutMs = 30000) {
    this.chunks = [];
    this.waiters = [];
    this.failure = null;
    this.closed = false;
    this.timeoutMs = timeoutMs;
    // Idle-based watchdog: a transfer may legitimately run for minutes as long
    // as data keeps arriving, so the timer re-arms on every chunk instead of
    // one absolute deadline. unref keeps a hung timer from holding the loop.
    this.arm();
    stream.on("data", (chunk) => this.push(Buffer.from(chunk)));
    stream.on("error", (error) => this.finish(error));
    stream.on("close", () => this.finish());
  }

  arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish(new Error("SCP transfer timed out")), this.timeoutMs);
    this.timer.unref?.();
  }

  push(chunk) {
    if (this.closed || chunk.length === 0) return;
    this.arm();
    this.chunks.push(chunk);
    this.flush();
  }

  finish(error = null) {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    clearTimeout(this.timer);
    this.flush();
  }

  available() {
    return this.chunks.reduce((total, chunk) => total + chunk.length, 0);
  }

  take(count) {
    if (this.available() < count) return null;
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const chunk = this.chunks[0];
      const use = Math.min(chunk.length, count - offset);
      chunk.copy(out, offset, 0, use);
      offset += use;
      if (use === chunk.length) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(use);
    }
    return out;
  }

  read(count) {
    return new Promise((resolve, reject) => {
      const waiter = { count, resolve, reject };
      this.waiters.push(waiter);
      this.flush();
    });
  }

  async line() {
    const bytes = [];
    while (true) {
      const byte = await this.read(1);
      if (byte[0] === 10) return Buffer.concat(bytes).toString("utf8");
      bytes.push(byte);
      if (bytes.length > 8192) throw new Error("SCP protocol line is too long");
    }
  }

  flush() {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0];
      const data = this.take(waiter.count);
      if (data) {
        this.waiters.shift();
        waiter.resolve(data);
        continue;
      }
      if (this.closed) {
        this.waiters.shift();
        waiter.reject(this.failure ?? new Error("SCP channel closed unexpectedly"));
        continue;
      }
      break;
    }
  }
}

async function expectAck(reader) {
  const code = (await reader.read(1))[0];
  if (code === 0) return;
  if (code === 1 || code === 2) throw new Error((await reader.line()).trim() || "remote SCP rejected the transfer");
  throw new Error(`invalid SCP acknowledgement byte: ${code}`);
}

async function readFileHeader(reader, stream) {
  while (true) {
    const line = await reader.line();
    if (line.startsWith("T")) {
      // Preserve neither timestamps nor modes, but acknowledge optional SCP
      // timestamp records so a normal OpenSSH sender can continue.
      stream.write(Buffer.from([0]));
      continue;
    }
    const match = /^C([0-7]{4}) ([0-9]+) ([^\r\n]+)$/.exec(line);
    if (!match) throw new Error(`unsupported SCP file header: ${line}`);
    return { size: Number(match[2]), name: match[3] };
  }
}

export async function scpUpload(stream, remotePath, data) {
  const reader = new ScpReader(stream);
  try {
    await expectAck(reader);
    const name = scpFileName(remotePath);
    stream.write(Buffer.from(`C0644 ${data.length} ${name}\n`, "utf8"));
    await expectAck(reader);
    stream.write(data);
    stream.write(Buffer.from([0]));
    await expectAck(reader);
    return { bytes: data.length };
  } finally {
    reader.finish();
  }
}

export async function scpDownload(stream, maxBytes) {
  const reader = new ScpReader(stream);
  try {
    // scp -f waits for the client to request the first entry.
    stream.write(Buffer.from([0]));
    const header = await readFileHeader(reader, stream);
    if (!Number.isSafeInteger(header.size)) throw new Error("SCP file size is invalid");
    if (header.size > maxBytes) {
      stream.write(Buffer.from("\x01file exceeds configured download limit\n", "utf8"));
      try { stream.close(); } catch {}
      return { bytes: header.size, data: Buffer.alloc(0), truncated: true };
    }
    stream.write(Buffer.from([0]));
    const data = await reader.read(header.size);
    await expectAck(reader);
    stream.write(Buffer.from([0]));
    return { bytes: header.size, data, truncated: false };
  } finally {
    reader.finish();
  }
}

/** Backpressure-aware pump of one local file into the SSH channel. */
async function pumpFile(stream, filePath) {
  const rs = createReadStream(filePath, { highWaterMark: 256 * 1024 });
  for await (const chunk of rs) {
    if (!stream.write(chunk)) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          stream.off("drain", onDrain);
          stream.off("close", onClose);
          stream.off("error", onError);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); reject(new Error("SSH channel closed during SCP transfer")); };
        const onError = (error) => { cleanup(); reject(error); };
        stream.once("drain", onDrain);
        stream.once("close", onClose);
        stream.once("error", onError);
      });
    }
  }
}

/**
 * Upload one local regular file to a fresh `scp -t` channel. Single file by
 * design: recursive trees stay an SFTP job (see the module header).
 */
export async function scpUploadFromFile(stream, localPath, remotePath, { timeoutMs = DEFAULT_SCP_TIMEOUT_MS } = {}) {
  const stat = await fsp.stat(localPath).catch((error) => {
    throw new Error(`local_path "${localPath}" is not accessible: ${error.message}`);
  });
  if (!stat.isFile()) throw new Error(`local_path "${localPath}" is not a regular file; SCP transfers cover one file`);
  const reader = new ScpReader(stream, timeoutMs);
  try {
    await expectAck(reader);
    const name = scpFileName(remotePath);
    stream.write(Buffer.from(`C0644 ${stat.size} ${name}\n`, "utf8"));
    await expectAck(reader);
    await pumpFile(stream, localPath);
    stream.write(Buffer.from([0]));
    await expectAck(reader);
    return { bytes: stat.size, name };
  } finally {
    reader.finish();
  }
}

/**
 * Download one remote regular file from a fresh `scp -f` channel straight to
 * disk. A directory source or an over-limit size is a hard failure (the agent
 * cannot use a truncated binary), unlike the in-memory panel channel which
 * reports truncation.
 */
export async function scpDownloadToFile(stream, remotePath, localPath, { maxBytes = 2147483648, timeoutMs = DEFAULT_SCP_TIMEOUT_MS } = {}) {
  const reader = new ScpReader(stream, timeoutMs);
  try {
    // scp -f waits for the client to request the first entry.
    stream.write(Buffer.from([0]));
    let header = null;
    while (header === null) {
      const line = await reader.line();
      if (line.startsWith("T")) {
        // Acknowledge optional timestamp records so a normal OpenSSH sender continues.
        stream.write(Buffer.from([0]));
        continue;
      }
      if (line.startsWith("D")) {
        throw new Error(`"${remotePath}" is a remote directory; SCP transfers cover one regular file`);
      }
      const match = /^C([0-7]{4}) ([0-9]+) ([^\r\n]+)$/.exec(line);
      if (!match) throw new Error(`unsupported SCP file header: ${line}`);
      header = { mode: match[1], size: Number(match[2]), name: match[3] };
    }
    if (!Number.isSafeInteger(header.size)) throw new Error("SCP file size is invalid");
    if (header.size > maxBytes) {
      throw new Error(`"${remotePath}" declares ${header.size} bytes — over the ${maxBytes}-byte SCP download limit`);
    }
    stream.write(Buffer.from([0])); // ack the entry line
    const target = path.resolve(localPath);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const ws = fs.createWriteStream(target);
    try {
      let received = 0;
      while (received < header.size) {
        const chunk = await reader.read(Math.min(header.size - received, 256 * 1024));
        if (!ws.write(chunk)) await once(ws, "drain");
        received += chunk.length;
      }
      await new Promise((resolve, reject) => ws.end((error) => (error ? reject(error) : resolve())));
    } catch (error) {
      try { ws.destroy(); } catch { /* already gone */ }
      throw error;
    }
    const status = (await reader.read(1))[0];
    if (status !== 0) throw new Error((await reader.line()).trim() || `remote SCP failed with status ${status}`);
    stream.write(Buffer.from([0]));
    try {
      const mode = parseInt(header.mode, 8);
      if (Number.isFinite(mode) && mode > 0) await fsp.chmod(target, mode & 0o777);
    } catch { /* mode is cosmetic on most local filesystems */ }
    return { bytes: header.size, name: header.name };
  } finally {
    reader.finish();
  }
}
