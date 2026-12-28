/**
 * Multi-agent connection ownership, step two — reminders, reconnect and
 * restart semantics (docs/working/多Agent连接归属第二步实施提纲.md, 环节 F).
 *
 * What must hold:
 * - the borrow-start reminder: one fixed template to the owner via
 *   ctx.agents.get(owner).inject (never waking), covering the auto grants
 *   AND the operator's 同意; a second acquire on a live permission does not
 *   re-announce; a missing owner degrades to silence (decision 6②);
 * - a connection lost while a borrow call waits: the caller wakes with
 *   "connection lost", the pending card is withdrawn, active permissions
 *   SURVIVE the outage (S10);
 * - reconnection stamps the surviving permissions (panel shows the
 *   re-anchor) and the ledger carries the stamp;
 * - restart semantics (decision 5, revised 2026-12-17): an agent-owned
 *   profile connection is still persisted at connect time as runtime
 *   bookkeeping, but boot clears the table — any agent may re-bind a saved
 *   server right after a restart, the owner's own teardown retires the
 *   record, and ownershipConfirm (kept for the panel's confirm surface)
 *   clears single/all pending confirmations.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import SshOpsService from "../src/index.js";
import { BORROW_REMINDER_SOURCE_KIND, ownershipDomainSpec } from "../src/index.js";
import { createUsageLog } from "../src/usage-log.js";

const OWNER = "owner-session-0001";
const SUB = "sub-owner-0001";
const STRANGER = "stranger-session-0001";
const CONN = "conn-aaaaaaaa";
const PROFILE = "profile-manjaro";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Mirror of the host's session-format v4 source admission (DSH package
 * dsh-session-format-v3-to-v4, src/message-sources.ts): a message source must
 * be an object whose `kind` is a non-empty string other than the retired
 * catch-all `plugin`. The dev dependency here is the OLDER dsh-llm 0.1.2-rc.1,
 * whose createUserMessage still accepts that wrapper — which is how the
 * 2026-12-09 owner-session poisoning slipped past 432 green tests.
 */
function assertV4MessageSource(message, note) {
  const value = message?.source;
  assert.equal(typeof value, "object", `${note}: the message carries a source object`);
  assert.equal(typeof value?.kind, "string", `${note}: source.kind is a string`);
  assert.ok(value.kind.length > 0, `${note}: source.kind is not empty`);
  assert.notEqual(value.kind, "plugin", `${note}: source.kind is not the retired catch-all plugin wrapper`);
}

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

/** An injectable agent stub: records every delivery. */
function makeInjectableAgent(status = "idle") {
  const agent = {
    status,
    injected: [],
    inject(input) { agent.injected.push(input); }
  };
  return agent;
}

/**
 * A service stub with the reminder/health/restart surface: borrow fields,
 * an ownership table spy, an optional stale-ownership set and a profile
 * table with one record.
 */
function makeRemindersService({ registry = null, stale = [], timeoutMs = 60_000 } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)]]);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.allowBorrow = false;
  service.borrowRequestTimeoutMs = timeoutMs;
  service.borrowWaits = new Map();
  service.borrowDeadConnections = new Set();
  service.execKicks = new Map();
  service.ownershipCalls = { put: [], deleted: [] };
  service.ownershipTable = {
    async put(profileId, record) { service.ownershipCalls.put.push([profileId, record]); },
    async delete(profileId) { service.ownershipCalls.deleted.push(profileId); }
  };
  service.staleOwnership = new Map(stale);
  service.profileTable = new Map([[PROFILE, { profileId: PROFILE, name: "manjaro-test", host: "192.168.5.101", port: 22, username: "gamer" }]]);
  if (registry !== null) service.ctx = { agents: registry };
  return service;
}

