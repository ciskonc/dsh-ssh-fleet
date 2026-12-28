/**
 * W3 — a standard ssh_exec whose transport drops mid-run keeps the bytes that
 * arrived, and says plainly that the outcome is unknown.
 *
 * What must hold here:
 *  - a stream error AFTER partial output → the agent gets that output, with
 *    outcome "unknown", incomplete true and exitCode null. Never a made-up
 *    exit code, never a success;
 *  - a channel that closes WITHOUT an exit status is not a normal completion
 *    (the grey race): it is an unknown outcome, not a success;
 *  - a failure before the channel opened is an unknown outcome too;
 *  - the command is dispatched exactly once, always;
 *  - a normal run keeps its old shape (no outcome field at all);
 *  - a timeout keeps its old behaviour (partial output, timedOut true) and is
 *    NOT reported as unknown;
 *  - redaction and the byte cap hold in the tool value AND on disk;
 *  - the local log is bounded, pruned and best effort: a failed write never
 *    changes the tool result, and the file name comes from a self-produced
 *    command id only;
 *  - the host's real output-schema validator accepts the new shape and still
 *    rejects a key the contract does not declare.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import SshOpsService from "../src/index.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";
import {
  buildPartialLogPayload,
  defaultPartialLogDir,
  isSafeCommandId,
  partialLogFileName,
  prunePartialLogDir,
  resolvePartialLogDir,
  writePartialExecLog
} from "../src/exec-partial-log.js";
import { EXEC_CWD_MARKER, extractExecCwd } from "../src/exec-cwd.js";

const markerLine = (cwd) => `${EXEC_CWD_MARKER}${Buffer.from(`${cwd}\n`).toString("base64")}\n`;
const UUID = "3f6c1a2e-9b7d-4c51-8a0e-2d5b7c9e1f34";

/** A service with only the transport-level methods stubbed. */
function makeService({ dir = null, maxBytes = 4096 } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.config = { maxBufferBytes: 1024, maxCaptureBytes: 512, maxCommandOutputBytes: maxBytes };
  service.connections = new Map([[
    "live",
    { id: "live", host: "192.0.2.10", port: 22, username: "root", sessions: new Set(), client: {}, dead: false, closing: false }
  ]]);
  service.sessions = new Map();
  service.ensureAlive = async () => true;
  service.resolveLoginShell = async () => "bash";
  service.partialLogDirPath = dir;
  service.directoryWrites = [];
  service.agentScope = () => ({
    directoryOf: () => undefined,
    setDirectory: (...args) => { service.directoryWrites.push(args); }
  });
  return service;
}

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-fleet-exec-partial-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── the real collectExecOutput, over a fake ssh2 channel ───────────────────
/**
 * A fake ssh2 client. The exec callback is answered first (as ssh2 does) and
 * the channel then behaves like the script says — so the REAL
 * collectExecOutput is under test, not a stubbed one.
 */
function fakeClient(behavior) {
  return {
    exec(command, options, callback) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => { stream.closed = true; };
      setImmediate(() => behavior(stream, command));
      callback(null, stream);
    }
  };
}

/** A client whose exec request is refused before any channel exists. */
function refusingClient(error) {
  return {
    exec(command, options, callback) {
      setImmediate(() => callback(error));
    }
  };
}

test("the real collector keeps the bytes that arrived before a stream error", async () => {
  const service = makeService();
  const client = fakeClient((stream) => {
    stream.emit("data", Buffer.from("第一行 中文\n", "utf8"));
    stream.emit("data", Buffer.from("second line\n", "utf8"));
    stream.emit("error", new Error("boom"));
  });
  const state = await service.collectExecOutput(client, "cat file", 2000);
  assert.equal(state.streamError, true);
  assert.equal(state.exitCode, null);
  assert.match(state.stdout, /第一行 中文/, "the Chinese bytes survive the chunk boundary");
  assert.match(state.stdout, /second line/);
});

