// Step-two G: usage log (redacted digests, bounded ring, service wiring),
// single-session-host flag chain, and the idle-lease recovery sweep.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { digestCommand, createUsageLog } from "../src/usage-log.js";
import { usageDomainSpec } from "../src/index.js";
import { default as SshOpsService } from "../src/index.js";

const CONN = "conn-gggggggg";
const CONN2 = "conn-hhhhhhhh";
const OWNER = "root-conversation-0001";
const BORROWER = "agent-borrower-01";
const OTHER = "agent-other-001";

function makeService({ registry = null, timeoutMs = 60_000, allowBorrow = false } = {}) {
  const proto = SshOpsService.prototype;
  const service = Object.create(proto);
  service.connections = new Map([[CONN, { id: CONN, host: "192.168.5.101", port: 22, username: "gamer", profileId: undefined, sessions: new Set(), dead: false, closing: false }]]);
  service.borrowWaits = new Map();
  service.execKicks = new Map();
  service.leaseKicks = new Map();
  service.borrowDeadConnections = new Set();
  service.allowBorrow = allowBorrow;
  service.borrowRequestTimeoutMs = timeoutMs;
  service.queueTimeoutMs = timeoutMs;
  service.leaseTimeoutMs = timeoutMs;
  service.usageLog = createUsageLog({ limit: 50 });
  service.usageTable = null;
  service.logUsageCalls = [];
  service.logUsage = async function (kind, fields = {}) {
    this.logUsageCalls.push({ kind, ...fields });
    return proto.logUsage.call(this, kind, fields);
  };
  service.profileTable = new Map();
  service.requireCredentialTable = () => new Map();
  service.requireGroupTable = () => new Map();
  service.requireProfileTable = () => ({
    get: (id) => service.profileTable.get(id),
    put: async (id, record) => { service.profileTable.set(id, record); },
    entries: () => [...service.profileTable.entries()]
  });
  service.ctx = {
    agents: registry ?? new Map(),
    credentials: { describe: async () => ({ configured: false }) }
  };
  const scope = proto.agentScope.call(service);
  scope.setOwner(CONN, OWNER);
  return service;
}

test("digestCommand: redacts secrets, collapses whitespace, truncates at 80", () => {
  const redacted = digestCommand('curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789abc" https://example.com');
  assert.ok(!redacted.includes("sk-abcdefghijklmnopqrstuvwxyz"), "the key must not survive into the digest");
  const collapsed = digestCommand("echo   \n  spaced\t out");
  assert.equal(collapsed, "echo spaced out", "whitespace collapses to single spaces");
  const long = digestCommand("x".repeat(200));
  assert.ok(long.length <= 80, "the digest is capped at 80 characters");
  assert.equal(digestCommand(undefined), "", "a missing command digests to the empty string");
});

test("createUsageLog: bounded ring, newest-last copies, clear", () => {
  const log = createUsageLog({ limit: 3 });
  log.record({ kind: "a", agentKey: "A", connectionId: CONN, command: "echo one" });
  log.record({ kind: "b", agentKey: "B", connectionId: CONN });
  log.record({ kind: "c", agentKey: "C", connectionId: CONN });
  log.record({ kind: "d", agentKey: "D", connectionId: CONN });
  assert.equal(log.size(), 3, "the oldest entry is evicted at the limit");
  const listed = log.list();
  assert.deepEqual(listed.map((entry) => entry.kind), ["b", "c", "d"], "newest last");
  listed[0].kind = "mutated";
  assert.equal(log.list()[0].kind, "b", "list returns copies");
  const digestEntry = log.list().find((entry) => entry.kind === "a");
  assert.equal(digestEntry, undefined, "evicted entries stay gone");
  assert.equal(log.list().every((entry) => typeof entry.at === "string"), true, "every entry carries an ISO stamp");
  log.clear();
  assert.equal(log.size(), 0, "clear empties the ring");
});

test("usageDomainSpec targets the dedicated storage unit", () => {
  assert.equal(usageDomainSpec.name, "ssh_fleet_usage");
  assert.equal(usageDomainSpec.version, 1);
  assert.ok(Object.hasOwn(usageDomainSpec.tables, "events"));
});

test("service wiring: an auto grant logs a borrow-granted event with the digest", async () => {
  const service = makeService({ allowBorrow: true });
  const outcome = await service.acquireBorrow(CONN, BORROWER, { command: "deploy --token sk-abcdefghijklmnop1234567890" });
  assert.equal(outcome.ok, true);
  const entry = service.usageLog.list().find((item) => item.kind === "borrow-granted");
  assert.ok(entry, "the grant is logged");
  assert.equal(entry.agentKey, BORROWER);
  assert.equal(entry.source, "auto");
  assert.ok(!entry.digest.includes("sk-abcdefghijklmnop1234567890"), "the secret never lands in the log");
  assert.equal(service.logUsageCalls.filter((call) => call.kind === "borrow-granted").length, 1);
});

