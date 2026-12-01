/**
 * Step two E: per-agent directory bookkeeping.
 *
 * ssh_exec runs in the AGENT'S OWN recorded directory (guarded cd; a vanished
 * directory aborts before the command runs), reports the actual pwd on the
 * stripped marker line, and re-records it. A bare `cd` typed through
 * ssh_write updates the writing agent's record without any shell probing.
 * The /proc panel-terminal probe is gone from this path (panel fallback only).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import SshOpsService from "../src/index.js";
import { EXEC_CWD_MARKER, buildAgentCwdCommand, extractExecCwd, normalizePosixPath } from "../src/exec-cwd.js";
import { createAgentScope } from "../src/agent-scope.js";

const b64 = (text) => Buffer.from(text).toString("base64");
const markerLine = (dir) => `${EXEC_CWD_MARKER}${b64(dir)}\n`;

function connection(id) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), createdAt: Date.now() };
}

function makeService({ loginShell = "bash" } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([["c1", connection("c1")]]);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = true;
  service.allowBorrow = true;
  service.borrowWaits = new Map();
  service.borrowRequestTimeoutMs = 20;
  service.queueTimeoutMs = 5000;
  service.execKicks = new Map();
  service.leaseKicks = new Map();
  service.workingCounts = new Map();
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator](), values: () => [][Symbol.iterator]() };
  service.scope = createAgentScope();
  service.agentScope = () => service.scope;
  service.resolveLoginShell = async () => loginShell;
  service.ensureAlive = async () => true;
  return service;
}

/** Run one exec and capture the `sent` payload; `remote` fabricates the outcome. */
async function runOne(service, { agentKey = "agent-1", remote } = {}) {
  const captures = { sent: null };
  service.collectExecOutput = async (_client, sent) => {
    captures.sent = sent;
    return remote({ sent });
  };
  const result = await service.runPreparedExec("c1", "echo hi", "echo hi", false, 30000, agentKey);
  return { result, sent: captures.sent };
}

test("first exec has no cd, reports the home directory, and records it", async () => {
  const service = makeService();
  const { result, sent } = await runOne(service, {
    remote: () => ({ exitCode: 0, stdout: markerLine("/home/u"), stderr: "", timedOut: false, streamError: null })
  });
  assert.equal(result.ok, true);
  assert.ok(!sent.includes("cd "), "no cd before the first exec");
  assert.ok(sent.includes("echo hi"));
  assert.equal(result.value.cwd, "/home/u");
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/home/u");
});

test("a recorded directory is guarded by a cd before the command", async () => {
  const service = makeService();
  service.scope.setDirectory("agent-1", "c1", "/tmp/work");
  const { result, sent } = await runOne(service, {
    remote: ({ sent }) => {
      // Simulate the remote: the guarded cd moved us to /tmp/work.
      const after = sent.slice(sent.indexOf("\n") + 1);
      const ran = after.includes("echo hi");
      return { exitCode: ran ? 0 : 2, stdout: ran ? markerLine("/tmp/work") : "", stderr: "", timedOut: false, streamError: null };
    }
  });
  assert.equal(result.ok, true);
  assert.ok(sent.startsWith("cd -- '/tmp/work' 2>/dev/null || {"), "guarded cd comes first");
  assert.equal(result.value.cwd, "/tmp/work");
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/tmp/work");
});