test("a channel that closes without a code leaves the exit code unknown", async () => {
  const service = makeService();
  const client = fakeClient((stream) => {
    stream.emit("data", Buffer.from("partial\n", "utf8"));
    stream.emit("close");
  });
  const state = await service.collectExecOutput(client, "uptime", 2000);
  assert.equal(state.exitCode, null);
  assert.equal(state.timedOut, false);
  assert.match(state.stdout, /partial/);
});

test("a channel that closes with a code completes normally", async () => {
  const service = makeService();
  const client = fakeClient((stream) => {
    stream.emit("data", Buffer.from("done\n", "utf8"));
    stream.emit("close", 0);
  });
  const state = await service.collectExecOutput(client, "echo done", 2000);
  assert.equal(state.exitCode, 0);
  assert.equal(state.timedOut, false);
});

test("a silent channel settles on the timeout and keeps what arrived", async () => {
  const service = makeService();
  const client = fakeClient((stream) => {
    stream.emit("data", Buffer.from("still working\n", "utf8"));
  });
  const state = await service.collectExecOutput(client, "sleep 999", 60);
  assert.equal(state.timedOut, true);
  assert.equal(state.exitCode, null);
  assert.match(state.stdout, /still working/);
});

test("a refused channel is a known non-execution, not an unknown outcome", async () => {
  const service = makeService();
  service.connections.get("live").client = refusingClient(
    new Error("Channel open failure: (administratively prohibited)")
  );
  const result = await service.runPreparedExec("live", "rm -rf /tmp/x", "rm -rf /tmp/x", false, 30000, null);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "exec-not-dispatched");
  assert.equal(result.error.partial.outcome, "not-dispatched");
  assert.equal(result.error.partial.incomplete, false, "nothing is missing: the command did not run");
  assert.equal(result.error.partial.stdout, "");
  assert.match(result.error.partial.reason, /administratively prohibited/, "the original reason is kept");
});

test("a transport failure at dispatch time stays unknown, with its reason", async () => {
  const service = makeService();
  service.connections.get("live").client = refusingClient(
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
  );
  const result = await service.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
  assert.equal(result.error.code, "exec-outcome-unknown");
  assert.match(result.error.partial.reason, /ECONNRESET/, "the original reason is kept");
});

test("a refusal that also carries a transport code is treated as unknown", async () => {
  const service = makeService();
  service.connections.get("live").client = refusingClient(
    Object.assign(new Error("Channel open failure: (administratively prohibited)"), { code: "ECONNRESET" })
  );
  const result = await service.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
  assert.equal(result.error.code, "exec-outcome-unknown", "a transport code wins over the wording");
});

// ── the internal cwd marker never reaches the agent or the log ──────────────
test("extractExecCwd strips the internal marker in every shape", () => {
  assert.deepEqual(extractExecCwd("plain output"), { cwd: null, stdout: "plain output" });
  const complete = extractExecCwd(`${EXEC_CWD_MARKER}${Buffer.from("/home/u\n").toString("base64")}\nreal\n`);
  assert.equal(complete.cwd, "/home/u");
  assert.equal(complete.stdout, "real\n");
  // A marker line that never got its newline: the protocol prefix and the
  // base64 fragment go, no half marker is left behind.
  const broken = extractExecCwd(`${EXEC_CWD_MARKER}YWJj`);
  assert.equal(broken.cwd, null);
  assert.equal(broken.stdout, "");
  assert.doesNotMatch(broken.stdout, /DSH_SSH_OPS_CWD/);
  // A marker line that carries a fragment AND real output after it.
  const mixed = extractExecCwd(`${EXEC_CWD_MARKER}YWJj\nreal\n`);
  assert.equal(mixed.cwd, null);
  assert.equal(mixed.stdout, "real\n");
});

test("an unknown run strips the cwd marker and reports a confirmed directory", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: `${markerLine("/home/u")}partial bytes\n`,
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  const result = await service.runPreparedExec("live", "cat file", "cat file", false, 30000, null);
  const partial = result.error.partial;
  assert.doesNotMatch(partial.stdout, /DSH_SSH_OPS_CWD/, "the internal marker never reaches the agent");
  assert.equal(partial.stdout, "partial bytes\n");
  assert.equal(partial.cwd, "/home/u", "a complete marker is a confirmed directory");
});

