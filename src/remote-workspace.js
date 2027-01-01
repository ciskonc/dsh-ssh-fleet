/**
 * Remote workspaces: one DSH workspace directory bound to a saved SSH resource
 * and one absolute remote root (issue #38).
 *
 * The binding never rewrites DSH itself. A Workspace stays the host directory
 * DSH already canonicalized, so every core facility keeps working untouched:
 * `read`/`write`/`edit` keep addressing the local filesystem, `glob`/`grep`
 * keep spawning the packaged local ripgrep, and the native bash tool keeps
 * running on the operator's machine. (On DSH 0.4 a session that selected a
 * non-local execution host runs its file tools on THAT host instead — see
 * {@link remoteWorkspacePromptText}; the binding does not apply to it.) What
 * the binding buys is (a) a model-visible declaration that names the remote
 * root and the tools that actually reach it, and (b) workspace-relative path
 * resolution plus an implicit connection for this plugin's own SFTP tools —
 * "file work lands on the remote by default" without pretending the local
 * filesystem is the remote one.
 *
 * Remote paths are POSIX regardless of the host platform, so every remote path
 * helper here uses `node:path`'s posix API; only the local side uses the host
 * separator.
 */
import { isAbsolute, resolve as hostResolve, relative as hostRelative, sep } from "node:path";
import { posix } from "node:path";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";

/** Typed code for a path that resolves outside the bound remote root. */
export const REMOTE_WORKSPACE_OUTSIDE = "remote-workspace-outside";
/** Typed code for a workspace whose bound SSH resource is not connected. */
export const REMOTE_WORKSPACE_OFFLINE = "remote-workspace-offline";

/**
 * One persisted binding. The row key is the binding identity: the stable
 * DSH 0.4 workspace `id` when the host resolved one, otherwise the canonical
 * host directory (`workspacePath`). `workspacePath` is kept on every record
 * as the human-readable main directory at save time (and as the fallback for
 * legacy clients); id-keyed records refresh it from the registry on read.
 */
