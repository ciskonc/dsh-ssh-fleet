/**
 * The tool boundary — where the host meets the service (R-XSE-2 in
 * docs/插件测试流程总案.md §13).
 *
 * Three defects shipped in 0.6.0–0.6.3 and all three lived on this boundary:
 *
 *  1. ssh_read threw on EVERY call ("Cannot read properties of undefined
 *     (reading 'message')"): its tool held the Promise of the async
 *     `service.readCurrentConnection(...)` without awaiting it, read `ok` as
 *     undefined and went straight to the error branch.
 *  2. ssh_list failed the moment a connection had a borrower:
 *     tool "ssh_list" returned invalid output:
 *       "value.defaultConnections[0].borrowers" is not a declared property
 *     The service rows carry the operator panel's badge data (borrowers,
 *     lease and queue state, the terminal flag) and the owner's conversation
 *     title; the tool contract declared none of it.
 *  3. ssh_inspect declared `permission` and `borrow` non-nullable while the
 *     service returns null for them (found by the 0.6.4 robustness pass).
 *
 * The host validates every tool result against the tool's registered output
 * schema and fails the WHOLE call on one undeclared key. One of the broken
 * tools is the one agents are told to use to check ownership — it worked in
 * every clean state and broke exactly when a connection was borrowed.
 *
 * Why nothing caught them: the unit tests drove the SERVICE methods with
 * hand-built shapes and awaited them properly. Nothing ran the registered
 * tools' own execute() in a state that produces the optional fields, and
 * nothing looked at how the tool calls its service. Optional fields only
 * exist in the states that produce them, so a clean-state contract test
 * proves nothing about them.
 *
 * What must hold here:
 * - every `service.<async method>(...)` in src/tools is awaited, returned,
 *   floated with `void` or chained with `.then` (source scan);
 * - the raw service rows in the rich ownership state DO carry the panel-only
 *   keys, and the host validator rejects them (trap sentinel — otherwise
 *   this file would be proving nothing);
 * - ssh_list, default and full, from every kind of caller, validates; its
 *   rows never carry a panel-only key or another conversation's title
 *   (decision 51: conversation titles stay out of agent-facing views);
 * - ssh_exec validates with the 0.6.4 hints attached (peerActivity, remote)
 *   and in the blocked shape; the inner exec value's own extra keys
 *   (`display`, `trashed`) never reach the tool result; a peer's credential
 *   is masked before it can;
 * - ssh_read and ssh_inspect validate in the same state, through the tools.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import SshOpsService from "../src/index.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";

const OWNER = "owner-session-aaaa0001";
const BORROWER = "borrower-session-bbbb0002";
const REVOKING = "revoking-session-cccc0003";
const WAITER = "waiter-session-dddd0004";
const CONN = "conn-aaaaaaaa";
const OWN = "conn-ownbbb";
const PROFILE_ID = "11111111-1111-1111-1111-111111111111";
const PROFILE = { profileId: PROFILE_ID, name: "lab", host: "10.0.0.5", port: 22, username: "root" };
const SECRET_TITLE = "机密：下季度预算复盘";
const PEER_SECRET = "S3cret-e2e-password";

/** Keys the panel channel puts on a connection row but the tool contract does not declare. */
const PANEL_ONLY_ROW_KEYS = ["borrowers", "leaseRevoking", "leaseHeld", "queue", "terminalOpened", "ownerTitle", "ownerKey", "ownerRootKey", "agentActive"];

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, sessions: new Set(), ...overrides };
}