test("an unknown run with a broken marker line leaks no marker and claims no directory", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: `${EXEC_CWD_MARKER}YWJj`,
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  const result = await service.runPreparedExec("live", "cat file", "cat file", false, 30000, null);
  const partial = result.error.partial;
  assert.doesNotMatch(partial.stdout, /DSH_SSH_OPS_CWD/);
  assert.equal(partial.stdout, "");
  assert.equal(partial.cwd, null);
});

// ── the stream error after partial output ───────────────────────────────────
test("a stream error after partial output keeps the bytes and marks the outcome unknown", async () => {
  const service = makeService();
  let dispatched = 0;
  service.collectExecOutput = async () => {
    dispatched += 1;
    return {
      exitCode: null,
      stdout: "第一行 中文\nsecond line ascii\n",
      stderr: "部分 stderr 内容\n",
      truncated: false,
      timedOut: false,
      streamError: true
    };
  };
  const result = await service.runPreparedExec("live", "cat file", "cat file", false, 30000, null);
  assert.equal(result.ok, false, "an unknown outcome is not a success");
  assert.equal(result.error.code, "exec-outcome-unknown", "the service keeps the pinned error code");
  assert.equal(result.error.partial.outcome, "unknown");
  assert.equal(result.error.partial.incomplete, true);
  assert.equal(result.error.partial.exitCode, null, "there is no exit code to report");
  assert.match(result.error.partial.stdout, /第一行 中文/, "the Chinese bytes that arrived are kept");
  assert.match(result.error.partial.stdout, /second line ascii/);
  assert.match(result.error.partial.stderr, /部分 stderr 内容/);
  assert.equal(result.error.partial.cwd, null, "an unknown run confirms no directory");
  assert.equal(dispatched, 1, "the command is dispatched exactly once");
});

// ── the failure before the channel opened ───────────────────────────────────
test("a failure before the channel opened is an unknown outcome with no output", async () => {
  const service = makeService();
  let dispatched = 0;
  service.collectExecOutput = async () => {
    dispatched += 1;
    throw new Error("All streams are closed");
  };
  const result = await service.runPreparedExec("live", "reboot", "reboot", false, 30000, null);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "exec-outcome-unknown");
  assert.equal(result.error.partial.stdout, "");
  assert.equal(result.error.partial.stderr, "");
  assert.equal(result.error.partial.exitCode, null);
  assert.equal(dispatched, 1, "the command is dispatched exactly once");
});

// ── the grey race: a close without an exit status ──────────────────────────
test("a channel that closes without an exit status is never reported as a success", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "partial bytes\n",
    stderr: "",
    truncated: false,
    timedOut: false
  });
  const result = await service.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
  assert.equal(result.ok, false, "no exit status means no completion");
  assert.equal(result.error.code, "exec-outcome-unknown");
  assert.match(result.error.partial.stdout, /partial bytes/);
});

// ── the normal run keeps its old shape ──────────────────────────────────────
test("a normal run keeps its old shape and its exit code", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: 0,
    stdout: `${markerLine("/home/u")}done\n`,
    stderr: "",
    truncated: false,
    timedOut: false
  });
  const result = await service.runPreparedExec("live", "echo hi", "echo hi", false, 30000, null);
  assert.equal(result.ok, true);
  assert.equal(result.value.exitCode, 0);
  assert.equal(result.value.cwd, "/home/u");
  assert.equal(result.value.outcome, undefined, "an older result carries no outcome field");
  assert.equal(result.value.incomplete, undefined);
});

// ── the timeout keeps its old behaviour ─────────────────────────────────────
test("a timeout keeps the partial output and is not reported as unknown", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "still running\n",
    stderr: "",
    truncated: false,
    timedOut: true
  });
  const result = await service.runPreparedExec("live", "sleep 999", "sleep 999", false, 30000, null);
  assert.equal(result.ok, true);
  assert.equal(result.value.timedOut, true);
  assert.match(result.value.stdout, /still running/);
  assert.equal(result.value.outcome, undefined, "a timeout is its own outcome, not 'unknown'");
});

