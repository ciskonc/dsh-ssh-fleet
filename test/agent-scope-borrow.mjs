/**
 * Multi-agent connection ownership, step two — the borrow flow
 * (docs/working/多Agent连接归属第二步实施提纲.md, 环节 B).
 *
 * What must hold:
 * - grant matrix: switch on → auto direct; switch off + same conversation +
 *   idle root → auto direct; everything else → a pending request card that
 *   suspends the caller until the panel decides (S4a's two branches);
 * - the panel decisions: 同意=授权 with a fresh fingerprint (decision 2),
 *   拒绝 wakes the caller with an honest refusal;
 * - timeout/abort withdraws the request (申请人消失自动撤申请);
 * - gentle revocation: an idle borrower is revoked at once; a running call
 *   keeps going and the revocation completes once it ends (温和收回时序;
 *   0.6.4 — before it no revocation ever completed);
 * - flipping the switch off is revoking every live permission (decision 55);
 * - the danger matrix inputs (usable permission × subagent meta) and the
 *   gate's structure carry the operator/auto split;
 * - a borrower cannot disconnect a foreign connection (capability boundary);
 * - anti-spam caps surface distinct reasons; the panel account book lists
 *   everything with display labels.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import SshOpsService from "../src/index.js";
import { createAgentScope } from "../src/agent-scope.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";

const OWNER = "owner-session-0001";
const ROOT = "root-conversation-0001";
const SUB = "sub-agent-0001";
const STRANGER = "stranger-session-0001";
const CONN = "conn-aaaaaaaa";
const CONN2 = "conn-bbbbbbbb";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

/** A service stub with exactly the borrow flow's fields; no host runtime. */
function makeBorrowService({ allowBorrow = false, timeoutMs = 60_000, registry = null } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)], [CONN2, connection(CONN2)]]);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.allowBorrow = allowBorrow;
  service.borrowRequestTimeoutMs = timeoutMs;
  service.borrowWaits = new Map();
  if (registry !== null) service.ctx = { agents: registry };
  return service;
}

/** A host-registry stub: agents keyed by session id, optional session headers. */
function makeRegistry(entries) {
  const map = new Map();
  for (const [id, { header, status }] of Object.entries(entries)) {
    map.set(id, { session: { header }, status: status ?? "idle" });
  }
  return map;
}

// ── grant matrix: switch ON grants directly (source auto) ────────────────────
{
  const service = makeBorrowService({ allowBorrow: true });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  const outcome = await service.acquireBorrow(CONN, STRANGER, { command: "ls -la /tmp" });
  assert.equal(outcome.ok, true, "switch on: the borrow is granted directly");
  const record = scope.rawPermissionOf(STRANGER, CONN);
  assert.equal(record.status, "active");
  assert.equal(record.source, "auto", "a direct grant is source auto");
  assert.equal(record.fingerprint, null, "an auto grant carries no operator fingerprint");
  assert.ok(record.commandDigest.includes("ls"), "the request card digest captures the command");
  assert.equal(scope.ownerOf(CONN), OWNER, "ownership never moves to the borrower");
}

// ── grant matrix: same conversation + idle root → auto direct ───────────────
{
  const registry = makeRegistry({
    [ROOT]: { header: {}, status: "idle" },
    [SUB]: { header: { origin: "subagent", parentSession: ROOT }, status: "running" }
  });
  const service = makeBorrowService({ allowBorrow: false, registry });
  const scope = service.agentScope();
  scope.setOwner(CONN, ROOT); // the owner IS the conversation root

  const meta = service.resolveAgentMeta(SUB);
  assert.equal(meta.isSubagent, true, "the subagent flag comes from the session header");
  assert.deepEqual(meta.ancestors, [ROOT], "the ancestor chain reaches the owner");

  const outcome = await service.acquireBorrow(CONN, SUB, { meta, command: "cat log.txt" });
  assert.equal(outcome.ok, true, "same conversation with an idle root: granted directly");
  assert.equal(scope.rawPermissionOf(SUB, CONN).source, "auto");
}