/** A real service in the richest ownership state the panel badges know. */
function makeRichService() {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([
    // The owner's connection: opened from the saved resource, a terminal was opened in the panel, the browser holds a reveal token, an agent shell is live.
    [CONN, connection(CONN, { profileId: PROFILE_ID, name: "e2e-owner", terminalOpened: true, agentRevealId: "request-1", sessions: new Set(["s1"]) })],
    // The borrower's OWN connection: a different connection to the SAME user@host:port (same-host peer activity).
    [OWN, connection(OWN, { name: "e2e-borrower" })]
  ]);
  service.activeConnectionId = CONN;
  service.agentAutoConnect = true;
  service.profileTable = {
    get: (id) => (id === PROFILE_ID ? PROFILE : undefined),
    entries: () => [[PROFILE_ID, PROFILE]][Symbol.iterator](),
    values: () => [PROFILE][Symbol.iterator]()
  };
  service.sessions = new Map([["s1", { id: "s1", openedBy: "agent", exited: null, stream: null, captureBuffer: "$ hostname\nhost-a\n", captureHasDropped: false }]]);
  service.ctx = { agents: new Map([OWNER, BORROWER, REVOKING, WAITER].map((key) => [key, { session: { header: { isSeeded: false } }, inject() { throw new Error("no tool in this file may inject a message"); } }])) };
  // A titled owner conversation: the panel shows the title, an agent must not receive it.
  service.agentTitle = (agentKey) => (agentKey === OWNER ? SECRET_TITLE : null);
  service.allowBorrow = false;
  service.borrowRequestTimeoutMs = 300_000;
  service.borrowDeadConnections = new Set();
  service.borrowWaits = new Map();
  service.isConversationRootIdle = () => false;
  service.logUsage = () => {};

  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setDefaultConnection(OWNER, CONN);
  scope.setOwner(OWN, BORROWER);
  scope.setDefaultConnection(BORROWER, OWN);
  scope.touch(CONN, Date.now() - 5_000);
  scope.setWorking(OWNER, true);
  // One live borrower, one whose grant is being taken back, a lease holder and a queued waiter.
  scope.requestPermission(BORROWER, CONN, { commandDigest: "hostname" });
  scope.grantPermission(BORROWER, CONN, { source: "operator", fingerprint: "fp-borrower" });
  scope.requestPermission(REVOKING, CONN, { commandDigest: "uname -a" });
  scope.grantPermission(REVOKING, CONN, { source: "operator", fingerprint: "fp-revoking" });
  scope.beginPermissionRevocation(REVOKING, CONN);
  scope.acquireLease(CONN, REVOKING, { maxHoldMs: 600_000 });
  scope.enqueueQueue(CONN, WAITER, { deadline: Date.now() + 60_000, commandDigest: "ls" });
  return service;
}

function register(service) {
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  return tools;
}

/** Exactly what the host does with a tool result: validate the detached copy against the registered schema. */
const violations = (tool, value) => validateJsonSchemaValue(tool.output.schema, JSON.parse(JSON.stringify(value)), "value");
const execAs = (agentKey) => ({ agent: { id: agentKey } });
const mustValidate = (tool, value, label) => assert.deepEqual(violations(tool, value), [], `${label} satisfies its registered output schema`);

// ── trap sentinel: this state really is the one that broke 0.6.3 ────────────
{
  const service = makeRichService();
  const rawDefault = (await service.listAgentView(OWNER)).value.defaultConnections;
  const rawFull = (await service.listAgentView(OWNER, { detail: "full" })).value.connections;
  const ownerRow = rawDefault.find((row) => row.connectionId === CONN);
  assert.deepEqual(ownerRow.borrowers.map((entry) => entry.agentKey).sort(), [BORROWER, REVOKING].sort(), "one live and one revoking borrower are on the owner's connection");
  for (const key of ["borrowers", "leaseRevoking", "leaseHeld", "queue", "ownerTitle", "ownerKey", "ownerRootKey"]) {
    assert.ok(Object.hasOwn(ownerRow, key), `the service row carries ${key} in this state`);
  }
  assert.equal(ownerRow.ownerKey, OWNER, "v0.7.3: the panel channel gets the FULL owner key (not the tail-8 label)");
  assert.equal(ownerRow.ownerRootKey, OWNER, "v0.7.3: and the root conversation (a root owner is its own root)");
  const fullRow = rawFull.find((row) => row.connectionId === CONN);
  for (const key of ["terminalOpened", "agentSession", "agentRevealId", "borrowers", "leaseRevoking", "queue", "ownerKey", "ownerRootKey"]) {
    assert.ok(Object.hasOwn(fullRow, key), `the full-mode service row carries ${key} in this state`);
  }
  assert.equal(ownerRow.ownerTitle, SECRET_TITLE, "the panel channel does get the owner's conversation title");
}

