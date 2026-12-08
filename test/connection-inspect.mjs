/**
 * ssh_inspect — ownership diagnosis (0.6.4).
 *
 * Why this tool exists: ownership is recorded per conversation session, so a
 * forked, rewound or resumed session inherits the transcript but not the
 * connections named in it. On 2026-12-09 such a session used its parent's
 * connection id from history, was pushed blind into the borrow flow, and the
 * operator's approval dropped a reminder that poisoned the parent session.
 * ssh_inspect answers, before any call is made: who owns a connection, who
 * the caller is, what using it would do, and what to do next.
 *
 * What must hold:
 * - it is strictly read-only: no permission is granted or requested, no
 *   reminder is injected, ownership and defaults do not move;
 * - a seeded (rewind/fork) session is told that transcript connection ids
 *   are not inherited;
 * - EVERY return branch conforms to the tool's real registered output schema
 *   — the host validates the result against it before the model sees it, so
 *   a mismatch fails the call (the 0.6.4 robustness pass found `permission`
 *   and `borrow` declared non-nullable while the service returns null);
 * - the borrow outlook agrees with acquireBorrow: when it says the call
 *   waits for the operator, acquireBorrow really parks, and when it says the
 *   request is capped, acquireBorrow really refuses;
 * - the tool is registered and stays visible in every session.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import SshOpsService from "../src/index.js";
import { CORE_TOOLS } from "../src/progressive-disclosure.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";

// Real session ids end in hex, so the short agent labels keep the real format.
const OWNER = "owner-session-aaaa0001";
const STRANGER = "stranger-session-bbbb0002";
const CONN = "conn-aaaaaaaa";
const OWN = "conn-ownbbb";

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, sessions: new Set(), ...overrides };
}

/** A service stub with two live agents: OWNER owns CONN, STRANGER owns OWN. */
function makeService({ header = {}, allowBorrow = false, timeoutMs = 300_000 } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)], [OWN, connection(OWN, { host: "10.0.0.9" })]]);
  service.allowBorrow = allowBorrow;
  service.borrowRequestTimeoutMs = timeoutMs;
  service.borrowDeadConnections = new Set();
  service.borrowWaits = new Map();
  service.isConversationRootIdle = () => false;
  service.logUsage = () => {};
  service.injections = [];
  const strangerAgent = { session: { header }, inject(input) { service.injections.push(input); } };
  const ownerAgent = { session: { header: { isSeeded: false } }, inject(input) { service.injections.push(input); } };
  service.ctx = { agents: new Map([[STRANGER, strangerAgent], [OWNER, ownerAgent]]) };
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnection(OWNER, CONN);
  scope.setDefaultConnection(STRANGER, OWN);
  return service;
}

/** The tool's schema as the real registration hands it to the host. */
function registeredOutputSchema(name) {
  const tools = [];
  registerSshSessionTools({ tools: { register(tool) { tools.push(tool); } } }, Object.create(SshOpsService.prototype));
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool?.output?.schema, `${name} is registered with an output schema`);
  return tool.output.schema;
}

/**
 * Minimal JSON-schema checker for the subset the tool schemas use: type,
 * oneOf, properties with the dsh-tools `required: true` marker,
 * additionalProperties: false, items. Reports the exact path of a violation.
 */