// ── the borrow-start reminder reaches the owner without waking it ─────────────
{
  const ownerAgent = makeInjectableAgent();
  const service = makeRemindersService();
  service.ctx = { agents: new Map([[OWNER, ownerAgent]]) };
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  service.allowBorrow = true;
  const outcome = await service.acquireBorrow(CONN, STRANGER, { command: "uptime" });
  assert.equal(outcome.ok, true, "the borrow is granted");
  assert.equal(ownerAgent.injected.length, 1, "the owner gets exactly one reminder");
  const delivered = ownerAgent.injected[0];
  assert.equal(delivered.role, "user", "the reminder is a user-role message");
  const text = delivered.content?.[0]?.text ?? "";
  assert.ok(text.includes("aaaa"), "the reminder names the connection by its short tail label");
  assert.ok(!text.includes(STRANGER), "the reminder never names the borrower's key");
  assert.ok(!text.includes("uptime"), "the reminder carries no command text");
  // Regression (2026-12-09): the reminder is admitted by session format v4.
  assertV4MessageSource(delivered, "the auto-granted reminder");
  assert.equal(delivered.source.kind, BORROW_REMINDER_SOURCE_KIND, "the reminder carries the producer's own source kind");
  assert.equal(delivered.source.form, "notice", "the reminder is declared as a one-off notice");
  assert.ok(delivered.source.summary.length <= 120, "the notice summary stays within the host bound");

  // A second acquire on the now-live permission must not re-announce.
  await service.acquireBorrow(CONN, STRANGER, { command: "uptime" });
  assert.equal(ownerAgent.injected.length, 1, "a live permission does not re-send the reminder");
}

// ── the operator's 同意 also announces the borrow ─────────────────────────────
{
  const ownerAgent = makeInjectableAgent();
  const service = makeRemindersService({ registry: new Map([[OWNER, ownerAgent]]) });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  const decided = await service.borrowApprove({ agentKey: STRANGER, connectionId: CONN });
  assert.equal(decided.ok, true, "the panel approves the request");
  assert.equal(ownerAgent.injected.length, 1, "the operator-approved borrow reminds the owner too");
  assertV4MessageSource(ownerAgent.injected[0], "the operator-approved reminder");
}

// ── a missing owner degrades to silence ──────────────────────────────────────
{
  const service = makeRemindersService({ registry: new Map() }); // owner not live
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  service.allowBorrow = true;
  const outcome = await service.acquireBorrow(CONN, STRANGER, { command: "uptime" });
  assert.equal(outcome.ok, true, "the grant itself still succeeds");
  assert.equal(service.ctx.agents.size, 0, "no agent was contacted");
}

// ── a connection lost while a borrow call waits ───────────────────────────────
{
  const service = makeRemindersService({ timeoutMs: 30_000 });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  const pending = scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  assert.equal(pending.status, "pending");
  // Park a suspended caller the way waitBorrowDecision would (borrowWaits is
  // the same registry handleConnectionLostForAgents settles).
  let settled = null;
  const waitPromise = new Promise((resolve) => {
    service.borrowWaits.set(`${STRANGER}\u0000${CONN}`, { resolve, timer: undefined, onAbort: undefined, signal: null });
  });
  void waitPromise.then((outcome) => { settled = outcome; });

  service.handleConnectionLostForAgents(CONN);
  await sleep(5);
  assert.deepEqual(settled, { granted: false, reason: "connection-lost" }, "the suspended borrow call wakes with connection-lost");
  const record = scope.rawPermissionOf(STRANGER, CONN);
  assert.equal(record.status, "revoked", "the pending card is withdrawn with the connection");

  // acquireBorrow reports the honest connection-lost refusal — immediately,
  // without parking on the dead transport.
  const denied = await service.acquireBorrow(CONN, STRANGER, { command: "ls" });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "borrow-denied");
  assert.ok(denied.error.message.includes("断开"), "the refusal names the dropped connection");

  // Once the transport is restored the flag clears and borrowing works again.
  service.borrowDeadConnections.delete(CONN);
  service.allowBorrow = true;
  const afterRestore = await service.acquireBorrow(CONN, STRANGER, { command: "ls" });
  assert.equal(afterRestore.ok, true, "after the transport is restored the borrow can be granted again");
}

// ── active permissions survive the outage; reconnect stamps them ──────────────
{
  const service = makeRemindersService();
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1" });

  service.handleConnectionLostForAgents(CONN);
  const record = scope.rawPermissionOf(STRANGER, CONN);
  assert.equal(record.status, "active", "an active permission survives the outage");
  assert.equal(record.reconnectedAt, null, "nothing stamped the permission yet");

  const marked = scope.markPermissionsReconnected(CONN, 1_700_000_000_000);
  assert.equal(marked, 1, "the live permission is stamped on reconnect");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).reconnectedAt, 1_700_000_000_000);

  // The panel ledger carries the stamp.
  const summaries = service.borrowPermissionSummaries();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].reconnectedAt, 1_700_000_000_000, "the ledger shows the re-anchor");
  // A pending permission is never stamped.
  scope.requestPermission("other-agent-1", CONN, { commandDigest: "x" });
  scope.markPermissionsReconnected(CONN, 1_700_000_100_000);
  assert.equal(scope.rawPermissionOf("other-agent-1", CONN).reconnectedAt, null, "pending records are not stamped");
}

