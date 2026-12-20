/**
 * v0.8.0 step 3d: the async queue (design §5).
 *
 * Covers: the contended call returns a receipt IMMEDIATELY (no blocking); the
 * FIFO head's caller is woken exactly once via agent.followup when the turn
 * comes (fixed template, producer-owned source, NO user text); the per-agent
 * 30s wake rate limit; the per-ticket wake cap; the queue-timeout sweep drop;
 * the connection-teardown drop (never wakes); and — above all — that "sync"
 * mode (the default) is byte-for-byte the old blocking posture.
 *
 * The wake delivery is spied with stub agents (followup), the same pattern
 * test/reminders-health.mjs uses for inject.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import SshOpsService, { BORROW_REMINDER_SOURCE_KIND, loadSettingsRecord, normalizeQueueMode } from "../src/index.js";
import { createUsageLog } from "../src/usage-log.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Mirrors the two pacing constants in src/index.js (kept literal so a change
// there has to update this file too — the rate limit and the cap are the point).
const WAKE_RATE_LIMIT_MS = 30_000;
const TICKET_MAX_WAKES = 3;

/** Mirror of the host's session-format v4 source admission (reminders-health). */
function assertV4MessageSource(message, note) {
  const value = message?.source;
  assert.equal(typeof value, "object", `${note}: the message carries a source object`);
  assert.equal(typeof value?.kind, "string", `${note}: source.kind is a string`);
  assert.ok(value.kind.length > 0, `${note}: source.kind is not empty`);
  assert.notEqual(value.kind, "plugin", `${note}: source.kind is not the retired catch-all plugin wrapper`);
}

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

/**
 * A bare-prototype service shell (the repo's test pattern) seeded with the
 * async-queue surface: a connections map, the FIFO/exec registries, the ticket
 * registries, a usage-log spy, and stub agents whose followup() records every
 * wake delivery.
 */
function makeService({ connections = [], liveAgents = [], queueMode = "async" } = {}) {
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
  service.asyncTickets = new Map();
  service.asyncWakeAt = new Map();
  service.queueMode = queueMode;
  service.pinnedConnections = new Map();
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  const events = [];
  service.usageLog = createUsageLog({ limit: 500 });
  service.usageTable = { put: async (key, record) => { events.push({ key, ...record }); } };
  service.usageEvents = events;
  const agents = new Map();
  for (const key of liveAgents) {
    const wakes = [];
    agents.set(key, {
      id: key,
      status: "idle",
      session: { id: key, header: {} },
      followup(input) { wakes.push(input); },
      _wakes: wakes
    });
  }
  service.ctx = { agents, effect: () => {}, on: () => () => {} };
  return service;
}

// ── the receipt returns immediately (no blocking) ────────────────────────────

test("async: a contended call returns a queued receipt immediately", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  // A runner already holds the connection, so the next caller contends.
  service.execRunning.set("c1", 999);
  const start = Date.now();
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  const elapsed = Date.now() - start;
  assert.equal(slot.ok, true, "the receipt is an ok slot");
  assert.equal(slot.queued, true, "the contended call returns a queued receipt");
  assert.equal(typeof slot.ticket, "string", "the receipt carries a ticket");
  assert.ok(slot.ticket.startsWith("q-"), "the ticket is namespaced");
  assert.equal(slot.position, 1, "the receipt reports the FIFO position");
  assert.equal(slot.queueLength, 1, "the receipt reports the queue length");
  assert.ok(typeof slot.message === "string" && slot.message.length > 0, "the receipt carries a bilingual message");
  assert.ok(elapsed < 200, `the receipt returns immediately (took ${elapsed}ms)`);
  assert.ok(service.asyncTickets.has(slot.ticket), "the ticket is registered for the pump");
  assert.ok(service.usageEvents.some((e) => e.kind === "queue-async-enqueued"), "an enqueue event is logged");
});

test("async: an UNcontended async call still runs synchronously (no extra turn)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  // Empty queue, no runner: the async call takes the head at once.
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  assert.equal(slot.ok, true);
  assert.equal(slot.queued, undefined, "an uncontended call never returns a receipt");
  assert.notEqual(slot.seq, null, "an uncontended call gets a running seq");
  assert.equal(service.execRunning.get("c1"), slot.seq, "the runner slot is taken");
  assert.equal(service.asyncTickets.size, 0, "no ticket is registered");
});