// ── an unknown run writes no directory bookkeeping ──────────────────────────
test("an unknown run leaves the directory bookkeeping alone", async () => {
  const service = makeService();
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "partial\n",
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  await service.runPreparedExec("live", "cd /tmp && echo hi", "cd /tmp && echo hi", false, 30000, "agent-1");
  assert.deepEqual(service.directoryWrites, [], "an unconfirmed directory is never recorded");
});

// ── redaction and the byte cap ──────────────────────────────────────────────
test("redaction and the byte cap hold in the value and on disk", async () => {
  await withTempDir(async (dir) => {
    const service = makeService({ dir, maxBytes: 512 });
    service.collectExecOutput = async () => ({
      exitCode: null,
      stdout: `PASSWORD=supersecret\n${"x".repeat(4000)}`,
      stderr: "API_KEY=alsosecret\n",
      truncated: true,
      timedOut: false,
      streamError: true
    });
    const result = await service.runPreparedExec("live", "env", "env", false, 30000, null);
    const partial = result.error.partial;
    assert.doesNotMatch(partial.stdout, /supersecret/, "the value carries no plaintext");
    assert.match(partial.stdout, /PASSWORD=\*\*\*/, "the value marks the redaction");
    assert.doesNotMatch(partial.stderr, /alsosecret/);
    assert.equal(partial.truncated, true);
    assert.equal(partial.redacted, true);
    assert.equal(typeof partial.partialLogPath, "string", "the log path is reported");
    const onDisk = await readFile(partial.partialLogPath, "utf8");
    assert.doesNotMatch(onDisk, /supersecret/, "the file carries no plaintext either");
    assert.doesNotMatch(onDisk, /alsosecret/);
    assert.ok(partial.partialLogBytes > 0);
    const size = (await stat(partial.partialLogPath)).size;
    assert.ok(size <= 512, `the log file stays inside the cap (${size} bytes)`);
  });
});

// ── the local log: naming, pruning and best effort ─────────────────────────
test("the log file name comes from a self-produced command id only", async () => {
  assert.equal(isSafeCommandId(UUID), true);
  assert.equal(partialLogFileName(UUID), `${UUID}.log`);
  assert.equal(isSafeCommandId("../../etc/passwd"), false);
  assert.equal(isSafeCommandId("rm -rf /"), false);
  assert.equal(isSafeCommandId("host.example.com"), false);
  assert.equal(partialLogFileName("../../etc/passwd"), null);
  assert.match(defaultPartialLogDir(), /ssh-fleet-exec-partial$/, "the default lives under ~/.dsh");
});

test("a failed write never changes the result", async () => {
  await withTempDir(async (dir) => {
    // A file where the directory should be: every write inside it fails.
    const blocker = join(dir, "not-a-directory");
    await writeFile(blocker, "x", "utf8");
    const service = makeService({ dir: blocker });
    service.collectExecOutput = async () => ({
      exitCode: null,
      stdout: "partial\n",
      stderr: "",
      truncated: false,
      timedOut: false,
      streamError: true
    });
    const result = await service.runPreparedExec("live", "echo hi", "echo hi", false, 30000, null);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "exec-outcome-unknown");
    assert.equal(result.error.partial.partialLogPath, undefined, "no path is reported when the write failed");
  });
});

test("the log directory is pruned: old files go, the newest stays", async () => {
  await withTempDir(async (dir) => {
    const ids = [];
    for (let index = 0; index < 4; index += 1) {
      const id = `0000000${index}-0000-4000-8000-000000000000`;
      ids.push(id);
      await writeFile(join(dir, `${id}.log`), `{"commandId":"${id}"}`, "utf8");
    }
    // Age the first three files past the retention window.
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    for (const id of ids.slice(0, 3)) {
      const path = join(dir, `${id}.log`);
      const { utimes } = await import("node:fs/promises");
      await utimes(path, old, old);
    }
    const pruned = await prunePartialLogDir(dir, { retentionDays: 7 });
    assert.equal(pruned.removed, 3, "the expired files are gone");
    const left = await readdir(dir);
    assert.deepEqual(left, [`${ids[3]}.log`], "the newest file is kept");
  });
});

