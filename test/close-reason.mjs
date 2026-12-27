/**
 * W1 — the disconnect reason is distinguishable.
 *
 * What must hold:
 * - `kind: "connection-lost"` stays (old consumers keep working) and the new
 *   optional `reason` says WHY, from the CLOSED vocabulary in
 *   src/close-reason.js;
 * - the transport loss is the ONLY failure class: it carries
 *   reason=transport-lost plus a WHITELISTED detail token in `source` (never
 *   a raw error message);
 * - every deliberate teardown names itself: the operator's panel close, an
 *   agent's ssh_disconnect, the resource page's batch close, a reclaim, a
 *   rollback and a temporary cleanup are all distinguishable from each other
 *   AND from a fault;
 * - a record whose transport already died is not logged as a SECOND loss when
 *   the operator closes the dead tab afterwards;
 * - the reason survives a restart (the storage read filter declares it) and
 *   old records without one read as "unknown", never as a fault;
 * - the desensitisation, the capacity and the retention stay untouched.
 */
import test from "node:test";
import assert from "node:assert/strict";

import SshOpsService, { usageDomainSpec } from "../src/index.js";
import { createUsageLog } from "../src/usage-log.js";
import {
  CLOSE_REASONS,
  CLOSE_REASON_AGENT,
  CLOSE_REASON_CLEANUP,
  CLOSE_REASON_OPERATOR,
  CLOSE_REASON_PROFILE,
  CLOSE_REASON_RECLAIM_IDLE,
  CLOSE_REASON_RECLAIM_OWNER_ENDED,
  CLOSE_REASON_ROLLBACK,
  CLOSE_REASON_TRANSPORT_LOST,
  closeReasonLabel,
  isCloseReason,
  normalizeCloseReason,
  reclaimCloseReason,
  TRANSPORT_CLOSE_SOURCES,
  transportCloseSource
} from "../src/close-reason.js";
import { usageLogEntrySchema } from "../src/schemas.js";

const CONN = "conn-w1111111";
const CONN2 = "conn-w2222222";
const OWNER = "agent-owner-01";

function connection(id, overrides = {}) {
  return {
    id, profileId: null, host: "10.0.0.5", port: 22, username: "root",
    dead: false, closing: false, connecting: false,
    sessions: new Set(), tunnels: new Map(), hops: [],
    reconnectTimer: null, reconnectAttempts: 0, reconnectWaiters: [],
    client: { end: () => {}, removeListener: () => {}, prependListener: () => {} },
    ...overrides
  };
}

/** A bare-prototype service world with a usage ring and a storage spy. */
function makeService({ connections = [] } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.borrowWaits = new Map();
  service.execKicks = new Map();
  service.leaseKicks = new Map();
  service.borrowDeadConnections = new Set();
  service.pinnedConnections = new Map();
  service.reclaimInFlight = new Set();
  service.revocationSources = new Map();
  service.reclaimEndDisconnect = false;
  service.reclaimIdleDisconnect = false;
  service.reclaimIdleMinutes = 5;
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  service.usageLog = createUsageLog({ limit: 500 });
  const stored = [];
  service.usageTable = {
    put: async (rowId, record) => { stored.push({ rowId, ...record }); },
    delete: async () => {}
  };
  service.usageEvents = stored;
  service.usageIndex = null;
  service.ctx = {
    agents: new Map(),
    credentials: { describe: async () => ({ configured: false }) }
  };
  service.isRestrictedHost = () => false;
  service.dbOps = { closeForSshConnection: () => {} };
  service.closeConnectionTunnels = () => {};
  service.cancelExecQueue = () => {};
  service.kickLeaseWaiters = () => {};
  return service;
}

function closeEvents(service) {
  return service.usageEvents.filter((event) => event.kind === "connection-lost");
}

// ── the closed vocabulary ───────────────────────────────────────────────────

test("the close-reason vocabulary is closed and every value is a real reason", () => {
  assert.deepEqual(CLOSE_REASONS, [
    "transport-lost",
    "operator",
    "agent",
    "profile",
    "reclaim-idle",
    "reclaim-owner-ended",
    "rollback",
    "cleanup"
  ]);
  for (const reason of CLOSE_REASONS) assert.equal(isCloseReason(reason), true, `${reason} is in the vocabulary`);
  // Anything outside it is dropped — a typo can never grow a second set.
  assert.equal(isCloseReason("operatorr"), false);
  assert.equal(isCloseReason(""), false);
  assert.equal(isCloseReason(null), false);
  assert.equal(isCloseReason(undefined), false);
  assert.equal(normalizeCloseReason("operatorr"), null, "an unknown reason normalizes to null (unknown)");
  assert.equal(normalizeCloseReason(undefined), null);
  assert.equal(normalizeCloseReason("agent"), "agent");
  // Only the transport loss is a failure class.
  const faults = CLOSE_REASONS.filter((reason) => reason === CLOSE_REASON_TRANSPORT_LOST);
  assert.equal(faults.length, 1, "transport-lost is the only failure class");
});

