/**
 * W2 — the tag disappears as soon as the transport is confirmed lost, and a
 * dead connection is cleaned up for good when its grace window expires.
 *
 * The window is five minutes in production; these tests shorten it through
 * the `deadGraceMs` seam instead of waiting five real minutes. The reconnect
 * backoff is shortened the same way (`reconnectBaseDelayMs`), so no test
 * sleeps for a production-sized interval.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import SshOpsService from "../src/index.js";
import {
  adoptIntoView,
  adoptRecoveredIntoView,
  anyViewShowsConnections,
  closeInView,
  foreignPaneConnections,
  forgetView,
  openInView,
  reconcileViews,
  resetPaneSessions,
  viewSession,
  visiblePaneConnections
} from "../src/client/pane-selection.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A service with just enough surface for the transport-loss and cleanup
 * paths: a connection registry, an empty session table, an agent scope that
 * remembers what was released, and a usage log that remembers every record.
 */
function makeService({ deadGraceMs, reconnectBaseDelayMs } = {}) {
  const service = Object.create(SshOpsService.prototype);
  const records = [];
  const forgotten = [];
  const scope = {
    releaseLease() {},
    markPermissionsReconnected() {},
    allPermissions() { return []; },
    permissionsOfConnection() { return []; },
    ownerOf() { return null; },
    lastUsedAt() { return null; },
    keepOf() { return false; },
    leaseHolder() { return null; },
    isWorking() { return false; },
    queueOf() { return []; },
    defaults: new Map(),
    entries() { return { defaults: this.defaults }; },
    forgetConnection(connectionId) { forgotten.push(connectionId); return { removed: true }; }
  };
  service.connections = new Map();
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.borrowWaits = new Map();
  service.borrowDeadConnections = new Set();
  service.agentScope = () => scope;
  service.log = () => {};
  service.recordExit = () => {};
  service.rememberExit = () => {};
  service.kickLeaseWaiters = () => {};
  service.cancelExecQueue = () => {};
  service.logUsage = () => {};
  service.logUsageWithReason = (kind, payload) => { records.push({ kind, ...payload }); };
  service.attachTransportHandlers = () => {};
  service.connectionScopeFields = () => ({});
  service.refreshAgentTitles = async () => {};
  if (deadGraceMs !== undefined) service.deadGraceMs = deadGraceMs;
  if (reconnectBaseDelayMs !== undefined) service.reconnectBaseDelayMs = reconnectBaseDelayMs;
  return { service, records, forgotten, scope };
}

/** A live connection record with the fields the loss/cleanup paths touch. */
function makeRecord(id = "c1") {
  return {
    id,
    host: "example",
    port: 22,
    username: "user",
    dead: false,
    closing: false,
    connecting: false,
    lossRecorded: false,
    sessions: new Set(),
    tunnels: new Map(),
    hops: [],
    reconnectTimer: null,
    reconnectAttempts: 0,
    reconnectWaiters: [],
    deadGraceTimer: null,
    deadGraceStartedAt: null,
    client: { end() {} }
  };
}

// ── the grace window ─────────────────────────────────────────────────────────

test("a confirmed transport loss opens a five-minute grace window", () => {
  const { service } = makeService();
  assert.equal(service.deadGraceWindowMs(), 5 * 60_000, "the production window is five minutes");
  const record = makeRecord();
  service.connections.set("c1", record);
  service.scheduleReconnect = () => {};
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  assert.equal(record.dead, true);
  assert.notEqual(record.deadGraceTimer, null, "the cleanup timer runs");
  assert.equal(typeof record.deadGraceStartedAt, "number");
});