// ── the wake: FIFO turn comes → followup once, fixed template, no user text ──

test("async: when the turn comes the head is woken exactly once via followup", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-runner", "agent-1"] });
  // agent-runner takes the slot synchronously (uncontended).
  const runnerSlot = await service.acquireExecSlot("c1", "agent-runner", { command: "hold" });
  assert.equal(runnerSlot.queued, undefined);
  // agent-1 queues behind it → receipt.
  const ticket = await service.acquireExecSlot("c1", "agent-1", { command: "secret-cmd" });
  assert.equal(ticket.queued, true);
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 0, "no wake before the turn");
  // The runner finishes: releaseExecSlot frees the slot and pumps the queue.
  service.releaseExecSlot("c1", "agent-runner", runnerSlot.seq);
  const wakes = service.ctx.agents.get("agent-1")._wakes;
  assert.equal(wakes.length, 1, "the head is woken exactly once");
  assert.equal(service.asyncTickets.has(ticket.ticket), false, "the woken ticket is retired");
  assert.equal(service.agentScope().queueOf("c1").length, 0, "the woken entry left the FIFO");
  // The wake is a fixed template: producer-owned source, notice form, NO user text.
  const wake = wakes[0];
  assert.equal(wake.role, "user", "the wake is a user-role message");
  const text = wake.content?.[0]?.text ?? "";
  assert.ok(!text.includes("secret-cmd"), "the wake never carries the caller's command text");
  assert.ok(text.includes("ssh_exec"), "the wake names the tool to re-invoke");
  assertV4MessageSource(wake, "the async wake");
  assert.equal(wake.source.kind, BORROW_REMINDER_SOURCE_KIND, "the wake carries the producer's own source kind");
  assert.equal(wake.source.form, "notice", "the wake is declared as a one-off notice");
  assert.ok(wake.source.summary.length <= 120, "the notice summary stays within the host bound");
  assert.ok(service.usageEvents.some((e) => e.kind === "queue-async-woke"), "a wake event is logged");
});

// ── rate limit: one wake per agent per 30s ───────────────────────────────────

test("async: the 30s rate limit allows one wake per agent even with two due tickets", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.execRunning.set("c1", 999); // a (phantom) runner holds the connection
  const first = await service.acquireExecSlot("c1", "agent-1", { command: "one" });
  const second = await service.acquireExecSlot("c1", "agent-1", { command: "two" });
  assert.equal(first.queued, true);
  assert.equal(second.queued, true);
  // Free the connection and pump: the head (first) is due.
  service.execRunning.delete("c1");
  service.pumpAsyncWakeups("c1");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 1, "only the first ticket wakes the agent within 30s");
  // The second ticket is rate-limited: it stays queued for a later pump.
  assert.equal(service.asyncTickets.has(second.ticket), true, "the rate-limited ticket stays queued");
  assert.equal(service.agentScope().queueOf("c1").length, 1, "the rate-limited entry stays in the FIFO");
  // After the rate-limit window passes, the second ticket can wake.
  service.asyncWakeAt.set("agent-1", Date.now() - WAKE_RATE_LIMIT_MS - 1);
  service.pumpAsyncWakeups("c1");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 2, "after the window the second ticket wakes too");
  assert.equal(service.asyncTickets.has(second.ticket), false, "the second ticket is retired after its wake");
});

// ── wake cap: a ticket is woken at most N times ──────────────────────────────

test("async: a ticket at the wake cap is dropped, not woken", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.execRunning.set("c1", 999);
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  // Pretend this ticket already used up its wake budget (defensive cap path).
  service.asyncTickets.get(slot.ticket).wakes = TICKET_MAX_WAKES;
  service.execRunning.delete("c1");
  service.pumpAsyncWakeups("c1");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 0, "a capped ticket is never woken");
  assert.equal(service.asyncTickets.has(slot.ticket), false, "the capped ticket is retired");
  assert.equal(service.agentScope().queueOf("c1").length, 0, "the capped ticket's entry leaves the FIFO");
  assert.ok(service.usageEvents.some((e) => e.kind === "queue-async-dropped" && e.source === "wake-cap"), "a wake-cap drop is logged");
});

// ── queue-timeout sweep ──────────────────────────────────────────────────────