test("service wiring: approve and reject ride the log; withdrawn requests too", async () => {
  const service = makeService({ timeoutMs: 40 });
  const pending = service.acquireBorrow(CONN, BORROWER, { command: "echo pending" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.borrowApprove({ agentKey: BORROWER, connectionId: CONN });
  await pending;
  assert.equal(service.usageLog.list().some((item) => item.kind === "borrow-granted" && item.source === "operator"), true, "an operator approval is logged with its source");
  await service.borrowRevoke({ agentKey: BORROWER, connectionId: CONN });
  assert.equal(service.usageLog.list().some((item) => item.kind === "borrow-revoking"), true, "a gentle revocation is logged");

  const refused = service.acquireBorrow(CONN, OTHER, { command: "echo refused" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await service.borrowReject({ agentKey: OTHER, connectionId: CONN });
  const outcome = await refused;
  assert.equal(outcome.ok, false);
  assert.equal(service.usageLog.list().some((item) => item.kind === "borrow-denied"), true, "a refusal is logged");

  const withdrawn = service.acquireBorrow(CONN, OTHER, { command: "echo withdrawn" });
  await withdrawn;
  assert.equal(service.usageLog.list().some((item) => item.kind === "borrow-request-withdrawn" && item.source === "timeout"), true, "a timed-out request logs its withdrawal");
});

test("service wiring: connection loss logs the outage and withdrawn requests", () => {
  const service = makeService({ timeoutMs: 60_000 });
  service.borrowWaits.set(`${BORROWER}\u0000${CONN}`, { resolve: () => {}, timer: undefined });
  service.agentScope().requestPermission(BORROWER, CONN, { at: Date.now(), commandDigest: "echo hi" });
  service.handleConnectionLostForAgents(CONN);
  const kinds = service.usageLog.list().map((item) => item.kind);
  assert.ok(kinds.includes("connection-lost"), "the outage itself is logged");
  assert.ok(kinds.includes("borrow-request-withdrawn"), "the pending request's withdrawal is logged");
});

test("service wiring: lease acquire and release ride the log", async () => {
  const service = makeService({ allowBorrow: true, timeoutMs: 60_000 });
  await service.acquireBorrow(CONN, BORROWER, { command: "echo lease" });
  service.agentScope().setWorking(BORROWER, true);
  const gate = await service.acquireWriteLease(CONN, BORROWER, OWNER, { signal: null });
  assert.equal(gate.ok, true);
  assert.equal(service.usageLog.list().some((item) => item.kind === "lease-acquired" && item.agentKey === BORROWER), true, "the acquisition is logged");
  assert.equal(service.returnWriteLease(CONN, BORROWER), true);
  assert.equal(service.usageLog.list().some((item) => item.kind === "lease-released"), true, "the release is logged");
});

test("usageLogList: newest first, bounded limit, plain shape (ring fallback)", async () => {
  const service = makeService({ allowBorrow: true });
  for (let index = 0; index < 5; index += 1) {
    const agent = `agent-list-${index}`;
    await service.acquireBorrow(CONN, agent, { command: `echo ${index}` });
    service.agentScope().revokePermission(agent, CONN, Date.now());
  }
  // v0.8.0 step 3b: this harness has no storage (usageTable null), so the
  // query falls back to the in-memory ring — newest FIRST now (design §3).
  const listed = await service.usageLogList({ limit: 3 });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.events.length, 3, "the caller's limit wins");
  const stamps = listed.value.events.map((entry) => entry.at);
  assert.deepEqual(stamps, [...stamps].sort().reverse(), "newest first");
  assert.equal((await service.usageLogList({})).value.events.length > 0, true, "the default limit still lists");
  assert.equal((await service.usageLogList({ limit: 9999 })).value.events.length <= 50, true, "the hard cap holds");
});

test("single-session chain: profileSave keeps the old flag unless told otherwise", async () => {
  const service = makeService();
  service.defaultUsername = null;
  service.patchSettingsRecord = async () => {};
  const base = { name: "manjaro-test", host: "192.168.5.101", port: 22, username: "gamer", authKind: "password" };
  const first = await service.profileSave({ ...base, singleSessionHost: true });
  assert.equal(first.ok, true);
  assert.equal(service.profileTable.get(first.value.profile.profileId).singleSessionHost, true, "an explicit true persists");
  const second = await service.profileSave({ ...base, profileId: first.value.profile.profileId });
  assert.equal(second.ok, true);
  assert.equal(service.profileTable.get(second.value.profile.profileId).singleSessionHost, true, "an omitted flag keeps the saved value");
  const third = await service.profileSave({ ...base, profileId: first.value.profile.profileId, singleSessionHost: false });
  assert.equal(third.ok, true);
  assert.equal(service.profileTable.get(third.value.profile.profileId).singleSessionHost, false, "an explicit false unticks");
  assert.equal(second.value.profile.singleSessionHost, true, "profilePublic surfaces the flag");
});

test("single-session chain: the failure note fires only for flagged profiles with a live twin", () => {
  const service = makeService();
  const profileId = randomUUID();
  service.profileTable = new Map([[profileId, { name: "manjaro-test", singleSessionHost: true }]]);
  service.profileTable.get(profileId).singleSessionHost = true;
  const otherId = randomUUID();
  service.profileTable.set(otherId, { name: "plain", singleSessionHost: false });
  assert.equal(service.singleSessionConnectNote(undefined), "", "quick connects never carry the note");
  assert.equal(service.singleSessionConnectNote(otherId), "", "an unflagged profile never carries the note");
  assert.equal(service.singleSessionConnectNote(profileId), "", "no live twin, no note");
  service.connections.set("conn-live-1", { id: "conn-live-1", profileId, dead: false, closing: false });
  const note = service.singleSessionConnectNote(profileId);
  assert.ok(note.includes("单会话主机"), "the flagged profile with a live twin gets the guidance");
  assert.ok(note.includes("connection_id"), "the note points at the borrow flow");
});

test("single-session chain: a failed connect under a flagged profile carries the note", async () => {
  const service = makeService();
  const profileId = randomUUID();
  service.profileTable = new Map([[profileId, { name: "manjaro-test", host: "192.168.5.101", port: 22, singleSessionHost: true }]]);
  service.connections.set("conn-live-1", { id: "conn-live-1", profileId, dead: false, closing: false });
  service.connectClient = async () => { throw new Error("All authentication methods failed"); };
  service.connectFailureGuidance = () => "";
  const outcome = await service.connectInternal({
    name: "manjaro-test", host: "192.168.5.101", port: 22, username: "gamer",
    auth: { password: "nope" }, hostKeyMode: "accept-new"
  }, profileId, OWNER);
  assert.equal(outcome.ok, false);
  assert.ok(outcome.error.message.includes("单会话主机"), "the failure message carries the single-session guidance");
});

test("single-session chain: a successful connect copies the flag onto the record", async () => {
  const service = makeService();
  const profileId = randomUUID();
  service.profileTable = new Map([[profileId, { name: "manjaro-test", host: "192.168.5.101", port: 22, singleSessionHost: true }]]);
  service.connectClient = async () => ({ ok: true });
  service.attachTransportHandlers = () => {};
  const outcome = await service.connectInternal({
    name: "manjaro-test", host: "192.168.5.101", port: 22, username: "gamer",
    auth: { password: "x" }, hostKeyMode: "accept-new"
  }, profileId, OWNER);
  assert.equal(outcome.ok, true);
  const record = service.connections.get(outcome.value.connectionId);
  assert.equal(record.restrictedHost, true, "the live record carries the flag for the panel rows");
});

test("idle recovery: the sweep releases idle holders' leases and wakes waiters", async () => {
  const service = makeService({ allowBorrow: true, timeoutMs: 60_000 });
  const scope = service.agentScope();
  await service.acquireBorrow(CONN, BORROWER, { command: "echo sweep" });
  scope.setWorking(BORROWER, true);
  assert.equal(scope.acquireLease(CONN, BORROWER, { maxHoldMs: 600_000 }) !== null, true, "the borrower takes the lease");
  scope.setWorking(BORROWER, false);
  // A different agent's call site runs the sweep (allowBorrow=true keeps
  // this trigger call from parking on the panel).
  await service.acquireBorrow(CONN, OTHER, { command: "echo trigger" });
  service.maybeReleaseIdleLeases();
  assert.equal(scope.leaseOf(CONN), undefined, "the idle holder's lease is gone");
  assert.equal(service.usageLog.list().some((item) => item.kind === "lease-released" && item.agentKey === BORROWER), true, "the sweep logs the release");
});

test("idle recovery: working holders keep their lease, idle ones let go", () => {
  const service = makeService();
  const scope = service.agentScope();
  scope.setWorking(BORROWER, true);
  assert.equal(scope.acquireLease(CONN, BORROWER, { maxHoldMs: 600_000 }) !== null, true);
  scope.setWorking(OWNER, true);
  assert.equal(scope.acquireLease(CONN2, OWNER, { maxHoldMs: 600_000 }) !== null, true, "any agent-shaped key may hold a lease");
  service.maybeReleaseIdleLeases();
  assert.equal(scope.leaseOf(CONN)?.holder, BORROWER, "a working holder keeps the lease");
  assert.equal(scope.leaseOf(CONN2)?.holder, OWNER, "the sweep never releases a working holder's lease");
  scope.setWorking(BORROWER, false);
  service.maybeReleaseIdleLeases();
  assert.equal(scope.leaseOf(CONN), undefined, "once idle, the sweep releases the lease");
  assert.equal(scope.leaseOf(CONN2)?.holder, OWNER, "the still-working second holder keeps its lease");
});