// ── grant matrix: same conversation but root busy → request card ────────────
{
  const registry = makeRegistry({
    [ROOT]: { header: {}, status: "running" },
    [SUB]: { header: { origin: "subagent", parentSession: ROOT }, status: "running" }
  });
  const service = makeBorrowService({ allowBorrow: false, registry });
  const scope = service.agentScope();
  scope.setOwner(CONN, ROOT);

  let settled = false;
  const pending = service.acquireBorrow(CONN, SUB, { command: "uptime" }).then((outcome) => {
    settled = true;
    return outcome;
  });
  await sleep(5);
  assert.equal(settled, false, "a busy root suspends the caller on the request card");
  assert.equal(scope.rawPermissionOf(SUB, CONN).status, "pending");
  assert.equal(scope.pendingReasonOf(SUB, CONN), "self-pending");

  // The panel approves: a fresh fingerprint binds this consent (decision 2).
  const approve = await service.borrowApprove({ agentKey: SUB, connectionId: CONN });
  assert.equal(approve.ok, true);
  const outcome = await pending;
  assert.equal(outcome.ok, true, "the approval wakes the suspended caller");
  const record = scope.rawPermissionOf(SUB, CONN);
  assert.equal(record.status, "active");
  assert.equal(record.source, "operator", "a panel approval is source operator");
  assert.ok(typeof record.fingerprint === "string" && record.fingerprint.length > 0, "the grant carries a consent fingerprint");

  // A second call rides the live permission without any new wait.
  const again = await service.acquireBorrow(CONN, SUB, { command: "whoami" });
  assert.equal(again.ok, true);
  assert.equal(again.borrowed, true);
}

// ── grant matrix: stranger + switch off → request card, reject wakes ────────
{
  const service = makeBorrowService({ allowBorrow: false });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  const pending = service.acquireBorrow(CONN, STRANGER, { command: "rm -rf /tmp/x" });
  await sleep(5);
  const digest = scope.rawPermissionOf(STRANGER, CONN).commandDigest;
  assert.ok(digest.length <= 80, "the card digest is capped at 80 characters");

  const reject = await service.borrowReject({ agentKey: STRANGER, connectionId: CONN });
  assert.equal(reject.ok, true);
  const outcome = await pending;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "borrow-denied");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "a rejected request is gone");
}

// ── timeout withdraws the request (申请人消失自动撤申请) ────────────────────
{
  const service = makeBorrowService({ allowBorrow: false, timeoutMs: 20 });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);

  const outcome = await service.acquireBorrow(CONN, STRANGER, { command: "pwd" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "borrow-denied");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "the stale request was withdrawn");
}

// ── gentle revocation sequence (温和收回) ─────────────────────────────────────
{
  const registry = makeRegistry({
    [ROOT]: { header: {}, status: "idle" },
    [SUB]: { header: { origin: "subagent", parentSession: ROOT }, status: "running" }
  });
  const service = makeBorrowService({ allowBorrow: false, registry });
  const scope = service.agentScope();
  scope.setOwner(CONN, ROOT);
  const meta = service.resolveAgentMeta(SUB);

  assert.equal((await service.acquireBorrow(CONN, SUB, { meta, command: "tail -f app.log" })).ok, true);

  // A borrower with nothing in flight is revoked AT ONCE (0.6.4). Before it,
  // nothing in production ever completed a revocation: the permission stayed
  // `revoking`, the panel badge read "Revoking…" forever, and this borrower
  // could never ask again.
  const revoke = await service.borrowRevoke({ agentKey: SUB, connectionId: CONN });
  assert.equal(revoke.ok, true);
  assert.equal(scope.rawPermissionOf(SUB, CONN).status, "revoked", "an idle borrower's revocation completes immediately");
  assert.equal(scope.usablePermissionOf(SUB, CONN), false, "a completed revocation is not usable");

  // A fresh borrow then follows the grant matrix again — this caller is the
  // owner conversation's own descendant with an idle root, so the matrix
  // grants DIRECTLY (auto, no card); the pending-card path is covered by the
  // stranger scenarios above and below.
  const regrant = await service.acquireBorrow(CONN, SUB, { command: "echo once-more" });
  assert.equal(regrant.ok, true, "a fresh borrow works again once the revocation completed");
  assert.equal(scope.rawPermissionOf(SUB, CONN).status, "active", "the same-conversation grant is direct again");
}

