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

/**
 * The live parentSession chain, nearest first, read off session headers. The
 * registry (the host's agent registry, when reachable) continues the chain
 * through offline parents; anything it cannot answer simply ends the walk.
 * Used for the same-conversation auto-grant branch of the borrow rules —
 * the caller is a descendant of the owner when the owner appears in this
 * chain. Cycles are cut by id.
 */
export function ancestorsFromHeader(header, registry) {
  const ancestors = [];
  const visited = new Set();
  let parent = header?.parentSession;
  while (typeof parent === "string" && parent !== "" && !visited.has(parent)) {
    visited.add(parent);
    ancestors.push(parent);
    const next = registry?.get?.(parent)?.session?.header;
    parent = next?.parentSession;
  }
  return ancestors;
}

/**
 * The caller's conversation shape, read from the host session headers:
 * `isSubagent` (header.origin === "subagent") drives the danger-command
 * matrix for borrowers (裁决 2). Every host access is optional-chained: any
 * shape the host does not expose degrades to "not the same conversation",
 * never to a wider grant.
 */
export function agentMetaOf(exec) {
  const agent = exec?.agent;
  const key = agentKeyOf(exec);
  if (key === null) return { key: null, isSubagent: false, ancestors: [] };
  const header = agent?.session?.header;
  return { key, isSubagent: header?.origin === "subagent", ancestors: ancestorsFromHeader(header, agent?.ctx?.agents) };
}

/** A key that takes part in ownership. null (panel/system) never does. */
export function isAgentKey(agentKey) {
  return typeof agentKey === "string" && agentKey !== "";
}

/**
 * A borrowed call's registry entry older than this is treated as leaked and
 * dropped when counted (0.6.4). The service widens it to its queue and lease
 * clocks; this is the floor for a bare scope.
 */
export const BORROWED_CALL_MAX_AGE_MS = 10 * 60_000;