// ── ssh_list: every mode, every kind of caller ──────────────────────────────
{
  const service = makeRichService();
  const list = register(service).find((tool) => tool.name === "ssh_list");
  assert.ok(list, "ssh_list is registered");
  const declared = {
    default: Object.keys(list.output.schema.properties.defaultConnections.items.properties),
    full: Object.keys(list.output.schema.properties.connections.items.properties)
  };

  // The unprojected service value is what the host refuses (the 0.6.3 failure, reproduced).
  const raw = { mode: "default", agentKey: OWNER, defaultConnections: (await service.listAgentView(OWNER)).value.defaultConnections, activeConnectionId: CONN };
  const rawViolations = violations(list, raw);
  for (const key of ["borrowers", "leaseRevoking", "leaseHeld", "queue", "ownerTitle", "ownerKey", "ownerRootKey"]) {
    assert.ok(rawViolations.some((line) => line.includes(`.${key}"`)), `the host rejects a row carrying ${key}`);
  }

  const cases = [
    [OWNER, {}, "owner, default"],
    [BORROWER, {}, "borrower, default"],
    [WAITER, {}, "waiting stranger, default"],
    [OWNER, { detail: "full" }, "owner, full"],
    [WAITER, { detail: "full" }, "waiting stranger, full"],
    [null, {}, "no agent context, default"],
    [null, { detail: "full" }, "no agent context, full"]
  ];
  const rendered = [];
  for (const [caller, args, label] of cases) {
    const value = await list.execute(args, caller === null ? {} : execAs(caller));
    mustValidate(list, value, `ssh_list (${label})`);
    assert.doesNotMatch(JSON.stringify(value), new RegExp(SECRET_TITLE), `${label}: another conversation's title never reaches a tool result`);
    for (const row of [...(value.defaultConnections ?? []), ...(value.connections ?? [])]) {
      for (const key of PANEL_ONLY_ROW_KEYS) assert.ok(!Object.hasOwn(row, key), `${label}: row ${row.connectionId} has no panel-only key ${key}`);
      const allowed = args.detail === "full" ? declared.full : declared.default;
      for (const key of Object.keys(row)) assert.ok(allowed.includes(key), `${label}: row key ${key} is declared`);
    }
    rendered.push([label, list.output.render(args, value)[0].text]);
  }

  const text = Object.fromEntries(rendered);
  assert.match(text["owner, default"], /^\* e2e-owner: root@10\.0\.0\.5:22 — 归属 你 \(id: conn-aaaaaaaa\)$/m, "the owner still sees its own row");
  assert.match(text["borrower, default"], /^- e2e-owner: root@10\.0\.0\.5:22 — 归属 agent-aaaa0001 \(id: conn-aaaaaaaa\)$/m, "another agent sees the owner as a short label");
  assert.match(text["borrower, default"], /^\* e2e-borrower: root@10\.0\.0\.5:22 — 归属 你/m, "and its own connection as its own");
  assert.match(text["owner, full"], /^\* e2e-owner: root@10\.0\.0\.5:22 \(terminal open\) \[agent-aaaa0001\]$/m, "full mode keeps what agents are allowed: viewing pointer, terminal flag and owner label");
  assert.match(text["owner, full"], /^- e2e-borrower: root@10\.0\.0\.5:22 \[agent-bbbb0002\]$/m, "another agent's connection carries its short owner label");
  assert.match(text["owner, full"], /lab → root@10\.0\.0\.5:22 \[connected\]/, "saved resources still reach the agent when auto-connect is on");
  for (const [, body] of rendered) assert.doesNotMatch(body, new RegExp(SECRET_TITLE), "no rendered list leaks a conversation title");
}

// ── ssh_inspect in the same state ───────────────────────────────────────────
{
  const service = makeRichService();
  const inspect = register(service).find((tool) => tool.name === "ssh_inspect");
  assert.ok(inspect, "ssh_inspect is registered");
  const asBorrower = await inspect.execute({ connection_id: CONN }, execAs(BORROWER));
  mustValidate(inspect, asBorrower, "ssh_inspect (live borrower)");
  assert.equal(asBorrower.permission.status, "active");
  assert.equal(asBorrower.borrow.outcome, "already-active");
  const asWaiter = await inspect.execute({ connection_id: CONN }, execAs(WAITER));
  mustValidate(inspect, asWaiter, "ssh_inspect (waiting stranger)");
  assert.equal(asWaiter.borrow.outcome, "needs-operator");
  const asOwner = await inspect.execute({}, execAs(OWNER));
  mustValidate(inspect, asOwner, "ssh_inspect (owner, self view)");
  assert.equal(asOwner.mode, "self");
  mustValidate(inspect, await inspect.execute({ connection_id: "conn-does-not-exist" }, execAs(OWNER)), "ssh_inspect (unknown id)");
}