export const remoteWorkspaceRecordSchema = z.object({
  workspaceId: z.string().optional(),
  workspacePath: z.string(),
  profileId: z.string().uuid(),
  // Absolute POSIX root on the server, e.g. "/srv/app". Never host-ish.
  remotePath: z.string(),
  // Whether this workspace may bring its resource up by itself. Still gated by
  // the operator-wide agentAutoConnect switch in the service.
  autoConnect: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const remoteWorkspaceDomainSpec = defineDomain({
  name: "ssh_fleet_workspaces",
  version: 2,
  // Version 1 rows carry no `workspaceId`; the schema accepts them so a host
  // upgrade never rewrites data it did not have to.
  compatibleVersions: [1],
  tables: { workspaces: domainTable(remoteWorkspaceRecordSchema) }
});

/**
 * The row key of a binding: workspace id first, host directory second. The
 * two namespaces never collide (uuids vs absolute paths), so one key space
 * holds legacy and 0.4 bindings alike.
 * @param {object} record - persisted binding record.
 * @returns {string} row key.
 */
export function remoteWorkspaceBindingKey(record) {
  return typeof record?.workspaceId === "string" && record.workspaceId !== ""
    ? record.workspaceId
    : record?.workspacePath;
}

/** Bounded memo for `canonicalizeHostDirectory`; prompt assembly is hot. */
const hostDirectoryCache = new Map();
const HOST_DIRECTORY_CACHE_LIMIT = 512;

/**
 * Canonicalize one local host directory the way the host does: `fs.realpath`
 * resolves symlinks, `..` and trailing separators. A path that does not exist
 * (or cannot be read) falls back to lexical resolution, so a stale spelling
 * never throws. These are directories ON THIS MACHINE — never SFTP remote
 * paths, which live in POSIX space and stay untouched by this function.
 * The answer is memoized: a symbolic link retargeted at runtime keeps its
 * first answer until the memo is evicted, which is the same snapshot the
 * host itself keeps for a stored directory.
 * @param {string} input - host directory in any spelling.
 * @returns {string} canonical absolute host directory.
 */
export function canonicalizeHostDirectory(input) {
  if (typeof input !== "string" || input === "") return input;
  const cached = hostDirectoryCache.get(input);
  if (cached !== undefined) return cached;
  let canonical;
  try {
    canonical = realpathSync(input);
  } catch {
    canonical = hostResolve(input);
  }
  if (hostDirectoryCache.size >= HOST_DIRECTORY_CACHE_LIMIT) hostDirectoryCache.clear();
  hostDirectoryCache.set(input, canonical);
  return canonical;
}

/**
 * Split a canonical absolute path into segments for prefix comparison.
 * Drive roots and POSIX roots collapse to their segments; the empty and
 * `.` segments carry no meaning. The separator follows the platform: on
 * POSIX a backslash is an ordinary character in a directory name, so it
 * must not split the path there.
 * @param {string} canonical - canonical absolute path.
 * @returns {string[]} path segments.
 */
function pathSegments(canonical) {
  const separator = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  return String(canonical).split(separator).filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Whether `candidate` is `root` itself or lives below it, after canonicalizing
 * both sides. Windows comparison is case-insensitive; POSIX is case-sensitive.
 * A trailing separator, a `..` segment or a symlink spelling on either side
 * therefore matches, and a sibling that merely shares a prefix does not.
 * @param {string} root - host directory (workspace root or resource directory).
 * @param {string} candidate - host path to classify (e.g. a session cwd).
 * @returns {string|null} `""` for the root itself, a `/`-joined relative
 *   part for a descendant, or `null` when outside the root.
 */
export function hostDirectoryRelative(root, candidate) {
  if (typeof root !== "string" || typeof candidate !== "string" || root === "" || candidate === "") return null;
  const rootSegments = pathSegments(canonicalizeHostDirectory(root));
  const candidateSegments = pathSegments(canonicalizeHostDirectory(candidate));
  // The POSIX root ("/") has no segments of its own and holds every
  // directory; on Windows a root always carries at least its drive segment.
  if (rootSegments.length === 0) {
    return process.platform === "win32" ? null : candidateSegments.join("/");
  }
  if (candidateSegments.length < rootSegments.length) return null;
  const insensitive = process.platform === "win32";
  for (let index = 0; index < rootSegments.length; index += 1) {
    const rootPart = insensitive ? rootSegments[index].toLowerCase() : rootSegments[index];
    const candidatePart = insensitive ? candidateSegments[index].toLowerCase() : candidateSegments[index];
    if (rootPart !== candidatePart) return null;
  }
  return candidateSegments.slice(rootSegments.length).join("/");
}

/**
 * How deep a host directory sits, counted in path segments. Nested
 * workspaces are legal, so the DEEPEST root is the only binding that may
 * answer for a path — and depth is a segment count, never a string length:
 * "/work/longname" is longer than "/work/a/b" but not deeper.
 * @param {string} directory - host directory in any spelling.
 * @returns {number} segment count of the canonical directory.
 */
export function hostDirectoryDepth(directory) {
  return pathSegments(canonicalizeHostDirectory(directory)).length;
}

/** A refusal a caller turns into a tool error, carrying a machine-readable code. */
export class RemoteWorkspacePathError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RemoteWorkspacePathError";
    this.code = code;
  }
}

/** Reject every C0 control byte plus DEL, matching the operator documentation. */
function assertNoControlCharacters(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new RemoteWorkspacePathError("remote path must not contain control characters", REMOTE_WORKSPACE_OUTSIDE);
  }
}

/**
 * Canonicalize one absolute remote path: reject non-strings, empty values and
 * control characters, then collapse `.`/`..`/duplicate slashes. A relative value throws
 * because "relative to what" is exactly the ambiguity this module exists to
 * remove; callers resolve against the root with {@link resolveRemotePath}.
 * @param {unknown} input - candidate remote path.
 * @returns {string} the normalized absolute POSIX path.
 */