// ── gentle revocation drains a running call, then completes (0.6.4) ──────────
{
  const injected = [];
  const registry = makeRegistry({
    [OWNER]: { header: {}, status: "idle" },
    [STRANGER]: { header: {}, status: "running" }
  });
  registry.get(OWNER).inject = (message) => injected.push(message);
  const service = makeBorrowService({ allowBorrow: false, timeoutMs: 200, registry });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1" });
  const events = [];
  service.logUsage = (kind, info = {}) => { events.push(`${kind}:${info.source ?? ""}`); };
  // Tunnels on the connection: the borrower's (attributed), the owner's, and
  // one opened before attribution existed.
  const closed = [];
  service.connections.get(CONN).tunnels = new Map([
    ["t-borrower", { id: "t-borrower", kind: "dynamic", openedByAgent: STRANGER, server: { close(done) { closed.push("t-borrower"); done(); } } }],
    ["t-owner", { id: "t-owner", kind: "dynamic", openedByAgent: OWNER, server: { close(done) { closed.push("t-owner"); done(); } } }],
    ["t-legacy", { id: "t-legacy", kind: "dynamic", server: { close(done) { closed.push("t-legacy"); done(); } } }]
  ]);
  // The borrower also sits in the exec queue (not started) next to the owner.
  scope.enqueueQueue(CONN, STRANGER, { deadline: Date.now() + 60_000, commandDigest: "ls" });
  scope.enqueueQueue(CONN, OWNER, { deadline: Date.now() + 60_000, commandDigest: "ls" });

  // The borrower's ssh_exec on the owner's connection is in flight: the
  // tools/pre-execute hook registered it and tools/post-execute has not run.
  const execution = { name: "ssh_exec", arguments: { connection_id: CONN, command: "sleep 60" }, agent: { id: STRANGER }, callId: "call-1" };
  assert.equal(service.trackBorrowedCallStart(execution), true, "a call on a borrowed connection is registered");
  assert.equal(scope.borrowedCallCount(CONN, STRANGER), 1);

  assert.equal((await service.borrowRevoke({ agentKey: STRANGER, connectionId: CONN })).ok, true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoking", "the revocation waits for the running call");
  assert.deepEqual(scope.queueOf(CONN).map((entry) => entry.agentKey), [OWNER], "the borrower's queued work is cancelled, the owner's stays");

  const refused = await service.acquireBorrow(CONN, STRANGER, { command: "echo again" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "borrow-revoked", "while draining, new borrows are refused");
  // The refusal is ONE string of exactly two lines. `fail()` stores the message
  // as given: an array here reached the host's deny reason as an array and was
  // rendered "line one,line two" (found by the 0.6.4 E2E, handbook T6-5).
  assert.equal(typeof refused.error.message, "string", "the refusal message is a string, never an array");
  assert.equal(refused.error.message.split("\n").length, 2, "the refusal is two lines");
  assert.match(refused.error.message, /^你对该连接的借用已被收回[^\n]*\n这条连接归属 agent-/, "line two names the owner");
  assert.match(refused.error.message, /\n[^\n]*ssh_inspect 带 connection_id/, "line two points at the diagnosis tool");

  // The call ends: post-execute releases the entry and the revocation completes.
  assert.equal(service.finishBorrowedCall(execution), true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "the revocation completes when the last borrowed call ends");
  assert.equal(scope.borrowedCallCount(CONN, STRANGER), 0);
  assert.equal(service.finishBorrowedCall(execution), false, "releasing twice is a no-op");
  assert.equal(service.settleBorrowRevocation(STRANGER, CONN), false, "settling again changes nothing");

  // Completion bookkeeping: one revoking event, one revoked event, the
  // borrower's tunnels closed and nobody else's, and ONE notice to the owner
  // that carries the producer-owned source (the 2026-12-09 incident's rule).
  assert.deepEqual(events.filter((event) => event.startsWith("borrow-revok")), ["borrow-revoking:panel", "borrow-revoked:panel"]);
  await sleep(30);
  assert.deepEqual(closed, ["t-borrower"], "only the borrower's attributed tunnel is closed");
  assert.deepEqual([...service.connections.get(CONN).tunnels.keys()].sort(), ["t-legacy", "t-owner"]);
  assert.equal(injected.length, 1, "the owner is told once that the revocation completed");
  assert.equal(injected[0].source.kind, "plugin:dsh-ssh-fleet", "the notice declares the plugin's own source kind");
  assert.notEqual(injected[0].source.kind, "plugin");
  assert.equal(injected[0].source.form, "notice");
  assert.ok(injected[0].source.summary.length <= 120);
  const noticeText = injected[0].content.map((part) => part.text ?? "").join("");
  assert.match(noticeText, /收回借用的操作已完成/);
  assert.match(noticeText, /agent-[\w-]+ 不再持有这条连接的许可/);

  // After completion the stranger asks afresh — and the operator decides again.
  const controller = new AbortController();
  const pending = service.acquireBorrow(CONN, STRANGER, { command: "echo afresh", signal: controller.signal });
  await sleep(20);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "pending", "a fresh request is filed for the operator");
  controller.abort();
  assert.equal((await pending).ok, false, "the fresh request can still be withdrawn");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "the withdrawn request is not left pending");
}

