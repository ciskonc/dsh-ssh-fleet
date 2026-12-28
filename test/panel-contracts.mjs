/**
 * Multi-agent connection ownership, step two — the panel contract surface
 * (docs/working/多Agent连接归属第二步实施提纲.md, 环节 H).
 *
 * What must hold:
 * - agentsList: the panel's target-agent picker data (roots first, running
 *   marked, subagents labelled);
 * - setDefaultConnectionForAgent: the 连接行 ⌖ button — agent required, live
 *   connection required, pointing at a FOREIGN connection never adopts the
 *   owner record (borrowed:true), pointing at an unowned one adopts as
 *   usual (borrowed:false);
 * - connectionScopeFields: the live badges' data — borrowers (whole
   permission life, decision 6①), revoking, lease held, queue depth with
 *   the first three waiter labels (decision 6⑧);
 * - the agent-default path inside resolveConnection passes the SAME borrow
 *   gate as the explicit id path (closing the "point at someone else's
 *   default" bypass);
 * - scope.setDefaultConnectionUnowned never changes ownership while
 *   setDefaultConnection keeps its adopt-if-unowned semantics;
 * - no placeholder copy survives in the sources (占位文案退役).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import SshOpsService from "../src/index.js";
import { createAgentScope } from "../src/agent-scope.js";

const OWNER = "owner-session-0001";
const STRANGER = "stranger-session-0001";
const CONN = "conn-aaaaaaaa";
const CONN2 = "conn-bbbbbbbb";

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

/** Service stub with exactly what the panel RPCs touch; no host runtime. */
function makePanelService({ registry = new Map() } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)], [CONN2, connection(CONN2)]]);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.borrowWaits = new Map();
  service.leaseKicks = new Map();
  service.usageCalls = [];
  service.usageLog = {
    record: (entry) => { service.usageCalls.push(entry); },
    list: () => []
  };
  service.profileTable = {
    get: () => undefined,
    entries: () => [][Symbol.iterator]()
  };
  service.ctx = {
    agents: registry,
    credentials: { describe: async () => ({ configured: false }) }
  };
  return service;
}

function makeRegistry(entries) {
  const map = new Map();
  for (const [id, { header, status }] of Object.entries(entries)) {
    map.set(id, { session: { header }, status: status ?? "idle" });
  }
  return map;
}

// ── agentsList: roots first, running marked, subagents labelled ──────────────
{
  const registry = makeRegistry({
    [STRANGER]: { header: { origin: "conversation" }, status: "idle" },
    "sub-agent-0001": { header: { origin: "subagent", parentSession: STRANGER }, status: "running" },
    [OWNER]: { header: { origin: "conversation" }, status: "running" }
  });
  const service = makePanelService({ registry });
  const { ok, value } = await service.agentsList();
  assert.equal(ok, true);
  assert.equal(value.agents.length, 3);
  assert.deepEqual(value.agents.map((row) => row.agentKey), [OWNER, STRANGER, "sub-agent-0001"], "roots first, then subagents; running before idle within roots");
  assert.equal(value.agents[0].running, true);
  assert.equal(value.agents[2].isSubagent, true);
  assert.match(value.agents[0].label, /^agent-/);
}

{
  const service = makePanelService({ registry: new Map() });
  const { ok, value } = await service.agentsList();
  assert.equal(ok, true);
  assert.deepEqual(value.agents, [], "empty registry yields an empty list, not a crash");
}

// ── setDefaultConnectionForAgent: the ⌖ button contract ──────────────────────
{
  const service = makePanelService();
  const result = await service.setDefaultConnectionForAgent({ agentKey: null, connectionId: CONN });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "agent-required");
}