// ── restart semantics (0.7.5): after boot's clear, any agent re-binds freely ──
{
  // Decision 5 as revised on 2026-12-17: boot clears the persisted table and
  // never repopulates `staleOwnership`, so after a restart NO agent is ever
  // refused with ownership-unconfirmed — same owner key or a stranger's.
  // (The gate branch itself is inert lazy code; the init-clear case below is
  // what makes it unreachable on the real boot path.)
  const service = makeRemindersService(); // stale: [] — the post-boot state
  service.profileConnect = async () => ({ ok: true, value: { connectionId: "conn-new-1", host: "192.168.5.101", port: 22, username: "gamer" } });
  service.openSession = async () => ({ ok: true, value: {} });
  service.connections.set("conn-new-1", connection("conn-new-1", { profileId: PROFILE }));

  // W4: the resource already has a live connection, so the agent is asked
  // first; an explicit "new" is what opens its own connection.
  const asked = await service.agentConnectProfile({ resource: PROFILE, agentKey: STRANGER });
  assert.equal(asked.ok, true);
  assert.equal(asked.value.status, "choice_required");
  const reconnected = await service.agentConnectProfile({ resource: PROFILE, agentKey: STRANGER, choice: "new" });
  assert.equal(reconnected.ok, true, "after the boot clear any agent re-binds the profile");
  assert.notEqual(reconnected.error?.code, "ownership-unconfirmed", "the ownership-unconfirmed wall is gone by design");

  // The panel path (no agentKey) connects as before and writes no record.
  const putsBefore = service.ownershipCalls.put.length;
  const panelConnect = await service.agentConnectProfile({ resource: PROFILE });
  assert.equal(panelConnect.ok, true, "the operator connects without the confirm gate");
  assert.equal(service.ownershipCalls.put.length, putsBefore, "a panel connect writes no agent ownership record");
}

// ── restart semantics: a successful agent connect persists the ownership ──────
{
  const service = makeRemindersService();
  service.profileConnect = async () => ({ ok: true, value: { connectionId: "conn-new-2", host: "192.168.5.101", port: 22, username: "gamer" } });
  service.openSession = async () => ({ ok: true, value: {} });
  service.connections.set("conn-new-2", connection("conn-new-2", { profileId: PROFILE }));

  const outcome = await service.agentConnectProfile({ resource: PROFILE, agentKey: STRANGER, choice: "new" });
  assert.equal(outcome.ok, true);
  assert.equal(service.ownershipCalls.put.length, 1, "the ownership record is persisted at connect time");
  assert.deepEqual(service.ownershipCalls.put[0][0], PROFILE);
  assert.equal(service.ownershipCalls.put[0][1].ownerKey, STRANGER);
  assert.equal(service.agentScope().ownerOf("conn-new-2"), STRANGER, "the agent owns the new connection");
  // Since v0.7.5 the record is runtime bookkeeping only: boot clears it, so a
  // stranger's re-bind after the next restart is never gated (empty map).
  const regated = await service.agentConnectProfile({ resource: PROFILE, agentKey: "another-agent-1", choice: "new" });
  assert.equal(regated.ok, true, "the persisted record no longer gates the next restart's re-bind");
}

// ── the owner's own teardown retires the record ───────────────────────────────
{
  const service = makeRemindersService({ stale: [[PROFILE, { ownerKey: STRANGER, at: "2026-12-01T00:00:00.000Z" }]] });
  service.agentScope().setOwner(CONN, STRANGER);
  service.connections.set(CONN, connection(CONN, { profileId: PROFILE }));
  let disconnects = 0;
  service.disconnect = async (disconnectRequest) => {
    disconnects += 1;
    // The real disconnect clears the scope's bookkeeping; mirror that so the
    // retire-record branch sees the owner-less connection.
    service.agentScope().forgetConnection(disconnectRequest.connectionId, Date.now());
    return { ok: true, value: { disconnected: true } };
  };

  const outcome = await service.disconnectCurrentConnection({ connectionId: CONN, agentKey: STRANGER });
  assert.equal(outcome.ok, true);
  assert.equal(disconnects, 1);
  assert.deepEqual(service.ownershipCalls.deleted, [PROFILE], "the persisted record is retired with the connection");
  assert.equal(service.staleOwnership.has(PROFILE), false, "the confirm gate no longer lists the profile");
}

