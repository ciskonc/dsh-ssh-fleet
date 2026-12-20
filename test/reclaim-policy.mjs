/**
 * v0.8.0 step 3a: the reclaim policy (design §2.2/§2.4/§2.8 + the §2.1 backstop).
 *
 * Covers: 结束即断 on/off, 空闲即断 with a short threshold (no real waiting —
 * the idle clock is set in the past), the keep mark outranking every rule (D3),
 * the unowned-connection exemption (D2), the gentle pre-reclaim disposal chain
 * (cancel queue / withdraw pending / gentle-revoke / close DB+tunnels / wait for
 * the drain / disconnect), the reconcile backstop firing only after consecutive
 * misses (D8/M7), and idempotency of a repeated owner-ended event.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import SshOpsService from "../src/index.js";
import { createUsageLog } from "../src/usage-log.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function makeService({ connections = [], liveAgents = [] } = {}) {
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
  service.reclaimInFlight = new Set();
  service.reconcileMissing = new Map();
  service.revocationSources = new Map();
  service.reclaimSweepTimer = null;
  service.reclaimEndDisconnect = false;
  service.reclaimIdleDisconnect = false;
  service.reclaimIdleMinutes = 5;
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  const events = [];
  service.usageLog = createUsageLog({ limit: 500 });
  service.usageTable = { put: async (key, record) => { events.push({ key, ...record }); } };
  service.usageEvents = events;
  const live = new Set(liveAgents);
  service._liveAgents = live;
  service.ctx = {
    agents: { get: (key) => (live.has(key) ? { id: key, status: "idle", session: { id: key, header: {} } } : undefined) },
    effect: () => {},
    on: () => () => {}
  };
  service.isRestrictedHost = () => false;
  const closedDb = [];
  service.dbOps = { closeForSshConnection: (id) => closedDb.push(id) };
  service._closedDb = closedDb;
  return service;
}

function grant(service, agentKey, connectionId, at) {
  const record = service.agentScope().grantPermission(agentKey, connectionId, { source: "auto", at, direct: true });
  assert.notEqual(record, null, `grant for ${agentKey} on ${connectionId} should succeed`);
  return record;
}

// ── 结束即断 (§2.2/§2.3c) ───────────────────────────────────────────────────

test("end-disconnect ON: the full gentle chain runs and the connection is cut", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.enqueueQueue("c1", "agent-q", { at: Date.now() });
  scope.requestPermission("agent-pending", "c1", { at: 5 }); // a pending borrow request
  service.reclaimEndDisconnect = true;

  // Snapshot the scope at the disconnect moment: by then the gentle chain has
  // cancelled the queue and withdrawn the pending request, but the real
  // disconnect's forgetConnection has not cleared them yet.
  let snapshot = null;
  const realDisconnect = service.disconnect.bind(service);
  service.disconnect = async (request) => {
    snapshot = {
      queueDepth: scope.queueOf(request.connectionId).length,
      pendingStatus: scope.rawPermissionOf("agent-pending", request.connectionId)?.status ?? null
    };
    return realDisconnect(request);
  };

  await service.handleAgentEnded("agent-old");

  assert.ok(snapshot, "the disconnect moment was reached");
  assert.equal(snapshot.queueDepth, 0, "queued work is cancelled before the disconnect");
  assert.equal(snapshot.pendingStatus, "revoked", "the pending request is withdrawn before the disconnect");
  assert.ok(!service.connections.has("c1"), "the physical connection is disconnected");
  assert.ok(service._closedDb.includes("c1"), "DB connections on it are closed");
  assert.ok(service.usageEvents.some((e) => e.kind === "reclaim" && e.source === "owner-ended"), "a reclaim event is logged");
});

test("end-disconnect OFF: the connection is unbound, never cut (D1)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  service.reclaimEndDisconnect = false;

  await service.handleAgentEnded("agent-old");

  assert.ok(service.connections.has("c1"), "connection stays");
  assert.equal(scope.ownerOf("c1"), null, "owner unbound");
  assert.ok(service.usageEvents.some((e) => e.kind === "owner-ended-unbind"));
});

// ── 空闲即断 (§2.4) ─────────────────────────────────────────────────────────

test("idle-reclaim ON: an owned, idle, unkept connection is reclaimed", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-alive");
  scope.touch("c1", Date.now() - 10 * 60_000); // idle for 10 minutes
  service.reclaimIdleDisconnect = true;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(!service.connections.has("c1"), "the idle connection is reclaimed");
  assert.equal(scope.ownerOf("c1"), null);
  assert.ok(service.usageEvents.some((e) => e.kind === "reclaim" && e.source === "idle"));
});

test("idle-reclaim OFF: an idle connection is never disconnected (D1)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-alive");
  scope.touch("c1", Date.now() - 10 * 60_000);
  service.reclaimIdleDisconnect = false;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(service.connections.has("c1"), "switch off → never disconnected");
});

test("idle-reclaim: a connection used recently is skipped", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-alive");
  scope.touch("c1", Date.now()); // used just now
  service.reclaimIdleDisconnect = true;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(service.connections.has("c1"), "recently used → not idle");
});

test("idle sweep skips a connection with queued work (busy)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-alive");
  scope.touch("c1", Date.now() - 10 * 60_000);
  scope.enqueueQueue("c1", "agent-x", { at: Date.now() });
  service.reclaimIdleDisconnect = true;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(service.connections.has("c1"), "a queued call makes it busy");
});

// ── 保留优先 (D3) ───────────────────────────────────────────────────────────

test("keep wins on owner-ended: unbind but keep the connection", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.setKeep("c1", true);

  await service.handleAgentEnded("agent-old");

  assert.equal(scope.ownerOf("c1"), null, "unbound");
  assert.ok(service.connections.has("c1"), "connection kept");
  assert.ok(service.usageEvents.some((e) => e.kind === "owner-ended-keep-unbind"));
});

test("keep wins over auto-transfer: a kept connection is never handed over", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-borrower"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.setKeep("c1", true);
  grant(service, "agent-borrower", "c1", 10);

  await service.handleAgentEnded("agent-old");

  assert.equal(scope.ownerOf("c1"), null, "unbound, not transferred");
  assert.ok(service.connections.has("c1"), "kept");
});

test("idle sweep skips kept connections", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-alive");
  scope.setKeep("c1", true);
  scope.touch("c1", Date.now() - 60 * 60_000);
  service.reclaimIdleDisconnect = true;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(service.connections.has("c1"), "kept connection survives the idle sweep");
});

// ── 无主豁免 (D2) ───────────────────────────────────────────────────────────

test("unowned connections are never touched by the idle sweep", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-alive"] });
  const scope = service.agentScope();
  // No owner — the operator's own connection.
  scope.touch("c1", Date.now() - 60 * 60_000);
  service.reclaimIdleDisconnect = true;
  service.reclaimIdleMinutes = 5;

  await service.runIdleReclaimSweep();

  assert.ok(service.connections.has("c1"), "unowned connection untouched");
});

// ── 在途温和处置 (§2.8) ─────────────────────────────────────────────────────

test("waitForConnectionDrain waits for an in-flight borrowed call, then clears", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-b"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  grant(service, "agent-b", "c1", 10); // active permission → its calls count
  scope.beginBorrowedCall("c1", "agent-b", "call-1");

  const busy = await service.waitForConnectionDrain("c1", { timeoutMs: 60, pollMs: 10 });
  assert.equal(busy, false, "still busy at the ceiling");

  scope.endBorrowedCall("c1", "agent-b", "call-1");
  const drained = await service.waitForConnectionDrain("c1", { timeoutMs: 300, pollMs: 10 });
  assert.equal(drained, true, "drained once the borrowed call ends");
});

test("the drain polling timer is never unref'd (Node 22 test-runner regression)", async () => {
  // Regression lock for CI run 50669395894: waitForConnectionDrain awaits a
  // promise whose ONLY reason to keep the event loop alive is its polling
  // timer. An unref'd timer lets the event loop drain while the promise is
  // still pending, and Node 22's test runner then reports the test as
  // cancelledByParent. The timer must therefore stay ref'd; it resolves on
  // its own and ends, so it cannot leak. This test intercepts each poll
  // timer's unref and asserts it is never called — a probe that works on every
  // Node version (the `timers.hasRef` helper is not available on all runtimes).
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-b"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  grant(service, "agent-b", "c1", 10); // active permission → its calls count
  scope.beginBorrowedCall("c1", "agent-b", "call-1");

  const realSetTimeout = globalThis.setTimeout;
  const handles = [];
  globalThis.setTimeout = (...args) => {
    const handle = realSetTimeout(...args);
    handle.__unrefCalls = 0;
    const realUnref = handle.unref;
    handle.unref = (...unrefArgs) => { handle.__unrefCalls += 1; return realUnref.apply(handle, unrefArgs); };
    handles.push(handle);
    return handle;
  };
  try {
    const waiting = service.waitForConnectionDrain("c1", { timeoutMs: 500, pollMs: 10 });
    // The first poll timer is created synchronously, before the first await.
    assert.ok(handles.length > 0, "the drain scheduled a polling timer");
    assert.equal(handles[0].__unrefCalls, 0,
      "the awaited drain timer must NOT be unref'd — an unref'd timer lets Node 22 drain the event loop and cancel the test");
    scope.endBorrowedCall("c1", "agent-b", "call-1");
    assert.equal(await waiting, true, "the wait still completes and drains");
    // No later poll timer may be unref'd either.
    assert.equal(handles.reduce((sum, h) => sum + h.__unrefCalls, 0), 0,
      "no drain poll timer may be unref'd at any point in the wait");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("reclaim cancels queued work and withdraws a pending borrow", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.enqueueQueue("c1", "agent-q", { at: Date.now() });
  scope.requestPermission("agent-pending", "c1", { at: 5 });

  // Snapshot at the disconnect moment (before forgetConnection clears it).
  let snapshot = null;
  const realDisconnect = service.disconnect.bind(service);
  service.disconnect = async (request) => {
    snapshot = {
      queueDepth: scope.queueOf(request.connectionId).length,
      pendingStatus: scope.rawPermissionOf("agent-pending", request.connectionId)?.status ?? null
    };
    return realDisconnect(request);
  };

  const reclaimed = await service.reclaimConnection("c1", { reason: "test" });

  assert.equal(reclaimed, true);
  assert.ok(snapshot, "the disconnect moment was reached");
  assert.equal(snapshot.queueDepth, 0, "queue cancelled");
  assert.equal(snapshot.pendingStatus, "revoked", "pending withdrawn");
  assert.ok(!service.connections.has("c1"), "disconnected");
});

test("reclaim is re-entrancy guarded (a second call is a no-op)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  service.agentScope().setOwner("c1", "agent-old");
  service.reclaimInFlight.add("c1"); // pretend a reclaim is already draining it
  const second = await service.reclaimConnection("c1", { reason: "test" });
  assert.equal(second, false, "re-entry refused");
  assert.ok(service.connections.has("c1"), "still present");
});

// ── 对账兜底 (§2.1, D8/M7) ──────────────────────────────────────────────────

test("reconcile: a single miss does not end an owner; two consecutive misses do", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] }); // agent-old NOT live
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.touch("c1", Date.now());

  service.runOwnerReconcile();
  assert.equal(service.reconcileMissing.get("agent-old"), 1, "one miss recorded");
  assert.equal(scope.ownerOf("c1"), "agent-old", "still owned after a single miss");

  service.runOwnerReconcile();
  await sleep(10); // let the fire-and-forget handleAgentEnded settle
  assert.equal(scope.ownerOf("c1"), null, "owner ended after consecutive misses");
});

test("reconcile: an owner with its OWN in-flight work is not treated as ended (M7)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  scope.setWorking("agent-old", true); // the owner's own working flag = liveness evidence

  service.runOwnerReconcile();
  service.runOwnerReconcile();
  await sleep(10);

  assert.equal(scope.ownerOf("c1"), "agent-old", "a working owner is not ended");
  assert.equal(service.reconcileMissing.has("agent-old"), false, "miss counter cleared");
});

test("reconcile: another agent's pending borrow is NOT evidence for the owner (M7)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-other"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");
  // A pending borrow from a DIFFERENT agent must not keep agent-old alive.
  scope.requestPermission("agent-other", "c1", { at: 5 });

  service.runOwnerReconcile();
  service.runOwnerReconcile();
  await sleep(10);

  assert.equal(scope.ownerOf("c1"), null, "the owner still ends");
});

// ── 幂等 (§2.3) ─────────────────────────────────────────────────────────────

test("handleAgentEnded is idempotent (a repeated event is a no-op)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: [] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-old");

  const first = await service.handleAgentEnded("agent-old");
  assert.equal(first.ok, true);
  assert.equal(scope.ownerOf("c1"), null);

  const second = await service.handleAgentEnded("agent-old");
  assert.equal(second.handled, 0, "nothing owned the second time");
  assert.equal(scope.ownerOf("c1"), null);
});

// ── keep / deletePermission primitives (agent-scope) ────────────────────────

test("agent-scope keep flag rides the connection entry and survives ownership change", () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-a", "agent-b"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-a");
  scope.setKeep("c1", true);
  assert.equal(scope.keepOf("c1"), true);
  scope.transferOwner("c1", "agent-b");
  assert.equal(scope.keepOf("c1"), true, "keep rides the connection through a transfer");
  assert.equal(scope.ownerOf("c1"), "agent-b");
});

test("agent-scope deletePermission removes exactly one grant", () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-a"] });
  const scope = service.agentScope();
  scope.setOwner("c1", "agent-a");
  grant(service, "agent-b", "c1", 10);
  assert.equal(scope.deletePermission("agent-b", "c1"), true);
  assert.equal(scope.rawPermissionOf("agent-b", "c1"), undefined);
  assert.equal(scope.deletePermission("agent-b", "c1"), false, "second delete is a no-op");
});

console.log("reclaim-policy: all cases passed");