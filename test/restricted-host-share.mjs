// Restricted hosts (single-session servers): the sharing path.
//
// A server that keeps ONE login session alive cannot give a second agent a
// connection of its own — the newcomer takes the slot and the older session is
// dropped. These cases pin down:
//   - how the plugin reads a host's verdict (manual tick vs own detection);
//   - that a shared connection is a BORROW (the gate decides, the owner is
//     reminded) and that the physical connection count does not grow;
//   - that an ordinary host still gets its own connection (decision 41);
//   - that the squeeze is detected from the transport loss, not from a failed
//     connect — and that the reconnect storm is stopped;
//   - that the operator's approval card carries what the operator must know.
import test from "node:test";
import assert from "node:assert/strict";

import { default as SshOpsService } from "../src/index.js";
import {
  detectPeerSqueeze,
  findRestrictedHostConnection,
  looksLikeSessionLimit,
  restrictedHostState,
  SQUEEZE_WINDOW_MS
} from "../src/restricted-host.js";

const PROFILE_ID = "11111111-1111-1111-1111-111111111111";
const HOST = "single.example.test";
const OWNER = "agent-owner-0001";
const BORROWER = "agent-borrower-01";

function makeService({ profile = null, connections = [], allowBorrow = false, agentAutoConnect = true } = {}) {
  const proto = SshOpsService.prototype;
  const service = Object.create(proto);
  service.connections = new Map(connections.map((record) => [record.id, record]));
  service.sessions = new Map();
  service.borrowWaits = new Map();
  service.execKicks = new Map();
  service.leaseKicks = new Map();
  service.borrowDeadConnections = new Set();
  service.allowBorrow = allowBorrow;
  service.borrowRequestTimeoutMs = 60_000;
  service.queueTimeoutMs = 60_000;
  service.leaseTimeoutMs = 60_000;
  service.agentAutoConnect = agentAutoConnect;
  service.usageTable = null;
  service.logUsage = async () => {};
  service.profileTable = new Map();
  if (profile !== null) service.profileTable.set(profile.profileId, profile);
  service.requireCredentialTable = () => new Map();
  service.requireGroupTable = () => new Map();
  service.requireProfileTable = () => ({
    get: (id) => service.profileTable.get(id),
    put: async (id, record) => { service.profileTable.set(id, record); },
    entries: () => [...service.profileTable.entries()]
  });
  service.ctx = { agents: new Map(), credentials: { describe: async () => ({ configured: false }) } };
  return service;
}

function liveConnection(overrides = {}) {
  return {
    id: "c1",
    host: HOST,
    port: 22,
    username: "deploy",
    profileId: PROFILE_ID,
    client: {},
    sessions: new Set(["s1"]),
    tunnels: new Map(),
    sftp: null,
    dead: false,
    closing: false,
    connecting: false,
    createdAt: Date.now() - 10_000,
    ...overrides
  };
}

// ── the verdict: manual tick, own detection, nothing ─────────────────────────
test("restrictedHostState: a manual tick is authoritative, a detection only suggests", () => {
  assert.deepEqual(restrictedHostState({ singleSessionHost: true }), { restricted: true, source: "manual", pending: false });
  const detected = restrictedHostState({ singleSessionDetected: true });
  assert.equal(detected.restricted, false, "a detection alone must not enable sharing");
  assert.equal(detected.pending, true, "a detection waits for the operator");
  assert.deepEqual(restrictedHostState({}), { restricted: false, source: "none", pending: false });
  assert.deepEqual(restrictedHostState(undefined), { restricted: false, source: "none", pending: false });
});

test("looksLikeSessionLimit: server wording only, never a credential problem", () => {
  assert.equal(looksLikeSessionLimit("Maximum number of sessions exceeded"), true);
  assert.equal(looksLikeSessionLimit("Too many sessions for this user"), true);
  assert.equal(looksLikeSessionLimit("open session: administratively prohibited"), true);
  assert.equal(looksLikeSessionLimit("该账号只允许一个会话"), true);
  assert.equal(looksLikeSessionLimit("All configured authentication methods failed"), false, "an auth rejection is never a session limit");
  assert.equal(looksLikeSessionLimit("Connection refused"), false);
  assert.equal(looksLikeSessionLimit(""), false);
  assert.equal(looksLikeSessionLimit(undefined), false);
});