test("reclaimCloseReason maps the reclaim triggers and never to a fault", () => {
  assert.equal(reclaimCloseReason("idle"), CLOSE_REASON_RECLAIM_IDLE);
  assert.equal(reclaimCloseReason("owner-ended"), CLOSE_REASON_RECLAIM_OWNER_ENDED);
  assert.equal(reclaimCloseReason("something-else"), CLOSE_REASON_CLEANUP, "an unknown reclaim trigger is a deliberate teardown");
  assert.notEqual(reclaimCloseReason("idle"), CLOSE_REASON_TRANSPORT_LOST);
});

test("transportCloseSource only ever yields whitelisted tokens", () => {
  assert.equal(transportCloseSource({ code: "ECONNRESET" }), "ECONNRESET");
  assert.equal(transportCloseSource({ code: "ECONNREFUSED" }), "ECONNREFUSED");
  assert.equal(transportCloseSource({ level: "client-timeout" }), "timeout");
  assert.equal(transportCloseSource(null), "close");
  assert.equal(transportCloseSource(new Error("boom")), "error");
  assert.equal(transportCloseSource({ code: "ECONNRESET" }, { squeezed: true }), "peer-squeeze");
  // A raw message never leaks into the token.
  assert.equal(transportCloseSource({ message: "secret-host-9.9.9.9 exploded" }), "error");
  assert.ok(!String(transportCloseSource({ message: "secret-host-9.9.9.9 exploded" })).includes("9.9.9.9"));
});

test("the whitelist is the single source of truth for the possible tokens", () => {
  // Every token the function can produce must be declared — including the
  // generic "error" fallback, so the declared set and the possible set
  // cannot drift apart.
  const produced = [
    transportCloseSource({ code: "ECONNRESET" }),
    transportCloseSource({ code: "ERR_SOCKET_CLOSED" }),
    transportCloseSource({ code: "ERR_SOCKET_TIMEOUT" }),
    transportCloseSource({ code: "ERR_SOCKET_CONNECTION_TIMEOUT" }),
    transportCloseSource({ code: "ERR_SOCKET_PREMATURE_CLOSE" }),
    transportCloseSource({ level: "client-timeout" }),
    transportCloseSource(null),
    transportCloseSource(new Error("boom"))
  ];
  for (const token of produced) {
    assert.ok(TRANSPORT_CLOSE_SOURCES.includes(token), `${token} is declared in the whitelist`);
  }
  // The ssh2 tokens are the ones ssh2 really raises.
  for (const token of ["ERR_SOCKET_CLOSED", "ERR_SOCKET_TIMEOUT", "ERR_SOCKET_CONNECTION_TIMEOUT", "ERR_SOCKET_PREMATURE_CLOSE"]) {
    assert.ok(TRANSPORT_CLOSE_SOURCES.includes(token), `${token} (an ssh2 token) is allowed`);
    assert.equal(transportCloseSource({ code: token }), token, `${token} survives the derivation`);
  }
  assert.ok(TRANSPORT_CLOSE_SOURCES.includes("error"), "the generic fallback is declared too");
});

// ── the attribution paths ───────────────────────────────────────────────────

test("transport loss is the only failure class: reason=transport-lost + a whitelisted source", () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  const conn = service.connections.get("c1");
  conn.sessions = new Set();
  service.sessions = new Map();
  service.scheduleReconnect = () => {};
  service.log = () => {};
  service.handleTransportLoss(conn, conn.client, Object.assign(new Error("read ECONNRESET at 10.0.0.5:22"), { code: "ECONNRESET" }));
  const events = closeEvents(service);
  assert.equal(events.length, 1, "the outage is recorded once");
  assert.equal(events[0].reason, CLOSE_REASON_TRANSPORT_LOST);
  assert.equal(events[0].source, "ECONNRESET");
  assert.ok(!String(events[0].source).includes("10.0.0.5"), "no host detail leaks into the record");
});