test("a cd inside the command re-records the actual directory", async () => {
  const service = makeService();
  service.scope.setDirectory("agent-1", "c1", "/tmp/work");
  const { result } = await runOne(service, {
    remote: () => ({ exitCode: 0, stdout: markerLine("/var/log"), stderr: "", timedOut: false, streamError: null })
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.cwd, "/var/log");
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/var/log");
});

test("a vanished recorded directory aborts with cwd-unavailable and clears the record", async () => {
  const service = makeService();
  service.scope.setDirectory("agent-1", "c1", "/tmp/gone");
  const { result, sent } = await runOne(service, {
    remote: () => ({ exitCode: 125, stdout: `${EXEC_CWD_MARKER}\n`, stderr: "ssh_exec: recorded directory is unavailable; command was not executed\n", timedOut: false, streamError: null })
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "cwd-unavailable");
  assert.ok(!sent.slice(sent.indexOf("echo hi")).includes("cd --"), "the command itself carries no cd");
  assert.equal(service.scope.directoryOf("agent-1", "c1"), undefined, "bookkeeping cleared");
});

test("non-POSIX login shell: the command is sent as-is and nothing is recorded", async () => {
  const service = makeService({ loginShell: "vsh" });
  const { result, sent } = await runOne(service, {
    remote: () => ({ exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false, streamError: null })
  });
  assert.equal(result.ok, true);
  assert.equal(sent, "echo hi", "no marker preamble on non-POSIX shells");
  assert.equal(result.value.cwd, null);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), undefined);
});

test("panel traffic (no agent key) never touches the bookkeeping", async () => {
  const service = makeService();
  const { result } = await runOne(service, {
    agentKey: null,
    remote: () => ({ exitCode: 0, stdout: markerLine("/home/u"), stderr: "", timedOut: false, streamError: null })
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.cwd, "/home/u");
  assert.equal(service.scope.directoryOf("agent-1", "c1"), undefined);
});

test("execOnConnection passes the agent key through to runPreparedExec", async () => {
  const service = makeService();
  const seen = [];
  service.runPreparedExec = async (connectionId, prepared, display, trash, timeoutMs, agentKey) => {
    seen.push(agentKey);
    return { ok: true, value: { exitCode: 0, stdout: "", stderr: "", cwd: null, display: "", commandId: "id", startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false, trashEvents: null } };
  };
  await service.execOnConnection("c1", "echo hi", 30000, false, undefined, "agent-9");
  await service.execOnConnection("c1", "echo hi", 30000, false, undefined);
  assert.deepEqual(seen, ["agent-9", null]);
});

test("normalizePosixPath: dot segments, dot-dot past the root, relative joins", () => {
  assert.equal(normalizePosixPath("/tmp/work", "a b"), "/tmp/work/a b");
  assert.equal(normalizePosixPath("/tmp/work", "../log"), "/tmp/log");
  assert.equal(normalizePosixPath("/tmp/work", "./x/./y"), "/tmp/work/x/y");
  assert.equal(normalizePosixPath("/", ".."), "/");
  assert.equal(normalizePosixPath("/a/b/c", "../../../d"), "/d");
});

test("ssh_write cd bookkeeping: bare cd targets update the record", () => {
  const service = makeService();
  service.scope.setDirectory("agent-1", "c1", "/tmp/work");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd /var/log\n"), true);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/var/log");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd 'sub dir'"), true);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/var/log/sub dir");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd ../sibling"), true);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/var/log/sibling");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd ~/docs"), true);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "~/docs");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd"), false, "bare cd without target is not parsed");
});

test("ssh_write cd bookkeeping: unparsable input never touches the record", () => {
  const service = makeService();
  service.scope.setDirectory("agent-1", "c1", "/tmp/work");
  for (const input of ["cd -", "cd $HOME", "cd `pwd`", "cd /tmp && ls", "cd /tmp; ls", "cd /tmp\nls", "pwd", "  "]) {
    assert.equal(service.noteWriteDirectory("c1", "agent-1", input), false, input);
  }
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/tmp/work", "record untouched");
});

test("relative cd needs an absolute recorded base; agents keep separate records", () => {
  const service = makeService();
  // No recorded base yet: a relative cd is not guessable.
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd relative"), false);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), undefined);
  // A ~-based record is not an absolute base either.
  service.scope.setDirectory("agent-2", "c1", "~/x");
  assert.equal(service.noteWriteDirectory("c1", "agent-2", "cd relative"), false);
  // Separate agents, separate records on the same connection.
  service.scope.setDirectory("agent-1", "c1", "/tmp");
  assert.equal(service.noteWriteDirectory("c1", "agent-1", "cd one"), true);
  assert.equal(service.scope.directoryOf("agent-1", "c1"), "/tmp/one");
  assert.equal(service.scope.directoryOf("agent-2", "c1"), "~/x");
});