// ── ssh_exec: the 0.6.4 hints and the blocked shape, from the tool boundary ─
{
  const service = makeRichService();
  const execTool = register(service).find((tool) => tool.name === "ssh_exec");
  assert.ok(execTool, "ssh_exec is registered");
  // Only the transport-boundary methods are stubbed. Result assembly
  // (executeCommand), decoration and rendering are the real code.
  //
  // The hint shape is exercised on the borrower's OWN connection (OWN), which
  // nobody borrows. Since v0.7.2 a SHARED connection — CONN here, BORROWER
  // holds a live permission on it — carries no peer-activity note, so CONN can
  // no longer show the 0.6.4 shape; the shared case is asserted at the end of
  // this block.
  const execConnection = service.connections.get(OWN);
  service.resolveCallConnection = async () => ({ ok: true, connectionId: OWN, connection: execConnection });
  service.acquireExecSlot = async () => ({ ok: true, seq: 1 });
  service.releaseExecSlot = () => {};
  const innerValue = () => ({
    exitCode: 0, stdout: "host-a\n", stderr: "", cwd: "/home/gamer",
    // Known to the panel channel only; executeCommand must not pass them on.
    display: `mysql -p${PEER_SECRET} -e "select 1"`,
    commandId: "cmd-1", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 12,
    truncated: false, timedOut: false,
    trashed: [{ original: "/tmp/x", trashPath: "/tmp/.Trash/x" }]
  });
  service.execOnConnection = async () => ({ ok: true, value: innerValue() });
  // The shell probe already answered for this connection.
  execConnection.remoteEnv = { os: "Linux", shell: "zsh" };

  // The owner ran a command on the same host four seconds ago (on CONN).
  service.noteHostActivity(service.connections.get(CONN), OWNER, `mysql -p${PEER_SECRET} -e "select 1"`, Date.now() - 4_000);

  const hinted = await execTool.execute({ command: "uname -a" }, execAs(BORROWER));
  mustValidate(execTool, hinted, "ssh_exec with both hints");
  assert.equal(hinted.peerActivity.agent, "agent-aaaa0001", "the peer is a short label, never a session id");
  assert.ok(hinted.peerActivity.secondsAgo >= 4 && hinted.peerActivity.secondsAgo < 60, "the peer's age is in seconds");
  assert.match(hinted.peerActivity.digest, /^mysql -p\*\*\*/, "the peer's credential is masked in the digest");
  assert.deepEqual(hinted.remote, { os: "Linux", shell: "zsh" });
  for (const key of ["display", "trashed"]) assert.ok(!Object.hasOwn(hinted, key), `inner exec key ${key} stays inside the service`);
  assert.doesNotMatch(JSON.stringify(hinted), new RegExp(PEER_SECRET), "the peer's credential never reaches a tool result");
  const hintText = execTool.output.render({}, hinted)[0].text;
  assert.match(hintText, /^\[cwd: \/home\/gamer\]\n远端 shell：zsh Linux。.*通配符/m, "the shell note sits directly under the cwd line");
  assert.match(hintText, /\n⚠ 另一个会话（agent-aaaa0001）\d+ 秒前在这台主机执行过：mysql -p\*\*\*/, "the peer warning names the peer and shows the masked digest");
  assert.doesNotMatch(hintText, new RegExp(PEER_SECRET), "the rendered text does not leak the peer's credential either");

  // The same agent running again is never its own peer.
  const again = await execTool.execute({ command: "uptime" }, execAs(BORROWER));
  mustValidate(execTool, again, "ssh_exec without peer activity");
  assert.equal(again.peerActivity, undefined, "a session is not reported as its own peer");
  assert.doesNotMatch(execTool.output.render({}, again)[0].text, /另一个会话/);

  // Peer activity older than the window is not reported.
  service.noteHostActivity(service.connections.get(CONN), OWNER, "echo stale", Date.now() - 130_000);
  execConnection.remoteEnv = undefined;
  const stale = await execTool.execute({ command: "uptime" }, execAs(BORROWER));
  mustValidate(execTool, stale, "ssh_exec after the peer window and without a probe result");
  assert.equal(stale.peerActivity, undefined, "peer activity older than the window is not reported");
  assert.equal(stale.remote, undefined, "no probe result means no remote key at all");

  // v0.7.2 (D1): the same situation on a SHARED connection. OWNER runs on
  // CONN — where BORROWER holds a live permission — four seconds after
  // BORROWER ran on the same host: the peer note is suppressed by design, and
  // the result still satisfies the registered schema.
  service.resolveCallConnection = async () => ({ ok: true, connectionId: CONN, connection: service.connections.get(CONN) });
  service.execOnConnection = async () => ({ ok: true, value: innerValue() });
  service.noteHostActivity(service.connections.get(OWN), BORROWER, "uptime", Date.now() - 4_000);
  const shared = await execTool.execute({ command: "uname -a" }, execAs(OWNER));
  mustValidate(execTool, shared, "ssh_exec on a shared connection");
  assert.equal(shared.peerActivity, undefined, "a shared connection carries no peer-activity note");
  assert.doesNotMatch(execTool.output.render({}, shared)[0].text, /另一个会话/);

  // Blocked destructive command: the deny shape carries the policy tier.
  service.execOnConnection = async () => service.blockedExecResult(CONN, "rm -rf /tmp/x", "deletes files recursively", { mode: "standard", source: "session" });
  const blocked = await execTool.execute({ command: "rm -rf /tmp/x" }, execAs(OWNER));
  mustValidate(execTool, blocked, "ssh_exec (blocked)");
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.policy, "standard");
  assert.match(execTool.output.render({}, blocked)[0].text, /^⚠️ 已拦截：deletes files recursively/, "a blocked call renders as a refusal");
}