// ── the registry only counts what a revocation must wait for (0.6.4) ────────
{
  const service = makeBorrowService({ allowBorrow: false });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnection(OWNER, CONN);
  scope.setOwner(CONN2, "someone-else-0001");
  scope.setDefaultConnection(STRANGER, CONN2);
  const hooks = {};
  registerSshSessionToolsForTest(service, hooks);
  // The registry hook is the FIRST pre-execute hook; a later one gates ssh_terminal_context.
  const pre = hooks["tools/pre-execute"][0];
  const post = hooks["tools/post-execute"][0];
  const call = (name, agentKey, args, callId) => ({ name, arguments: args, agent: { id: agentKey }, callId });
  const allow = { kind: "allow" };

  // The hook stays neutral, and a call on the caller's own connection — by
  // explicit id or by default — is not registered: nothing of the owner's drains.
  assert.equal(await pre(call("ssh_read", OWNER, { connection_id: CONN }, "own"), () => allow), allow);
  assert.equal(scope.borrowedCallCount(CONN, OWNER), 0, "a call on the caller's own connection is not registered");
  pre(call("ssh_read", OWNER, {}, "own-default"), () => allow);
  assert.equal(scope.borrowedCallCount(CONN, OWNER), 0, "nor one on the caller's own default connection");
  // Unrelated tools are never looked at.
  pre(call("bash", OWNER, { command: "ls" }, "bash-1"), () => allow);
  assert.ok(hooks["tools/pre-execute"].length >= 2 && typeof post === "function", "the registry hooks are registered alongside the existing gates");
  // A call naming a foreign connection is registered; a later hook's refusal releases it.
  const foreign = call("sftp_list", OWNER, { connection_id: CONN2 }, "foreign-1");
  await pre(foreign, () => ({ kind: "deny", reason: "policy" }));
  assert.equal(scope.borrowedCallCount(CONN2, OWNER), 0, "a call refused before its body starts leaves no entry behind");
  // A call that proceeds stays registered until post-execute releases it.
  await pre(foreign, () => allow);
  assert.equal(scope.borrowedCallCount(CONN2, OWNER), 1);
  post(foreign, { ok: true }, () => ({ kind: "accept" }));
  assert.equal(scope.borrowedCallCount(CONN2, OWNER), 0, "post-execute releases the entry");
  // The caller's own DEFAULT pointing at someone else's connection is a borrow too.
  await pre(call("ssh_read", STRANGER, {}, "stranger-default"), () => allow);
  assert.equal(scope.borrowedCallCount(CONN2, STRANGER), 1, "a foreign default connection is registered");
  post({ callId: "stranger-default" }, {}, () => ({ kind: "accept" }));
  assert.equal(scope.borrowedCallCount(CONN2, STRANGER), 0);
  // Post-execute never throws, even for a malformed execution object.
  assert.doesNotThrow(() => post(null, {}, () => ({ kind: "accept" })));
  // Panel callers (no agent) are never registered.
  assert.equal(service.trackBorrowedCallStart({ name: "ssh_exec", arguments: { connection_id: CONN2 }, callId: "panel-1" }), false);

  // A leaked entry (a call that never got its post-execute) must not keep a
  // revocation pending forever: entries older than the drain window are dropped.
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-2" });
  scope.beginBorrowedCall(CONN, STRANGER, "leaked", Date.now() - 24 * 3600_000);
  assert.equal((await service.borrowRevoke({ agentKey: STRANGER, connectionId: CONN })).ok, true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "a leaked registry entry does not block completion");
}