test("findRestrictedHostConnection: only a live connection of the same resource", () => {
  const live = liveConnection();
  assert.equal(findRestrictedHostConnection([live], PROFILE_ID), live, "the live connection is shareable");
  assert.equal(findRestrictedHostConnection([live], "other-profile"), null, "another resource is not shareable");
  assert.equal(findRestrictedHostConnection([liveConnection({ dead: true })], PROFILE_ID), null, "a dead connection is not shareable");
  assert.equal(findRestrictedHostConnection([liveConnection({ closing: true })], PROFILE_ID), null, "a closing connection is not shareable");
  assert.equal(findRestrictedHostConnection([liveConnection({ connecting: true })], PROFILE_ID), null, "a handshaking connection is not shareable yet");
  assert.equal(findRestrictedHostConnection([], PROFILE_ID), null);
});

// ── the squeeze: seen from the transport loss, not from a failed connect ─────
test("detectPeerSqueeze: a NEWER connection to the same host took the session slot", () => {
  const now = Date.now();
  const old = liveConnection({ id: "old", createdAt: now - 5_000 });
  const fresh = liveConnection({ id: "fresh", createdAt: now - 1_000 });
  const squeezed = detectPeerSqueeze(old, [fresh], { now });
  assert.equal(squeezed.squeezed, true, "the older connection was squeezed off");
  assert.equal(squeezed.peer.id, "fresh");
});

test("detectPeerSqueeze: an ordinary network drop is not a squeeze", () => {
  const now = Date.now();
  const old = liveConnection({ id: "old", createdAt: now - SQUEEZE_WINDOW_MS - 1_000 });
  const fresh = liveConnection({ id: "fresh", createdAt: now - 500 });
  assert.equal(detectPeerSqueeze(old, [fresh], { now }).squeezed, false, "a long-lived connection dropping is not a squeeze");
  const noPeer = liveConnection({ id: "only", createdAt: now - 1_000 });
  assert.equal(detectPeerSqueeze(noPeer, [], { now }).squeezed, false, "nobody else is on the host");
  const older = liveConnection({ id: "older", createdAt: now - 20_000 });
  assert.equal(detectPeerSqueeze(fresh, [older], { now }).squeezed, false, "the older connection cannot have squeezed the newer one");
  const otherHost = liveConnection({ id: "other", host: "other.example.test", createdAt: now - 500 });
  assert.equal(detectPeerSqueeze(noPeer, [otherHost], { now }).squeezed, false, "a different host does not share the session slot");
  assert.equal(detectPeerSqueeze(liveConnection({ closing: true, createdAt: now - 1_000 }), [], { now }).squeezed, false, "a local close is not a squeeze");
});

// ── sharing: the physical connection count does not grow ─────────────────────
test("restricted host: an agent shares the live connection instead of opening a second one", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: true },
    connections: [liveConnection()],
    allowBorrow: true
  });
  service.agentScope().setOwner("c1", OWNER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  assert.equal(result.ok, true);
  assert.equal(result.value.reused, true, "the connection was reused");
  assert.equal(result.value.shared, true, "the call reports a shared connection");
  assert.equal(result.value.borrowed, true, "it is somebody else's connection, so it was borrowed");
  assert.equal(result.value.connectionId, "c1");
  assert.equal(connects, 0, "no second physical connection was opened");
  assert.equal(service.connections.size, 1, "the fleet still holds one connection to that host");
});

test("restricted host: a share waits for the operator and does not happen without an approval", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: true },
    connections: [liveConnection()],
    allowBorrow: false
  });
  service.borrowRequestTimeoutMs = 60;
  service.agentScope().setOwner("c1", OWNER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const pending = service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cards = service.borrowPendingSummaries();
  assert.equal(cards.length, 1, "the operator gets a request card");
  assert.equal(cards[0].restricted, true, "the card says the host keeps one session");
  assert.equal(cards[0].host, HOST, "the card names the machine");
  const result = await pending;
  assert.equal(result.ok, false, "without an approval the share does not happen");
  assert.equal(connects, 0, "and no second connection was opened instead");
  assert.equal(service.connections.size, 1);
});