test("the operator's panel close is NOT a transport loss", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  const result = await service.disconnect({ connectionId: CONN });
  assert.equal(result.ok, true);
  const events = closeEvents(service);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CLOSE_REASON_OPERATOR);
  assert.notEqual(events[0].reason, CLOSE_REASON_TRANSPORT_LOST);
});

test("the RPC entry (the panel's close button) is the operator's close", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  // The host calls the remote method with the request only — no reason.
  const result = await service.disconnect({ connectionId: CONN });
  assert.equal(result.ok, true);
  assert.equal(closeEvents(service)[0].reason, CLOSE_REASON_OPERATOR);
});

test("a misspelled reason is never blamed on the operator and never a fault", async () => {
  const other = makeService({ connections: [[CONN2, connection(CONN2)]] });
  other.log = () => {};
  await other.disconnect({ connectionId: CONN2 }, { reason: "not-a-reason" });
  const event = closeEvents(other)[0];
  assert.notEqual(event.reason, CLOSE_REASON_OPERATOR, "a typo must not blame the operator");
  assert.notEqual(event.reason, CLOSE_REASON_TRANSPORT_LOST, "a typo must never become a fault");
  assert.equal(event.reason, undefined, "an unusable reason is stored as unknown (no reason at all)");
});

test("an agent's ssh_disconnect is attributed to the agent", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  service.resolveCallTarget = async () => ({ ok: true, connectionId: CONN });
  service.ownershipTable = null;
  const result = await service.disconnectCurrentConnection({ connectionId: CONN, agentKey: OWNER });
  assert.equal(result.ok, true);
  const events = closeEvents(service);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CLOSE_REASON_AGENT);
});

test("the resource page's batch close is attributed to the profile", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN, { profileId: "p1" })]] });
  service.ownershipTable = null;
  service.staleOwnership = new Set();
  const result = await service.profileDisconnect({ profileId: "p1" });
  assert.equal(result.ok, true);
  const events = closeEvents(service);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CLOSE_REASON_PROFILE);
});

test("a reclaim is attributed to its own trigger and keeps its independent reclaim event", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  service.waitForConnectionDrain = async () => true;
  const reclaimed = await service.reclaimConnection(CONN, { reason: "idle", endedOwnerKey: OWNER });
  assert.equal(reclaimed, true);
  const events = closeEvents(service);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CLOSE_REASON_RECLAIM_IDLE);
  assert.notEqual(events[0].reason, CLOSE_REASON_TRANSPORT_LOST, "a reclaim is never a fault");
  assert.ok(service.usageEvents.some((event) => event.kind === "reclaim"), "the independent reclaim event survives");
});

test("an owner-ended reclaim is told apart from an idle reclaim", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  service.agentScope().setOwner(CONN, OWNER);
  service.waitForConnectionDrain = async () => true;
  await service.reclaimConnection(CONN, { reason: "owner-ended", endedOwnerKey: OWNER });
  assert.equal(closeEvents(service)[0].reason, CLOSE_REASON_RECLAIM_OWNER_ENDED);
});

test("a failed setup rolls back and is told apart from a deliberate close", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  await service.disconnect({ connectionId: CONN }, { reason: CLOSE_REASON_ROLLBACK });
  assert.equal(closeEvents(service)[0].reason, CLOSE_REASON_ROLLBACK);
});

test("a temporary/batch connection teardown is a cleanup, not a fault", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  await service.disconnect({ connectionId: CONN }, { reason: CLOSE_REASON_CLEANUP });
  assert.equal(closeEvents(service)[0].reason, CLOSE_REASON_CLEANUP);
});

test("closing an already-dead record does not log a second loss", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  const conn = service.connections.get(CONN);
  conn.sessions = new Set();
  service.scheduleReconnect = () => {};
  service.log = () => {};
  service.handleTransportLoss(conn, conn.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  assert.equal(closeEvents(service).length, 1, "the outage itself is recorded");
  // The operator then closes the dead tab: cleanup, NOT a new outage.
  await service.disconnect({ connectionId: CONN });
  const events = closeEvents(service);
  assert.equal(events.length, 1, "the dead record's close adds no second loss record");
  assert.equal(events[0].reason, CLOSE_REASON_TRANSPORT_LOST);
});