function assertConforms(value, schema, path = "$") {
  if (Object.hasOwn(schema, "oneOf")) {
    const failures = schema.oneOf.map((branch) => {
      try { assertConforms(value, branch, path); return null; } catch (error) { return error.message; }
    });
    assert.equal(failures.filter((failure) => failure === null).length, 1, `${path} must match exactly one oneOf branch; got ${JSON.stringify(value)}; failures: ${failures.join(" | ")}`);
    return;
  }
  assert.notEqual(value, undefined, `${path} is present (never undefined)`);
  const type = schema.type;
  if (type === "null") { assert.equal(value, null, `${path} is null`); return; }
  if (type === "object") {
    assert.equal(typeof value, "object", `${path} is an object`);
    assert.notEqual(value, null, `${path} is not null`);
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      if (property.required === true) assert.ok(Object.hasOwn(value, key), `${path}.${key} is present`);
      if (Object.hasOwn(value, key)) assertConforms(value[key], property, `${path}.${key}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) assert.ok(Object.hasOwn(schema.properties ?? {}, key), `${path}.${key} is declared in the schema`);
    }
    return;
  }
  if (type === "array") {
    assert.ok(Array.isArray(value), `${path} is an array`);
    value.forEach((item, index) => assertConforms(item, schema.items ?? {}, `${path}[${index}]`));
    return;
  }
  if (type === "string") assert.equal(typeof value, "string", `${path} is a string`);
  else if (type === "integer") assert.ok(Number.isInteger(value), `${path} is an integer`);
  else if (type === "boolean") assert.equal(typeof value, "boolean", `${path} is a boolean`);
}

const SCHEMA = registeredOutputSchema("ssh_inspect");

/** The diagnosis must leave every piece of borrow state exactly as it was. */
function assertNoSideEffects(service, before) {
  const scope = service.agentScope();
  const after = scope.allPermissions().map((record) => `${record.agentKey}|${record.connectionId}|${record.status}`).sort();
  assert.deepEqual(after, before, "no permission was granted, requested or revoked");
  assert.equal(service.injections.length, 0, "nobody was injected a message");
  assert.equal(scope.ownerOf(CONN), OWNER, "ownership of the foreign connection did not move");
  assert.equal(scope.defaultConnectionOf(STRANGER), OWN, "the caller's default connection did not move");
}

const permissionSnapshot = (service) => service.agentScope().allPermissions().map((record) => `${record.agentKey}|${record.connectionId}|${record.status}`).sort();
const inspect = (service, agentKey, connectionId) => { const { ok, value } = service.inspectAgentView(agentKey, connectionId); assert.equal(ok, true); assertConforms(value, SCHEMA); return value; };

// ── a seeded session is told that transcript connection ids are not inherited ─
{
  const service = makeService({ header: { isSeeded: true } });
  const before = permissionSnapshot(service);
  const value = inspect(service, STRANGER, null);
  assert.equal(value.mode, "self");
  assert.equal(value.caller.isAgent, true);
  assert.equal(value.caller.seeded, true, "the seeded flag is read off the session header");
  assert.equal(value.caller.defaultConnectionId, OWN);
  assert.deepEqual(value.ownConnections.map((own) => own.connectionId), [OWN], "the caller's own connections are listed");
  assert.ok(value.advice.some((line) => line.includes("回退或分叉")), "the fork caveat is stated");
  assert.ok(value.advice.some((line) => line.includes("ssh_inspect")), "the caller is pointed at a follow-up query");
  assertNoSideEffects(service, before);
}

// ── an unseeded session without connections is told how to get its own ──────
{
  const service = makeService();
  service.agentScope().clearDefaultConnection(STRANGER, OWN);
  const value = inspect(service, STRANGER, null);
  assert.equal(value.caller.seeded, false);
  assert.equal(value.ownConnections.length, 0);
  assert.ok(value.advice.some((line) => line.includes("还没有自己的连接")), "the no-connection guidance is given");
  assert.equal(value.advice.some((line) => line.includes("回退或分叉")), false, "no fork caveat without the seeded flag");
}

// ── the caller's own connection needs no borrow ──────────────────────────────
{
  const service = makeService();
  const before = permissionSnapshot(service);
  const value = inspect(service, STRANGER, OWN);
  assert.equal(value.mode, "connection");
  assert.equal(value.target.ownership, "self");
  assert.equal(value.target.owner, "you");
  assert.equal(value.borrow, null, "owning a connection involves no borrow");
  assert.equal(value.permission, null);
  assert.ok(value.advice.some((line) => line.includes("属于你")));
  assertNoSideEffects(service, before);
}

// ── a foreign connection: the outlook names the operator wait and the owner reminder ─
{
  const service = makeService({ timeoutMs: 120_000 });
  const before = permissionSnapshot(service);
  const value = inspect(service, STRANGER, CONN);
  assert.equal(value.target.ownership, "foreign");
  assert.match(value.target.owner, /^agent-[0-9a-f]{8}$/, "the owner is a short agent label, never a conversation title");
  assert.equal(JSON.stringify(value).includes(OWNER), false, "the owner's full session id is not disclosed");
  assert.deepEqual(value.borrow, { outcome: "needs-operator", waitsForOperator: true, maxWaitSeconds: 120, ownerNotified: true, requestCap: null });
  assert.ok(value.advice.some((line) => line.includes("最长等待约 120 秒")), "the wait bound is stated in seconds");
  assert.ok(value.advice.some((line) => line.includes("不唤醒")), "the owner-side reminder is disclosed");
  // The caller already owns a connection here, so "open your own" is not
  // repeated — that advice belongs to callers who have none (next block).
  assert.equal(value.advice.some((line) => line.includes("优先建立你自己的连接")), false, "no repeated advice for a caller who already owns a connection");
  assertNoSideEffects(service, before);
}

// ── a caller with no connection of their own is advised to open one ──────────
{
  const service = makeService();
  service.agentScope().clearDefaultConnection(STRANGER, OWN);
  const before = permissionSnapshot(service);
  const value = inspect(service, STRANGER, CONN);
  assert.equal(value.ownConnections.length, 0);
  assert.ok(value.advice.some((line) => line.includes("还没有自己的连接")), "the no-connection guidance is given");
  assert.ok(value.advice.some((line) => line.includes("优先建立你自己的连接")), "a connection of their own is recommended first");
  // This caller has no default connection on purpose, so the shared check's
  // "default did not move" clause does not apply; assert the rest by hand.
  assert.deepEqual(permissionSnapshot(service), before, "no permission was granted, requested or revoked");
  assert.equal(service.injections.length, 0, "nobody was injected a message");
  assert.equal(service.agentScope().ownerOf(CONN), OWNER, "ownership of the foreign connection did not move");
}

// ── the outlook follows the acquireBorrow decision order ─────────────────────
{
  // allowBorrow on: granted automatically, the owner still gets the reminder.
  const auto = inspect(makeService({ allowBorrow: true }), STRANGER, CONN);
  assert.deepEqual(auto.borrow, { outcome: "auto-allowed", waitsForOperator: false, maxWaitSeconds: null, ownerNotified: true, requestCap: null });

  // Same conversation and an idle root: granted automatically.
  const related = makeService({ header: { parentSession: OWNER } });
  related.isConversationRootIdle = () => true;
  assert.equal(inspect(related, STRANGER, CONN).borrow.outcome, "auto-same-conversation");
  // …but not when the root is working.
  related.isConversationRootIdle = () => false;
  assert.equal(inspect(related, STRANGER, CONN).borrow.outcome, "needs-operator");

  // A live permission: usable, nothing new is announced.
  const live = makeService();
  live.agentScope().requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  live.agentScope().grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1" });
  const liveValue = inspect(live, STRANGER, CONN);
  assert.equal(liveValue.borrow.outcome, "already-active");
  assert.equal(liveValue.borrow.ownerNotified, false);
  assert.deepEqual(liveValue.permission, { status: "active", source: "operator" });

  // The panel's gentle revocation (面板收回) is what turns a live permission
  // into "revoking"; revokePermission only settles pending requests.
  assert.equal(live.agentScope().beginPermissionRevocation(STRANGER, CONN, Date.now()), true, "the gentle revocation starts on a live permission");
  const revokingValue = inspect(live, STRANGER, CONN);
  assert.equal(revokingValue.borrow.outcome, "revoking");
  assert.equal(revokingValue.permission.status, "revoking", "permission and borrow describe one state");

  // A connection that dropped while a borrow waited: unavailable. The
  // connection object's own dead/closing flags are NOT part of that verdict
  // (acquireBorrow consults only the borrow flow's dead set).
  const dead = makeService();
  dead.borrowDeadConnections.add(CONN);
  assert.equal(inspect(dead, STRANGER, CONN).borrow.outcome, "unavailable");
  const flaggedOnly = makeService();
  flaggedOnly.connections.set(CONN, connection(CONN, { dead: true }));
  const flaggedValue = inspect(flaggedOnly, STRANGER, CONN);
  assert.equal(flaggedValue.target.connected, false, "a dead connection is reported as disconnected");
  assert.equal(flaggedValue.borrow.outcome, "unavailable", "and the outlook refuses it");
  assert.equal((await flaggedOnly.acquireBorrow(CONN, STRANGER, { command: "ls" })).error.code, "borrow-denied", "…because acquireBorrow refuses a dead connection instead of parking on it");
  assert.equal(flaggedOnly.borrowWaits.size, 0, "nothing was parked for the dead connection");

  // A request cap refuses the call outright, before any auto grant applies.
  const capped = makeService({ allowBorrow: true });
  capped.agentScope().requestPermission(STRANGER, OWN, { commandDigest: "ls" });
  const cappedValue = inspect(capped, STRANGER, CONN);
  assert.deepEqual(cappedValue.borrow, { outcome: "request-capped", waitsForOperator: false, maxWaitSeconds: null, ownerNotified: false, requestCap: "agent-cap" });
  assert.ok(cappedValue.advice.some((line) => line.includes("已有一条待批的借用申请")));
  // Three OTHER pending requests on the connection cap it for everyone else.
  const full = makeService({ allowBorrow: true });
  for (const other of ["agent-session-cccc0003", "agent-session-dddd0004", "agent-session-eeee0005"]) {
    full.agentScope().requestPermission(other, CONN, { commandDigest: "ls" });
  }
  assert.equal(inspect(full, STRANGER, CONN).borrow.requestCap, "connection-cap");
}

// ── the outlook agrees with what acquireBorrow really does ───────────────────
{
  const parked = makeService();
  // Read the outlook BEFORE the real call: once a request is parked the
  // diagnosis truthfully reports "you already have a pending request".
  assert.equal(inspect(parked, STRANGER, CONN).borrow.waitsForOperator, true, "the outlook says the call will wait for the operator");
  const real = parked.acquireBorrow(CONN, STRANGER, { command: "ls" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(parked.borrowWaits.size, 1, "acquireBorrow really parks while the operator decides");
  assert.equal(inspect(parked, STRANGER, CONN).borrow.outcome, "request-capped", "while parked, a second request would be refused as capped");
  assert.equal(parked.settleBorrowWait(`${STRANGER}\u0000${CONN}`, { granted: false, reason: "rejected" }), true, "the panel's answer releases the parked call");
  assert.equal((await real).ok, false, "a rejected request returns an honest refusal");

  const capped = makeService({ allowBorrow: true });
  capped.agentScope().requestPermission(STRANGER, OWN, { commandDigest: "ls" });
  const refusal = await capped.acquireBorrow(CONN, STRANGER, { command: "ls" });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.error.code, "borrow-request-capped", "acquireBorrow refuses a capped request outright");
  assert.equal(inspect(capped, STRANGER, CONN).borrow.outcome, "request-capped", "…and the outlook reported exactly that, not an auto grant");

  const granted = makeService();
  granted.agentScope().requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  granted.agentScope().grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1" });
  assert.equal((await granted.acquireBorrow(CONN, STRANGER, { command: "ls" })).ok, true);
  assert.equal(inspect(granted, STRANGER, CONN).borrow.outcome, "already-active");
}

// ── an expired permission does not make two calls disagree ───────────────────
{
  const service = makeService();
  const scope = service.agentScope();
  scope.requestPermission(STRANGER, CONN, { commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1", expiresAt: Date.now() - 1000 });
  const first = inspect(service, STRANGER, CONN);
  const second = inspect(service, STRANGER, CONN);
  assert.equal(first.borrow.outcome, "needs-operator", "an expired grant no longer lets the caller through");
  // "last used N ms ago" naturally differs between calls; the decision must not.
  assert.equal(second.permission.status, first.permission.status, "two calls report the same permission state (expiry is settled on the first)");
  assert.equal(second.borrow.outcome, first.borrow.outcome, "two calls report the same borrow outlook");
  assert.equal(first.permission.status, "revoked", "the permission field reports the settled state");
}

// ── unknown and unowned targets, and the panel ───────────────────────────────
{
  const service = makeService();
  const missing = inspect(service, STRANGER, "conn-nope");
  assert.equal(missing.target.exists, false);
  assert.equal(missing.target.host, undefined, "an unknown id carries coordinates of nothing");
  assert.ok(missing.advice.some((line) => line.includes("没有编号为 conn-nope")));

  const free = connection("conn-free00");
  service.connections.set(free.id, free);
  const unowned = inspect(service, STRANGER, free.id);
  assert.equal(unowned.target.ownership, "unowned");
  assert.equal(unowned.target.owner, "unowned");
  assert.equal(unowned.target.ownerWorking, null);
  assert.equal(unowned.borrow, null, "an unowned connection involves no borrow");

  const named = connection("conn-named01", { name: "lab" });
  service.connections.set(named.id, named);
  assert.equal(inspect(service, STRANGER, named.id).target.name, "lab", "an optional name is admitted by the schema");

  // The panel (no agent key) gets a neutral answer.
  const panel = inspect(service, null, CONN);
  assert.equal(panel.agentKey, null);
  assert.equal(panel.caller.isAgent, false);
  assert.equal(panel.caller.seeded, null);
}

// ── the tool is registered and always visible ────────────────────────────────
{
  const source = readFileSync(new URL("../src/tools/ssh-session.js", import.meta.url), "utf8");
  assert.match(source, /name: "ssh_inspect"/, "ssh_inspect is a registered tool");
  assert.ok(CORE_TOOLS.includes("ssh_inspect"), "ssh_inspect stays visible in every session");
  assert.ok(CORE_TOOLS.includes("ssh_list"), "the existing core tools are untouched");
}

console.log("ssh_inspect ownership diagnosis: all scenarios passed");