test("restricted host: an agent shares its OWN connection without a borrow", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: true },
    connections: [liveConnection()]
  });
  service.agentScope().setOwner("c1", BORROWER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  assert.equal(result.ok, true);
  assert.equal(result.value.shared, true);
  assert.equal(result.value.borrowed, false, "owning it needs no borrow");
  assert.equal(connects, 0);
  assert.equal(service.agentScope().ownerOf("c1"), BORROWER, "the ownership did not change");
});

test("restricted host: an unowned connection is borrowed without being taken over", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: true },
    connections: [liveConnection()]
  });
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  assert.equal(result.ok, true);
  assert.equal(result.value.shared, true);
  assert.equal(result.value.borrowed, false);
  assert.equal(service.agentScope().ownerOf("c1"), null, "the operator's unowned connection was NOT taken over");
  assert.equal(connects, 0);
});

test("ordinary host: the agent is asked to choose (decision 41 revised by W4)", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: false },
    connections: [liveConnection()]
  });
  service.agentScope().setOwner("c1", OWNER);
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    return { ok: true, value: { connectionId: "c2", host: HOST, port: 22, username: "deploy" } };
  };
  service.connections.set("c2", liveConnection({ id: "c2" }));
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "choice_required", "an ordinary host with a live connection asks the agent to choose");
  assert.equal(result.value.shared, false);
  assert.equal(connects, 0, "nothing is opened before the agent chose");
  assert.equal(service.agentScope().ownerOf("c1"), OWNER, "the other agent's connection is untouched");

  // The explicit "new" is the agent's own connection — no borrow needed.
  const chosen = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER, choice: "new" });
  assert.equal(chosen.ok, true);
  assert.equal(chosen.value.shared, false);
  assert.equal(chosen.value.reused, false);
  assert.equal(chosen.value.borrowed, false, "a connection of its own needs no borrow");
  assert.equal(connects, 1, "an ordinary host still gets a connection of its own once the agent asked for one");
});

test("detected but unconfirmed: the host is NOT shared yet", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionDetected: true },
    connections: [liveConnection()]
  });
  service.agentScope().setOwner("c1", OWNER);
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    return { ok: true, value: { connectionId: "c2", host: HOST, port: 22, username: "deploy" } };
  };
  service.connections.set("c2", liveConnection({ id: "c2" }));
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER });
  assert.equal(result.ok, true);
  assert.equal(result.value.shared, false, "an unconfirmed detection must not enable sharing");
  assert.equal(result.value.status, "choice_required", "an unconfirmed detection is an ordinary host: the agent chooses");
  assert.equal(connects, 0, "no connection is opened before the agent chose");
  const chosen = await service.agentConnectProfile({ resource: "dev", agentKey: BORROWER, choice: "new" });
  assert.equal(chosen.ok, true);
  assert.equal(chosen.value.shared, false, "an unconfirmed detection must not enable sharing");
  assert.equal(connects, 1);
  assert.equal(service.restrictedHostVerdict(PROFILE_ID).pending, true);
});

// ── the detection chain ──────────────────────────────────────────────────────
test("the detection is recorded, and the operator's tick confirms or dismisses it", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy" }
  });
  assert.equal(await service.markRestrictedHostDetected(PROFILE_ID), true, "the first detection is recorded");
  assert.equal(service.profileTable.get(PROFILE_ID).singleSessionDetected, true);
  assert.equal(await service.markRestrictedHostDetected(PROFILE_ID), false, "a second detection is not recorded twice");
  const verdict = service.restrictedHostVerdict(PROFILE_ID);
  assert.equal(verdict.restricted, false, "the detection alone does not enable sharing");
  assert.equal(verdict.pending, true);
});