export function createAgentScope() {
  /** connectionId -> { owner: string|null, lastUsedAt: number|null, keep: boolean } */
  const connections = new Map();
  /** agentKey -> connectionId */
  const defaults = new Map();
  /** `${agentKey}\u0000${sessionId}` -> redacted text already read */
  const readCursors = new Map();
  /** `${agentKey}\u0000${connectionId}` -> directory */
  const directories = new Map();
  /** `${agentKey}\u0000${connectionId}` -> permission record (step two) */
  const permissions = new Map();
  /** connectionId -> lease record (step two); one live lease per connection */
  const leases = new Map();
  /** connectionId -> [queued entry, …] FIFO (step two; sync-wait metadata only) */
  const queues = new Map();
  let queueSeqCounter = 0;
  /** connectionId -> parked write-lease waiters (step two D; owner priority) */
  const leaseWaiters = new Map();
  /** connectionId -> { runs, guardUntil } — minimum-guarantee bookkeeping
   * that survives lease handovers (step two D) */
  const preemptions = new Map();
  /** agentKey -> { working: boolean, at: number } (step two) */
  const workingStates = new Map();
  /** `${agentKey}\u0000${connectionId}` -> Map<callId, startedAt> (0.6.4: borrowed calls in flight) */
  const borrowedCalls = new Map();
  let borrowedCallSeq = 0;

  const readKey = (agentKey, sessionId) => `${String(agentKey)}\u0000${String(sessionId)}`;
  const directoryKey = (agentKey, connectionId) => `${String(agentKey)}\u0000${String(connectionId)}`;
  const permissionKey = (agentKey, connectionId) => `${String(agentKey)}\u0000${String(connectionId)}`;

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
     *
     * Ownership is only claimed when the connection has NO owner (step two H):
     * re-pointing a default at a connection another agent opened must not
     * steal it — the borrow flow stays the only way to USE someone else's
     * connection. Unowned adoption (own new connection) keeps the old
     * behavior of recording ownership.
     */
    setDefaultConnection(agentKey, connectionId, at = Date.now()) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return false;
      defaults.set(agentKey, connectionId);
      if (scope.ownerOf(connectionId) === null) scope.setOwner(connectionId, agentKey);
      scope.touch(connectionId, at);
      return true;
    },

    /**
     * Panel action "设为我的默认连接" (design: 连接上的按钮): point the
     * agent's default at a connection WITHOUT ever touching ownership. When
     * the target belongs to someone else the agent's next call resolves
     * through the borrow flow — pointing is not using.
     */
    setDefaultConnectionUnowned(agentKey, connectionId, at = Date.now()) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return false;
      defaults.set(agentKey, connectionId);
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
      const entry = connections.get(connectionId) ?? { owner: null, lastUsedAt: null, keep: false };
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

    /** Every [connectionId, ownerKey] pair that has a live owner — the
     * restart semantics (step two F) persist exactly these across reloads. */
    ownedConnections() {
      const pairs = [];
      for (const [connectionId, entry] of connections) {
        if (isAgentKey(entry.owner)) pairs.push([connectionId, entry.owner]);
      }
      return pairs;
    },

    /** The connection's transport came back after a loss: keep every
     * permission (design: 许可保留标注) but stamp when it was re-anchored, so
     * the panel can show "reconnected" instead of pretending nothing happened. */
    markPermissionsReconnected(connectionId, at = Date.now()) {
      if (connectionId === undefined || connectionId === null) return 0;
      let marked = 0;
      for (const record of permissions.values()) {
        if (record.connectionId !== connectionId) continue;
        if (record.status !== "active" && record.status !== "revoking") continue;
        record.reconnectedAt = at;
        marked += 1;
      }
      return marked;
    },

    // ── last use ─────────────────────────────────────────────────────────────

    lastUsedAt(connectionId) {
      return connections.get(connectionId)?.lastUsedAt ?? null;
    },

    touch(connectionId, at = Date.now()) {
      if (connectionId === undefined || connectionId === null) return false;
      const entry = connections.get(connectionId) ?? { owner: null, lastUsedAt: null, keep: false };
      entry.lastUsedAt = at;
      connections.set(connectionId, entry);
      return true;
    },

    // ── keep flag (v0.8.0 step 3a: 保留) ─────────────────────────────────────
    //
    // An operator-per-connection mark kept ONLY in this in-memory map: it is
    // cleared on every plugin restart (decision D11 — same lifetime as the
    // ownership table), rides along with the connection through an ownership
    // transfer (same entry object), and makes every automatic reclaim/transfer
    // rule skip this connection (decision D3 — highest priority). The ownership
    // STORAGE domain is deliberately not extended: it is keyed per profile and
    // cleared at boot, the wrong granularity for a per-connection mark.

    /** Whether the operator marked this connection as keep. */
    keepOf(connectionId) {
      return connections.get(connectionId)?.keep === true;
    },

    /** Set/clear the keep flag. Survives transfers and ownership changes;
     * gone when the connection record itself goes away (disconnect). */
    setKeep(connectionId, keep) {
      if (connectionId === undefined || connectionId === null) return false;
      const entry = connections.get(connectionId) ?? { owner: null, lastUsedAt: null, keep: false };
      entry.keep = keep === true;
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

    // ── permissions (step two: borrow approvals) ─────────────────────────────
    //
    // One permission per (agent, connection): `pending` waits for the panel,
    // `active` allows tool calls, `revoking` means a revocation was requested
    // while work may still be in flight (gentle revocation: in-flight work
    // finishes, queued work is cancelled, no NEW borrows), and `revoked` is
    // final. `source` records how it was granted: `operator` (panel consent,
    // requires a non-empty authorization fingerprint) or `auto` (borrowing
    // switch on / same-conversation direct grant, no fingerprint).

    /** The stored record without expiry resolution; callers needing the lazy
     * expiry go through `permissionOf`. */
    rawPermissionOf(agentKey, connectionId) {
      return permissions.get(permissionKey(agentKey, connectionId));
    },

    /** The record as of `now`: an active permission past `expiresAt` has
     * lapsed into `revoked` (lazy expiry; the module keeps no timers). */
    permissionOf(agentKey, connectionId, now = Date.now()) {
      const record = permissions.get(permissionKey(agentKey, connectionId));
      if (record === undefined) return undefined;
      if (record.status === "active" && record.expiresAt !== null && record.expiresAt <= now) {
        // An expired grant ends the borrow just as a revocation does: the
        // borrower's default pointer must not stay on a connection it may no
        // longer use (every later default call would bounce off the gate).
        // Done BEFORE the status flip: the cleanup checks that the record
        // still holds a grant.
        scope.clearDefaultAfterBorrowEnd(agentKey, connectionId);
        record.status = "revoked";
        record.revokedAt = now;
        record.expired = true;
      }
      return record;
    },

    /** Whether the permission currently lets tool calls through. */
    usablePermissionOf(agentKey, connectionId, now = Date.now()) {
      return scope.permissionOf(agentKey, connectionId, now)?.status === "active";
    },

    /** File a borrow request. Rate limits: one pending per agent, three per
     * connection. Returns the created record or null when a limit applies. */
    requestPermission(agentKey, connectionId, { at = Date.now(), commandDigest = null, sharedTerminal = false, reuseRequest = false } = {}) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return null;
      let pendingForAgent = 0;
      for (const record of permissions.values()) {
        if (record.agentKey === agentKey && record.status === "pending") pendingForAgent += 1;
      }
      if (pendingForAgent >= 1) return null;
      let pendingForConnection = 0;
      for (const record of permissions.values()) {
        if (record.connectionId === connectionId && record.status === "pending") pendingForConnection += 1;
      }
      if (pendingForConnection >= 3) return null;
      const record = {
        agentKey, connectionId,
        status: "pending",
        source: null,
        fingerprint: null,
        commandDigest,
        // W4: this borrow adopts an existing physical connection (the reuse
        // choice), so the terminal history of that connection is shared with
        // the borrower. The panel's card says so.
        sharedTerminal: sharedTerminal === true,
        // W4: the request is "adopt this existing connection as my default",
        // not "run this command" — so the card must not show an empty
        // command digest where the operator expects to read what is being
        // approved.
        reuseRequest: reuseRequest === true,
        requestedAt: at,
        grantedAt: null,
        revokingAt: null,
        revokedAt: null,
        expiresAt: null,
        expired: false,
        // Set when the connection came back after a transport loss (step two
        // F): the permission survives, but the panel shows it was re-anchored.
        reconnectedAt: null
      };
      permissions.set(permissionKey(agentKey, connectionId), record);
      return record;
    },

    /**
     * W4: an agent that already has a PENDING request for this connection
     * (the self-pending case) now asks to REUSE it — the same physical
     * connection, so the same card must also disclose the shared-terminal
     * risk. Upgrades the existing pending record; it never creates a second
     * one and never changes the authorization semantics.
     */
    markPendingSharedTerminal(agentKey, connectionId) {
      const record = permissions.get(permissionKey(agentKey, connectionId));
      if (record === undefined || record.status !== "pending") return false;
      record.sharedTerminal = true;
      record.reuseRequest = true;
      return true;
    },

    /**
     * Why a fresh borrow request would be refused right now: `null` when one
     * would go through, `self-pending` when this agent already has a request
     * on THIS connection (reuse it), `agent-cap` when the agent's one-pending
     * slot is taken elsewhere, `connection-cap` when the connection's three
     * slots are full. Extracted so the flow can phrase each refusal honestly.
     */
    pendingReasonOf(agentKey, connectionId) {
      if (!isAgentKey(agentKey)) return null;
      const own = permissions.get(permissionKey(agentKey, connectionId));
      if (own?.status === "pending") return "self-pending";
      let pendingForAgent = 0;
      let pendingForConnection = 0;
      for (const record of permissions.values()) {
        if (record.status !== "pending") continue;
        if (record.agentKey === agentKey) pendingForAgent += 1;
        if (record.connectionId === connectionId) pendingForConnection += 1;
      }
      if (pendingForAgent >= 1) return "agent-cap";
      if (pendingForConnection >= 3) return "connection-cap";
      return null;
    },

    /**
     * Activate a pending permission, or file-and-activate directly with
     * `direct: true` (unreviewed auto grants still leave a trace). `operator`
     * grants MUST carry a non-empty `fingerprint` — the panel consent and the
     * authorized scope stay bound together.
     */
    grantPermission(agentKey, connectionId, { source, fingerprint = null, at = Date.now(), expiresAt = null, direct = false, commandDigest = undefined } = {}) {
      if (!isAgentKey(agentKey) || connectionId === undefined || connectionId === null) return null;
      if (source !== "operator" && source !== "auto") return null;
      if (source === "operator" && (typeof fingerprint !== "string" || fingerprint === "")) return null;
      if (source === "auto" && fingerprint !== null) return null;
      const key = permissionKey(agentKey, connectionId);
      let record = permissions.get(key);
      if (record !== undefined && record.status === "revoked") {
        // A finished permission can start over only via a direct grant: the
        // new request replaces the record (its history fields reset with it).
        if (!direct) return null;
        record = undefined;
      }
      if (record === undefined && direct) {
        record = scope.requestPermission(agentKey, connectionId, { at, commandDigest });
        if (record === null) return null;
      }
      if (record === undefined || record.status !== "pending") return null;
      if (commandDigest !== undefined && commandDigest !== null) record.commandDigest = commandDigest;
      record.status = "active";
      record.source = source;
      record.fingerprint = fingerprint;
      record.grantedAt = at;
      record.expiresAt = expiresAt;
      return record;
    },

    /** Gentle revocation starts: no new borrows, queued work cancels, the
     * lease is collected at its normal return point. */
    beginPermissionRevocation(agentKey, connectionId, at = Date.now()) {
      const record = scope.permissionOf(agentKey, connectionId, at);
      if (record === undefined || record.status !== "active") return false;
      record.status = "revoking";
      record.revokingAt = at;
      return true;
    },

    /** The gentle revocation completed (in-flight work has finished and the
     * lease came back). */
    completePermissionRevocation(agentKey, connectionId, at = Date.now()) {
      const record = permissions.get(permissionKey(agentKey, connectionId));
      if (record === undefined || record.status !== "revoking") return false;
      // The borrow is over: the borrower's default pointer must not stay on
      // this connection (it would hit the borrow gate on every call).
      // Done BEFORE the status flip: the cleanup checks that the record
      // still holds a grant.
      scope.clearDefaultAfterBorrowEnd(agentKey, connectionId);
      record.status = "revoked";
      record.revokedAt = at;
      return true;
    },

    /**
     * A borrow ENDED for this agent: drop its default pointer when it still
     * points at the borrowed connection.
     *
     * Only the BORROWER's own pointer is touched, and only when the agent
     * really held a GRANT on that connection (an active or revoking record —
     * a request that was merely pending never justified the pointer), the
     * pointer still points there, and the agent does not own the connection.
     * An owner's own connection stays their default, and a default that
     * merely points at an unowned connection the agent never borrowed is
     * untouched.
     */
    clearDefaultAfterBorrowEnd(agentKey, connectionId) {
      if (!isAgentKey(agentKey)) return false;
      if (defaults.get(agentKey) !== connectionId) return false;
      if (scope.ownerOf(connectionId) === agentKey) return false;
      const record = permissions.get(permissionKey(agentKey, connectionId));
      if (record === undefined) return false;
      if (record.status !== "active" && record.status !== "revoking") return false;
      defaults.delete(agentKey);
      return true;
    },

    /** Reject a pending request or hard-revoke: only `pending` goes straight
     * to `revoked`; anything else must pass through `revoking`. */
    revokePermission(agentKey, connectionId, at = Date.now()) {
      const record = permissions.get(permissionKey(agentKey, connectionId));
      if (record === undefined) return false;
      if (record.status !== "pending") return false;
      record.status = "revoked";
      record.revokedAt = at;
      return true;
    },

    /**
     * Drop one permission record entirely (v0.8.0 step 3a, D14): an ownership
     * transfer promotes the target borrower to owner, and an owner never needs
     * a self-borrow — keeping the grant would let the new owner "revoke" a
     * permission it no longer needs and confuse the ledger. Returns whether a
     * record was removed.
     */
    deletePermission(agentKey, connectionId) {
      return permissions.delete(permissionKey(agentKey, connectionId));
    },

    permissionsOfAgent(agentKey) {
      const found = [];
      for (const record of permissions.values()) {
        if (record.agentKey === agentKey) found.push(record);
      }
      return found;
    },

    permissionsOfConnection(connectionId) {
      const found = [];
      for (const record of permissions.values()) {
        if (record.connectionId === connectionId) found.push(record);
      }
      return found;
    },

    /**
     * Every agent holding a LIVE borrow permission on `connectionId` right
     * now — a non-empty result means the connection is SHARED (v0.7.2: an
     * approved borrower uses it alongside its owner). Each record is settled
     * through `permissionOf` first, so an active grant past `expiresAt` is
     * folded to revoked here and never counts: reading the raw status would
     * keep calling a connection shared forever after a time-limited grant
     * lapsed. `pending` is not shared yet and `revoking` is no longer shared
     * (the operator is ending it).
     */
    activeBorrowerKeysOf(connectionId, now = Date.now()) {
      const keys = [];
      for (const record of scope.permissionsOfConnection(connectionId)) {
        if (scope.permissionOf(record.agentKey, record.connectionId, now)?.status === "active") keys.push(record.agentKey);
      }
      return keys;
    },

    /** Every permission record, for service-level ledgers and revocation
     * sweeps. Read-only copies of the live records. */
    allPermissions() {
      return [...permissions.values()];
    },

    // ── write lease (step two) ───────────────────────────────────────────────

    /** Exclusive metadata only: the sync-wait queue blocks callers elsewhere;
     * this record just says who holds the connection's write lease. */
    acquireLease(connectionId, agentKey, { at = Date.now(), maxHoldMs = null } = {}) {
      if (connectionId === undefined || connectionId === null || !isAgentKey(agentKey)) return null;
      const current = leases.get(connectionId);
      if (current !== undefined && current.holder !== null) return null;
      const lease = {
        connectionId,
        holder: agentKey,
        acquiredAt: at,
        maxHoldUntil: maxHoldMs === null ? null : at + maxHoldMs,
        revoking: false,
        preemptedRuns: 0
      };
      leases.set(connectionId, lease);
      return lease;
    },

    /** Only the holder (or an explicit takeover with `agentKey === null`
     * after ownership surgery) may let go. */
    releaseLease(connectionId, agentKey) {
      const lease = leases.get(connectionId);
      if (lease === undefined || lease.holder === null) return false;
      if (agentKey !== null && lease.holder !== agentKey) return false;
      leases.delete(connectionId);
      return true;
    },

    leaseHolder(connectionId) {
      return leases.get(connectionId)?.holder ?? null;
    },

    leaseOf(connectionId) {
      const lease = leases.get(connectionId);
      return lease === undefined ? undefined : { ...lease };
    },

    /** Every live lease as read copies — the idle-recovery sweep and any
     * future panel ledger iterate this. */
    allLeases() {
      return [...leases.entries()].map(([connectionId, lease]) => ({ connectionId, ...lease }));
    },

    /** Gentle revocation: collect the lease at the next natural return point. */
    markLeaseRevoking(connectionId) {
      const lease = leases.get(connectionId);
      if (lease === undefined || lease.holder === null) return false;
      lease.revoking = true;
      return true;
    },

    isLeaseRevoking(connectionId) {
      return leases.get(connectionId)?.revoking === true;
    },

    /** Whether the holder has held past the configured maximum. */
    leaseExceeded(connectionId, now = Date.now()) {
      const lease = leases.get(connectionId);
      return lease !== undefined && lease.maxHoldUntil !== null && lease.maxHoldUntil <= now;
    },

    /** Minimum-guarantee bookkeeping: count full runs the holder lost to the
     * owner's preemption. Kept PER CONNECTION (not per lease object): the
     * count must survive handovers — "three consecutive lost RUNS" spans
     * several lease generations (设计: 连抢 3 次后给不被抢占时段). The third
     * loss starts a protected window during which the owner's next
     * preemption requests are declined — the holder finishes in peace. */
    recordHolderPreempted(connectionId, { at = Date.now(), guardMs = 60_000 } = {}) {
      const entry = preemptions.get(connectionId) ?? { runs: 0, guardUntil: null };
      entry.runs += 1;
      if (entry.runs >= 3) entry.guardUntil = at + guardMs;
      preemptions.set(connectionId, entry);
      return true;
    },

    holderPreemptedRuns(connectionId) {
      return preemptions.get(connectionId)?.runs ?? 0;
    },

    /** True inside the protected window after the third lost run. */
    preemptionBlocked(connectionId, now = Date.now()) {
      const guardUntil = preemptions.get(connectionId)?.guardUntil;
      return guardUntil !== undefined && guardUntil !== null && guardUntil > now;
    },

    /** Owner-priority waiting: how many writers are parked on this lease. */
    leaseWaiterEntered(connectionId) {
      leaseWaiters.set(connectionId, (leaseWaiters.get(connectionId) ?? 0) + 1);
    },

    leaseWaiterLeft(connectionId) {
      const next = (leaseWaiters.get(connectionId) ?? 1) - 1;
      if (next <= 0) leaseWaiters.delete(connectionId);
      else leaseWaiters.set(connectionId, next);
    },

    leaseWaitingCount(connectionId) {
      return leaseWaiters.get(connectionId) ?? 0;
    },

    /** Lazy GC at handover points: an EXPIRED window is dropped here; a live
     * one survives — clearing it at handover would also clear the protection
     * the third lost run just earned (the handover IS that lost run). */
    clearLeaseGuard(connectionId, now = Date.now()) {
      const entry = preemptions.get(connectionId);
      if (entry !== undefined && entry.guardUntil !== null && entry.guardUntil <= now) {
        preemptions.delete(connectionId);
      }
    },

    // ── wait queue (step two: sync-wait metadata, never holds a call) ────────

    /** FIFO append. `deadline` is the queue-wait timeout (separate from any
     * command timeout); `commandDigest` is the redacted first-80-chars digest
     * the panel shows. Entries are seq-keyed: one agent may have several
     * calls waiting on the same connection, so the agent key alone cannot
     * address an entry. */
    enqueueQueue(connectionId, agentKey, { at = Date.now(), deadline = null, commandDigest = null } = {}) {
      if (connectionId === undefined || connectionId === null || !isAgentKey(agentKey)) return null;
      const queue = queues.get(connectionId) ?? [];
      const entry = { seq: ++queueSeqCounter, agentKey, enqueuedAt: at, deadline, commandDigest };
      queue.push(entry);
      queues.set(connectionId, queue);
      return { position: queue.length, entry };
    },

    /** Take the head (the call it described proceeds elsewhere). */
    dequeueQueue(connectionId) {
      const queue = queues.get(connectionId);
      if (queue === undefined || queue.length === 0) return undefined;
      const [head] = queue.splice(0, 1);
      if (queue.length === 0) queues.delete(connectionId);
      return head;
    },

    queueOf(connectionId) {
      return (queues.get(connectionId) ?? []).map((entry) => ({ ...entry }));
    },

    /** 1-based position by seq; null once the entry is gone. */
    queuePosition(connectionId, seq) {
      const queue = queues.get(connectionId) ?? [];
      const index = queue.findIndex((entry) => entry.seq === seq);
      return index === -1 ? null : index + 1;
    },

    /** Cancel one queued entry by seq (S9: the stop button or a caller
     * abort). Returns the removed entry or null. */
    cancelQueued(connectionId, seq) {
      const queue = queues.get(connectionId);
      if (queue === undefined) return null;
      const index = queue.findIndex((entry) => entry.seq === seq);
      if (index === -1) return null;
      const [removed] = queue.splice(index, 1);
      if (queue.length === 0) queues.delete(connectionId);
      return removed;
    },

    /** Drop the whole queue (connection closed): entries learn "connection
     * lost" from their callers, this only clears metadata. */
    clearQueue(connectionId) {
      const queue = queues.get(connectionId);
      if (queue === undefined) return 0;
      queues.delete(connectionId);
      return queue.length;
    },

    // ── working state (step two: status tracking) ────────────────────────────

    setWorking(agentKey, working, at = Date.now()) {
      if (!isAgentKey(agentKey)) return false;
      workingStates.set(agentKey, { working: working === true, at });
      return true;
    },

    isWorking(agentKey) {
      return workingStates.get(agentKey)?.working === true;
    },

    workingAgents() {
      const found = [];
      for (const [agentKey, state] of workingStates) {
        if (state.working) found.push(agentKey);
      }
      return found;
    },

    // ── borrowed calls in flight (0.6.4: gentle revocation drains on these) ──
    //
    // One entry per tool call that is acting on a connection the caller does
    // not own. `workingStates` cannot serve here: it is one boolean per agent
    // and only counts exec slots, while a borrow may be riding an SFTP upload,
    // a tunnel or a terminal write. A call that is refused before its body
    // starts never reaches the hook that would end its entry, so entries older
    // than `maxAgeMs` are dropped when counted — a leaked entry must not keep
    // a revocation pending forever, and no legitimate call outlives the
    // queue/lease clocks plus a generous margin.

    /** Register one borrowed tool call. Returns the entry key, or null. */
    beginBorrowedCall(connectionId, agentKey, callId, at = Date.now()) {
      if (connectionId === undefined || connectionId === null || !isAgentKey(agentKey)) return null;
      if (typeof callId !== "string" || callId === "") callId = `anon-${++borrowedCallSeq}`;
      const mapKey = `${agentKey}\u0000${connectionId}`;
      const calls = borrowedCalls.get(mapKey) ?? new Map();
      calls.set(callId, at);
      borrowedCalls.set(mapKey, calls);
      return callId;
    },

    /** End one borrowed tool call. Idempotent. */
    endBorrowedCall(connectionId, agentKey, callId) {
      const calls = borrowedCalls.get(`${agentKey}\u0000${connectionId}`);
      if (calls === undefined) return false;
      const removed = calls.delete(callId);
      if (calls.size === 0) borrowedCalls.delete(`${agentKey}\u0000${connectionId}`);
      return removed;
    },

    /** How many of this agent's borrowed calls on this connection are still
     * alive. Drops entries older than `maxAgeMs` first. */
    borrowedCallCount(connectionId, agentKey, { now = Date.now(), maxAgeMs = BORROWED_CALL_MAX_AGE_MS } = {}) {
      const mapKey = `${agentKey}\u0000${connectionId}`;
      const calls = borrowedCalls.get(mapKey);
      if (calls === undefined) return 0;
      for (const [callId, at] of calls) {
        if (now - at > maxAgeMs) calls.delete(callId);
      }
      if (calls.size === 0) borrowedCalls.delete(mapKey);
      return calls.size;
    },

    // ── cleanup ──────────────────────────────────────────────────────────────

    /** A connection went away: drop its record and every default pointing at
     * it, plus every permission, the lease, and the wait queue tied to it. */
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
      let clearedPermissions = 0;
      for (const [key, record] of [...permissions]) {
        if (record.connectionId === connectionId) {
          permissions.delete(key);
          clearedPermissions += 1;
        }
      }
      const droppedLease = leases.delete(connectionId);
      leaseWaiters.delete(connectionId);
      preemptions.delete(connectionId);
      const clearedQueue = scope.clearQueue(connectionId);
      return { removed, clearedDefaults, clearedDirectories, clearedPermissions, droppedLease, clearedQueue };
    },

    /**
     * An agent ended: drop its default, cursors, directories, permissions and
     * working state; its queued entries are cancelled; a held lease is
     * released (an ended agent cannot keep borrowing). Connections stay.
     */
    forgetAgent(agentKey) {
      if (!isAgentKey(agentKey)) return false;
      defaults.delete(agentKey);
      for (const key of [...readCursors.keys()]) {
        if (key.startsWith(`${agentKey}\u0000`)) readCursors.delete(key);
      }
      for (const key of [...directories.keys()]) {
        if (key.startsWith(`${agentKey}\u0000`)) directories.delete(key);
      }
      for (const [key, record] of [...permissions]) {
        if (record.agentKey === agentKey) permissions.delete(key);
      }
      for (const [connectionId, queue] of [...queues]) {
        const remaining = queue.filter((entry) => entry.agentKey !== agentKey);
        if (remaining.length === 0) queues.delete(connectionId);
        else queues.set(connectionId, remaining);
      }
      for (const [connectionId, lease] of [...leases]) {
        if (lease.holder === agentKey) leases.delete(connectionId);
      }
      workingStates.delete(agentKey);
      return true;
    },

    /** Everything is in-memory only: a plugin restart starts from scratch. */
    clear() {
      connections.clear();
      defaults.clear();
      readCursors.clear();
      directories.clear();
      permissions.clear();
      leases.clear();
      queues.clear();
      leaseWaiters.clear();
      preemptions.clear();
      workingStates.clear();
    }
  };
  return scope;
}