export function normalizeRemoteRoot(input) {
  if (typeof input !== "string") throw new RemoteWorkspacePathError("remote path must be a string", REMOTE_WORKSPACE_OUTSIDE);
  assertNoControlCharacters(input);
  const raw = input.trim();
  if (raw.length === 0) throw new RemoteWorkspacePathError("remote path must not be empty", REMOTE_WORKSPACE_OUTSIDE);
  if (!raw.startsWith("/")) throw new RemoteWorkspacePathError(`remote path must be absolute: ${JSON.stringify(raw)}`, REMOTE_WORKSPACE_OUTSIDE);
  const normalized = posix.normalize(raw);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * Whether `candidate` is the root itself or lives below it. `/` contains
 * everything, which is the one case where containment is trivially true.
 * @param {string} root - normalized absolute remote root.
 * @param {string} candidate - normalized absolute remote path.
 * @returns {boolean} containment verdict.
 */
export function isRemotePathInside(root, candidate) {
  const base = normalizeRemoteRoot(root);
  const target = normalizeRemoteRoot(candidate);
  if (base === "/") return true;
  return target === base || target.startsWith(`${base}/`);
}

/**
 * Resolve one model-supplied path against the current remote directory: a
 * relative value joins that directory, an absolute value is taken as-is, and
 * the result must stay inside the bound workspace root — the remote analogue of the local workspace-write
 * sandbox. Rejecting the escape here (rather than after the write) is what
 * keeps `sftp_write ../../etc/passwd` from being a policy bypass.
 * @param {string} base - normalized absolute directory for relative inputs.
 * @param {string} input - model-supplied path, absolute or root-relative.
 * @param {string} [workspaceRoot=base] - normalized absolute containment root.
 * @returns {string} the normalized absolute remote path inside the root.
 * @throws {RemoteWorkspacePathError} when the value escapes the root.
 */
export function resolveRemotePath(basePath, input, workspaceRoot = basePath) {
  const base = normalizeRemoteRoot(basePath);
  const boundary = normalizeRemoteRoot(workspaceRoot);
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new RemoteWorkspacePathError("path must not be empty", REMOTE_WORKSPACE_OUTSIDE);
  }
  assertNoControlCharacters(input);
  const raw = input.trim();
  const joined = raw.startsWith("/") ? raw : posix.join(base, raw);
  const normalized = posix.normalize(joined);
  if (!isRemotePathInside(boundary, normalized)) {
    throw new RemoteWorkspacePathError(`path escapes the remote workspace root ${JSON.stringify(boundary)}: ${JSON.stringify(raw)}`, REMOTE_WORKSPACE_OUTSIDE);
  }
  return normalized;
}

/**
 * The workspace-relative part of a local path, or `null` when the path is not
 * inside that workspace. Compared lexically: DSH stores both the workspace
 * path and a session's cwd after `realpath`, so string prefixes are the same
 * identity. `""` means the path IS the workspace root.
 * @param {string} workspacePath - canonical host workspace directory.
 * @param {string} candidatePath - canonical host path to classify.
 * @returns {string|null} "/"-joined relative part, `""` for the root itself.
 */
