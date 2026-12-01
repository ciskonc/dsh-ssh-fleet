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