{
  const service = makePanelService();
  const result = await service.setDefaultConnectionForAgent({ agentKey: STRANGER, connectionId: "conn-missing" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "no-connection");
}

{
  const service = makePanelService();
  service.connections.get(CONN).dead = true;
  const result = await service.setDefaultConnectionForAgent({ agentKey: STRANGER, connectionId: CONN });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-lost");
}

{
  // Unowned connection: the point adopts ownership like any agent-opened one.
  const service = makePanelService();
  const result = await service.setDefaultConnectionForAgent({ agentKey: STRANGER, connectionId: CONN });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { agentKey: STRANGER, connectionId: CONN, borrowed: false });
  const scope = service.agentScope();
  assert.equal(scope.ownerOf(CONN), STRANGER, "unowned: pointing adopts the owner record");
  // logUsage always records the command slot (undefined when absent) — the
  // ring entry shape is uniform for every event kind.
  assert.deepEqual(service.usageCalls, [{ kind: "default-set", agentKey: STRANGER, connectionId: CONN, command: undefined, source: "panel" }]);
}

{
  // Foreign-owned connection: pointing is not using — the owner record stays,
  // the agent merely defaults at it and borrows on the next call.
  const service = makePanelService();
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  const result = await service.setDefaultConnectionForAgent({ agentKey: STRANGER, connectionId: CONN });
  assert.equal(result.ok, true);
  assert.equal(result.value.borrowed, true);
  assert.equal(scope.ownerOf(CONN), OWNER, "a foreign owner is never displaced by pointing");
  assert.equal(scope.defaultConnectionOf(STRANGER), CONN, "the stranger's default does point at the foreign connection");
}

// ── resolveConnection: the agent-default path passes the borrow gate ─────────
{
  // The stranger's default points at OWNER's connection while borrowing is
  // off: the default path must land on borrow-required, not slip through.
  const service = makePanelService();
  service.allowBorrow = false;
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnectionUnowned(STRANGER, CONN);
  const resolved = service.resolveConnection(null, STRANGER);
  assert.equal(resolved.ok, false);
  assert.equal(resolved.error.code, "borrow-required", "the agent-default path is gated like the explicit-id path");
  assert.equal(resolved.error.connectionId, CONN);
}

{
  // The owner's own default resolves clean without any gate noise.
  const service = makePanelService();
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnection(OWNER, CONN);
  const resolved = service.resolveConnection(null, OWNER);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.connectionId, CONN);
}

