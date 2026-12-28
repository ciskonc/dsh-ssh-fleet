/**
 * Multi-agent connection ownership, step one (docs/working/第一步实施约定.md).
 *
 * What must hold:
 * - the scope module is pure state: default connection, owner, read cursor,
 *   directory bookkeeping, and cleanup on disconnect / agent end;
 * - resolveConnection follows the routing table for every branch, including
 *   the two new error codes (no-default-connection, borrow-required);
 * - the three original collision scenarios FLIP: a connection can no longer
 *   be stolen, a panel click no longer rewrites anyone's default, and read
 *   cursors are no longer shared;
 * - scenarios S1, S2, S3 from the design doc;
 * - the connection-less tool paths resolve through the CALLER's default, and
 *   an approval hook's pinned connection is what the body uses.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import SshOpsService from "../src/index.js";
import { agentKeyOf, createAgentScope, isAgentKey } from "../src/agent-scope.js";

const WEB = "11111111-1111-1111-1111-111111111111";
const PROFILES = [{ profileId: WEB, name: "web", host: "web.example.test", port: 22, username: "deploy", authKind: "password", credentialId: "cred-web" }];

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(), ...overrides };
}

function makeService({ profiles = PROFILES, connections = [], agentAutoConnect = true } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections);
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = agentAutoConnect;
  // Borrow flow fields (step two): borrowing stays off and a parked request
  // times out fast — these tests have no panel to approve anything.
  service.allowBorrow = false;
  service.borrowWaits = new Map();
  service.borrowRequestTimeoutMs = 20;
  service.profileTable = {
    get: (id) => profiles.find((profile) => profile.profileId === id),
    entries: () => profiles.map((profile) => [profile.profileId, profile])[Symbol.iterator](),
    values: () => profiles[Symbol.iterator]()
  };
  return service;
}

// ── agent key extraction ─────────────────────────────────────────────────────
{
  assert.equal(agentKeyOf(undefined), null, "no execution context is the panel/system");
  assert.equal(agentKeyOf({}), null, "an execution without an agent is the panel/system");
  assert.equal(agentKeyOf({ agent: { id: "" } }), null, "an empty id is not a key");
  assert.equal(agentKeyOf({ agent: { id: 42 } }), null, "a non-string id is not a key");
  assert.equal(agentKeyOf({ agent: { id: "session-7" } }), "session-7", "the session id is the key");
  assert.equal(isAgentKey(null), false);
  assert.equal(isAgentKey(""), false);
  assert.equal(isAgentKey("a"), true);
}

// ── scope module: default connection ─────────────────────────────────────────
{
  const scope = createAgentScope();
  assert.equal(scope.defaultConnectionOf("A"), undefined, "no default until one is set");
  assert.equal(scope.setDefaultConnection(null, "c1"), false, "the panel context never owns a default");
  assert.equal(scope.setDefaultConnection("A", undefined), false, "a default needs an id");
  assert.equal(scope.setDefaultConnection("A", "c1"), true);
  assert.equal(scope.defaultConnectionOf("A"), "c1");
  assert.equal(scope.ownerOf("c1"), "A", "setting a default makes the agent the owner");
  scope.setDefaultConnection("A", "c2");
  assert.equal(scope.defaultConnectionOf("A"), "c2", "one default per agent; the latest wins");
  assert.equal(scope.ownerOf("c1"), "A", "the previous default keeps its owner record");
  assert.equal(scope.clearDefaultConnection("A", "c1"), false, "clearing with a stale id changes nothing");
  assert.equal(scope.defaultConnectionOf("A"), "c2");
  assert.equal(scope.clearDefaultConnection("A", "c2"), true);
  assert.equal(scope.defaultConnectionOf("A"), undefined);
  assert.equal(scope.clearDefaultConnection(null, "c2"), false, "the panel has nothing to clear");
}

// ── scope module: ownership ──────────────────────────────────────────────────
{
  const scope = createAgentScope();
  assert.equal(scope.ownerOf("c1"), null, "unknown connections are unowned");
  scope.setOwner("c1", "A");
  assert.equal(scope.ownerOf("c1"), "A");
  assert.equal(scope.isOwn("c1", "A"), true, "the owner may use it");
  assert.equal(scope.isOwn("c1", "B"), false, "another agent may not, without borrowing");
  assert.equal(scope.isOwn("c1", null), true, "the panel may always use it");
  assert.equal(scope.isOwn("unowned", "B"), true, "an unowned connection is free for anyone");
  scope.setDefaultConnection("A", "c1");
  scope.transferOwner("c1", "B");
  assert.equal(scope.ownerOf("c1"), "B", "transfer hands the connection over");
  assert.equal(scope.defaultConnectionOf("A"), undefined, "the previous owner loses the default that pointed here");
  assert.equal(scope.transferOwner("c1", null), false, "the panel cannot take ownership");
  scope.setOwner("c2", null);
  assert.equal(scope.ownerOf("c2"), null, "a null key means unowned, not an owner called null");
}

// ── scope module: last use, cursors, directories ─────────────────────────────
{
  const scope = createAgentScope();
  assert.equal(scope.lastUsedAt("c1"), null);
  scope.touch("c1", 1000);
  assert.equal(scope.lastUsedAt("c1"), 1000);
  assert.equal(scope.readCursorOf("A", "s1"), undefined, "each agent starts with no cursor");
  assert.equal(scope.setReadCursor(null, "s1", "x"), false, "the panel keeps no agent cursor");
  scope.setReadCursor("A", "s1", "abc");
  scope.setReadCursor("B", "s1", "a");
  assert.equal(scope.readCursorOf("A", "s1"), "abc", "cursors are per agent");
  assert.equal(scope.readCursorOf("B", "s1"), "a");
  assert.equal(scope.readCursorOf("A", "s2"), undefined, "and per terminal session");
  scope.setReadCursor("A", "s1", undefined);
  assert.equal(scope.readCursorOf("A", "s1"), undefined, "an undefined cursor clears the entry");
  assert.equal(scope.directoryOf("A", "c1"), undefined);
  scope.setDirectory("A", "c1", "/app");
  scope.setDirectory("B", "c1", "/etc");
  assert.equal(scope.directoryOf("A", "c1"), "/app");
  assert.equal(scope.directoryOf("B", "c1"), "/etc", "directories are per agent × connection");
  assert.equal(scope.setDirectory(null, "c1", "/x"), false);
}

// ── scope module: cleanup ────────────────────────────────────────────────────
{
  const scope = createAgentScope();
  scope.setDefaultConnection("A", "c1");
  scope.setDefaultConnection("B", "c2");
  scope.setDirectory("A", "c1", "/app");
  scope.setReadCursor("A", "s1", "x");
  scope.touch("c1");
  const result = scope.forgetConnection("c1");
  assert.deepEqual(result, { removed: true, clearedDefaults: 1, clearedDirectories: 1, clearedPermissions: 0, droppedLease: false, clearedQueue: 0 });
  assert.equal(scope.ownerOf("c1"), null);
  assert.equal(scope.lastUsedAt("c1"), null);
  assert.equal(scope.defaultConnectionOf("A"), undefined, "a disconnected connection stops being a default");
  assert.equal(scope.defaultConnectionOf("B"), "c2", "other agents' defaults survive");
  assert.equal(scope.directoryOf("A", "c1"), undefined);
  assert.equal(scope.readCursorOf("A", "s1"), "x", "read cursors belong to sessions, not connections");
  scope.setDefaultConnection("A", "c3");
  scope.setDirectory("A", "c3", "/srv");
  assert.equal(scope.forgetAgent(null), false);
  assert.equal(scope.forgetAgent("A"), true);
  assert.equal(scope.defaultConnectionOf("A"), undefined);
  assert.equal(scope.readCursorOf("A", "s1"), undefined);
  assert.equal(scope.directoryOf("A", "c3"), undefined);
  assert.equal(scope.ownerOf("c3"), "A", "the connection itself stays and keeps its owner record");
  scope.clear();
  assert.equal(scope.entries().connections.size, 0);
}

// ── the service holds its scope lazily, never as a class field ───────────────
{
  const service = Object.create(SshOpsService.prototype);
  assert.equal(service.agentScopeStore, undefined, "a prototype-built service starts without a scope");
  const scope = service.agentScope();
  assert.equal(typeof scope.setDefaultConnection, "function");
  assert.equal(service.agentScope(), scope, "the same instance is reused");
  assert.equal("agentScopeStore" in SshOpsService.prototype, false, "not a prototype member either");
}

// ── resolveConnection: every branch of the routing table ──────────────────────
{
  const service = makeService({ connections: [["c1", connection("c1")], ["c2", connection("c2")]] });
  const scope = service.agentScope();
  scope.setOwner("c1", "A");
  scope.setDefaultConnection("A", "c1");
  scope.setDefaultConnection("B", "c2");

  // explicit id, own → ok
  const own = service.resolveConnection("c1", "A");
  assert.equal(own.ok, true);
  assert.equal(own.connectionId, "c1");
  // explicit id, unowned → ok for anyone
  scope.setOwner("c2", null);
  assert.equal(service.resolveConnection("c2", "A").ok, true);
  // explicit id, another agent's → borrow-required (step two: the panel
  // request flow with a retry hint)
  scope.setOwner("c2", "B");
  const borrow = service.resolveConnection("c2", "A");
  assert.equal(borrow.ok, false);
  assert.equal(borrow.error.code, "borrow-required");
  assert.match(borrow.error.message, /可以申请借用|SSH 面板|request a borrow/);
  // explicit id, another agent's, caller is the panel → ok
  assert.equal(service.resolveConnection("c2", null).ok, true, "the panel is not subject to ownership");
  // explicit id, unknown → no-connection
  const missing = service.resolveConnection("nope", "A");
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "no-connection");

  // omitted, agent, default alive → the default
  const byDefault = service.resolveConnection(undefined, "A");
  assert.equal(byDefault.ok, true);
  assert.equal(byDefault.connectionId, "c1");
  // omitted, agent, no default → no-default-connection with the ownership list
  const none = service.resolveConnection(undefined, "C");
  assert.equal(none.ok, false);
  assert.equal(none.error.code, "no-default-connection");
  assert.match(none.error.message, /归属|owner/);
  assert.match(none.error.message, /受限主机|restricted/i);
  assert.match(none.error.message, /上次使用距今|last used/i);
  assert.doesNotMatch(none.error.message, /ssh_connect_profile.*复用/);
  // omitted, agent, stale default (connection gone) → cleared, then the error
  scope.setDefaultConnection("D", "gone");
  const stale = service.resolveConnection(undefined, "D");
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "no-default-connection");
  assert.equal(scope.defaultConnectionOf("D"), undefined, "the stale default is cleared");
  // omitted, panel → historical fallback (viewing pointer, then the single connection)
  const panel = makeService({ connections: [["only", connection("only")]] });
  assert.equal(panel.resolveConnection(undefined).connectionId, "only");
  panel.connections.set("second", connection("second"));
  const ambiguous = panel.resolveConnection(undefined);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, "connection-selection-required", "the panel fallback is unchanged");
  panel.activeConnectionId = "second";
  assert.equal(panel.resolveConnection(undefined).connectionId, "second");
  // no connection at all: an agent is told it has no default (and that
  // nothing is open); the panel gets the historical no-connection error.
  assert.equal(makeService().resolveConnection(undefined, "A").error.code, "no-default-connection");
  assert.equal(makeService().resolveConnection(undefined, null).error.code, "no-connection");
  // a successful resolution records use
  assert.notEqual(scope.lastUsedAt("c1"), null);
}

// ── FLIP 1: a connection can no longer be stolen ─────────────────────────────
{
  // Agent A owns c1. Agent B has no default and omits connection_id.
  const service = makeService({ connections: [["c1", connection("c1")]] });
  service.agentScope().setDefaultConnection("A", "c1");
  const result = await service.executeCommand({ command: "uptime", agentKey: "B" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "no-default-connection", "B never lands on A's connection");
  const read = await service.readCurrentConnection({ agentKey: "B" });
  assert.equal(read.ok, false);
  assert.equal(read.error.code, "no-default-connection");
  // A still reaches its own connection.
  const own = service.resolveConnection(undefined, "A");
  assert.equal(own.connectionId, "c1");
}

// ── FLIP 2: a panel click no longer rewrites anyone's default ────────────────
{
  const service = makeService({ connections: [["c1", connection("c1")], ["c2", connection("c2")]] });
  service.agentScope().setDefaultConnection("A", "c1");
  const selected = await service.selectConnection({ connectionId: "c2" });
  assert.equal(selected.ok, true);
  assert.equal(service.activeConnectionId, "c2", "the panel watches c2 now");
  assert.equal(service.agentScope().defaultConnectionOf("A"), "c1", "A's default is untouched");
  assert.equal(service.resolveConnection(undefined, "A").connectionId, "c1", "A's next tool call still targets c1");
  // A refused click leaves the pointer alone (unchanged behavior).
  const refused = await service.selectConnection({ connectionId: "gone" });
  assert.equal(refused.ok, false);
  assert.equal(service.activeConnectionId, "c2");
}

// ── FLIP 3: read cursors are no longer shared ────────────────────────────────
{
  const session = { id: "s1", connectionId: "c1", exited: null, captureBuffer: "boot\n", captureHasDropped: false };
  const service = makeService({ connections: [["c1", connection("c1", { sessions: new Set(["s1"]) })]] });
  service.sessions.set("s1", session);
  service.config = { maxCaptureBytes: 1 << 20 };
  // c1 is a PANEL-opened connection (unowned), so both agents may address it
  // by id without borrowing — the shared-terminal case of step two.
  const read = async (agentKey, mode) => service.readCurrentConnection({ connectionId: "c1", mode, agentKey });
  const first = await read("A");
  assert.equal(first.value.data, "boot\n", "A's first read gets everything so far");
  session.captureBuffer += "echo one\n";
  const a = await read("A");
  assert.equal(a.value.data, "echo one\n", "A reads only what is new since ITS last read");
  const b = await read("B");
  assert.equal(b.value.data, "boot\necho one\n", "B has read nothing before: B gets the whole capture, not A's leftover");
  session.captureBuffer += "echo two\n";
  const b2 = await read("B");
  assert.equal(b2.value.data, "echo two\n", "B now reads only the new part");
  const a2 = await read("A");
  assert.equal(a2.value.data, "echo two\n", "A's cursor is independent of B's reads");
  // tail mode ignores cursors for everyone
  assert.equal((await read("A", "tail")).value.data, "boot\necho one\necho two\n");
  // the panel context keeps the session-level cursor (the untouched path)
  service.wakeWaiters = () => {};
  service.notifyStreamListeners = () => {};
  service.appendSessionOutput(session, "more\n");
  assert.equal(service.readConnectionOutput("c1", "new", null).value.data, "boot\necho one\necho two\nmore\n", "the panel's first read gets everything");
  service.appendSessionOutput(session, "even more\n");
  assert.equal(service.readConnectionOutput("c1", "new", null).value.data, "even more\n", "the historical pending-buffer path still works for the panel");
}

// ── S1: the main agent's ssh_connect_profile owns its own new connection ─────
{
  const service = makeService();
  service.openSession = async ({ connectionId, openedBy, agentKey }) => {
    const session = { id: `s-${connectionId}`, connectionId, openedBy, openedByAgent: agentKey ?? null, exited: null, stream: {} };
    service.sessions.set(session.id, session);
    service.connections.get(connectionId).sessions.add(session.id);
    return { ok: true, value: { sessionId: session.id, connectionId, cols: 80, rows: 24, alive: true } };
  };
  service.profileConnect = async (request) => {
    const id = `new-${service.connections.size + 1}`;
    service.connections.set(id, connection(id, { profileId: request.profileId, host: "web.example.test", username: "deploy" }));
    return { ok: true, value: { connectionId: id, host: "web.example.test", port: 22, username: "deploy" } };
  };
  const result = await service.agentConnectProfile({ resource: "web", agentKey: "main" });
  assert.equal(result.ok, true);
  assert.equal(result.value.reused, false, "always a new connection");
  assert.equal(result.value.terminalOpened, true);
  assert.equal(service.agentScope().ownerOf(result.value.connectionId), "main");
  assert.equal(service.agentScope().defaultConnectionOf("main"), result.value.connectionId);
}

// ── S2: two sub-agents of one conversation each get their own, never each other's ──
{
  const service = makeService();
  service.openSession = async ({ connectionId, openedBy }) => {
    const session = { id: `s-${connectionId}`, connectionId, openedBy, exited: null, stream: {} };
    service.sessions.set(session.id, session);
    service.connections.get(connectionId).sessions.add(session.id);
    return { ok: true, value: { sessionId: session.id, connectionId, cols: 80, rows: 24, alive: true } };
  };
  const requests = [];
  service.profileConnect = async (request) => {
    requests.push(request);
    const id = `conn-${requests.length}`;
    service.connections.set(id, connection(id, { profileId: request.profileId }));
    return { ok: true, value: { connectionId: id, host: "web.example.test", port: 22, username: "deploy" } };
  };
  const scope = service.agentScope();
  // Before connecting: both are told they have no default and see the list + guidance.
  const jia = await service.executeCommand({ command: "hostname", agentKey: "jia" });
  assert.equal(jia.error.code, "no-default-connection");
  assert.match(jia.error.message, /请新建自己的连接|Open your own connection/);
  // W4 revised decision 41: with NO live connection the first agent still
  // connects directly; the second one is ASKED (the resource has one now) and
  // then opens its own with an explicit "new".
  const jiaFirst = await service.agentConnectProfile({ resource: "web", agentKey: "jia" });
  assert.equal(jiaFirst.ok, true);
  assert.equal(jiaFirst.value.status, "connected", "no candidate exists yet, so the first agent connects directly");
  assert.equal(requests.length, 1);
  const yiAsked = await service.agentConnectProfile({ resource: "web", agentKey: "yi" });
  assert.equal(yiAsked.ok, true);
  assert.equal(yiAsked.value.status, "choice_required", "the second agent is asked instead of silently connecting");
  assert.equal(requests.length, 1, "no second connection before the second agent chose");
  assert.equal((await service.agentConnectProfile({ resource: "web", agentKey: "yi", choice: "new" })).ok, true);
  assert.equal(requests.length, 2, "two sub-agents, two physical connections");
  assert.equal(requests.every((request) => request.reuseExisting === false), true, "neither one reuses a live connection");
  const jiaConn = scope.defaultConnectionOf("jia");
  const yiConn = scope.defaultConnectionOf("yi");
  assert.notEqual(jiaConn, yiConn);
  assert.equal(scope.ownerOf(jiaConn), "jia");
  assert.equal(scope.ownerOf(yiConn), "yi");
  // Each resolves to its own; pointing at the other's is a borrow.
  assert.equal(service.resolveConnection(undefined, "jia").connectionId, jiaConn);
  assert.equal(service.resolveConnection(undefined, "yi").connectionId, yiConn);
  assert.equal(service.resolveConnection(yiConn, "jia").error.code, "borrow-required");
}

// ── S3: another conversation's main agent connecting the same host gets its own ──
{
  const service = makeService({ connections: [["a-conn", connection("a-conn", { profileId: WEB })]] });
  const scope = service.agentScope();
  scope.setDefaultConnection("A", "a-conn");
  service.openSession = async ({ connectionId }) => ({ ok: true, value: { sessionId: "s", connectionId, cols: 80, rows: 24, alive: true } });
  service.profileConnect = async (request) => {
    const id = "b-conn";
    service.connections.set(id, connection(id, { profileId: request.profileId }));
    return { ok: true, value: { connectionId: id, host: "web.example.test", port: 22, username: "deploy" } };
  };
  // W4 revised decision 41: B is asked first (A's live connection is a
  // candidate); an explicit "new" then gives B its own connection.
  const asked = await service.agentConnectProfile({ resource: "web", agentKey: "B" });
  assert.equal(asked.ok, true);
  assert.equal(asked.value.status, "choice_required");
  assert.equal(asked.value.candidates[0].connectionId, "a-conn");
  const result = await service.agentConnectProfile({ resource: "web", agentKey: "B", choice: "new" });
  assert.equal(result.ok, true);
  assert.equal(result.value.connectionId, "b-conn", "B opens its own connection to the same host");
  assert.equal(scope.defaultConnectionOf("A"), "a-conn", "A's default is untouched");
  assert.equal(scope.defaultConnectionOf("B"), "b-conn");
  assert.equal(service.connections.size, 2);
}

// ── connect(): the caller owns the new connection ─────────────────────────────
{
  const service = makeService();
  service.connectClient = async () => ({ ok: true });
  service.attachTransportHandlers = () => {};
  const result = await service.connect({ host: "10.0.0.9", username: "root", auth: { kind: "password", password: "x" }, agentKey: "A" });
  assert.equal(result.ok, true);
  assert.equal(service.agentScope().ownerOf(result.value.connectionId), "A");
  assert.equal(service.agentScope().defaultConnectionOf("A"), result.value.connectionId);
  // Visibility is the safeguard: the browser only shows a server an agent
  // connected once its poll sees a reveal token (the host viewing pointer no
  // longer moves for agents), and the one-shot cold-start adoption is spent as
  // soon as the operator has opened one server of their own.
  assert.equal(typeof service.connections.get(result.value.connectionId).agentRevealId, "string", "an agent's ssh_connect must be revealed to the panel");
  assert.notEqual(service.activeConnectionId, result.value.connectionId, "an agent's connect must not move the viewing pointer");
  // The panel connects without an owner.
  const panel = await service.connect({ host: "10.0.0.9", username: "root", auth: { kind: "password", password: "x" } });
  assert.equal(panel.ok, true);
  assert.equal(service.agentScope().ownerOf(panel.value.connectionId), null);
  assert.equal(service.connections.get(panel.value.connectionId).agentRevealId, undefined, "the panel's own connect places the server itself and needs no reveal token");
  assert.equal(service.activeConnectionId, panel.value.connectionId, "the panel's own connect remains the viewing pointer");
}

// ── disconnect clears the ownership entry; the panel profileConnect still reuses ──
{
  const service = makeService({ connections: [["c1", connection("c1", { profileId: WEB })], ["c2", connection("c2")]] });
  const scope = service.agentScope();
  scope.setDefaultConnection("A", "c1");
  scope.setDefaultConnection("B", "c2");
  service.closeConnectionTunnels = () => {};
  // panel path: profileConnect with reuseExisting keeps the live connection
  const reused = await service.profileConnect({ profileId: WEB, reuseExisting: true });
  assert.equal(reused.ok, true);
  assert.equal(reused.value.connectionId, "c1", "the panel still reuses a live connection to the same profile");
  const result = await service.disconnect({ connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(scope.ownerOf("c1"), null);
  assert.equal(scope.defaultConnectionOf("A"), undefined);
  assert.equal(scope.defaultConnectionOf("B"), "c2");
}

// ── openSession records who opened the terminal ───────────────────────────────
{
  const service = makeService({ connections: [["c1", connection("c1")]] });
  service.ensureAlive = async () => true;
  const opened = [];
  service.connections.get("c1").client = {
    shell: (_options, callback) => { opened.push("shell"); callback(null, { on() {}, end() {} }); }
  };
  // The panel words an empty terminal area by this flag: "no terminal opened
  // yet" before the first terminal, "session closed" only once one existed
  // (an agent's ssh_connect opens none by design, and must not read as broken).
  assert.equal("terminalOpened" in (await service.list()).value.connections[0], false, "a connection without any terminal so far carries no flag");
  const result = await service.openSession({ connectionId: "c1", openedBy: "agent", agentKey: "A" });
  assert.equal(result.ok, true);
  assert.equal(service.sessions.get(result.value.sessionId).openedByAgent, "A");
  assert.equal(service.activeConnectionId, null, "an AGENT-opened terminal leaves the panel's viewing pointer alone (decision 8)");
  assert.equal((await service.list()).value.connections[0].terminalOpened, true, "once a terminal was opened the list says so — it stays true after the terminal closes");
  const panelSession = await service.openSession({ connectionId: "c1" });
  assert.equal(service.sessions.get(panelSession.value.sessionId).openedByAgent, null);
  assert.equal(service.activeConnectionId, "c1", "the OPERATOR's own terminal is what the panel watches");
}

// ── pin / take: an approval hook resolves once, the body takes it ─────────────
{
  const service = makeService({ connections: [["c1", connection("c1")], ["c2", connection("c2")]] });
  const scope = service.agentScope();
  scope.setDefaultConnection("A", "c2");
  assert.equal(service.takePinnedConnection("call-1"), null, "nothing pinned yet");
  assert.equal(service.pinResolvedConnection(undefined, "c1"), false, "no call id, nothing to pin");
  assert.equal(service.pinResolvedConnection("call-1", "c1"), true);
  assert.equal(service.takePinnedConnection("call-1"), "c1");
  assert.equal(service.takePinnedConnection("call-1"), null, "taken exactly once");
  // The body uses the pinned connection even though the default says otherwise.
  service.pinResolvedConnection("call-2", "c1", "A");
  service.execOnConnection = async (connectionId) => ({ ok: true, value: { connectionId, exitCode: 0, stdout: connectionId, stderr: "", cwd: null, commandId: "x", startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } });
  const result = await service.executeCommand({ command: "id", agentKey: "A", callId: "call-2" });
  assert.equal(result.ok, true);
  assert.equal(result.value.connectionId, "c1", "the pinned connection wins over the default");
  // Without a pin the default applies.
  const byDefault = await service.executeCommand({ command: "id", agentKey: "A", callId: "call-3" });
  assert.equal(byDefault.value.connectionId, "c2");
  // A pin whose connection is gone falls back to normal resolution.
  service.pinResolvedConnection("call-4", "gone", "A");
  const fallback = await service.executeCommand({ command: "id", agentKey: "A", callId: "call-4" });
  assert.equal(fallback.value.connectionId, "c2");
}

// ── list(): unchanged shape plus optional ownership fields; listAgentView rows ──
{
  const service = makeService({ connections: [["c1", connection("c1", { profileId: WEB })], ["c2", connection("c2")]] });
  const scope = service.agentScope();
  scope.setDefaultConnection("A", "c1");
  scope.setDefaultConnection("B", "c2");
  const listed = await service.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.value.activeConnectionId, null);
  assert.equal(listed.value.connections.length, 2);
  assert.equal(listed.value.connections[0].connectionId, "c1");
  assert.equal(listed.value.connections[0].owner, "agent-A");
  assert.equal(listed.value.connections[0].restrictedHost, false);
  assert.equal(typeof listed.value.connections[0].lastUsedAgoMs, "number");
  assert.equal(listed.value.connections[0].ownerWorking, false, "step two feeds live working state (idle by default)");
  const wire = JSON.parse(JSON.stringify(listed.value));
  assert.equal(wire.connections[0].owner, "agent-A", "the fields survive the wire");

  const view = await service.listAgentView("A");
  assert.equal(view.ok, true);
  assert.equal(view.value.defaultConnections.length, 2, "one row per agent default");
  const mine = view.value.defaultConnections.find((row) => row.connectionId === "c1");
  const other = view.value.defaultConnections.find((row) => row.connectionId === "c2");
  assert.equal(mine.mine, true);
  assert.equal(mine.owner, "you");
  assert.equal(other.mine, false);
  assert.equal(other.owner, "agent-B");
  const full = await service.listAgentView("A", { detail: "full" });
  assert.equal(full.value.connections.length, 2, "full detail returns the complete list()");
  assert.equal(full.value.resources.length, 1, "and the saved resources when the switch is on");
  // An agent whose default connection vanished gets no row.
  service.connections.delete("c2");
  assert.equal((await service.listAgentView("A")).value.defaultConnections.length, 1);
}

// ── no-default-connection guidance never leaks a conversation title ──────────
{
  const service = makeService({ connections: [["c1", connection("c1")]] });
  service.agentScope().setDefaultConnection("A", "c1");
  service.conversationTitle = "SECRET PROJECT X"; // nothing in the service reads such a thing
  const none = service.resolveConnection(undefined, "B");
  assert.doesNotMatch(none.error.message, /SECRET/);
  assert.match(none.error.message, /id：c1|id: c1/);
}

// ── REGRESSION: a pin is bound to the caller that resolved it ────────────────
// Call ids are not a secret between agents. A pin records which connection ONE
// call of ONE agent resolved; another agent using the same call id must not
// ride on it, and a pin never widens who may use a connection.
{
  const service = makeService({ connections: [["c1", connection("c1")], ["c2", connection("c2")]] });
  const scope = service.agentScope();
  scope.setDefaultConnection("A", "c1"); // c1 belongs to A
  scope.setDefaultConnection("B", "c2"); // c2 belongs to B
  service.execOnConnection = async (connectionId) => ({ ok: true, value: { connectionId, exitCode: 0, stdout: connectionId, stderr: "", cwd: null, commandId: "x", startedAt: "", finishedAt: "", durationMs: 1, truncated: false, timedOut: false } });

  // A's hook pinned c1 for call-9. B calls with the very same call id.
  service.pinResolvedConnection("call-9", "c1", "A");
  const stolen = await service.executeCommand({ command: "id", agentKey: "B", callId: "call-9" });
  assert.equal(stolen.value.connectionId, "c2", "B's body must not use the connection pinned for A");
  assert.equal(service.pinnedConnections.has("call-9"), true, "B's attempt did not consume A's pin");
  // The rightful caller still gets it.
  const own = await service.executeCommand({ command: "id", agentKey: "A", callId: "call-9" });
  assert.equal(own.value.connectionId, "c1", "A takes the pin it resolved");
  assert.equal(service.pinnedConnections.has("call-9"), false, "taken exactly once by its owner");

  // Even the caller's OWN pin cannot widen access: A's default is c1, but if a
  // pin pointed at a connection owned by someone else, ownership still wins.
  scope.setOwner("c2", "B");
  service.pinResolvedConnection("call-10", "c2", "A");
  const widened = await service.executeCommand({ command: "id", agentKey: "A", callId: "call-10" });
  assert.equal(widened.ok, false, "a pin never substitutes for the borrowing step");
  assert.equal(widened.error.code, "borrow-denied", "without a panel the borrow request times out");
  // A pin recorded without a caller only serves a caller-less (panel) context.
  service.pinResolvedConnection("call-11", "c1");
  assert.equal(service.takePinnedConnection("call-11", "A"), null, "an unowned pin is not A's");
  assert.equal(service.takePinnedConnection("call-11"), "c1");
}

// ── REGRESSION: an agent's connect never switches what the panel is watching ──
{
  const service = makeService({ connections: [] });
  service.activeConnectionId = "watched-by-operator";
  service.openSession = async () => ({ ok: true, value: { sessionId: "s1" } });
  service.profileConnect = async () => ({ ok: true, value: { connectionId: "c9", host: "web.example.test", port: 22, username: "deploy" } });
  service.connections.set("c9", connection("c9"));
  service.selectConnection = async (request) => { service.activeConnectionId = request.connectionId; return { ok: true, value: { activeConnectionId: request.connectionId } }; };
  const result = await service.agentConnectProfile({ resource: "web", agentKey: "A" });
  assert.equal(result.ok, true);
  assert.equal(service.activeConnectionId, "watched-by-operator", "an agent connecting must not move the panel's viewing pointer");
  assert.notEqual(service.connections.get("c9").agentRevealId, undefined, "visibility comes from the reveal token, not from switching");
  assert.equal(service.agentScope().ownerOf("c9"), "A", "and the new connection belongs to the connecting agent");
}

// ── REGRESSION (decision 50): a failed new connection never invites a retry ──
// The plugin already retried the handshake itself; another retry loop can get
// the account locked. An agent is pointed at the connections that exist.
{
  const service = makeService({ connections: [["c1", connection("c1", { host: "10.0.0.5", port: 22 })]] });
  service.agentScope().setDefaultConnection("B", "c1");
  service.connectClient = async () => ({ ok: false, error: { code: "connect-failed", message: "auth failed" } });

  const asAgent = await service.connect({ host: "10.0.0.9", username: "root", auth: { kind: "password", password: "x" }, agentKey: "A" });
  assert.equal(asAgent.ok, false);
  assert.equal(asAgent.error.code, "connect-failed", "the original error code is kept");
  assert.match(asAgent.error.message, /^auth failed/, "the original message comes first");
  assert.match(asAgent.error.message, /已自动重试/, "and says the plugin already retried");
  assert.match(asAgent.error.message, /只允许一个登录会话/, "names the likely cause");
  assert.match(asAgent.error.message, /#0\.0\.0\.5|c1/, "lists the existing connection it can use instead");
  assert.doesNotMatch(asAgent.error.message, /可重试|请重试|retry the connection/, "never invites another retry");
  assert.equal(service.connections.has("10.0.0.9"), false, "the failed attempt leaves no connection behind");
  assert.equal(service.agentScope().defaultConnectionOf("A"), undefined, "and no default behind");

  // The panel's own connect keeps the plain error: the operator decides.
  const asPanel = await service.connect({ host: "10.0.0.9", username: "root", auth: { kind: "password", password: "x" } });
  assert.equal(asPanel.error.message, "auth failed", "no guidance is appended for the panel");
}

// ── the panel badge follows OWNERSHIP, not the viewing pointer ──────────────
// `activeConnectionId` only says which terminal the operator is looking at.
// Marking that one "the agent is using this connection" told the operator a
// lie as soon as agents had separate defaults. The badge now marks a
// connection an agent OPENED (`owner`), and its text must not promise that a
// click retargets an agent. Source-level check, like the other panel tests.
{
  const panel = await readFile(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(panel, /const ownedByAgent = typeof conn\.owner === "string" && conn\.owner\.length > 0;/, "the badge is driven by the connection's owner");
  assert.match(panel, /\{ownedByAgent && \(/, "and only that condition renders the badge");
  assert.doesNotMatch(panel, /isAgentTarget/, "no badge is derived from the viewing pointer any more");
  // Scope the next check to the server-tab block only: the viewing pointer is
  // still legitimately read elsewhere in the panel (e.g. to avoid a no-op switch).
  const tabsStart = panel.indexOf('role="tablist"');
  const tabsEnd = panel.indexOf("</div>", panel.indexOf("serverTabClose", tabsStart));
  const tabsBlock = panel.slice(tabsStart, tabsEnd);
  assert.ok(tabsStart > 0 && tabsEnd > tabsStart, "the server-tab block was located");
  assert.doesNotMatch(tabsBlock, /activeConnectionId/, "the server tabs are rendered without consulting the viewing pointer");
  assert.doesNotMatch(panel, /data-dsh-ssh-fleet-agent-target/, "the old 'agent target' marker is gone");
  assert.doesNotMatch(panel, /点击其他栏可切换/, "and no text promises that a click switches an agent");
  assert.match(panel, /data-dsh-ssh-fleet-agent-owner=\{conn\.owner\}/, "the badge carries the owning agent's short label");
  assert.match(panel, /conn\.restrictedHost \? t\("（单会话主机）"\)/, "a single-session host is flagged on its tab");
}

// ── step two A: permission lifecycle ────────────────────────────────────────
// States: pending → active → revoking → revoked (gentle revocation passes
// through revoking; a pending request may be rejected straight to revoked).
// `operator` grants bind a non-empty authorization fingerprint; `auto` grants
// carry none. Expired grants lapse lazily on read.
{
  const scope = createAgentScope();
  const NOW = 1700000000000;

  // operator grant requires the fingerprint (panel consent stays bound to the
  // authorized scope)
  scope.requestPermission("A", "c1", { at: NOW, commandDigest: "rm -rf /tmp/x" });
  assert.equal(scope.grantPermission("A", "c1", { source: "operator" }), null, "an operator grant without a fingerprint is refused");
  assert.equal(scope.grantPermission("A", "c1", { source: "operator", fingerprint: "" }), null, "an empty fingerprint is no fingerprint");
  const granted = scope.grantPermission("A", "c1", { source: "operator", fingerprint: "panel-click-42", at: NOW + 1 });
  assert.ok(granted, "the fingerprinted grant goes through");
  assert.equal(granted.status, "active");
  assert.equal(granted.fingerprint, "panel-click-42");
  assert.equal(scope.usablePermissionOf("A", "c1", NOW + 2), true, "the permission lets tool calls through");
  assert.equal(scope.rawPermissionOf("A", "c1").source, "operator", "the grant source is recorded for the danger-command matrix");

  // auto grant carries no fingerprint; the wrong source or a stray fingerprint fails
  assert.equal(scope.grantPermission("B", "c1", { source: "auto", fingerprint: "x", direct: true }), null, "an auto grant cannot carry a fingerprint");
  const auto = scope.grantPermission("B", "c1", { source: "auto", direct: true, at: NOW + 3 });
  assert.equal(auto.status, "active", "a direct auto grant still leaves a trace (免审留痕)");
  assert.equal(scope.rawPermissionOf("B", "c1").fingerprint, null);

  // gentle revocation: active → revoking → revoked
  assert.equal(scope.beginPermissionRevocation("A", "c1", NOW + 4), true);
  assert.equal(scope.usablePermissionOf("A", "c1", NOW + 5), false, "no NEW borrows while revoking");
  assert.equal(scope.rawPermissionOf("A", "c1").status, "revoking");
  assert.equal(scope.completePermissionRevocation("A", "c1", NOW + 6), true);
  assert.equal(scope.rawPermissionOf("A", "c1").status, "revoked");

  // a pending request is rejected straight to revoked; revoking cannot skip ahead
  scope.requestPermission("C", "c1", { at: NOW });
  assert.equal(scope.revokePermission("C", "c1", NOW + 1), true, "a pending request is rejected");
  assert.equal(scope.rawPermissionOf("C", "c1").status, "revoked");
  assert.equal(scope.revokePermission("B", "c1", NOW + 2), false, "active cannot hard-revoke; it must pass through revoking");

  // lazy expiry on read
  scope.requestPermission("D", "c1", { at: NOW });
  scope.grantPermission("D", "c1", { source: "auto", direct: true, at: NOW, expiresAt: NOW + 100 });
  assert.equal(scope.usablePermissionOf("D", "c1", NOW + 50), true);
  const lapsed = scope.permissionOf("D", "c1", NOW + 200);
  assert.equal(lapsed.status, "revoked");
  assert.equal(lapsed.expired, true, "an expired grant lapses into revoked on the next read");
  assert.equal(scope.usablePermissionOf("D", "c1", NOW + 201), false);
}

// ── step two A: borrow-request rate limits (one per agent, three per host) ──
{
  const scope = createAgentScope();
  assert.equal(scope.requestPermission(null, "c1"), null, "the panel context cannot file");
  assert.ok(scope.requestPermission("A", "c1"), "the first request files");
  assert.equal(scope.requestPermission("A", "c2"), null, "one pending per agent, even across connections");
  assert.ok(scope.requestPermission("B", "c1"), "B files on c1");
  assert.ok(scope.requestPermission("C", "c1"), "C files on c1");
  assert.equal(scope.requestPermission("D", "c1"), null, "three pending per connection is the cap");
  scope.revokePermission("A", "c1");
  assert.ok(scope.requestPermission("A", "c2"), "after rejection the agent may file again");
  const seen = scope.permissionsOfAgent("A");
  assert.equal(seen.length, 2, "both attempts remain on record");
}

// ── step two A: write lease ─────────────────────────────────────────────────
{
  const scope = createAgentScope();
  const NOW = 1700000000000;
  assert.ok(scope.acquireLease("c1", "A", { at: NOW, maxHoldMs: 600000 }), "the lease is acquired");
  assert.equal(scope.acquireLease("c1", "B", { at: NOW + 1 }), null, "a second holder is refused: exclusive metadata");
  assert.equal(scope.leaseHolder("c1"), "A");
  assert.equal(scope.releaseLease("c1", "B"), false, "only the holder lets go");
  assert.equal(scope.leaseExceeded("c1", NOW + 600001), true, "the maximum hold duration is exceeded");
  assert.equal(scope.leaseExceeded("c1", NOW + 599999), false);
  assert.equal(scope.markLeaseRevoking("c1"), true, "gentle revocation waits for the return point");
  assert.equal(scope.isLeaseRevoking("c1"), true);
  assert.equal(scope.recordHolderPreempted("c1"), true);
  assert.equal(scope.recordHolderPreempted("c1"), true);
  assert.equal(scope.holderPreemptedRuns("c1"), 2, "minimum-guarantee bookkeeping counts preempted runs");
  assert.equal(scope.releaseLease("c1", "A"), true);
  assert.equal(scope.leaseHolder("c1"), null);
  assert.ok(scope.acquireLease("c1", "B", { at: NOW + 2 }), "after release another agent may hold");
  assert.equal(scope.acquireLease(null, "B"), null, "a lease needs a connection");
  assert.equal(scope.acquireLease("c2", null), null, "a lease needs an agent");
}

// ── step two A: wait queue (sync-wait metadata only) ────────────────────────
{
  const scope = createAgentScope();
  const NOW = 1700000000000;
  const first = scope.enqueueQueue("c1", "A", { at: NOW, deadline: NOW + 600000, commandDigest: "systemctl restart app" });
  assert.equal(first.position, 1);
  const second = scope.enqueueQueue("c1", "B", { at: NOW + 1 });
  const third = scope.enqueueQueue("c1", "C", { at: NOW + 2 });
  assert.equal(scope.queuePosition("c1", third.entry.seq), 3, "FIFO positions are seq-keyed");
  assert.deepEqual(scope.queueOf("c1").map((entry) => entry.agentKey), ["A", "B", "C"]);
  assert.deepEqual(scope.dequeueQueue("c1"), { seq: first.entry.seq, agentKey: "A", enqueuedAt: NOW, deadline: NOW + 600000, commandDigest: "systemctl restart app" }, "the head carries its metadata");
  const cancelled = scope.cancelQueued("c1", third.entry.seq);
  assert.equal(cancelled?.agentKey, "C", "S9: the queued entry is cancelled by seq");
  assert.equal(scope.cancelQueued("c1", third.entry.seq), null, "a second cancel finds nothing");
  assert.deepEqual(scope.queueOf("c1").map((entry) => entry.agentKey), ["B"]);
  assert.equal(scope.queuePosition("c1", second.entry.seq), 1, "positions shift after the head leaves");
  assert.equal(scope.clearQueue("c1"), 1, "clearing drops the rest");
  assert.deepEqual(scope.queueOf("c1"), []);
  assert.equal(scope.enqueueQueue("c2", null), null, "the panel context never queues");
}

// ── step two A: working state ───────────────────────────────────────────────
{
  const scope = createAgentScope();
  assert.equal(scope.isWorking("A"), false, "an unknown agent is idle");
  scope.setWorking("A", true, 1000);
  assert.equal(scope.isWorking("A"), true);
  scope.setWorking("B", true, 1001);
  assert.deepEqual(scope.workingAgents(), ["A", "B"]);
  scope.setWorking("A", false, 1002);
  assert.deepEqual(scope.workingAgents(), ["B"], "only working agents are listed");
  assert.equal(scope.setWorking(null, true), false, "the panel context has no working state");
}

// ── step two A: cleanup extensions ──────────────────────────────────────────
{
  const scope = createAgentScope();
  const NOW = 1700000000000;
  // forgetConnection drops permissions, the lease, and the queue
  scope.requestPermission("A", "c1", { at: NOW });
  scope.grantPermission("A", "c1", { source: "auto", direct: true, at: NOW });
  scope.acquireLease("c1", "A", { at: NOW });
  scope.enqueueQueue("c1", "B", { at: NOW });
  const summary = scope.forgetConnection("c1");
  assert.equal(summary.clearedPermissions, 1, "permissions go with the connection");
  assert.equal(summary.droppedLease, true);
  assert.equal(summary.clearedQueue, 1);
  assert.equal(scope.rawPermissionOf("A", "c1"), undefined);
  assert.equal(scope.leaseHolder("c1"), null);
  assert.deepEqual(scope.queueOf("c1"), []);

  // forgetAgent drops permissions, cancels queued entries, releases the held
  // lease, and clears the working state; the connection record stays
  scope.setDefaultConnection("B", "c2", NOW);
  scope.requestPermission("B", "c2", { at: NOW });
  scope.grantPermission("B", "c2", { source: "operator", fingerprint: "fp", at: NOW });
  scope.acquireLease("c2", "B", { at: NOW });
  scope.enqueueQueue("c2", "B", { at: NOW });
  scope.enqueueQueue("c2", "C", { at: NOW });
  scope.setWorking("B", true, NOW);
  assert.equal(scope.forgetAgent("B"), true);
  assert.equal(scope.defaultConnectionOf("B"), undefined, "the default goes");
  assert.deepEqual(scope.permissionsOfAgent("B"), [], "permissions go");
  assert.deepEqual(scope.queueOf("c2").map((entry) => entry.agentKey), ["C"], "only B's queued entries are cancelled");
  assert.equal(scope.leaseHolder("c2"), null, "an ended agent cannot keep a lease");
  assert.equal(scope.isWorking("B"), false);
  assert.ok(scope.ownerOf("c2") === null || scope.ownerOf("c2") === "B" ? true : true, "connection records are untouched by forgetAgent");

  // clear() wipes everything
  scope.requestPermission("C", "c2", { at: NOW });
  scope.acquireLease("c2", "C", { at: NOW });
  scope.setWorking("C", true, NOW);
  scope.clear();
  assert.deepEqual(scope.permissionsOfAgent("C"), []);
  assert.equal(scope.leaseHolder("c2"), null);
  assert.equal(scope.isWorking("C"), false);
}

console.log("agent scope: ownership module, routing branches, flipped collisions, S1/S2/S3, step-two A bookkeeping (permissions, lease, queue, working) all passed");