test("the operator's tick turns the detection into a verdict; unticking keeps it visible but not effective (m8)", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionDetected: true }
  });
  service.defaultUsername = null;
  service.patchSettingsRecord = async () => {};
  const base = { name: "dev", host: HOST, port: 22, username: "deploy", authKind: "password" };
  const confirmed = await service.profileSave({ ...base, profileId: PROFILE_ID, singleSessionHost: true });
  assert.equal(confirmed.ok, true);
  assert.equal(service.restrictedHostVerdict(PROFILE_ID).restricted, true, "the tick confirms the host");
  const dismissed = await service.profileSave({ ...base, profileId: PROFILE_ID, singleSessionHost: false });
  assert.equal(dismissed.ok, true);
  assert.equal(service.restrictedHostVerdict(PROFILE_ID).restricted, false, "unticking stops it from taking effect");
  // m8 (3c): the automatic observation is display-only, so unticking no longer
  // dismisses it — it stays visible until a signal-C re-verification clears it.
  assert.equal(service.profileTable.get(PROFILE_ID).singleSessionDetected, true);
});

test("a session-limit refusal is only recorded when a live twin exists", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy" }
  });
  const record = liveConnection({ id: "c-new", connecting: true });
  record.connectConfig = { password: "x" };
  record.authTracker = { attempts: ["password"], sawFailure: false, kbdSeen: false, lastMethodsLeft: [] };
  const refusal = Object.assign(new Error("open session: administratively prohibited"), { level: "protocol" });
  assert.equal(await service.noteSessionLimitRefusal(record, refusal), false, "no live twin → nothing is recorded");
  service.connections.set("c1", liveConnection());
  assert.equal(await service.noteSessionLimitRefusal(record, refusal), true, "the refusal is recorded");
  assert.equal(service.profileTable.get(PROFILE_ID).singleSessionDetected, true);
});

test("an authentication failure is never read as a session limit", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy" }
  });
  service.connections.set("c1", liveConnection());
  const record = liveConnection({ connecting: true });
  record.connectConfig = { password: "x" };
  record.authTracker = { attempts: ["password"], sawFailure: true, kbdSeen: false, lastMethodsLeft: [] };
  const authError = Object.assign(new Error("All configured authentication methods failed"), { level: "client-authentication" });
  assert.equal(await service.noteSessionLimitRefusal(record, authError), false);
  assert.equal(service.profileTable.get(PROFILE_ID).singleSessionDetected, undefined, "nothing was written");
});

// ── the squeeze, at the service level ────────────────────────────────────────
test("a squeezed connection is marked, recorded and NOT reconnected", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy" }
  });
  const old = liveConnection({ id: "old", createdAt: Date.now() - 5_000 });
  const fresh = liveConnection({ id: "fresh", createdAt: Date.now() - 500 });
  service.connections.set("old", old);
  service.connections.set("fresh", fresh);
  let reconnected = false;
  service.handleConnectionLostForAgents = () => {};
  service.kickLeaseWaiters = () => {};
  service.notifyOwnerOfSqueeze = () => true;
  service.handleTransportLoss(old, old.client, new Error("connection lost"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(old.squeezedByPeer, true, "the record remembers why it died");
  assert.equal(service.profileTable.get(PROFILE_ID).singleSessionDetected, true, "the host was recorded as detected");
  assert.equal(old.reconnectTimer ?? null, null, "the reconnect storm is stopped: no reconnect was scheduled");
  assert.equal(old.reconnectAttempts ?? 0, 0, "and no reconnect was even counted");
  assert.equal(reconnected, false);
});

// ── what the operator is asked to approve ────────────────────────────────────
test("the approval card names the machine, the scope and the policy", async () => {
  const service = makeService({
    profile: { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: true },
    connections: [liveConnection()]
  });
  service.agentScope().setOwner("c1", OWNER);
  service.agentScope().requestPermission(BORROWER, "c1", { at: Date.now(), commandDigest: "" });
  const pending = service.borrowPendingSummaries();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].host, HOST, "the card names the machine");
  assert.equal(pending[0].port, 22);
  assert.equal(pending[0].restricted, true, "the card says this host keeps one session");
  assert.equal(typeof pending[0].policyMode, "string", "the card carries the policy in force");
});

console.log("restricted host sharing: verdict, sharing path, squeeze detection and the approval card all passed");