// ── ownershipConfirm: single, by live connection, all, and refusal ────────────
{
  const service = makeRemindersService({ stale: [
    ["profile-a", { ownerKey: OWNER, at: "2026-12-01T00:00:00.000Z" }],
    ["profile-b", { ownerKey: SUB, at: "2026-12-01T00:01:00.000Z" }]
  ] });

  const byProfile = await service.ownershipConfirm({ profileId: "profile-a" });
  assert.equal(byProfile.ok, true);
  assert.equal(byProfile.value.remaining, 1, "one confirmation cleared one record");
  assert.deepEqual(service.ownershipCalls.deleted, ["profile-a"]);

  // By a live connection that carries the profileId.
  service.connections.set(CONN, connection(CONN, { profileId: "profile-b" }));
  const byConnection = await service.ownershipConfirm({ connectionId: CONN });
  assert.equal(byConnection.ok, true);
  assert.equal(byConnection.value.remaining, 0);

  // Unknown ids are an idempotent no-op.
  const unknown = await service.ownershipConfirm({ profileId: "profile-none" });
  assert.equal(unknown.ok, true);

  // all: true clears everything at once.
  service.staleOwnership.set("profile-c", { ownerKey: OWNER, at: "x" });
  service.staleOwnership.set("profile-d", { ownerKey: SUB, at: "y" });
  const all = await service.ownershipConfirm({ all: true });
  assert.equal(all.ok, true);
  assert.equal(all.value.remaining, 0);
  assert.equal(service.staleOwnership.size, 0);

  // No target at all is an honest refusal.
  const none = await service.ownershipConfirm({});
  assert.equal(none.ok, false);
  assert.equal(none.error.code, "ownership-no-target");
}

// ── the operator's pending list describes each stale profile ──────────────────
{
  const service = makeRemindersService({ stale: [[PROFILE, { ownerKey: OWNER, at: "2026-12-01T00:00:00.000Z" }]] });
  service.connections.set(CONN, connection(CONN, { profileId: PROFILE }));
  const listed = service.ownershipPendingList();
  assert.equal(listed.ok, true, "the pending list answers in the result envelope (0.6.2, matching borrowList)");
  const rows = listed.value.pending;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].profileId, PROFILE);
  assert.equal(rows[0].profileName, "manjaro-test");
  assert.equal(rows[0].host, "192.168.5.101");
  assert.equal(rows[0].staleOwnerLabel.includes(OWNER.slice(-8)), true);
  assert.equal(rows[0].liveConnectionId, CONN);
  assert.ok(rows[0].staleOwnerLabel.includes(OWNER.slice(-8).replace("#", "agent-")), "the stale owner is shown with the short agent label");
}

// ── the ownership domain spec is registered for the boot clear ────────────────
{
  assert.equal(ownershipDomainSpec.name, "ssh_fleet_borrow_ownership");
  assert.ok(ownershipDomainSpec.tables.ownership, "the ownership table exists");
}