test("the log directory stays inside its file-count budget", async () => {
  await withTempDir(async (dir) => {
    for (let index = 0; index < 5; index += 1) {
      const id = `0000000${index}-0000-4000-8000-000000000000`;
      await writeFile(join(dir, `${id}.log`), "{}", "utf8");
    }
    const pruned = await prunePartialLogDir(dir, { maxFiles: 2 });
    assert.equal(pruned.kept, 2);
    assert.equal((await readdir(dir)).length, 2);
  });
});

test("the log payload carries the metadata and only the given text", () => {
  const payload = JSON.parse(buildPartialLogPayload({
    commandId: UUID,
    host: "192.0.2.10",
    stdout: "hello",
    stderr: "warn",
    startedAt: "2026-12-27T00:00:00.000Z",
    finishedAt: "2026-12-27T00:00:01.000Z",
    durationMs: 1000,
    outcome: "unknown"
  }, { maxBytes: 4096 }));
  assert.equal(payload.commandId, UUID);
  assert.equal(payload.host, "192.0.2.10");
  assert.equal(payload.outcome, "unknown");
  assert.equal(payload.exitCode, null);
  assert.equal(payload.stdout, "hello");
  assert.equal(payload.stderr, "warn");
});

test("an unsafe command id is refused before anything touches the disk", async () => {
  const written = await writePartialExecLog({ commandId: "../../escape", stdout: "x" }, { dir: defaultPartialLogDir() });
  assert.equal(written.ok, false);
  assert.equal(written.reason, "unsafe-command-id");
});

// ── the production tool path ────────────────────────────────────────────────
function makeToolService(service) {
  service.resolveCallConnection = async () => ({ ok: true, connectionId: "live", connection: service.connections.get("live") });
  service.acquireExecSlot = async () => ({ ok: true, seq: 1 });
  service.releaseExecSlot = () => {};
  service.resolveExecPolicy = () => ({ mode: "standard", source: "global", allow: [] });
  service.decorateExecResult = (value) => value;
  return service;
}

test("the tool path turns an unknown outcome into a structured, incomplete result", async () => {
  const service = makeToolService(makeService());
  let dispatched = 0;
  service.collectExecOutput = async () => {
    dispatched += 1;
    return {
      exitCode: null,
      stdout: "第一行 中文\n",
      stderr: "",
      truncated: false,
      timedOut: false,
      streamError: true
    };
  };
  const result = await service.executeCommand({ connectionId: "live", command: "cat file" });
  assert.equal(result.ok, true, "the tool layer receives a result, not a thrown error");
  assert.equal(result.value.outcome, "unknown");
  assert.equal(result.value.incomplete, true);
  assert.equal(result.value.exitCode, null);
  assert.equal(result.value.timedOut, false);
  assert.match(result.value.stdout, /第一行 中文/);
  assert.equal(dispatched, 1, "the command is dispatched exactly once");
});

test("the host's own validator accepts the new shape and still rejects an undeclared key", async () => {
  const service = makeToolService(makeService());
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "partial\n",
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  const execTool = tools.find((tool) => tool.name === "ssh_exec");
  assert.ok(execTool, "ssh_exec is registered");
  const value = await execTool.execute({ command: "cat file" }, { agent: { id: "agent-1" } });
  const violations = validateJsonSchemaValue(execTool.output.schema, JSON.parse(JSON.stringify(value)), "value");
  assert.deepEqual(violations, [], "the unknown shape satisfies the registered output schema");
  const trap = validateJsonSchemaValue(execTool.output.schema, { ...JSON.parse(JSON.stringify(value)), surpriseKey: 1 }, "value");
  assert.ok(trap.length > 0, "a key the contract does not declare is still refused");
});