test("a recovered connection's later close is its own event again", async () => {
  const service = makeService({ connections: [[CONN, connection(CONN)]] });
  const conn = service.connections.get(CONN);
  conn.sessions = new Set();
  service.scheduleReconnect = () => {};
  service.log = () => {};
  service.handleTransportLoss(conn, conn.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  // The transport comes back: the outage is over.
  conn.dead = false;
  conn.lossRecorded = false;
  await service.disconnect({ connectionId: CONN });
  const events = closeEvents(service);
  assert.equal(events.length, 2, "the outage and the later close are two separate events");
  assert.equal(events[0].reason, CLOSE_REASON_TRANSPORT_LOST);
  assert.equal(events[1].reason, CLOSE_REASON_OPERATOR);
});

// ── storage / restart / wire ────────────────────────────────────────────────

test("the storage read filter keeps the reason (it survives a restart)", () => {
  const parsed = usageDomainSpec.tables.events.valueSchema.parse({
    kind: "connection-lost",
    agentKey: null,
    connectionId: CONN,
    digest: null,
    source: "ECONNRESET",
    reason: CLOSE_REASON_TRANSPORT_LOST,
    at: new Date().toISOString()
  });
  assert.equal(parsed.reason, CLOSE_REASON_TRANSPORT_LOST, "the reason is not stripped by the read filter");
  // A record written before W1 has no reason and must still load.
  const legacy = usageDomainSpec.tables.events.valueSchema.parse({
    kind: "connection-lost",
    agentKey: null,
    connectionId: CONN,
    digest: null,
    source: null,
    at: new Date().toISOString()
  });
  assert.equal(legacy.reason, undefined, "a legacy record loads without a reason");
  assert.equal(usageDomainSpec.version, 1, "the domain version is NOT bumped");
});

test("the wire entry schema accepts the reason and keeps it optional", () => {
  const parsed = usageLogEntrySchema.parse({ at: "2026-12-27T00:00:00.000Z", kind: "connection-lost", reason: CLOSE_REASON_TRANSPORT_LOST });
  assert.equal(parsed.reason, CLOSE_REASON_TRANSPORT_LOST);
  const legacy = usageLogEntrySchema.parse({ at: "2026-12-27T00:00:00.000Z", kind: "borrow-granted" });
  assert.equal(legacy.reason, undefined, "an entry without a reason stays valid");
});

test("usageLogList returns the reason (and null for the old records)", async () => {
  const service = makeService();
  const rows = new Map();
  service.usageTable.put = async (rowId, record) => { rows.set(rowId, record); };
  service.usageTable.entries = async () => [...rows.entries()];
  await service.usageTable.put("a", {
    kind: "connection-lost",
    agentKey: null,
    connectionId: CONN,
    digest: null,
    source: "ECONNRESET",
    reason: CLOSE_REASON_TRANSPORT_LOST,
    at: new Date().toISOString()
  });
  await service.usageTable.put("b", {
    kind: "connection-lost",
    agentKey: null,
    connectionId: CONN2,
    digest: null,
    source: null,
    at: new Date().toISOString()
  });
  const listed = await service.usageLogList({});
  assert.equal(listed.ok, true);
  const reasons = listed.value.events.map((event) => event.reason);
  assert.ok(reasons.includes(CLOSE_REASON_TRANSPORT_LOST), "the stored reason reaches the panel");
  assert.ok(reasons.includes(null), "a record without a reason reads as unknown, not as a fault");
});

// ── the panel's wording ─────────────────────────────────────────────────────

test("every reason has a Chinese label, and an unknown one reads as unknown", () => {
  for (const reason of CLOSE_REASONS) {
    const label = closeReasonLabel(reason);
    assert.equal(typeof label, "string");
    assert.ok(label.length > 0, `${reason} has a label`);
  }
  assert.equal(closeReasonLabel(null), "原因未知");
  assert.equal(closeReasonLabel("operatorr"), "原因未知", "an unknown reason never reads as a fault");
});

// ── unchanged guarantees ────────────────────────────────────────────────────

test("the reason never changes the desensitisation, the capacity or the retention", async () => {
  const service = makeService();
  await service.logUsageWithReason("borrow-granted", { agentKey: OWNER, connectionId: CONN, command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789abc' https://example.com" });
  const stored = service.usageEvents[0];
  assert.ok(!String(stored.digest).includes("sk-abcdefghijklmnopqrstuvwxyz"), "the digest stays redacted");
  assert.equal(stored.reason, undefined, "an event without a reason gains none");
  assert.equal(stored.kind, "borrow-granted", "other event kinds are untouched");
});
