/**
 * v0.8.0 step 3a: ownership transfer (design §2.5 auto / §2.6 manual).
 *
 * Covers the decisions the reclaim pipeline leans on: the earliest LIVE
 * borrower wins an auto-transfer (D4), an ineligible borrower falls through to
 * the next rule, the manual transfer validates liveness + same-host restricted
 * conflicts (D9), dissolves a target's active borrow into the promotion (D14),
 * clears the old owner's default pointer and per-connection directory (M3),
 * audits `transferFrom` through the usage log only (D11), and refuses new
 * borrows while a connection is being reclaimed (§2.8).
 *
 * Bare-prototype service world (the upstream test convention): field
 * initializers never run, so makeService wires the maps the new methods touch.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import SshOpsService from "../src/index.js";
import { createUsageLog } from "../src/usage-log.js";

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

function makeService({ connections = [], liveAgents = [], restrictedProfiles = new Set() } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.allowBorrow = true;
  service.borrowWaits = new Map();
  service.borrowRequestTimeoutMs = 20;
  service.queueTimeoutMs = 5000;
  service.leaseTimeoutMs = 5000;
  service.execKicks = new Map();
  service.execRunning = new Map();
  service.leaseKicks = new Map();
  service.workingCounts = new Map();
  service.borrowDeadConnections = new Set();
  service.pinnedConnections = new Map();
  // v0.8.0 step 3a state (class fields never run on a bare prototype).
  service.reclaimInFlight = new Set();
  service.reconcileMissing = new Map();
  service.revocationSources = new Map();
  service.reclaimSweepTimer = null;
  service.reclaimEndDisconnect = false;
  service.reclaimIdleDisconnect = false;
  service.reclaimIdleMinutes = 5;
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  // Usage-log capture: the ring always, the table mirror records every event.
  const events = [];
  service.usageLog = createUsageLog({ limit: 500 });
  service.usageTable = { put: async (key, record) => { events.push({ key, ...record }); } };
  service.usageEvents = events;
  // Host registry mock: get() returns undefined for a disposed agent, exactly
  // like dsh-agent's AgentRegistry.
  const live = new Set(liveAgents);
  service._liveAgents = live;
  service.ctx = {
    agents: { get: (key) => (live.has(key) ? { id: key, status: "idle", session: { id: key, header: {} } } : undefined) },
    effect: () => {},
    on: () => () => {}
  };
  // Restricted-host verdict + DB close are stubbed at the seam the new code uses.
  service.isRestrictedHost = (profileId) => restrictedProfiles.has(profileId);
  const closedDb = [];
  service.dbOps = { closeForSshConnection: (id) => closedDb.push(id) };
  service._closedDb = closedDb;
  return service;
}

// Grant a live borrower an active permission on a connection at a chosen time.
function grant(service, agentKey, connectionId, at) {
  const record = service.agentScope().grantPermission(agentKey, connectionId, { source: "auto", at, direct: true });
  assert.notEqual(record, null, `grant for ${agentKey} on ${connectionId} should succeed`);
  return record;
}

// ── automatic transfer (§2.5) ───────────────────────────────────────────────

test("auto-transfer picks the EARLIEST live borrower (D4)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-b1", "agent-b2"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  // b1 granted LATER, b2 granted EARLIER — b2 must win despite being listed first.
  grant(service, "agent-b1", "c1", 100);
  grant(service, "agent-b2", "c1", 50);

  const result = await service.handleAgentEnded("agent-old");
  assert.equal(result.ok, true);
  assert.equal(scope.ownerOf("c1"), "agent-b2", "the earliest grant wins");
  // D14: the new owner's borrow grant on this connection is dissolved.
  assert.equal(scope.rawPermissionOf("agent-b2", "c1"), undefined, "target's borrow grant removed after promotion");
  // The transfer is audited with transferFrom riding the usage-log source (D11).
  const transfer = service.usageEvents.find((e) => e.kind === "ownership-transfer");
  assert.ok(transfer, "a transfer event is logged");
  assert.equal(transfer.agentKey, "agent-b2");
  assert.match(transfer.source, /owner-ended:agent-old/);
});

test("auto-transfer skips dead borrowers and falls through when none is eligible", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  grant(service, "agent-dead", "c1", 10); // not in liveAgents → ineligible

  const result = await service.handleAgentEnded("agent-old");
  assert.equal(result.ok, true);
  // No eligible borrower + 结束即断 OFF → the connection is unbound, not cut.
  assert.equal(scope.ownerOf("c1"), null, "owner unbound when no eligible borrower");
  assert.ok(service.connections.has("c1"), "the connection stays (unowned)");
});

test("auto-transfer: dead borrowers are swept as zombie permissions (M2)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-live"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  grant(service, "agent-live", "c1", 10);
  // A borrower that died earlier leaves an active grant behind.
  scope.grantPermission("agent-gone", "c1", { source: "auto", at: 5, direct: true });

  await service.handleAgentEnded("agent-old");
  assert.equal(scope.ownerOf("c1"), "agent-live", "the live borrower is promoted");
  assert.equal(scope.rawPermissionOf("agent-gone", "c1"), undefined, "the dead borrower's grant is swept");
});

// ── manual transfer (§2.6) ──────────────────────────────────────────────────

test("manual transfer: target borrowing → the grant is absorbed into ownership (D14)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-old", "agent-new"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  grant(service, "agent-new", "c1", 10);

  const result = await service.ownershipTransfer({ connectionId: "c1", agentKey: "agent-new" });
  assert.equal(result.ok, true);
  assert.equal(result.value.absorbedBorrow, true, "the active borrow was dissolved");
  assert.equal(scope.ownerOf("c1"), "agent-new");
  assert.equal(scope.rawPermissionOf("agent-new", "c1"), undefined, "borrow grant removed on promotion");
  const transfer = service.usageEvents.find((e) => e.kind === "ownership-transfer");
  assert.match(transfer.source, /manual:agent-old/);
});

test("manual transfer: conflict only for the SAME restricted hostKey (D9)", async () => {
  // Target already owns a restricted connection to the SAME host → conflict.
  const sameHost = makeService({
    connections: [
      ["c1", connection("c1", { host: "10.0.0.5", port: 22, username: "root", profileId: "p1" })],
      ["c2", connection("c2", { host: "10.0.0.5", port: 22, username: "root", profileId: "p2" })]
    ],
    liveAgents: ["agent-old", "agent-new"],
    restrictedProfiles: new Set(["p2"])
  });
  sameHost.agentScope().setOwner("c1", "agent-old");
  sameHost.agentScope().setOwner("c2", "agent-new");
  const conflict = await sameHost.ownershipTransfer({ connectionId: "c1", agentKey: "agent-new" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "conflict-restricted-owner");
  assert.equal(sameHost.agentScope().ownerOf("c1"), "agent-old", "conflict leaves ownership untouched");

  // A restricted connection to a DIFFERENT host is not a conflict.
  const diffHost = makeService({
    connections: [
      ["c1", connection("c1", { host: "10.0.0.5", port: 22, username: "root", profileId: "p1" })],
      ["c2", connection("c2", { host: "10.9.9.9", port: 22, username: "root", profileId: "p2" })]
    ],
    liveAgents: ["agent-old", "agent-new"],
    restrictedProfiles: new Set(["p2"])
  });
  diffHost.agentScope().setOwner("c1", "agent-old");
  diffHost.agentScope().setOwner("c2", "agent-new");
  const ok = await diffHost.ownershipTransfer({ connectionId: "c1", agentKey: "agent-new" });
  assert.equal(ok.ok, true, "different host never conflicts");
  assert.equal(diffHost.agentScope().ownerOf("c1"), "agent-new");
});

test("manual transfer: clears the old owner's default pointer and directory (M3)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-old", "agent-new"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  // The old owner's default points at this connection; it keeps a directory here.
  scope.setDefaultConnection("agent-old", "c1");
  scope.setDirectory("agent-old", "c1", "/srv");
  assert.equal(scope.defaultConnectionOf("agent-old"), "c1");

  const result = await service.ownershipTransfer({ connectionId: "c1", agentKey: "agent-new" });
  assert.equal(result.ok, true);
  assert.equal(scope.ownerOf("c1"), "agent-new");
  assert.equal(scope.defaultConnectionOf("agent-old"), undefined, "transferOwner clears the old default pointer");
  assert.equal(scope.directoryOf("agent-old", "c1"), undefined, "the old owner's per-connection directory is cleared");
  assert.equal(scope.directoryOf("agent-new", "c1"), undefined);
});

test("manual transfer: an unowned (operator) connection can be transferred (D2)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-new"] });
  const scope = service.agentScope();
  assert.equal(scope.ownerOf("c1"), null);
  const result = await service.ownershipTransfer({ connectionId: "c1", agentKey: "agent-new" });
  assert.equal(result.ok, true);
  assert.equal(scope.ownerOf("c1"), "agent-new");
});

test("manual transfer: a dead target is refused (agent-not-found)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-old"] });
  service.agentScope().setOwner("c1", "agent-old");
  const result = await service.ownershipTransfer({ connectionId: "c1", agentKey: "agent-gone" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "agent-not-found");
});

test("manual transfer: a vanished connection is refused (connection-gone)", async () => {
  const service = makeService({ connections: [], liveAgents: ["agent-new"] });
  const result = await service.ownershipTransfer({ connectionId: "cX", agentKey: "agent-new" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-gone");
});

// ── reclaim-window borrow refusal (§2.8) ────────────────────────────────────

test("a connection being reclaimed refuses new borrow requests", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-old", "agent-new"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  service.reclaimInFlight.add("c1");
  const result = await service.acquireBorrow("c1", "agent-new", {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-reclaiming");
});

// ── keep mark plumbing (§2.7) ───────────────────────────────────────────────

test("connectionKeepSet flips the in-memory mark and logs it", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-old"] });
  service.agentScope().setOwner("c1", "agent-old");
  const on = await service.connectionKeepSet({ connectionId: "c1", keep: true });
  assert.equal(on.ok, true);
  assert.equal(on.value.keep, true);
  assert.equal(service.agentScope().keepOf("c1"), true);
  const off = await service.connectionKeepSet({ connectionId: "c1", keep: false });
  assert.equal(off.value.keep, false);
  assert.equal(service.agentScope().keepOf("c1"), false);
  assert.ok(service.usageEvents.some((e) => e.kind === "connection-kept"));
  assert.ok(service.usageEvents.some((e) => e.kind === "connection-unkept"));
});

test("connectionKeepSet on a vanished connection is refused", async () => {
  const service = makeService({ connections: [] });
  const result = await service.connectionKeepSet({ connectionId: "cX", keep: true });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-gone");
});

console.log("ownership-transfer: all cases passed");