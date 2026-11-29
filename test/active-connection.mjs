// The panel's viewing pointer (multi-agent scoping, step one).
// The agent omits connection_id and the host resolves it to THAT AGENT'S OWN
// default connection. What a click moves is only which terminal the panel
// SHOWS: it must never retarget any agent's tool call (decision 8), and a
// failed click must not silently leave the operator looking at nothing.
import assert from "node:assert/strict";
import SshOpsService from "../src/index.js";

function connection(id, overrides = {}) {
  return { id, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

function makeService(records) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(records);
  service.activeConnectionId = null;
  service.agentAutoConnect = false;
  service.profileTable = { values: () => [][Symbol.iterator]() };
  return service;
}

// ── a click moves what the panel watches ──
{
  const service = makeService([["a", connection("a")], ["b", connection("b")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "b" });
  assert.equal(result.ok, true);
  assert.equal(result.value.activeConnectionId, "b");
  assert.equal(service.activeConnectionId, "b", "the panel shows the clicked pane's terminal");
}

// ── FLIP: a click never retargets an agent ──
// Before multi-agent scoping the clicked pane became "the agent's" target, so
// any click in the panel silently moved another conversation's next command
// onto a different machine. Now the click is a pure viewing pointer.
{
  const service = makeService([["a", connection("a")], ["b", connection("b")]]);
  service.agentScope().setDefaultConnection("agent-1", "a");
  service.agentScope().setDefaultConnection("agent-2", "b");
  await service.selectConnection({ connectionId: "b" });
  assert.equal((service.resolveConnection(undefined, "agent-1")).connectionId, "a", "agent-1 still targets its own default after the click");
  await service.selectConnection({ connectionId: "a" });
  assert.equal((service.resolveConnection(undefined, "agent-2")).connectionId, "b", "and agent-2 still targets its own");
  assert.equal(service.agentScope().defaultConnectionOf("agent-1"), "a", "no default was rewritten");
  assert.equal(service.agentScope().defaultConnectionOf("agent-2"), "b");
}

// ── re-selecting the pane already watched is a harmless no-op ──
{
  const service = makeService([["a", connection("a")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "a" });
  assert.equal(result.ok, true);
  assert.equal(service.activeConnectionId, "a");
}

// ── an unknown connection is refused, and the pointer survives ──
// Clearing it on a typo would leave the panel showing nothing while the
// operator believes it still shows the server they were looking at.
{
  const service = makeService([["a", connection("a")]]);
  service.activeConnectionId = "a";
  const result = await service.selectConnection({ connectionId: "gone" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "no-connection");
  assert.equal(service.activeConnectionId, "a", "a failed click must not clear what the panel watches");
}

// ── a dead or closing connection can never become the watched one ──
{
  const dead = makeService([["d", connection("d", { dead: true })]]);
  dead.activeConnectionId = "a";
  const deadResult = await dead.selectConnection({ connectionId: "d" });
  assert.equal(deadResult.ok, false);
  assert.equal(deadResult.error.code, "connection-lost");
  assert.equal(dead.activeConnectionId, "a", "an unreachable pane must not steal the pointer");

  const closing = makeService([["c", connection("c", { closing: true })]]);
  const closingResult = await closing.selectConnection({ connectionId: "c" });
  assert.equal(closingResult.ok, false);
  assert.equal(closingResult.error.code, "connection-lost");
}

// ── selecting does not disturb the connection itself ──
{
  const record = connection("a");
  const service = makeService([["a", record]]);
  await service.selectConnection({ connectionId: "a" });
  assert.equal(record.dead, false);
  assert.equal(record.closing, false);
  assert.equal(service.connections.size, 1, "selection never creates or drops a transport");
}

console.log("active connection: click moves only the viewing pointer, never an agent's target — passed");