test("the rendered unknown result is loud, claims no exit code and no directory", async () => {
  const service = makeToolService(makeService());
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "partial bytes\n",
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  const execTool = tools.find((tool) => tool.name === "ssh_exec");
  const value = await execTool.execute({ command: "cat file" }, { agent: { id: "agent-1" } });
  const text = execTool.output.render({ command: "cat file" }, value)[0].text;
  assert.match(text, /结果未知/, "the banner states the outcome is unknown");
  assert.match(text, /可能已经在远端执行/, "the banner says the command may have run");
  assert.match(text, /断开前已收到的部分输出/, "the banner says the output is partial");
  assert.match(text, /不会自动重放|不要自动重放/, "the banner forbids an automatic replay");
  assert.doesNotMatch(text, /\[exit code: 0\]/, "no exit code is invented");
  assert.doesNotMatch(text, /login directory/, "an unknown run does not claim the login directory");
  assert.match(text, /\[cwd: 未知/, "the directory is reported as unknown");
  assert.match(text, /partial bytes/, "the partial output is still there");
});

// ── a refused channel at the tool boundary ─────────────────────────────────
test("the tool path reports a refused channel as not executed, without the unknown banner", async () => {
  const service = makeToolService(makeService());
  service.connections.get("live").client = refusingClient(
    new Error("Channel open failure: (administratively prohibited)")
  );
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  const execTool = tools.find((tool) => tool.name === "ssh_exec");
  const value = await execTool.execute({ command: "uptime" }, { agent: { id: "agent-1" } });
  const violations = validateJsonSchemaValue(execTool.output.schema, JSON.parse(JSON.stringify(value)), "value");
  assert.deepEqual(violations, [], "the not-dispatched shape satisfies the registered output schema");
  assert.equal(value.outcome, "not-dispatched");
  assert.equal(value.incomplete, false);
  assert.equal(value.exitCode, null);
  assert.match(value.reason, /administratively prohibited/, "the original reason reaches the agent");
  const text = execTool.output.render({ command: "uptime" }, value)[0].text;
  assert.match(text, /命令未执行/, "the render says the command did not run");
  assert.match(text, /不是「结果未知」/, "it states that this is NOT an unknown outcome");
  assert.doesNotMatch(text, /可能已经|可能已/, "it does not claim the command may have run");
  assert.doesNotMatch(text, /断开前已收到的部分输出/, "it does not claim partial output");
  assert.doesNotMatch(text, /不要自动重放/, "it does not demand a replay guard for a command that never ran");
});

// ── the log switch ─────────────────────────────────────────────────────────
test("the log directory can be switched off by config or by the environment", () => {
  assert.equal(resolvePartialLogDir({ config: false }), null, "the config switch turns the write off");
  assert.equal(resolvePartialLogDir({ config: "/tmp/fleet-partial" }), "/tmp/fleet-partial");
  assert.equal(resolvePartialLogDir({ config: undefined, env: { DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "off" } }), null);
  assert.equal(resolvePartialLogDir({ config: undefined, env: { DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "0" } }), null);
  assert.equal(resolvePartialLogDir({ config: undefined, env: { DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR: "/tmp/from-env" } }), "/tmp/from-env");
  assert.match(resolvePartialLogDir({ config: undefined, env: {} }), /ssh-fleet-exec-partial$/, "the default is unchanged");
  // Precedence: an explicit config directory wins over the environment
  // (including over an environment "off"), and config=false wins over
  // everything — the operator's explicit choice is never overridden.
  assert.equal(
    resolvePartialLogDir({ config: "/tmp/from-config", env: { DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "off" } }),
    "/tmp/from-config",
    "an explicit config directory outranks the environment"
  );
  assert.equal(
    resolvePartialLogDir({ config: false, env: { DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR: "/tmp/from-env" } }),
    null,
    "config=false outranks the environment"
  );
});

/**
 * The production wiring: a REAL service instance, built in a child process so
 * the environment never leaks into this one. Only the constructor runs — no
 * connection is opened.
 */
const SERVICE_MODULE_URL = new URL("../src/index.js", import.meta.url).href;
const CONSTRUCT_SCRIPT = [
  `import SshOpsService from ${JSON.stringify(SERVICE_MODULE_URL)};`,
  "const ctx = {",
  "  effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {}; },",
  "  reflect: { provide: () => {}, get: () => undefined },",
  "  inject: () => {}, provide: () => {},",
  "  set: () => {}, get: () => undefined",
  "};",
  "const service = new SshOpsService(ctx, {});",
  "console.log(JSON.stringify({ path: service.partialLogDirPath }));"
].join("\n");

function constructedPath(env) {
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", CONSTRUCT_SCRIPT], {
    env: { ...process.env, ...env },
    encoding: "utf8"
  });
  return JSON.parse(stdout.trim()).path;
}

