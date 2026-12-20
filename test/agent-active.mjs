// The v0.7.6 top-line signal: SshOpsService.connectionAgentActive decides
// whether an agent is operating on a connection right now. The panel paints a
// 2px through-line from the `agentActive` key its list() carries; the agent
// view never sees the key (tools/ssh-session.js projects rows through its own
// schema). What must hold:
//   - in-flight work lights it: an exec lease, a queued waiter, or a borrowed
//     call actually running (the SFTP / tunnel / terminal writes that never
//     take the lease);
//   - a lent connection whose borrower's agent is running lights it;
//   - the fallback lights it when the OWNER's agent is running and this is the
//     owner's default connection (the owner is about to act on its own server);
//   - a quiet connection — no lease, no queue, no borrowed call, borrower idle,
//     owner idle or not the default — stays dark.
import assert from "node:assert/strict";
import SshOpsService from "../src/index.js";

const CONN = "conn-topline";
const OTHER_CONN = "conn-other";
const OWNER = "agent-owner01";
const BORROWER = "agent-borrow01";

function makeService(ctx = undefined) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = false;
  service.profileTable = { values: () => [][Symbol.iterator]() };
  if (ctx !== undefined) service.ctx = ctx;
  return service;
}

/** A host whose listed agents carry the given running ids. */
function hostWithRunning(...runningIds) {
  return {
    agents: {
      get: (id) => ({ id, status: runningIds.includes(id) ? "running" : "idle" })
    }
  };
}

function activeGrant(service, agentKey, connectionId = CONN) {
  const record = service.agentScope().grantPermission(agentKey, connectionId, { source: "auto", direct: true });
  assert.equal(record?.status, "active", "the test harness needs a live grant to borrow with");
  return record;
}

// ── a quiet connection stays dark ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  assert.equal(service.connectionAgentActive(CONN), false, "no lease, queue, grant or running owner: no top line");
}

// ── an exec lease in flight lights it ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().acquireLease(CONN, BORROWER);
  assert.equal(service.connectionAgentActive(CONN), true, "a held exec lease is in-flight work");
}

// ── a queued waiter lights it ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().enqueueQueue(CONN, BORROWER, { deadline: Date.now() + 60_000, commandDigest: "ls" });
  assert.equal(service.connectionAgentActive(CONN), true, "a FIFO waiter means a call is queued for this connection");
}

// ── a borrowed call actually running lights it ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  activeGrant(service, BORROWER);
  service.agentScope().beginBorrowedCall(CONN, BORROWER, "call-1");
  assert.equal(service.connectionAgentActive(CONN), true, "an in-flight borrowed call (no lease) lights it");
}

// ── lent out + borrower running lights it (even with no call in flight) ──
{
  const service = makeService(hostWithRunning(BORROWER));
  service.agentScope().setOwner(CONN, OWNER);
  activeGrant(service, BORROWER);
  assert.equal(service.connectionAgentActive(CONN), true, "a live grant whose borrower agent is running reads as active");
}

// ── lent out + borrower idle stays dark ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  activeGrant(service, BORROWER);
  assert.equal(service.connectionAgentActive(CONN), false, "a grant alone, borrower idle and no call in flight, is not operating");
}

// ── a revoking grant with a call in flight still lights it ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  activeGrant(service, BORROWER);
  service.agentScope().beginBorrowedCall(CONN, BORROWER, "call-2");
  service.agentScope().beginPermissionRevocation(BORROWER, CONN);
  assert.equal(service.connectionAgentActive(CONN), true, "gentle revocation drains on in-flight calls; they still light the line");
}

// ── fallback: owner running on its own default connection ──
{
  const service = makeService(hostWithRunning(OWNER));
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().setDefaultConnection(OWNER, CONN);
  assert.equal(service.connectionAgentActive(CONN), true, "owner running + this is its default: the fallback lights it");
}

// ── fallback negative: owner running but the connection is NOT its default ──
{
  const service = makeService(hostWithRunning(OWNER));
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().setDefaultConnection(OWNER, OTHER_CONN);
  assert.equal(service.connectionAgentActive(CONN), false, "owner running on a DIFFERENT default is not operating on this one");
}

// ── fallback negative: owner idle even though it is the default ──
{
  const service = makeService(hostWithRunning());
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().setDefaultConnection(OWNER, CONN);
  assert.equal(service.connectionAgentActive(CONN), false, "an idle owner on its default is not operating");
}

// ── a host with no agents registry degrades to the in-flight signals only ──
{
  const service = makeService();
  service.agentScope().setOwner(CONN, OWNER);
  service.agentScope().setDefaultConnection(OWNER, CONN);
  assert.equal(service.connectionAgentActive(CONN), false, "no agents registry: the owner-running fallback cannot light, stays dark");
  service.agentScope().acquireLease(CONN, OWNER);
  assert.equal(service.connectionAgentActive(CONN), true, "in-flight signals need no registry and still light");
}

console.log("connectionAgentActive: lease / queue / borrowed call / borrower-running / owner-default fallback / quiet all passed");