// ── connectionScopeFields: badge data for the whole permission life ──────────
{
  const service = makePanelService();
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.requestPermission(STRANGER, CONN, { at: Date.now(), commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-1", at: Date.now(), direct: true });
  scope.enqueueQueue(CONN, STRANGER, { at: Date.now(), deadline: Date.now() + 60_000, commandDigest: "ls" });
  const fields = service.connectionScopeFields(CONN);
  assert.deepEqual(fields.borrowers, [{ agentKey: STRANGER, label: scope.allPermissions()[0] ? service.shortAgentLabel(STRANGER) : "", revoking: false }]);
  assert.equal(fields.leaseHeld, undefined, "no lease yet — no badge");
  assert.deepEqual(fields.queue, { depth: 1, waiters: [service.shortAgentLabel(STRANGER)] });

  // Gentle revocation flips both the borrower chip and the revoking flag.
  scope.beginPermissionRevocation(STRANGER, CONN, { at: Date.now() });
  const revoking = service.connectionScopeFields(CONN);
  assert.equal(revoking.borrowers[0].revoking, true);
  assert.equal(revoking.leaseRevoking, true);
}

{
  // 0.6.4: once a revocation completes, the connection carries no borrower
  // badge any more. Before it the permission stayed `revoking` forever and the
  // panel read "Revoking…" for good.
  const service = makePanelService();
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.requestPermission(STRANGER, CONN, { at: Date.now(), commandDigest: "ls" });
  scope.grantPermission(STRANGER, CONN, { source: "operator", fingerprint: "fp-2", at: Date.now() });
  assert.equal(service.connectionScopeFields(CONN).borrowers.length, 1, "a live borrower shows on the connection");
  assert.equal((await service.borrowRevoke({ agentKey: STRANGER, connectionId: CONN })).ok, true);
  assert.equal(service.connectionScopeFields(CONN).borrowers, undefined, "the badge is gone once the revocation completed");
  assert.equal(scope.rawPermissionOf(STRANGER, CONN).status, "revoked");
  assert.equal(service.borrowPermissionSummaries().find((row) => row.agentKey === STRANGER && row.connectionId === CONN)?.status, "revoked", "the ledger row, when listed, says revoked");
}

{
  // Queue depth with only the first three waiter labels (decision 6⑧).
  const service = makePanelService();
  const scope = service.agentScope();
  const names = ["agent-1-aaaa", "agent-2-bbbb", "agent-3-cccc", "agent-4-dddd"];
  names.forEach((name, index) => {
    scope.enqueueQueue(CONN, name, { at: Date.now() + index, deadline: Date.now() + 60_000, commandDigest: "ls" });
  });
  const fields = service.connectionScopeFields(CONN);
  assert.equal(fields.queue.depth, 4);
  assert.equal(fields.queue.waiters.length, 3);
}

// ── scope-level semantics: adopt vs point ─────────────────────────────────────
{
  const scope = createAgentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnection(STRANGER, CONN);
  assert.equal(scope.ownerOf(CONN), OWNER, "setDefaultConnection no longer steals ownership (step two H fix)");
  assert.equal(scope.defaultConnectionOf(STRANGER), CONN);
  scope.setDefaultConnectionUnowned(STRANGER, CONN2);
  assert.equal(scope.ownerOf(CONN2), null, "setDefaultConnectionUnowned never claims the owner record");
  assert.equal(scope.defaultConnectionOf(STRANGER), CONN2);
}

// ── 0.6.2: ownership card and default-target picker contract ─────────────────
{
  const api = await readFile(new URL("../src/client/api.js", import.meta.url), "utf8");
  assert.match(api, /ownershipPendingList\s*\(/, "client/api.js exposes ownershipPendingList");
  assert.match(api, /ownershipConfirm\s*\(/, "client/api.js exposes ownershipConfirm");

  const panel = await readFile(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(panel, /function OwnershipCard/, "the panel defines the OwnershipCard component");
  assert.match(panel, /data-dsh-ssh-fleet-ownership-pending/, "the ownership card carries its data marker");
  assert.match(panel, /defaultTargetPicker/, "the default-target picker state exists");
  assert.equal(
    panel.includes("无法确定目标 Agent：当前没有正在工作的对话"),
    false,
    "the old working-probe copy is retired (zero/multiple candidates now open the picker)"
  );
}

// ── the placeholder copy is retired (占位文案退役) ─────────────────────────────
{
  const sources = [
    "../src/index.js",
    "../src/tools/ssh-session.js",
    "../src/descriptors.js",
    "../src/client/SshPanel.jsx",
    "../src/client/SshResources.jsx"
  ];
  for (const path of sources) {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    assert.equal(text.includes("后续版本开放"), false, `${path} still carries the retired placeholder copy`);
    assert.equal(text.includes("后续版本提供"), false, `${path} still carries the retired placeholder copy`);
  }
}

// ── W4: the reuse borrow card discloses what is being approved ───────────────
{
  const panel = await readFile(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(panel, /entry\.sharedTerminal === true/, "the borrow card reads the shared-terminal flag");
  assert.match(panel, /entry\.reuseRequest === true/, "the borrow card reads the reuse-request flag");
  // The disclosure must name BOTH halves of sharing a physical connection:
  // reading the terminal history AND writing into the interactive terminals.
  const service = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(service, /sharedTerminal: record\.sharedTerminal === true/, "the pending summary carries the shared-terminal flag");
  assert.match(service, /reuseRequest: record\.reuseRequest === true/, "the pending summary carries the reuse-request flag");
  const at = panel.indexOf("sharedTerminal && !shared");
  const card = panel.slice(at, at + 2_000);
  assert.match(card, /历史输出与后续输出/, "the card discloses that the terminal history and the following output are readable");
  assert.match(card, /交互终端上输入内容/, "the card discloses that the interactive terminals can be written to");
}

console.log("step-two H panel contracts (agentsList, set-default pointing, badges, gates, copy) all passed");
