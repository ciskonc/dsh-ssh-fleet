/**
 * Local, bounded, redacted log for exec runs whose outcome is UNKNOWN.
 *
 * W3 (断线保留已收到的部分输出): when the transport drops before the command
 * finished, the agent gets the bytes that did arrive — but the operator also
 * needs a copy on disk that outlives the conversation. This module writes
 * exactly one file per unknown run, into
 * `~/.dsh/ssh-fleet-exec-partial/`, and keeps that directory bounded.
 *
 * Rules that make this file safe to write without asking:
 *  - the file name comes from a self-produced command id ONLY, checked
 *    against a strict UUID pattern — a command, a host name or a path never
 *    reaches the file system;
 *  - the payload is the ALREADY REDACTED text plus a few metadata fields;
 *  - every write is best effort: a failed write never changes the tool
 *    result, it only means no path is reported;
 *  - the directory is pruned after each write (retention days, file count,
 *    total bytes), oldest first, newest always kept.
 *
 * No new dependency: node builtins only.
 */
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Directory name under ~/.dsh. */
export const PARTIAL_LOG_DIR_NAME = "ssh-fleet-exec-partial";

/** At most this many files survive a prune. */
export const PARTIAL_LOG_MAX_FILES = 200;

/** At most this many bytes survive a prune across the directory. */
export const PARTIAL_LOG_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** Files older than this are removed. */
export const PARTIAL_LOG_RETENTION_DAYS = 7;

/**
 * The only file name this module ever produces. A command id is a UUID the
 * plugin generates itself; anything else (a host name, a command, a path)
 * is refused instead of being sanitized into something ambiguous.
 */
const COMMAND_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LOG_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/i;

/** The default directory: ~/.dsh/ssh-fleet-exec-partial. */
export function defaultPartialLogDir() {
  return join(homedir(), ".dsh", PARTIAL_LOG_DIR_NAME);
}

/**
 * Where the partial-output logs go, in one place so the rule is testable
 * without a service instance:
 *  1. the explicit config value: `false` turns the write off, a non-empty
 *     string is that directory;
 *  2. the environment: DSH_SSH_FLEET_EXEC_PARTIAL_LOG=off|0|false|no turns it
 *     off, any other non-empty value is that directory, and
 *     DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR names a directory;
 *  3. otherwise the default directory.
 * Returns null when the write is off.
 */
export function resolvePartialLogDir({ config, env = {} } = {}) {
  if (config === false) return null;
  if (typeof config === "string" && config !== "") return config;
  const flag = String(env.DSH_SSH_FLEET_EXEC_PARTIAL_LOG ?? "").trim();
  if (/^(off|0|false|no|none|disabled)$/i.test(flag)) return null;
  const named = String(env.DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR ?? "").trim();
  if (named !== "") return named;
  if (flag !== "" && !/^(on|1|true|yes|enabled|default)$/i.test(flag)) return flag;
  return defaultPartialLogDir();
}

/** Whether a command id may be used as a file name. */
export function isSafeCommandId(value) {
  return typeof value === "string" && COMMAND_ID_PATTERN.test(value);
}

/** The file name for one command id, or null when the id is not safe. */
export function partialLogFileName(commandId) {
  return isSafeCommandId(commandId) ? `${commandId}.log` : null;
}

/** Cut a string to a byte budget without splitting a character. */
function capText(text, maxBytes) {
  const value = String(text ?? "");
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  // Walk back to a character boundary: a half character would become U+FFFD.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * Build the log payload. The text is already redacted by the caller; this
 * function only caps it and adds metadata. The result is JSON so a human can
 * read it and a script can parse it without guessing a layout.
 */
export function buildPartialLogPayload(entry, { maxBytes = 64 * 1024 } = {}) {
  const payload = {
    commandId: entry.commandId,
    host: entry.host ?? null,
    outcome: entry.outcome ?? "unknown",
    // Why the run ended the way it did — already redacted by the caller.
    reason: entry.reason ?? null,
    // Whether that reason itself carried a masked credential pattern.
    reasonRedacted: entry.reasonRedacted === true,
    startedAt: entry.startedAt ?? null,
    finishedAt: entry.finishedAt ?? null,
    durationMs: entry.durationMs ?? null,
    exitCode: null,
    truncated: entry.truncated === true,
    stdout: capText(entry.stdout ?? "", maxBytes),
    stderr: capText(entry.stderr ?? "", maxBytes)
  };
  let text = JSON.stringify(payload, null, 2);
  // The file must stay inside the budget: the metadata is fixed-size, so
  // shaving the two text fields is enough.
  while (Buffer.byteLength(text, "utf8") > maxBytes) {
    const over = Buffer.byteLength(text, "utf8") - maxBytes;
    const shave = Math.ceil(over / 2) + 64;
    payload.stdout = capText(payload.stdout, Math.max(0, Buffer.byteLength(payload.stdout, "utf8") - shave));
    payload.stderr = capText(payload.stderr, Math.max(0, Buffer.byteLength(payload.stderr, "utf8") - shave));
    if (payload.stdout === "" && payload.stderr === "") break;
    text = JSON.stringify(payload, null, 2);
  }
  payload.truncated = payload.truncated || payload.stdout !== String(entry.stdout ?? "") || payload.stderr !== String(entry.stderr ?? "");
  return text;
}

/**
 * Remove old files from the partial-log directory: everything past the
 * retention window first, then the oldest files until the count and the total
 * size are back inside the budget. The newest file is always kept.
 */
export async function prunePartialLogDir(dir, {
  maxFiles = PARTIAL_LOG_MAX_FILES,
  maxTotalBytes = PARTIAL_LOG_MAX_TOTAL_BYTES,
  retentionDays = PARTIAL_LOG_RETENTION_DAYS,
  now = Date.now()
} = {}) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return { removed: 0, kept: 0 };
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!LOG_FILE_PATTERN.test(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      const info = await stat(path);
      files.push({ path, name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // A file that vanished under us is already gone.
    }
  }
  files.sort((left, right) => left.mtimeMs - right.mtimeMs);
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  let total = files.reduce((sum, file) => sum + file.size, 0);
  let removed = 0;
  const survivors = [];
  for (const file of files) {
    const tooOld = file.mtimeMs < cutoff;
    const overCount = survivors.length + 1 > maxFiles;
    const overBytes = total > maxTotalBytes;
    if (tooOld || overCount || overBytes) {
      try {
        await rm(file.path, { force: true });
        removed += 1;
        total -= file.size;
      } catch {
        survivors.push(file);
      }
      continue;
    }
    survivors.push(file);
  }
  return { removed, kept: survivors.length };
}

/**
 * Write one partial-output log file. Returns
 * `{ ok: true, path, bytes }` or `{ ok: false, reason }` — the caller treats a
 * failure as "no path to report", never as a failed command.
 */
export async function writePartialExecLog(entry, {
  dir = defaultPartialLogDir(),
  maxBytes = 64 * 1024,
  now = Date.now()
} = {}) {
  const fileName = partialLogFileName(entry.commandId);
  if (fileName === null) return { ok: false, reason: "unsafe-command-id" };
  try {
    await mkdir(dir, { recursive: true });
    const text = buildPartialLogPayload(entry, { maxBytes });
    const path = join(dir, fileName);
    await writeFile(path, text, { encoding: "utf8" });
    await prunePartialLogDir(dir, { now });
    return { ok: true, path, bytes: Buffer.byteLength(text, "utf8") };
  } catch (error) {
    return { ok: false, reason: error?.message ?? "write-failed" };
  }
}