// ── an idle write lease is handed back; a busy one is waited for (0.6.4) ────
{
  const service = makeBorrowService({ allowBorrow: false });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-3" });
  scope.acquireLease(CONN, STRANGER, { maxHoldMs: 600_000 });
  scope.setWorking(STRANGER, true);
  assert.equal((await service.borrowRevoke({ agentKey: STRANGER, connectionId: CONN })).ok, true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoking", "a borrower that is mid-write keeps its lease until it is idle");
  assert.equal(scope.leaseHolder(CONN), STRANGER);
  assert.equal(scope.isLeaseRevoking(CONN), true, "the lease is marked for collection at its return point");
  // The write ends and the lease comes back: completion follows.
  scope.setWorking(STRANGER, false);
  assert.equal(service.returnWriteLease(CONN, STRANGER), true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "returning the lease completes the revocation");

  // An idle lease holder loses the lease as part of the revocation itself.
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-4" });
  assert.notEqual(scope.acquireLease(CONN, STRANGER, { maxHoldMs: 600_000 }), null);
  assert.equal((await service.borrowRevoke({ agentKey: STRANGER, connectionId: CONN })).ok, true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked");
  assert.equal(scope.leaseHolder(CONN), null, "an idle borrower's lease is released with the permission");
}

/** Register the tools against a bare service and capture every host hook
 * per event (several pre-execute hooks exist; the registry hook is first). */
function registerSshSessionToolsForTest(service, hooks) {
  const ctx = { tools: { register() {} }, on(name, handler) { (hooks[name] ??= []).push(handler); } };
  registerSshSessionTools(ctx, service);
}

// ── decision 55: flipping the switch off revokes everything live ─────────────
{
  const service = makeBorrowService({ allowBorrow: true });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setOwner(CONN2, OWNER);

  assert.equal((await service.acquireBorrow(CONN, STRANGER, { command: "a" })).ok, true);
  // Flip the switch off first: new asks no longer auto-grant, so this one parks.
  service.allowBorrow = false;
  const waiting = service.acquireBorrow(CONN2, SUB, { command: "b" });
  await sleep(5);

  service.revokeAllBorrowPermissions();
  const outcome = await waiting;
  assert.equal(outcome.ok, false, "a pending waiter wakes up refused");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "the live grant drains and completes at once: its borrower has nothing in flight (0.6.4)");
  assert.equal(scope.rawPermissionOf(SUB, CONN2).status, "revoked", "the pending request was withdrawn");
  assert.equal(scope.usablePermissionOf(STRANGER, CONN), false);
}

// ── decision 55 with a borrowed call still running: drain, then complete ────
{
  const service = makeBorrowService({ allowBorrow: true });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  assert.equal((await service.acquireBorrow(CONN, STRANGER, { command: "a" })).ok, true);
  const execution = { name: "ssh_exec", arguments: { connection_id: CONN, command: "sleep 5" }, agent: { id: STRANGER }, callId: "live-1" };
  assert.equal(service.trackBorrowedCallStart(execution), true);
  service.allowBorrow = false;
  service.revokeAllBorrowPermissions();
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoking", "a live grant with a call in flight drains first");
  assert.equal(service.finishBorrowedCall(execution), true);
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked", "and completes once the call has ended");
}

// ── anti-spam caps surface distinct reasons ──────────────────────────────────
{
  const scope = createAgentScope();
  assert.notEqual(scope.requestPermission("A", "c1", { at: 1 }), null, "first request files");
  assert.equal(scope.pendingReasonOf("A", "c2"), "agent-cap", "a second request from the same agent is capped");
  assert.equal(scope.requestPermission("A", "c2", { at: 2 }), null);
  assert.notEqual(scope.requestPermission("B", "c1", { at: 3 }), null, "the connection takes a second requester");
  assert.notEqual(scope.requestPermission("C", "c1", { at: 4 }), null, "the connection takes a third requester");
  assert.equal(scope.requestPermission("D", "c1", { at: 5 }), null, "a fourth pending on one connection is refused");
  assert.equal(scope.pendingReasonOf("D", "c1"), "connection-cap", "the connection cap is reported distinctly");
  assert.equal(scope.pendingReasonOf("B", "c1"), "self-pending", "the requester itself reuses its own card");
}

// ── the danger matrix (裁决 2): inputs and gate structure ────────────────────
{
  const registry = makeRegistry({
    [SUB]: { header: { origin: "subagent", parentSession: OWNER }, status: "running" }
  });
  const service = makeBorrowService({ registry });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  const meta = service.resolveAgentMeta(SUB);
  assert.equal(meta.isSubagent, true);

  scope.grantPermission(SUB, CONN, { source: "operator", fingerprint: "fp-1", direct: true, at: Date.now() });
  assert.equal(scope.permissionOf(SUB, CONN).source, "operator", "operator-source borrowers are voucher-eligible");

  scope.beginPermissionRevocation(SUB, CONN, Date.now());
  assert.equal(scope.usablePermissionOf(SUB, CONN), false, "revoking permissions stop being usable immediately");

  // The gate itself is structural: the borrow conversion and the operator/auto
  // split live in the pre-execute waterfall, before any tool body runs.
  const gate = await readFile(new URL("../src/tools/ssh-session.js", import.meta.url), "utf8");
  assert.ok(gate.includes('selected.error?.code === "borrow-required"'), "the gate converts borrow-required verdicts");
  assert.ok(gate.includes("service.acquireBorrow("), "the gate runs the borrow flow itself");
  assert.ok(gate.includes('permission.source === "operator"'), "operator-source borrowers get the voucher path");
  assert.ok(gate.includes("recordOperatorApproval(execution.callId"), "the voucher reuses the inner approval store");
  assert.ok(gate.includes("交回拥有者对话执行"), "auto-source subagents are refused with the hand-back notice");
}

// ── capability boundary: a borrower cannot disconnect ────────────────────────
{
  const service = makeBorrowService({ allowBorrow: true });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  let disconnectCalls = 0;
  service.disconnect = async () => { disconnectCalls += 1; return { ok: true, value: {} }; };

  assert.equal((await service.acquireBorrow(CONN, STRANGER, { command: "x" })).ok, true);
  const refused = await service.disconnectCurrentConnection({ connectionId: CONN, agentKey: STRANGER });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "borrow-no-disconnect", "borrowers are refused at the boundary");
  assert.equal(disconnectCalls, 0, "no disconnect reached the transport");

  const owner = await service.disconnectCurrentConnection({ connectionId: CONN, agentKey: OWNER });
  assert.equal(owner.ok, true, "the owner disconnects freely");
  assert.equal(disconnectCalls, 1);
}