// ── boot clears the persisted ownership table (0.7.5 restart auto-clear) ──────
{
  // The real Service.init against a storage stub holding two stale records:
  // after boot the table is empty and `staleOwnership` stays empty, so no
  // agent ever meets the ownership-unconfirmed wall after a restart.
  const { Service } = await import("@deepseek-ai/cordis");
  const stored = new Map([
    ["profile-x", { ownerKey: OWNER, at: "2026-12-01T00:00:00.000Z" }],
    ["profile-y", { ownerKey: SUB, at: "2026-12-01T00:01:00.000Z" }]
  ]);
  const table = {
    get: (id) => stored.get(id),
    put: (id, record) => { stored.set(id, record); },
    delete: (id) => { stored.delete(id); },
    entries: () => [...stored.entries()]
  };
  const service = Object.create(SshOpsService.prototype);
  service.config = {};
  // Field initializers (staleOwnership, usageLog, …) only run in the real
  // constructor; on a prototype shell seed the ones init touches.
  service.staleOwnership = new Map();
  service.usageLog = createUsageLog();
  service.ctx = {
    effect() {},
    inject() {},
    storageDomain: { async open(spec) {
      return { close() {}, table: () => spec === ownershipDomainSpec ? table : { get: () => undefined, put: async () => {}, delete: async () => {}, entries: () => [] } };
    } },
    tools: { register() {} }
  };
  await service[Service.init]();
  assert.equal(stored.size, 0, "boot cleared every persisted ownership record");
  assert.equal(service.staleOwnership.size, 0, "`staleOwnership` stays empty after boot — the gate never fires");
  const pending = service.ownershipPendingList();
  assert.equal(pending.ok, true);
  assert.equal(pending.value.pending.length, 0, "the panel's confirm card has nothing to show after a restart");
}

// ── profileDelete / profileDisconnect retire the ownership record (搭车小修) ───
{
  const service = makeRemindersService({ stale: [[PROFILE, { ownerKey: OWNER, at: "2026-12-01T00:00:00.000Z" }]] });
  service.requireProfileTable = () => ({
    get: (id) => id === PROFILE ? { profileId: PROFILE, name: "manjaro-test" } : undefined,
    delete: async () => {}
  });
  service.ctx = { credentials: { async unset() {} } };

  const deleted = await service.profileDelete({ profileId: PROFILE });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.value.deleted, true);
  assert.ok(service.ownershipCalls.deleted.includes(PROFILE), "profileDelete retires the persisted ownership record");
  assert.equal(service.staleOwnership.has(PROFILE), false, "and drops it from the in-memory gate map");

  const service2 = makeRemindersService({ stale: [[PROFILE, { ownerKey: OWNER, at: "2026-12-01T00:00:00.000Z" }]] });
  service2.connections.set(CONN, connection(CONN, { profileId: PROFILE }));
  service2.disconnect = async () => ({ ok: true, value: { disconnected: true } });
  const disconnected = await service2.profileDisconnect({ profileId: PROFILE });
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.value.disconnected, 1);
  assert.ok(service2.ownershipCalls.deleted.includes(PROFILE), "profileDisconnect retires the persisted ownership record");
  assert.equal(service2.staleOwnership.has(PROFILE), false, "and drops it from the in-memory gate map");
}

// ── source admission sentinel: the retired `plugin` wrapper may not return ────
// A repo-wide text scan, because the object-level checks above only cover the
// delivery paths this file exercises and the dev dsh-llm is too old to refuse
// the wrapper on its own.
{
  // Self-check first: the admission rule and the scanner must both catch the
  // retired wrapper, otherwise a green run below proves nothing.
  assert.throws(() => assertV4MessageSource({ source: { kind: "plugin", plugin: "dsh-ssh-fleet" } }, "self-check"), /retired catch-all/);
  // `kind` may be quoted or surrounded by spaces. Comment lines are skipped
  // because prose may cite the retired form (its author tripped over that
  // once). Scope: the shipped code plus the shipped scripts.
  const retiredPattern = /(?<!\w)kind["']?\s*:\s*["']plugin["']/;
  const codeLines = (text) => text.split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
  for (const sample of ['source: { kind: "plugin", plugin: "dsh-ssh-fleet" }', 'source: {kind:"plugin"}', '"kind": "plugin"', "kind : 'plugin'"]) {
    assert.ok(retiredPattern.test(codeLines(sample)), `the scanner pattern matches ${sample}`);
  }
  assert.equal(retiredPattern.test(codeLines('// wrapper { kind: "plugin", plugin: "dsh-ssh-fleet" } passes inject()\nconst fine = { kind: "user" };')), false, "a comment citing the retired form is not an offender");

  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:js|jsx|mjs|ts|tsx)$/.test(entry.name) && retiredPattern.test(codeLines(readFileSync(path, "utf8")))) offenders.push(path);
    }
  };
  for (const root of ["../src/", "../scripts/"]) walk(fileURLToPath(new URL(root, import.meta.url)));
  assert.deepEqual(offenders, [], "no source file declares the retired catch-all `plugin` message source");
}

console.log("reminders, reconnect and restart semantics: all scenarios passed");
