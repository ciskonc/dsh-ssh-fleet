/**
 * Per-agent connection ownership (multi-agent scoping, step one).
 *
 * Every Agent (the root agent of a conversation and each delegated sub-agent)
 * gets its own default SSH connection. Tools that omit `connection_id` resolve
 * through the CALLER's default connection, never through a global pointer that
 * another agent may have moved in the meantime. `null` as an agent key means
 * the panel or a system context: it owns nothing and takes no part in
 * ownership checks.
 *
 * Pure state, no host framework: the service creates one lazily through
 * `agentScope()` (not as a class field — the upstream tests build services
 * from the prototype alone and never run field initializers).
 */

/** The caller's agent key: its session id, or null for the panel/system. */
export function agentKeyOf(exec) {
  const id = exec?.agent?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** A key that takes part in ownership. null (panel/system) never does. */
export function isAgentKey(agentKey) {
  return typeof agentKey === "string" && agentKey !== "";
}

export function createAgentScope() {
  /** connectionId -> { owner: string|null, lastUsedAt: number|null } */
  const connections = new Map();
  /** agentKey -> connectionId */
  const defaults = new Map();
  /** `${agentKey}\u0000${sessionId}` -> redacted text already read */
  const readCursors = new Map();
  /** `${agentKey}\u0000${connectionId}` -> directory */
  const directories = new Map();

  const readKey = (agentKey, sessionId) => `${String(agentKey)}\u0000${String(sessionId)}`;
  const directoryKey = (agentKey, connectionId) => `${String(agentKey)}\u0000${String(connectionId)}`;

  const scope = {
    /** Every live entry, for tests and diagnostics. */
    entries() {
      return {
        connections: new Map(connections),
        defaults: new Map(defaults),
        readCursors: readCursors.size,
        directories: new Map(directories)
      };
    },

    // ── default connection ───────────────────────────────────────────────────

    defaultConnectionOf(agentKey) {
      if (!isAgentKey(agentKey)) return undefined;
      return defaults.get(agentKey);
    },

    /**
     * Make `connectionId` the agent's default; the agent becomes its owner.
     * Opening (or adopting) a connection counts as using it, so "last used"
     * is never unknown for a default.
     */
    setDefaultConnection(agentKey, connectionId, at = Date.now()) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return false;
      defaults.set(agentKey, connectionId);
      scope.setOwner(connectionId, agentKey);
      scope.touch(connectionId, at);
      return true;
    },

    /** With an id: clear only when it still is the default. Without: clear all. */
    clearDefaultConnection(agentKey, connectionId) {
      if (!isAgentKey(agentKey)) return false;
      if (connectionId === undefined) return defaults.delete(agentKey);
      if (defaults.get(agentKey) !== connectionId) return false;
      return defaults.delete(agentKey);
    },

    // ── ownership ────────────────────────────────────────────────────────────

    ownerOf(connectionId) {
      return connections.get(connectionId)?.owner ?? null;
    },

    setOwner(connectionId, agentKey) {
      if (connectionId === undefined || connectionId === null) return false;
      const entry = connections.get(connectionId) ?? { owner: null, lastUsedAt: null };
      entry.owner = isAgentKey(agentKey) ? agentKey : null;
      connections.set(connectionId, entry);
      return true;
    },

    /**
     * Hand a connection over to another agent. Its previous owner loses the
     * default if it pointed here; the new owner keeps whatever default it had.
     */
    transferOwner(connectionId, agentKey) {
      if (!isAgentKey(agentKey)) return false;
      const previous = scope.ownerOf(connectionId);
      if (previous !== null && previous !== agentKey) scope.clearDefaultConnection(previous, connectionId);
      return scope.setOwner(connectionId, agentKey);
    },

    /**
     * Whether `agentKey` may use `connectionId` without borrowing. The panel
     * context (null) always may; an unowned connection is free for anyone.
     */
    isOwn(connectionId, agentKey) {
      if (!isAgentKey(agentKey)) return true;
      const owner = scope.ownerOf(connectionId);
      return owner === null || owner === agentKey;
    },

    // ── last use ─────────────────────────────────────────────────────────────

    lastUsedAt(connectionId) {
      return connections.get(connectionId)?.lastUsedAt ?? null;
    },

    touch(connectionId, at = Date.now()) {
      if (connectionId === undefined || connectionId === null) return false;
      const entry = connections.get(connectionId) ?? { owner: null, lastUsedAt: null };
      entry.lastUsedAt = at;
      connections.set(connectionId, entry);
      return true;
    },

    // ── read cursor (per agent × terminal session) ───────────────────────────

    readCursorOf(agentKey, sessionId) {
      return readCursors.get(readKey(agentKey, sessionId));
    },

    setReadCursor(agentKey, sessionId, cursor) {
      if (!isAgentKey(agentKey) || sessionId === undefined || sessionId === null) return false;
      if (cursor === undefined) readCursors.delete(readKey(agentKey, sessionId));
      else readCursors.set(readKey(agentKey, sessionId), cursor);
      return true;
    },

    // ── directory bookkeeping (enabled in step two; interface reserved) ─────

    directoryOf(agentKey, connectionId) {
      if (!isAgentKey(agentKey)) return undefined;
      return directories.get(directoryKey(agentKey, connectionId));
    },

    setDirectory(agentKey, connectionId, dir) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return false;
      if (dir === undefined || dir === null) directories.delete(directoryKey(agentKey, connectionId));
      else directories.set(directoryKey(agentKey, connectionId), dir);
      return true;
    },

    // ── cleanup ──────────────────────────────────────────────────────────────

    /** A connection went away: drop its record and every default pointing at it. */
    forgetConnection(connectionId) {
      const removed = connections.delete(connectionId);
      let clearedDefaults = 0;
      for (const [agentKey, defaultId] of defaults) {
        if (defaultId === connectionId) {
          defaults.delete(agentKey);
          clearedDefaults += 1;
        }
      }
      let clearedDirectories = 0;
      for (const key of directories.keys()) {
        if (key.endsWith(`\u0000${connectionId}`)) {
          directories.delete(key);
          clearedDirectories += 1;
        }
      }
      return { removed, clearedDefaults, clearedDirectories };
    },

    /** An agent ended: drop its default, cursors and directories. Connections stay. */
    forgetAgent(agentKey) {
      if (!isAgentKey(agentKey)) return false;
      defaults.delete(agentKey);
      for (const key of [...readCursors.keys()]) {
        if (key.startsWith(`${agentKey}\u0000`)) readCursors.delete(key);
      }
      for (const key of [...directories.keys()]) {
        if (key.startsWith(`${agentKey}\u0000`)) directories.delete(key);
      }
      return true;
    },

    /** Everything is in-memory only: a plugin restart starts from scratch. */
    clear() {
      connections.clear();
      defaults.clear();
      readCursors.clear();
      directories.clear();
    }
  };
  return scope;
}