// ── the panel account book (borrowList) with display labels ──────────────────
{
  const service = makeBorrowService({ allowBorrow: false });
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  const waiting = service.acquireBorrow(CONN, STRANGER, { command: "echo book" });
  await sleep(5);

  // v0.7.2: borrowList is async (it refreshes the borrowers' conversation
  // titles before assembling the pending cards).
  const book = await service.borrowList();
  assert.equal(book.ok, true);
  assert.equal(book.value.pending.length, 1);
  const entry = book.value.pending[0];
  assert.equal(entry.agentKey, STRANGER);
  assert.match(entry.agentLabel, /^agent-/, "pending cards carry a display label");
  assert.equal(entry.connectionId, CONN);
  assert.ok(entry.commandDigest.includes("echo"), "the card shows the command digest");

  await service.borrowApprove({ agentKey: STRANGER, connectionId: CONN });
  assert.equal((await waiting).ok, true);
  const after = await service.borrowList();
  assert.equal(after.value.pending.length, 0);
  assert.equal(after.value.permissions.length, 1);
  assert.equal(after.value.permissions[0].status, "active");
}

// ── resolveCallTarget passes non-borrow errors through untouched ─────────────
{
  const service = makeBorrowService({ allowBorrow: false });
  const missing = await service.resolveCallTarget("conn-zzzzzzzz", STRANGER, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "no-connection", "unknown connections are not borrow candidates");

  const panel = await service.resolveCallTarget(CONN, null, {});
  assert.equal(panel.ok, true, "the panel never borrows");

  const borrowed = await service.resolveCallTarget(CONN, STRANGER, { command: "s" });
  assert.equal(borrowed.ok, true, "switch-on makes the target resolve through the borrow flow");
  assert.equal(borrowed.connectionId, CONN);
}

console.log("agent-scope-borrow: grant matrix, panel decisions, gentle revocation, danger matrix, capability boundary, account book all passed");