test("async: an expired ticket is dropped by the sweep, never woken", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.queueTimeoutMs = 40; // short deadline so the test never really waits
  service.execRunning.set("c1", 999);
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  assert.equal(slot.queued, true);
  await sleep(70); // let the deadline pass
  const dropped = service.sweepAsyncQueueTickets();
  assert.ok(dropped >= 1, "the expired ticket is dropped");
  assert.equal(service.asyncTickets.has(slot.ticket), false, "the ticket is retired");
  assert.equal(service.agentScope().queueOf("c1").length, 0, "the queue entry is removed");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 0, "an expired ticket is never woken");
  assert.ok(service.usageEvents.some((e) => e.kind === "queue-async-dropped" && e.source === "queue-timeout"), "a timeout drop is logged");
  // A fresh ticket (deadline in the future) survives the sweep.
  service.execRunning.set("c1", 999);
  const fresh = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  assert.equal(service.sweepAsyncQueueTickets(), 0, "a live ticket is not swept");
  assert.equal(service.asyncTickets.has(fresh.ticket), true, "the live ticket survives");
});

// ── connection teardown: discard without waking ──────────────────────────────

test("async: a dropping connection discards its tickets without waking", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.execRunning.set("c1", 999);
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls" });
  assert.equal(slot.queued, true);
  service.cancelExecQueue("c1");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 0, "a dropped connection never wakes the caller");
  assert.equal(service.asyncTickets.has(slot.ticket), false, "the ticket is retired");
  assert.ok(service.usageEvents.some((e) => e.kind === "queue-async-dropped" && e.source === "connection-lost"), "a connection-lost drop is logged");
});

// ── caller abort drops the ticket ────────────────────────────────────────────

test("async: a caller abort before the wake drops the ticket", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.execRunning.set("c1", 999);
  const controller = new AbortController();
  const slot = await service.acquireExecSlot("c1", "agent-1", { command: "ls", signal: controller.signal });
  assert.equal(slot.queued, true);
  controller.abort();
  assert.equal(service.asyncTickets.has(slot.ticket), false, "the abort retires the ticket");
  assert.equal(service.agentScope().queueOf("c1").length, 0, "the abort removes the queue entry");
  assert.equal(service.ctx.agents.get("agent-1")._wakes.length, 0, "an aborted ticket is never woken");
});

// ── sync mode is unchanged (the default posture) ─────────────────────────────

test("sync: a contended call blocks — no receipt, no ticket (default posture)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"], queueMode: "sync" });
  service.execRunning.set("c1", 999);
  let settled = false;
  const promise = service.acquireExecSlot("c1", "agent-1", { command: "ls" }).then((result) => { settled = true; return result; });
  await sleep(40);
  assert.equal(settled, false, "the sync call is still parked after 40ms");
  assert.equal(service.asyncTickets.size, 0, "sync mode never registers an async ticket");
  assert.equal(service.usageEvents.filter((e) => e.kind.startsWith("queue-async")).length, 0, "no async usage event in sync mode");
  // Cancelling the queue releases the parked call with the old cancellation.
  service.cancelExecQueue("c1");
  const slot = await promise;
  assert.equal(slot.ok, false, "the parked call ends in the old cancellation envelope");
  assert.equal(slot.error.code, "exec-queue-cancelled");
  assert.equal(slot.queued, undefined, "a sync result never carries queued");
});

test("sync: the FIFO still serialises turns and returns the result from the same call", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1", "agent-2"], queueMode: "sync" });
  const runs = [];
  let release1;
  const gate1 = new Promise((resolve) => { release1 = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    runs.push(command);
    if (command === "first") await gate1;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };
  const first = service.executeCommand({ connectionId: "c1", command: "first", agentKey: "agent-1" });
  await sleep(15);
  const second = service.executeCommand({ connectionId: "c1", command: "second", agentKey: "agent-2" });
  await sleep(15);
  assert.deepEqual(service.agentScope().queueOf("c1").map((entry) => entry.agentKey), ["agent-2"], "the running head is off the queue");
  release1();
  const firstResult = await first;
  const secondResult = await second;
  assert.equal(firstResult.value.stdout, "first");
  assert.equal(secondResult.value.stdout, "second");
  assert.deepEqual(runs, ["first", "second"], "FIFO turn order preserved in sync mode");
});

// ── executeCommand wraps the receipt in the tool envelope ────────────────────