// ── ssh_read in the same state ──────────────────────────────────────────────
{
  const service = makeRichService();
  const read = register(service).find((tool) => tool.name === "ssh_read");
  assert.ok(read, "ssh_read is registered");
  const first = await read.execute({}, execAs(OWNER));
  mustValidate(read, first, "ssh_read (agent shell)");
  assert.equal(first.hasSession, true);
  assert.equal(first.data, "$ hostname\nhost-a\n", "the agent's first read returns the whole capture");
  mustValidate(read, await read.execute({ mode: "tail" }, execAs(OWNER)), "ssh_read (tail)");
  mustValidate(read, await read.execute({}, execAs(BORROWER)), "ssh_read (connection without a shell)");
}


// ── sentinel: every async service call at the tool boundary is awaited ──────
// Reads the tool sources the way the ssh_read defect was found: a call to an
// async service method that is neither awaited, returned, floated nor chained
// is holding a Promise and reading `ok` off it.
{
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
  const linesOf = (path) => readFileSync(path, "utf8").split(/\r?\n/);
  const asyncMethods = new Set();
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".js")) continue;
    for (const line of linesOf(join(srcDir, name))) {
      const match = /^\s+async\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
      if (match) asyncMethods.add(match[1]);
    }
  }
  assert.ok(asyncMethods.has("readCurrentConnection"), "the async method set is read off the service sources");

  const toolDir = join(srcDir, "tools");
  const unawaited = [];
  let callSites = 0;
  for (const name of readdirSync(toolDir)) {
    if (!name.endsWith(".js")) continue;
    linesOf(join(toolDir, name)).forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      for (const match of line.matchAll(/\bservice\.([A-Za-z_$][\w$]*)\s*\(/g)) {
        callSites += 1;
        if (!asyncMethods.has(match[1])) continue;
        const before = line.slice(0, match.index).trimEnd();
        const awaited = /\bawait$/.test(before);
        const returned = /\breturn$/.test(before) || /=>$/.test(before);
        const floated = /\bvoid$/.test(before);
        const chained = /\.then\s*\(/.test(line.slice(match.index));
        if (!awaited && !returned && !floated && !chained) unawaited.push(`${name}:${index + 1}: ${trimmed}`);
      }
    });
  }
  assert.ok(callSites > 50, `the scan really covered the tool boundary (${callSites} service call sites)`);
  assert.deepEqual(unawaited, [], "every async service call made by a tool is awaited, returned, floated or chained");
}

console.log("tool boundary: async calls are awaited; ssh_list / ssh_inspect / ssh_exec / ssh_read satisfy their registered schemas in the rich ownership state");
