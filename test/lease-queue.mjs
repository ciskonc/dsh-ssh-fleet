/**
 * Step two C: the sync-wait exec queue.
 *
 * The call blocks until its FIFO turn, the command runs, and the RESULT
 * COMES BACK FROM THE SAME CALL (decision 1). Queue timeout and command
 * timeout are separate clocks; a caller abort (S9) drops the slot without
 * interrupting anything already running; closing the connection wakes every
 * waiter with "connection lost" semantics; the panel (no agent key) never
 * queues.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import SshOpsService from "../src/index.js";

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

function makeService({ connections = [] } = {}) {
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
  service.execKicks = new Map();
  service.workingCounts = new Map();
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  return service;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function abortable() {
  const controller = new AbortController();
  return controller;
}

test("sync-wait queue: serialized turns, FIFO order, result from the same call", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  const runs = [];
  let release1;
  const gate1 = new Promise((resolve) => { release1 = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    runs.push(command);
    if (command === "first") await gate1;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const first = service.executeCommand({ connectionId: "c1", command: "first", agentKey: "agent-1" });
  await sleep(10); // let the first call take the head
  const second = service.executeCommand({ connectionId: "c1", command: "second", agentKey: "agent-2" });
  await sleep(10);
  const third = service.executeCommand({ connectionId: "c1", command: "third", agentKey: "agent-3" });
  await sleep(10);

  const scope = service.agentScope();
  assert.deepEqual(scope.queueOf("c1").map((entry) => entry.agentKey), ["agent-2", "agent-3"], "the running head is off the queue; two waiters remain");
  assert.equal(runs.length, 1, "only the head runs");

  release1();
  const firstResult = await first;
  assert.equal(firstResult.value.stdout, "first", "the result comes back from its own call");
  const secondResult = await second;
  const thirdResult = await third;
  assert.deepEqual(runs, ["first", "second", "third"], "FIFO turn order");
  assert.equal(secondResult.value.stdout, "second");
  assert.equal(thirdResult.value.stdout, "third");
  assert.equal(scope.queueOf("c1").length, 0, "the queue drains");
  assert.equal(scope.isWorking("agent-1"), false, "the working flag clears on the last slot");
  assert.equal(scope.isWorking("agent-3"), false);
});

test("S9: an aborted caller leaves the queue without running", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  const runs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    runs.push(command);
    if (command === "hold") await gate;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const holder = service.executeCommand({ connectionId: "c1", command: "hold", agentKey: "agent-1" });
  await sleep(10);
  const controller = abortable();
  const victim = service.executeCommand({ connectionId: "c1", command: "victim", agentKey: "agent-2", signal: controller.signal });
  await sleep(10);
  controller.abort();
  const result = await victim;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "exec-queue-cancelled");
  assert.equal(runs.length, 1, "the victim's command never ran");
  const scope = service.agentScope();
  assert.deepEqual(scope.queueOf("c1").map((entry) => entry.agentKey), [], "the slot is gone from the queue");
  assert.equal(scope.isWorking("agent-2"), false, "the aborted caller stops counting as working");

  // The already-RUNNING command is not interrupted (decision 6⑤): the holder
  // still completes and returns its own result.
  release();
  const heldResult = await holder;
  assert.equal(heldResult.value.stdout, "hold");
  assert.deepEqual(runs, ["hold"]);
});

test("queue timeout: its own clock, distinct refusal, the command never runs", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  service.queueTimeoutMs = 30;
  const runs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    runs.push(command);
    if (command === "hold") await gate;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const holder = service.executeCommand({ connectionId: "c1", command: "hold", agentKey: "agent-1" });
  await sleep(5);
  const impatient = service.executeCommand({ connectionId: "c1", command: "impatient", agentKey: "agent-2" });
  const result = await impatient;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "exec-queue-timeout", "the queue wait has its own refusal code");
  assert.equal(runs.length, 1, "the command behind the timeout never ran");

  release();
  await holder;
});

test("closing the connection wakes every waiter (no slot is ever handed out)", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    if (command === "hold") await gate;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const holder = service.executeCommand({ connectionId: "c1", command: "hold", agentKey: "agent-1" });
  await sleep(5);
  const waiter = service.executeCommand({ connectionId: "c1", command: "late", agentKey: "agent-2" });
  await sleep(5);
  const dropped = service.cancelExecQueue("c1");
  assert.equal(dropped, 1, "the queue metadata is dropped");
  const result = await waiter;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "exec-queue-cancelled");
  release();
  await holder;
});

test("the panel never queues: a caller without an agent key runs immediately", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  const runs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.execOnConnection = async (connectionId, command) => {
    runs.push(command);
    if (command === "hold") await gate;
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const holder = service.executeCommand({ connectionId: "c1", command: "hold", agentKey: "agent-1" });
  await sleep(5);
  const panel = service.executeCommand({ connectionId: "c1", command: "panel", agentKey: null });
  const result = await panel;
  assert.equal(result.ok, true, "the panel bypasses the FIFO entirely");
  assert.deepEqual(runs, ["hold", "panel"]);

  release();
  await holder;
});

test("concurrent slots keep the working flag until the LAST one ends", async () => {
  const service = makeService({ connections: [["c1", connection("c1")], ["c2", connection("c2")]] });
  service.execOnConnection = async (connectionId, command) => {
    await sleep(command === "slow" ? 40 : 5);
    return { ok: true, value: { connectionId, exitCode: 0, stdout: command, stderr: "", cwd: null, commandId: command, startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } };
  };

  const slow = service.executeCommand({ connectionId: "c1", command: "slow", agentKey: "agent-1" });
  const quick = service.executeCommand({ connectionId: "c2", command: "quick", agentKey: "agent-1" });
  await sleep(15);
  assert.equal(service.agentScope().isWorking("agent-1"), true, "still working while the slow slot runs");
  await quick;
  assert.equal(service.agentScope().isWorking("agent-1"), true, "the finished quick slot must not clear the shared flag");
  await slow;
  assert.equal(service.agentScope().isWorking("agent-1"), false, "only the last slot ending clears it");
});

// ── step two D: the write lease on a borrowed connection ────────────────────

function makeLeaseService() {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  service.agentScope().setOwner("c1", "owner-1");
  service.execOnConnection = async () => { throw new Error("execs are not leased"); };
  return service;
}

test("S5 owner priority: the borrower's write finishes, the lease hands over, the owner writes", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();

  // The borrower holds the lease and is mid-write (the write body parks).
  assert.notEqual(scope.acquireLease("c1", "borrower-1", { maxHoldMs: 600000 }), null);
  let releaseBorrower = null;
  service.writeToConnection = (_connectionId, _input) => {
    if (releaseBorrower === null) {
      return new Promise((resolve) => { releaseBorrower = () => resolve({ ok: true, value: { written: 1 } }); });
    }
    return { ok: true, value: { written: 1 } };
  };
  const borrowerWrite = service.writeCurrentConnection({ connectionId: "c1", input: "tail -f app.log\r", agentKey: "borrower-1" });
  await sleep(5);

  // The owner arrives: its park marks the lease revoking (gentle preemption).
  const ownerWrite = service.writeCurrentConnection({ connectionId: "c1", input: "systemctl status app\r", agentKey: "owner-1" });
  await sleep(10);
  assert.equal(scope.isLeaseRevoking("c1"), true, "the owner's wait flags gentle collection");
  assert.equal(scope.holderPreemptedRuns("c1"), 1, "the lost run is booked for the minimum guarantee");
  assert.equal(scope.leaseHolder("c1"), "borrower-1", "in-flight work is NOT interrupted");

  // The borrower's write finishes: its return point hands the lease over and
  // the parked owner wakes, acquires, and completes.
  releaseBorrower();
  const borrowerResult = await borrowerWrite;
  assert.equal(borrowerResult.value.written, 1);
  const ownerResult = await ownerWrite;
  assert.equal(ownerResult.value.written, 1, "the owner's write went through after the handover");
  assert.equal(scope.leaseHolder("c1"), "owner-1", "the owner holds it when nobody else waits");
});

test("minimum guarantee: after the third lost run the holder's window is protected", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();
  assert.notEqual(scope.acquireLease("c1", "borrower-1", { maxHoldMs: 600000 }), null);

  // Three full preemption cycles.
  for (let round = 1; round <= 3; round++) {
    const owner = service.writeCurrentConnection({ connectionId: "c1", input: `owner-${round}\r`, agentKey: "owner-1" });
    await sleep(5);
    service.returnWriteLease("c1", "borrower-1");
    await owner;
    // The owner's own return point releases (nobody waits, but a fresh owner
    // write in the next round parks again — hand it back to keep the cycles clean).
    service.returnWriteLease("c1", "owner-1");
    assert.notEqual(scope.acquireLease("c1", "borrower-1", { maxHoldMs: 600000 }), null, `round ${round}: the borrower re-acquires`);
  }
  assert.equal(scope.holderPreemptedRuns("c1"), 3, "three lost runs booked");
  assert.equal(scope.preemptionBlocked("c1"), true, "the protected window is live");

  // The fourth owner arrival cannot preempt: it just waits out the queue
  // timeout (short here) and returns honestly.
  service.queueTimeoutMs = 40;
  const fourth = service.writeCurrentConnection({ connectionId: "c1", input: "owner-4\r", agentKey: "owner-1" });
  const result = await fourth;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "lease-wait-timeout", "inside the protected window the owner waits like anyone");
  assert.equal(scope.isLeaseRevoking("c1"), false, "no preemption was marked inside the window");
});

test("maximum hold: an expired lease is taken over at the next write", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();
  assert.notEqual(scope.acquireLease("c1", "borrower-1", { at: Date.now() - 700000, maxHoldMs: 600000 }), null);
  assert.equal(scope.leaseExceeded("c1"), true, "the hold clock has run out");

  service.writeToConnection = () => ({ ok: true, value: { written: 2 } });
  const result = await service.writeCurrentConnection({ connectionId: "c1", input: "whoami\r", agentKey: "borrower-2" });
  assert.equal(result.ok, true, "the expired lease does not block the next writer");
  assert.equal(scope.leaseHolder("c1"), "borrower-2", "force handover, then the fresh writer holds");
});

test("release_lease: the borrower gives the lease back without sending input", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();
  service.writeToConnection = () => { throw new Error("nothing must be written"); };
  assert.notEqual(scope.acquireLease("c1", "borrower-1"), null);
  const result = await service.writeCurrentConnection({ connectionId: "c1", releaseLease: true, agentKey: "borrower-1" });
  assert.equal(result.ok, true);
  assert.equal(result.value.leaseReleased, true);
  assert.equal(result.value.written, 0);
  assert.equal(scope.leaseHolder("c1"), null, "the owner regains an unheld lease");
  const again = await service.writeCurrentConnection({ connectionId: "c1", releaseLease: true, agentKey: "borrower-1" });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, "lease-not-held", "giving up twice is an honest error");
});

test("own and panel writes never touch the lease", async () => {
  const service = makeService({ connections: [["c1", connection("c1")]] });
  const scope = service.agentScope();
  scope.setOwner("c1", "owner-1");
  service.writeToConnection = () => ({ ok: true, value: { written: 3 } });
  const own = await service.writeCurrentConnection({ connectionId: "c1", input: "own\r", agentKey: "owner-1" });
  assert.equal(own.ok, true, "the owner writes without a lease");
  assert.equal(scope.leaseHolder("c1"), null, "no lease was taken for an own connection");
  const panel = await service.writeCurrentConnection({ connectionId: "c1", input: "panel\r", agentKey: null });
  assert.equal(panel.ok, true, "the panel writes without a lease");
  assert.equal(scope.leaseHolder("c1"), null);
});

test("a parked lease waiter wakes when the holder gives the lease back", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();
  assert.notEqual(scope.acquireLease("c1", "borrower-1"), null);
  const waiter = service.writeCurrentConnection({ connectionId: "c1", input: "late\r", agentKey: "borrower-2" });
  await sleep(10);
  assert.equal(scope.leaseWaitingCount("c1"), 1, "one writer is parked");
  service.returnWriteLease("c1", "borrower-1");
  const result = await waiter;
  assert.equal(result.ok, true, "the parked writer woke, acquired, and wrote");
  assert.equal(scope.leaseHolder("c1"), "borrower-2");
});

test("aborting a parked lease waiter cancels the write", async () => {
  const service = makeLeaseService();
  const scope = service.agentScope();
  assert.notEqual(scope.acquireLease("c1", "borrower-1"), null);
  const controller = new AbortController();
  const waiter = service.writeCurrentConnection({ connectionId: "c1", input: "late\r", agentKey: "borrower-2", signal: controller.signal });
  await sleep(10);
  controller.abort();
  const result = await waiter;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "lease-wait-cancelled");
  assert.equal(scope.leaseHolder("c1"), "borrower-1", "the holder is untouched");
});