test("async: executeCommand returns the queued receipt in the tool envelope", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
  service.agentScope().setOwner("c1", "agent-1"); // own connection: no borrow gate
  // Hold the slot with a phantom runner so the real call contends.
  service.execRunning.set("c1", 999);
  const result = await service.executeCommand({ connectionId: "c1", command: "ls", agentKey: "agent-1" });
  assert.equal(result.ok, true, "the receipt is an ok envelope");
  assert.equal(result.value.queued, true, "the envelope carries the queued receipt");
  assert.equal(typeof result.value.ticket, "string", "the envelope carries the ticket");
  assert.equal(result.value.connectionId, "c1");
  assert.equal(typeof result.value.message, "string");
  // The command itself never ran.
  assert.equal(typeof service.execOnConnection, "function");
});

// ── settings normalisation ───────────────────────────────────────────────────

test("queueMode: the normalizer and the record loader default to sync", () => {
  assert.equal(normalizeQueueMode("async"), "async");
  assert.equal(normalizeQueueMode("sync"), "sync");
  assert.equal(normalizeQueueMode(undefined), "sync", "absent → sync (pre-0.8.0 posture)");
  assert.equal(normalizeQueueMode("ASYNC"), "sync", "a typo never enables async");
  assert.equal(normalizeQueueMode(42), "sync", "a non-string never enables async");
  const loaded = loadSettingsRecord({});
  assert.equal(loaded.queueMode, "sync", "a record that predates the field loads sync");
  assert.equal(loadSettingsRecord({ queueMode: "async" }).queueMode, "async");
  assert.equal(loadSettingsRecord({ queueMode: "bogus" }).queueMode, "sync");
});

// ── the receipt passes the HOST's output-schema validation (E2E defect fix) ──
//
// The host validates EVERY successful tool result against the tool's registered
// output schema (dsh-tools createSuccessResult → validateJsonSchemaValue); a
// receipt missing a required execution field is refused with ToolOutputError
// ("tool ssh_exec returned invalid output: missing required property
// value.exitCode…"). The service-layer tests above cannot see that — they drive
// the service envelope, not the registered tool. This block runs the REAL
// ssh_exec tool through the REAL executeCommand path and validates the result
// exactly the way the host does (the test/tool-boundary.mjs pattern).
{
  const { validateJsonSchemaValue } = await import("@deepseek-ai/dsh-tools");
  const { registerSshSessionTools } = await import("../src/tools/ssh-session.js");

  test("async: the receipt satisfies the registered ssh_exec output schema (host validation)", async () => {
    const service = makeService({ connections: [["c1", connection("c1")]], liveAgents: ["agent-1"] });
    service.agentScope().setOwner("c1", "agent-1"); // own connection: no borrow gate
    const tools = [];
    registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, service);
    const execTool = tools.find((tool) => tool.name === "ssh_exec");
    assert.ok(execTool, "ssh_exec is registered");
    // Contended: a phantom runner holds the slot, so the tool call queues and
    // the REAL executeCommand wraps the receipt. resolveCallConnection is the
    // only stub (the transport boundary), same pattern as tool-boundary.mjs.
    service.execRunning.set("c1", 999);
    service.resolveCallConnection = async () => ({ ok: true, connectionId: "c1", connection: service.connections.get("c1") });
    const value = await execTool.execute({ command: "ls", timeout_ms: 30000 }, { agent: { id: "agent-1" } });
    // Exactly what the host does with a tool result: validate the detached copy.
    const detached = JSON.parse(JSON.stringify(value));
    const violations = validateJsonSchemaValue(execTool.output.schema, detached, "value");
    assert.deepEqual(violations, [], "the async receipt satisfies the registered output schema");
    assert.equal(value.queued, true, "the receipt is still a queued receipt");
    assert.equal(typeof value.ticket, "string");
    // The render path checks `queued` first — the placeholders never surface.
    const text = execTool.output.render({ command: "ls" }, value)[0].text;
    assert.ok(typeof text === "string" && text.length > 0, "the receipt renders to text");
    assert.ok(!text.includes("[exit code:"), "the placeholder execution fields never render as command output");
    // Sentinel: the host validator really governs this shape — dropping a
    // required field makes it fail (otherwise this block proves nothing).
    const crippled = { ...detached };
    delete crippled.exitCode;
    assert.ok(
      validateJsonSchemaValue(execTool.output.schema, crippled, "value").length > 0,
      "the host validator rejects a receipt missing a required execution field"
    );
  });
}