test("the grace window does not restart while the connection stays dead", () => {
  const { service } = makeService({ deadGraceMs: 1000 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.scheduleReconnect = () => {};
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  const startedAt = record.deadGraceStartedAt;
  const timer = record.deadGraceTimer;
  // A repeated transport loss is the same outage: the clock keeps running.
  service.handleTransportLoss(record, record.client, null);
  assert.equal(record.deadGraceStartedAt, startedAt);
  assert.equal(record.deadGraceTimer, timer);
});

test("the grace expiry cleans the record up exactly once", async () => {
  const { service, records, forgotten } = makeService({ deadGraceMs: 20 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.scheduleReconnect = () => {};
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  assert.equal(records.length, 1);
  assert.equal(records[0].reason, "transport-lost");

  await sleep(80);

  assert.equal(service.connections.size, 0, "the record leaves the registry");
  assert.equal(record.closing, true);
  assert.deepEqual(forgotten, ["c1"], "ownership, defaults and the queue are released");
  assert.equal(record.reconnectTimer, null, "no reconnect is left running");
  assert.equal(record.reconnectWaiters.length, 0, "the waiters are woken");
  assert.equal(records.length, 1, "the outage is recorded once, not twice");
});

test("a late close after the cleanup neither revives the record nor records a second loss", async () => {
  const { service, records } = makeService({ deadGraceMs: 20 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.scheduleReconnect = () => {};
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  await sleep(80);
  assert.equal(service.connections.size, 0);

  // The peer answers long after the cleanup: nothing may come back.
  service.handleTransportLoss(record, record.client, null);
  assert.equal(service.connections.size, 0);
  assert.equal(records.length, 1);
});

test("a reconnect inside the grace window restores the same record and cancels the cleanup", async () => {
  const { service, records } = makeService({ deadGraceMs: 500, reconnectBaseDelayMs: 5 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.connectClient = async (target) => {
    target.dead = false;
    target.lossRecorded = false;
    return { ok: true };
  };
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  assert.equal(record.dead, true);

  await sleep(60);

  assert.equal(record.dead, false, "the transport is back");
  assert.equal(record.deadGraceTimer, null, "the pending cleanup was cancelled");
  assert.equal(record.deadGraceStartedAt, null);
  assert.equal(record.lossRecorded, false, "no dirty loss flag survives the recovery");
  assert.equal(service.connections.size, 1, "the SAME record serves again");
  assert.equal(service.connections.get("c1"), record, "same id, no duplicate");
  assert.equal(records.length, 1, "the recovery is not a second outage");
});

test("an explicit close cancels the grace window", async () => {
  const { service, records } = makeService({ deadGraceMs: 40 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.scheduleReconnect = () => {};
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));
  assert.notEqual(record.deadGraceTimer, null);

  await service.disconnect({ connectionId: "c1" });
  assert.equal(record.deadGraceTimer, null, "the pending cleanup is dropped");
  await sleep(80);
  assert.equal(service.connections.size, 0);
  assert.equal(records.length, 1, "closing a dead record is cleanup, not a second outage");
});

test("the idle reclaim never touches a dead connection", async () => {
  const { service, scope } = makeService({ deadGraceMs: 500 });
  const record = makeRecord();
  record.dead = true;
  service.connections.set("c1", record);
  scope.ownedConnections = () => [["c1", "agent-1"]];
  scope.keepOf = () => false;
  scope.queueOf = () => [];
  scope.lastUsedAt = () => 0;
  service.isAgentAlive = () => true;
  service.reclaimIdleMinutes = 0;
  service.reclaimIdleDisconnect = true;
  service.connectionHasInFlight = () => false;
  service.connectionHasPendingBorrow = () => false;
  service.connectionHasActiveTerminal = () => false;
  let reclaimed = 0;
  service.reclaimConnection = async () => { reclaimed += 1; return true; };

  await service.runIdleReclaimSweep();
  assert.equal(reclaimed, 0, "a dead record is the grace window's business, not the reclaim's");
});

test("a reconnect that fails halfway opens a fresh grace window", async () => {
  const { service, records } = makeService({ deadGraceMs: 120, reconnectBaseDelayMs: 5 });
  const record = makeRecord();
  service.connections.set("c1", record);
  service.connectClient = async (target) => {
    target.dead = false;
    target.lossRecorded = false;
    return { ok: true };
  };
  // The transport comes back (which cancels the old grace window), but the
  // work after it throws: the local listener rebuild fails synchronously, so
  // the callback ends in its catch block.
  record.tunnels.set("t2", { kind: "local", bindPort: 2222, active: false });
  service.recreateLocalTunnelListener = () => { throw new Error("listener rebuild failed"); };
  service.handleTransportLoss(record, record.client, Object.assign(new Error("socket lost"), { code: "ECONNRESET" }));

  await sleep(40);
  assert.equal(record.dead, true, "the record is marked dead again");
  assert.notEqual(record.deadGraceTimer, null, "a fresh grace window runs (the old one was cancelled by the restore)");

  await sleep(150);
  assert.equal(service.connections.size, 0, "the record is cleaned up instead of lingering forever");
  assert.equal(records.length, 1, "the outage is still recorded once");
});

// ── the honest "connected"口径 ───────────────────────────────────────────────

test("a dead connection is not reported as connected anywhere", async () => {
  const { service } = makeService();
  const record = makeRecord();
  record.profileId = "p1";
  record.dead = true;
  service.connections.set("c1", record);
  service.requireProfileTable = () => new Map([["p1", { name: "srv", host: "example", port: 22, username: "user", authKind: "password" }]]);
  service.requireCredentialTable = () => new Map();
  service.requireGroupTable = () => new Map();
  service.ctx = { credentials: { describe: async () => ({ configured: false }) } };

  const status = await service.profileConnectionStatus();
  assert.deepEqual(status.value.profileIds, [], "the resource page does not light up a dead server");

  const summaries = service.savedResourceSummaries();
  assert.equal(summaries[0].connected, false, "the agent-facing server list agrees");

  const profile = await service.profilePublic("p1", service.requireProfileTable().get("p1"));
  assert.equal(profile.connected, false, "the profile view does not claim a dead connection");
});

test("ssh_list rows carry an honest connected flag", async () => {
  const { service, scope } = makeService();
  const record = makeRecord();
  record.dead = true;
  service.connections.set("c1", record);
  scope.defaults.set("agent-1", "c1");

  const view = await service.listAgentView("agent-1");
  assert.equal(view.value.defaultConnections[0].connected, false, "a dead row says so");

  record.dead = false;
  const live = await service.listAgentView("agent-1");
  assert.equal(live.value.defaultConnections[0].connected, true);
});

// ── a command timeout is not a dead connection ───────────────────────────────

test("a command timeout ends that command only — the connection and its tag stay", async () => {
  const { service } = makeService();
  const record = makeRecord();
  service.connections.set("c1", record);
  service.agentAutoConnect = false;
  service.refreshAgentTitles = async () => {};
  const stream = {
    stderr: { on() {} },
    on() { return this; },
    close() { /* the device never answers */ }
  };
  const client = { exec(_command, _options, callback) { callback(null, stream); } };

  const state = await service.collectExecOutput(client, "sleep 999", 20);
  assert.equal(state.timedOut, true, "the command timed out");
  assert.equal(record.dead, false, "the transport is still healthy");
  assert.equal((await service.list()).value.connections[0].connected, true, "the tag stays");
});

// ── the client: a dead record is hidden, a recovered one comes back ──────────

test("a dead record is hidden from the pane, the read-only tabs and the cold start", () => {
  resetPaneSessions();
  const dead = { connectionId: "c1", host: "h", port: 22, username: "u", connected: false };
  const live = { connectionId: "c2", host: "h2", port: 22, username: "u", connected: true };

  assert.deepEqual(visiblePaneConnections([dead, live], ["c1", "c2"]).map((c) => c.connectionId), ["c2"]);
  assert.deepEqual(foreignPaneConnections([dead, live], "pane-1"), [], "no session bound → no read-only tabs");

  adoptIntoView("pane-1", [dead, live]);
  assert.deepEqual(visiblePaneConnections([dead, live], ["c1", "c2"]).map((c) => c.connectionId), ["c2"],
    "the cold start does not adopt a dead record into a tab");
});

test("a connection that recovers inside the grace window returns to the same tab", () => {
  resetPaneSessions();
  const dead = { connectionId: "c1", host: "h", port: 22, username: "u", connected: false };
  adoptIntoView("pane-1", [dead]);
  assert.deepEqual(visiblePaneConnections([dead], ["c1"]), [], "no tab while the transport is dead");

  const recovered = { connectionId: "c1", host: "h", port: 22, username: "u", connected: true };
  adoptRecoveredIntoView("pane-1", [recovered]);
  assert.deepEqual(visiblePaneConnections([recovered], ["c1"]).map((c) => c.connectionId), ["c1"],
    "the same id is back — no duplicate row");
});

// ── the pane that saw the dead connection must not come back as a ghost ─────

test("a closed pane is not resurrected when the connection recovers", () => {
  resetPaneSessions();
  const dead = { connectionId: "c1", host: "h", port: 22, username: "u", connected: false };
  // Cold start: the only connection is dead → deferred, never adopted.
  adoptIntoView("pane-1", [dead]);
  assert.deepEqual(viewSession("pane-1").connectionIds, [], "no tab while the transport is dead");

  // The operator closes the SSH tab: that pane is gone for good.
  forgetView("pane-1");

  // The transport comes back inside the grace window.
  const recovered = { connectionId: "c1", host: "h", port: 22, username: "u", connected: true };
  adoptRecoveredIntoView("pane-1", [recovered]);
  assert.deepEqual(viewSession("pane-1").connectionIds, [], "the destroyed pane is not rebuilt");
  assert.equal(anyViewShowsConnections(), false, "no ghost view holds the connection");

  // A real pane opens it and closes it again: the close must still count as
  // the last one, so the host can disconnect the connection.
  openInView("pane-2", "c1");
  assert.equal(closeInView("pane-2", "c1"), true, "the last view closing still disconnects");
});

test("two panes: the live pane keeps the connection, the closed one stays closed", () => {
  resetPaneSessions();
  const dead = { connectionId: "c1", host: "h", port: 22, username: "u", connected: false };
  adoptIntoView("pane-1", [dead]);
  openInView("pane-2", "c1");
  forgetView("pane-1");

  const recovered = { connectionId: "c1", host: "h", port: 22, username: "u", connected: true };
  adoptRecoveredIntoView("pane-1", [recovered]);
  assert.deepEqual(viewSession("pane-1").connectionIds, [], "no ghost view in the closed pane");
  assert.deepEqual(viewSession("pane-2").connectionIds, ["c1"], "the live pane keeps it");
  assert.equal(closeInView("pane-2", "c1"), true, "the last real close still disconnects");
});

test("the pending restore note dies with the connection", () => {
  resetPaneSessions();
  const dead = { connectionId: "c1", host: "h", port: 22, username: "u", connected: false };
  adoptIntoView("pane-1", [dead]);

  // The host cleaned the record up (the grace window expired): it is gone.
  reconcileViews([]);
  const recovered = { connectionId: "c1", host: "h", port: 22, username: "u", connected: true };
  adoptRecoveredIntoView("pane-1", [recovered]);
  assert.deepEqual(viewSession("pane-1").connectionIds, [], "a connection that no longer exists is not restored");
});