test("a real service reads the environment when it picks the log directory", () => {
  assert.equal(constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "off" }), null, "the environment really switches the write off");
  assert.equal(constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "0" }), null);
  assert.equal(constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "false" }), null);
  assert.equal(constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "no" }), null);
  assert.equal(
    constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "off", DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR: "/tmp/ignored" }),
    null,
    "off outranks the directory variable"
  );
  assert.equal(
    constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "", DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR: "/tmp/from-env" }),
    "/tmp/from-env",
    "the directory variable really moves the log"
  );
  assert.match(
    constructedPath({ DSH_SSH_FLEET_EXEC_PARTIAL_LOG: "", DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR: "" }),
    /ssh-fleet-exec-partial$/,
    "the default path is unchanged"
  );
});

test("a service with the log switched off writes no file and reports no path", async () => {
  const service = makeService({ dir: null });
  service.collectExecOutput = async () => ({
    exitCode: null,
    stdout: "partial\n",
    stderr: "",
    truncated: false,
    timedOut: false,
    streamError: true
  });
  const result = await service.runPreparedExec("live", "echo hi", "echo hi", false, 30000, null);
  assert.equal(result.error.partial.partialLogPath, undefined, "no file, no path");
});

// ── the local log keeps the reason ──────────────────────────────────────────
test("a reason that carried a credential pattern is reported as redacted", async () => {
  await withTempDir(async (dir) => {
    const service = makeService({ dir });
    service.connections.get("live").client = refusingClient(
      new Error("Channel open failure: PASSWORD=hunter2")
    );
    const result = await service.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
    assert.equal(result.error.partial.redacted, true, "the result says the text was masked");
    assert.doesNotMatch(result.error.partial.reason, /hunter2/, "no plaintext in the reason");
    const payload = JSON.parse(await readFile(result.error.partial.partialLogPath, "utf8"));
    assert.equal(payload.reasonRedacted, true, "the log says the reason was masked too");
    assert.doesNotMatch(JSON.stringify(payload), /hunter2/);
  });
});
test("the local log keeps the reason that ended the run", async () => {
  await withTempDir(async (dir) => {
    const refused = makeService({ dir });
    refused.connections.get("live").client = refusingClient(
      new Error("Channel open failure: (administratically prohibited)")
    );
    const refusedResult = await refused.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
    const refusedPayload = JSON.parse(await readFile(refusedResult.error.partial.partialLogPath, "utf8"));
    assert.equal(refusedPayload.outcome, "not-dispatched");
    assert.ok(String(refusedPayload.reason).includes("Channel open failure"), `the original reason is kept: ${refusedPayload.reason}`);

    const dropped = makeService({ dir });
    dropped.collectExecOutput = async () => ({
      exitCode: null,
      stdout: "partial\n",
      stderr: "",
      truncated: false,
      timedOut: false,
      streamError: true
    });
    const droppedResult = await dropped.runPreparedExec("live", "uptime", "uptime", false, 30000, null);
    const droppedPayload = JSON.parse(await readFile(droppedResult.error.partial.partialLogPath, "utf8"));
    assert.equal(droppedPayload.outcome, "unknown");
    assert.match(droppedPayload.reason, /stream errored/);
  });
});