export function workspaceRelativePart(workspacePath, candidatePath) {
  if (typeof workspacePath !== "string" || typeof candidatePath !== "string") return null;
  const rel = hostRelative(workspacePath, candidatePath);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/**
 * The model-visible declaration of a bound workspace. Written as facts and
 * prohibitions rather than a tutorial: the native file tools and the native
 * bash tool are NOT remote, and a model that assumes otherwise silently edits
 * the operator's empty local mirror — the failure mode this paragraph exists
 * to prevent.
 * @param {object} fact - resolved binding facts.
 * @param {string} fact.workspacePath - canonical host workspace directory.
 * @param {string} fact.remotePath - absolute remote root.
 * @param {string} fact.resourceName - human name of the SSH resource.
 * @param {string} fact.username - SSH username.
 * @param {string} fact.host - SSH host.
 * @param {number} fact.port - SSH port.
 * @param {string} [fact.relative] - current cwd relative to the workspace root;
 *   `null` means the cwd lies outside every directory of the bound workspace,
 *   which still binds (the remote root is the fallback), so it is spelled
 *   like the undefined case rather than joined into a path.
 * @returns {string} one prompt-context paragraph, empty when nothing to say.
 */
export function remoteWorkspacePromptText(fact) {
  if (fact === undefined || fact === null) return "";
  const { workspacePath, remotePath, resourceName, username, host, port, relative } = fact;
  if (typeof workspacePath !== "string" || typeof remotePath !== "string") return "";
  const where = relative === undefined || relative === null || relative === "" ? remotePath : posix.join(remotePath, relative);
  if (typeof fact.execHostId === "string" && fact.execHostId !== "") {
    // The session's tool calls run on a non-local execution host: the fleet
    // binding must not mislead the model into thinking native tools are local
    // or that sftp_* would reach a different server than the exec host owns.
    // Under DSH 0.4 the file tools of such a call address the EXECUTION
    // HOST's filesystem, and the fleet's own tools stay unbound: their path
    // and connection pass through untouched, with no workspace root to
    // confine them to. Every line below states that fact.
    const lines = [
      `Remote workspace (dsh-ssh-fleet): the working directory ${JSON.stringify(workspacePath)} is a workspace identity only.`,
      `- This session's tool calls run on execution host ${JSON.stringify(fact.execHostId)}, a machine that is not the local one. The fleet binding under ${JSON.stringify(remotePath)} on ${resourceName} (${username}@${host}:${port}) does not apply here: this session stays unbound, and a binding that exists is left in place, not removed by it.`,
      `- The native read/write/edit/glob/grep tools address the files of the execution host ${JSON.stringify(fact.execHostId)} — not the local filesystem, and not ${JSON.stringify(remotePath)}. Do not report "file not found" from them as a missing file on ${host}.`,
      `- The fleet sftp_* tools are not bound here: they take the path and the connection as the caller gives them, without a workspace-root confinement under ${JSON.stringify(remotePath)}. Keep ssh_exec / sftp_* addressing the host the caller names.`
    ];
    return lines.join("\n");
  }
  const lines = [
    `Remote workspace (dsh-ssh-fleet): the working directory ${JSON.stringify(workspacePath)} is a workspace identity only.`,
    `- The project's files live on ${resourceName} (${username}@${host}:${port}) under ${JSON.stringify(remotePath)}; the current directory there is ${JSON.stringify(where)}.`,
    `- Read, write, list, create and rename files with the sftp_* tools. A relative path resolves under ${JSON.stringify(remotePath)}; an absolute path must also stay inside it, and the sftp_* tools default to this server when connection_id is omitted.`,
    `- Run commands with ssh_exec (or the SSH panel terminal). The native bash/terminal tools run on the operator's machine, not on ${host}.`,
    `- The native read/write/edit/glob/grep tools address the local filesystem (this workspace directory is essentially empty), so they do not see this project. Do not use them for it, and do not report "file not found" from them as a missing remote file.`,
    `- Writes outside ${JSON.stringify(remotePath)} are refused; sftp_delete moves files to ~/.dsh-trash on the server and stays recoverable.`
  ];
  return lines.join("\n");
}

/**
 * Table-backed bindings. Deliberately thin: the service owns profile lookups,
 * connection reuse and prompts; this class only maps host paths to records.
 */
export class RemoteWorkspaceStore {
  /** @param {{get:Function, put:Function, delete:Function, entries:Function}} table - storage table. */
  constructor(table) {
    this.table = table;
  }

  /**
   * Every binding, ordered by binding key. Read-only snapshots, never live rows.
   * @returns {object[]} stored records, as written.
   */
  list() {
    return this.listEntries()
      .map((row) => row.record)
      .sort((left, right) => String(remoteWorkspaceBindingKey(left) ?? "").localeCompare(String(remoteWorkspaceBindingKey(right) ?? "")));
  }

  /**
   * Every binding with the row key it is stored under. The key is the row's
   * identity: the stable workspace id, or the canonical host directory of a
   * legacy record. Read-only snapshot, never live rows.
   * @returns {{key: string, record: object}[]} rows, ordered by key.
   */
  listEntries() {
    return [...this.table.entries()]
      .map(([key, record]) => ({ key, record: { ...record } }))
      .sort((left, right) => String(left.key).localeCompare(String(right.key)));
  }

  /**
   * One binding by row key (workspace id or canonical host directory).
   * @param {string} key - binding row key.
   * @returns {object|undefined} the record, or undefined when unbound.
   */
  get(key) {
    const record = this.table.get(key);
    return record === undefined ? undefined : { ...record };
  }

  /**
   * One binding by stable workspace id.
   * @param {string} workspaceId - DSH 0.4 workspace identity.
   * @returns {object|undefined} the record, or undefined when unbound.
   */
  getById(workspaceId) {
    return this.get(workspaceId);
  }

  /**
   * The binding whose workspace contains `candidatePath`, deepest win. Nested
   * workspaces are legal in DSH, so the longest matching root is the only
   * answer that keeps a sub-workspace from inheriting its parent's server.
   * @param {string} candidatePath - canonical host path (a session cwd).
   * @returns {{record: object, relative: string}|undefined} binding and relative part.
   */
  findForPath(candidatePath) {
    let best;
    for (const record of this.list()) {
      if (typeof record.workspacePath !== "string" || record.workspacePath === "") continue;
      const relative = workspaceRelativePart(record.workspacePath, candidatePath);
      if (relative === null) continue;
      if (best === undefined || record.workspacePath.length > best.record.workspacePath.length) {
        best = { record, relative };
      }
    }
    return best;
  }

  /**
   * Insert or replace one binding.
   * @param {object} input - validated request fields.
   * @param {string} [input.workspaceId] - stable DSH 0.4 workspace id (row key).
   * @param {string} [input.workspacePath] - main host directory at save time.
   * @param {string} [input.replacesKey] - another row key this save retires:
   *   the legacy path-keyed row of the same workspace. Its creation time
   *   carries over when the row being written is new.
   * @returns {Promise<object>} the stored record.
   */
  async save(input) {
    const key = typeof input.workspaceId === "string" && input.workspaceId !== "" ? input.workspaceId : input.workspacePath;
    if (typeof key !== "string" || key === "") throw new Error("remote workspace binding needs a workspaceId or workspacePath");
    // Every record carries the directory it was saved for: the domain schema
    // requires it, so a row without one would abort the domain at boot
    // instead of failing this one save.
    if (typeof input.workspacePath !== "string" || input.workspacePath === "") {
      throw new Error("remote workspace binding needs a workspacePath");
    }
    const now = new Date().toISOString();
    // The row this save replaces: the same workspace under another key (the
    // legacy path-keyed row). Its creation time carries into the new row, so
    // re-keying a binding never restarts its age.
    const replaced = typeof input.replacesKey === "string" && input.replacesKey !== "" && input.replacesKey !== key
      ? this.table.get(input.replacesKey)
      : undefined;
    const previous = this.table.get(key)
      ?? replaced
      ?? (typeof input.workspacePath === "string" && input.workspacePath !== key ? this.table.get(input.workspacePath) : undefined);
    const record = {
      ...(typeof input.workspaceId === "string" && input.workspaceId !== "" ? { workspaceId: input.workspaceId } : {}),
      ...(typeof input.workspacePath === "string" && input.workspacePath !== "" ? { workspacePath: input.workspacePath } : {}),
      profileId: input.profileId,
      remotePath: normalizeRemoteRoot(input.remotePath),
      autoConnect: input.autoConnect === true,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now
    };
    await this.table.put(key, record);
    // Re-keying (path -> id) must not leave the old row behind.
    if (typeof input.workspacePath === "string" && input.workspacePath !== key && this.table.get(input.workspacePath) !== undefined) {
      await this.table.delete(input.workspacePath);
    }
    // The row this save explicitly replaces goes too, so one workspace never
    // holds two bindings.
    if (replaced !== undefined) await this.table.delete(input.replacesKey);
    return record;
  }

  /**
   * Move one workspace's legacy binding onto its stable workspace id.
   *
   * A move, never a write: when a row already exists under that id it WINS
   * — its data and its creation time stay untouched — and every legacy row
   * of that workspace is retired by its OWN key. When no id row exists yet,
   * the legacy data is carried over and keeps its original creation time.
   * Either way the workspace ends up with exactly one row: a re-bound
   * workspace is never silently reverted by a stale row, and an unbound one
   * never comes back from the dead.
   *
   * @param {string} workspaceId - the stable DSH 0.4 workspace id (the new row key).
   * @param {string} workspacePath - the workspace's main directory right now.
   * @param {{key: string, record: object}[]} legacyRows - the legacy rows that
   *   claim this workspace, as `{ key, record }` pairs.
   * @returns {Promise<object|undefined>} the id-keyed record after the move.
   */
  async migrateToWorkspaceId(workspaceId, workspacePath, legacyRows) {
    if (typeof workspaceId !== "string" || workspaceId === "") return undefined;
    const rows = (Array.isArray(legacyRows) ? legacyRows : [])
      .filter((row) => typeof row?.key === "string" && row.key !== "");
    if (rows.length === 0) return this.getById(workspaceId);
    let record = this.getById(workspaceId);
    if (record === undefined) {
      // The row keyed by the workspace's current main directory speaks for
      // the workspace today; any other spelling is a stale snapshot of it.
      const winner = rows.find((row) => row.key === workspacePath)
        ?? rows.find((row) => row.record?.workspacePath === workspacePath)
        ?? rows[0];
      const legacy = winner?.record ?? {};
      // A row the boot schema would reject stays where it is: the migration
      // must not abort the domain over one broken row.
      if (typeof legacy.profileId !== "string" || legacy.profileId === ""
        || typeof legacy.remotePath !== "string" || legacy.remotePath === "") return undefined;
      const now = new Date().toISOString();
      record = {
        workspaceId,
        workspacePath: typeof workspacePath === "string" && workspacePath !== "" ? workspacePath : legacy.workspacePath,
        profileId: legacy.profileId,
        remotePath: legacy.remotePath,
        autoConnect: legacy.autoConnect === true,
        // The move is not an edit: the binding keeps the time it was made at.
        createdAt: legacy.createdAt ?? now,
        updatedAt: legacy.updatedAt ?? now
      };
      await this.table.put(workspaceId, record);
    }
    for (const row of rows) {
      if (row.key === workspaceId) continue;
      if (this.table.get(row.key) !== undefined) await this.table.delete(row.key);
    }
    return { ...record };
  }

  /**
   * Drop one binding. Unknown keys are an idempotent no-op. Accepts a row
   * key, a bare `workspacePath`, or a binding-like object carrying either
   * `workspaceId` or `workspacePath` (id wins when both are present).
   *
   * A request that names the workspace by its DIRECTORY also reaches a row
   * the redesign re-keyed to the workspace id: the shape an old client
   * sends. Every row that stores that directory goes, so no leftover row can
   * bring the binding back.
   * @param {string|object} input - row key or binding identity fields.
   * @returns {Promise<boolean>} whether a row was removed.
   */
  async remove(input) {
    let key;
    if (typeof input === "string") {
      key = input;
    } else if (input !== null && typeof input === "object") {
      if (typeof input.workspaceId === "string" && this.table.get(input.workspaceId) !== undefined) key = input.workspaceId;
      else if (typeof input.workspacePath === "string" && this.table.get(input.workspacePath) !== undefined) key = input.workspacePath;
      else key = input.workspaceId ?? input.workspacePath;
    }
    if (typeof key !== "string" || this.table.get(key) === undefined) {
      const directory = typeof input === "string"
        ? input
        : (input !== null && typeof input === "object" && typeof input.workspacePath === "string" ? input.workspacePath : undefined);
      const keys = directory === undefined ? [] : this.keysForStoredPath(directory);
      if (keys.length === 0) return false;
      for (const stored of keys) await this.table.delete(stored);
      return true;
    }
    await this.table.delete(key);
    return true;
  }

  /**
   * The row keys of every binding that stores `directory` as its workspace
   * directory. The id row stores the main directory it was saved for, so a
   * request naming that directory reaches a row that is keyed by the
   * workspace id.
   * @param {string} directory - host directory.
   * @returns {string[]} row keys, in key order.
   */
  keysForStoredPath(directory) {
    if (typeof directory !== "string" || directory === "") return [];
    const exact = [];
    const loose = [];
    const canonical = canonicalizeHostDirectory(directory);
    for (const row of this.listEntries()) {
      const stored = row.record?.workspacePath;
      if (typeof stored !== "string" || stored === "") continue;
      if (stored === directory) {
        exact.push(row.key);
        continue;
      }
      if (canonicalizeHostDirectory(stored) === canonical) loose.push(row.key);
    }
    return exact.length > 0 ? exact : loose;
  }
}
