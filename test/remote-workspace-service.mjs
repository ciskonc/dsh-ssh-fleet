/**
 * Remote-workspace service glue (issue #38): the panel RPCs and the path /
 * connection resolution the sftp_* tools go through, exercised on a bare
 * service instance the way test/agent-connect.mjs does.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import SshOpsService from "../src/index.js";
import { RemoteWorkspaceStore, REMOTE_WORKSPACE_OFFLINE, REMOTE_WORKSPACE_OUTSIDE } from "../src/remote-workspace.js";
import { remoteWorkspaceListResultSchema, remoteWorkspaceSaveResultSchema } from "../src/schemas.js";

const PROFILE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const PROFILES = [
  { profileId: PROFILE_ID, name: "web-prod", host: "10.0.0.5", port: 22, username: "deploy" },
  { profileId: OTHER_ID, name: "db", host: "10.0.0.6", port: 2222, username: "root" }
];
const WORKSPACES = [{ path: "/Users/me/work/app", title: "app" }];

function memoryTable() {
  const rows = new Map();
  return { get: (k) => rows.get(k), put: async (k, v) => { rows.set(k, v); }, delete: async (k) => { rows.delete(k); }, entries: () => rows.entries() };
}

/** A table that counts writes, so a test can see a repeated write. */
function countingTable() {
  const rows = new Map();
  const calls = { put: 0, delete: 0 };
  return {
    calls,
    get: (k) => rows.get(k),
    put: async (k, v) => { calls.put += 1; rows.set(k, v); },
    delete: async (k) => { calls.delete += 1; rows.delete(k); },
    entries: () => rows.entries()
  };
}

function connection(id, profileId, overrides = {}) {
  return { connectionId: id, profileId, host: "10.0.0.5", port: 22, username: "deploy", dead: false, closing: false, connecting: false, sessions: new Set(["s1"]), ...overrides };
}

function makeService({ agentAutoConnect = true, connections = [], table } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections);
  service.activeConnectionId = null;
  service.sessions = new Map([["s1", { exited: null, stream: {} }]]);
  service.exitedSessions = new Map();
  service.agentAutoConnect = agentAutoConnect;
  service.profileTable = {
    get: (id) => PROFILES.find((profile) => profile.profileId === id),
    entries: () => PROFILES.map((profile) => [profile.profileId, profile])[Symbol.iterator]()
  };
  service.remoteWorkspaces = new RemoteWorkspaceStore(table ?? memoryTable());
  service.remoteRealpaths = new Map([["/srv/app", "/srv/app"]]);
  service.requireSftp = async () => ({
    ok: true,
    sftp: {
      realpath(path, cb) {
        const value = service.remoteRealpaths.get(path);
        if (value === undefined) cb(new Error(`${path}: no such file`));
        else cb(null, value);
      },
      lstat(_path, cb) {
        cb(new Error("no such file"));
      }
    }
  });
  service.selectConnection = async () => ({ ok: true, value: {} });
  service.ctx = {
    get: (name) => {
      if (name === "workspaceRegistry") return { list: () => WORKSPACES };
      return undefined;
    }
  };
  return service;
}

/**
 * A tool-exec stand-in with the real DSH Session header shape. `agentKey` is
 * the calling agent's session id (multi-agent scoping); omit it for the panel
 * context, which keeps the historical reuse behavior.
 */
function exec(directory, agentKey = "agent-main") {
  return agentKey === null
    ? { agent: { session: { header: { cwd: directory } } } }
    : { agent: { id: agentKey, session: { header: { cwd: directory } } } };
}

/**
 * A tool-exec stand-in whose session carries its own id: DSH 0.4 accounts a
 * session under a workspace by that id, so the binding may be found without
 * any directory spelling.
 */
function execSession(sessionId, directory, agentKey = "agent-main") {
  return { agent: { id: agentKey, session: { id: sessionId, header: { cwd: directory } } } };
}

/**
 * A DSH 0.4 workspace registry: a workspace names a stable id and a default
 * environment, and the environment carries the directories (main first).
 * `sessionWorkspaces` is the registry's own account of sessions.
 */
function registry04(workspaces, environments, sessionWorkspaces = new Map()) {
  const records = new Map(environments);
  const mainOf = (workspace) => records.get(workspace.defaultEnvironmentId)?.resources?.[0]?.path;
  return {
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
    environments: {
      get: (id) => records.get(id),
      mainDirectory: (id) => {
        const environment = records.get(id);
        if (environment === undefined) throw new Error("EnvironmentUnknownError: no record has the id");
        return environment.resources[0].path;
      }
    },
    resolveByPath: async (path) => workspaces.find((workspace) => mainOf(workspace) === path),
    findByMainDirectory: async (path) => workspaces.filter((workspace) => mainOf(workspace) === path),
    resolveBySession: (sessionId) => sessionWorkspaces.get(sessionId)
  };
}

/** Wire a 0.4 registry and a working directory into a service. */
function withRegistry(service, registry, directory) {
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return registry;
    if (name === "workingDirectory") return { get: (session) => session?.header?.cwd ?? directory };
    return undefined;
  };
  return service;
}

/** Wire `workingDirectory` to the session's own committed directory. */
function withDirectory(service, fallback) {
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return { list: () => WORKSPACES };
    if (name === "workingDirectory") return { get: (session) => session?.header?.cwd ?? fallback };
    return undefined;
  };
  return service;
}

// ── list / save / delete round trip ────────────────────────────────────────
{
  const service = withDirectory(makeService(), "/Users/me/work/app");
  const empty = await service.remoteWorkspaceList();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value.bindings, []);
  assert.deepEqual(empty.value.workspaces, [{ path: "/Users/me/work/app", title: "app", directories: ["/Users/me/work/app"] }]);

  const rejected = await service.remoteWorkspaceSave({ workspacePath: "/tmp/elsewhere", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "no-workspace", "a directory DSH never registered cannot be bound");

  const noProfile = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: "33333333-3333-4333-8333-333333333333", remotePath: "/srv/app" });
  assert.equal(noProfile.ok, false);
  assert.equal(noProfile.error.code, "no-profile");

  const relative = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "srv/app" });
  assert.equal(relative.ok, false);
  assert.equal(relative.error.code, REMOTE_WORKSPACE_OUTSIDE);

  const saved = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app/", autoConnect: true });
  assert.equal(saved.ok, true);
  assert.equal(saved.value.binding.remotePath, "/srv/app", "the stored root is normalized");
  assert.equal(saved.value.binding.profileName, "web-prod");
  assert.equal(saved.value.binding.connected, false);
  assert.equal(remoteWorkspaceSaveResultSchema.safeParse(saved).success, true, "save satisfies the strict wire schema");
  const crossResourceRebind = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: OTHER_ID, remotePath: "/srv/other" });
  assert.equal(crossResourceRebind.ok, true, "saving the workspace on another resource replaces its binding");
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app").profileId, OTHER_ID);
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app").remotePath, "/srv/other");

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings.length, 1);
  assert.equal(remoteWorkspaceListResultSchema.safeParse(listed).success, true, "list satisfies the strict wire schema");

  const removed = await service.remoteWorkspaceDelete({ workspacePath: "/Users/me/work/app" });
  assert.equal(removed.ok, true);
  assert.equal(removed.value.removed, true);
  assert.equal((await service.remoteWorkspaceDelete({ workspacePath: "/Users/me/work/app" })).value.removed, false);
  assert.deepEqual((await service.remoteWorkspaceList()).value.bindings, []);
}

// ── the bound server shows as connected once a live connection exists ──────
{
  const service = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].connected, true);
}

// ── path/connection resolution for one tool call ───────────────────────────
{
  // c1 is the CALLER'S OWN default connection to the bound server.
  const service = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });

  const unbound = await makeService().resolveRemoteToolPath({ path: "/etc/hosts" }, exec("/tmp/other"));
  assert.deepEqual(unbound, { connectionId: undefined, path: "/etc/hosts", bound: false }, "an unbound session keeps historical behavior");

  const relative = await service.resolveRemoteToolPath({ path: "config/app.yml" }, exec("/Users/me/work/app"));
  assert.deepEqual(relative, { connectionId: "c1", path: "/srv/app/config/app.yml", bound: true, workspaceRoot: "/srv/app" });
  assert.equal((await service.resolveRemoteToolPath({ path: "." }, exec("/Users/me/work/app/sub"))).path, "/srv/app/sub", "the session subdirectory maps 1:1 under the root");
  assert.equal(
    (await service.resolveRemoteToolPath({ path: "/srv/app/config.yml" }, exec("/Users/me/work/app/sub"))).path,
    "/srv/app/config.yml",
    "an absolute path elsewhere under the workspace root remains reachable from a subdirectory"
  );

  const fallback = makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] });
  await fallback.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  fallback.agentScope().setDefaultConnection("agent-main", "c1");
  assert.equal(
    (await fallback.resolveRemoteToolPath({ path: "README.md" }, exec("/Users/me/work/app"))).path,
    "/srv/app/README.md",
    "hosts without workingDirectory fall back to session.header.cwd"
  );

  const inside = await service.resolveRemoteToolPath({ path: "/srv/app/x", connectionId: "c1" }, exec("/Users/me/work/app"));
  assert.equal(inside.path, "/srv/app/x");

  await assert.rejects(
    service.resolveRemoteToolPath({ path: "../../etc/passwd" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OUTSIDE
  );
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "/etc/passwd" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OUTSIDE
  );
  // An explicit id that does not exist is a no-connection, not a binding error.
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "a.txt", connectionId: "other" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE
  );
  service.remoteRealpaths.set("/srv/app/link", "/etc");
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "link/passwd" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OUTSIDE && /symbolic link/.test(error.message),
    "an intermediate symlink cannot redirect a write outside the real root"
  );
}

// An explicit connection to another resource must be rejected before the
// binding can auto-connect or reveal its own server.
{
  const service = withDirectory(makeService({ connections: [["other", connection("other", OTHER_ID)]] }), "/Users/me/work/app");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: true });
  let connectCalls = 0;
  service.profileConnect = async () => { connectCalls += 1; throw new Error("must not connect"); };
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "a.txt", connectionId: "other" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE
  );
  assert.equal(connectCalls, 0);
  assert.equal(service.activeConnectionId, null, "a refused target never moves the panel's viewing pointer");
}

// An explicit live connection to the bound resource is honored when it is the
// caller's own; another agent's connection to the same server is a borrow.
{
  const service = withDirectory(makeService({ connections: [
    ["c1", connection("c1", PROFILE_ID)],
    ["c2", connection("c2", PROFILE_ID)]
  ] }), "/Users/me/work/app");
  service.agentScope().setOwner("c1", "agent-main");
  service.agentScope().setOwner("c2", "agent-other");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  const resolved = await service.resolveRemoteToolPath({ path: "a.txt", connectionId: "c1" }, exec("/Users/me/work/app"));
  assert.equal(resolved.connectionId, "c1", "an explicit live connection of the caller's to the bound resource is honored");
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "a.txt", connectionId: "c2" }, exec("/Users/me/work/app")),
    (error) => error.code === "borrow-required",
    "another agent's connection to the same server needs borrowing (step one: refused)"
  );
  // The panel context may still address either one.
  assert.equal((await service.resolveRemoteToolPath({ path: "a.txt", connectionId: "c2" }, exec("/Users/me/work/app", null))).connectionId, "c2");
}

// ── offline binding: own default, auto-connect gate, operator switch ────────
{
  // The caller's OWN live connection is used even with auto-connect off.
  const live = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  live.agentScope().setDefaultConnection("agent-main", "c1");
  await live.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: false });
  assert.equal((await live.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app"))).connectionId, "c1", "the caller's own live connection is used even with auto-connect off");

  // Another agent's live connection is NOT reused: the caller is told the
  // workspace is offline instead of silently riding someone else's transport.
  const foreign = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  foreign.agentScope().setOwner("c1", "agent-other");
  await foreign.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: false });
  let foreignConnects = 0;
  foreign.profileConnect = async () => { foreignConnects += 1; throw new Error("must not connect"); };
  await assert.rejects(
    foreign.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE && /connect .*web-prod/.test(error.message),
    "a sub-agent without its own connection is guided to open one, never to reuse another agent's"
  );
  assert.equal(foreignConnects, 0);
  // The panel context still reuses the live connection.
  assert.equal((await foreign.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app", null))).connectionId, "c1", "the panel keeps the historical reuse");

  const noPty = withDirectory(
    makeService({ connections: [["c1", connection("c1", PROFILE_ID, { sessions: new Set() })]] }),
    "/Users/me/work/app"
  );
  noPty.agentScope().setDefaultConnection("agent-main", "c1");
  await noPty.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: false });
  const reopened = [];
  noPty.openSession = async ({ connectionId, openedBy, agentKey }) => {
    reopened.push(`${connectionId}:${openedBy}:${agentKey}`);
    noPty.connections.get(connectionId).sessions.add("s1");
    return { ok: true, value: { sessionId: "s1" } };
  };
  await noPty.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app"));
  assert.deepEqual(reopened, ["c1:agent:agent-main"], "the caller's own transport without a live PTY opens a terminal labeled with its agent");

  const offline = withDirectory(makeService({ connections: [] }), "/Users/me/work/app");
  await offline.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: false });
  await assert.rejects(
    offline.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE && /connect .*web-prod/.test(error.message)
  );

  // autoConnect on, but the operator-wide agent switch is off.
  const switchedOff = withDirectory(makeService({ agentAutoConnect: false }), "/Users/me/work/app");
  await switchedOff.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: true });
  await assert.rejects(
    switchedOff.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE
  );

  // autoConnect on and the switch on: the caller gets a NEW connection of its
  // own, a terminal, and the browser is told to reveal it. Another agent's
  // live connection to the same server is left untouched.
  const auto = withDirectory(makeService({ connections: [["other-1", connection("other-1", PROFILE_ID)]] }), "/Users/me/work/app");
  auto.agentScope().setOwner("other-1", "agent-other");
  auto.activeConnectionId = "other-1";
  await auto.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: true });
  const opened = [];
  const connectRequests = [];
  auto.profileConnect = async (request) => {
    connectRequests.push(request);
    auto.connections.set("c9", connection("c9", PROFILE_ID, { sessions: new Set() }));
    return { ok: true, value: { connectionId: "c9", host: "10.0.0.5", port: 22, username: "deploy" } };
  };
  auto.openSession = async ({ connectionId, openedBy, agentKey }) => { opened.push(`${connectionId}:${openedBy}:${agentKey}`); auto.connections.get(connectionId).sessions.add("s9"); return { ok: true, value: { sessionId: "s9" } }; };
  const resolved = await auto.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app"));
  assert.equal(resolved.connectionId, "c9", "a brand-new connection of the caller's, not the other agent's live one");
  assert.deepEqual(connectRequests.map((request) => request.reuseExisting), [false], "reuse is explicitly off");
  assert.deepEqual(opened, ["c9:agent:agent-main"], "auto-connect opens an agent terminal so the operator sees the machine");
  assert.equal(auto.connections.get("c9").agentRevealId !== undefined, true, "the browser is told to reveal the connection");
  assert.equal(auto.agentScope().ownerOf("c9"), "agent-main", "the new connection belongs to the caller");
  assert.equal(auto.agentScope().defaultConnectionOf("agent-main"), "c9", "and becomes its default");
  assert.equal(auto.agentScope().ownerOf("other-1"), "agent-other", "the other agent's connection is untouched");
  assert.equal(auto.activeConnectionId, "other-1", "revealing never rewrites the panel's viewing pointer");
}

// ── a deleted resource leaves the binding visible but unusable ─────────────
{
  const service = withDirectory(makeService({ connections: [] }), "/Users/me/work/app");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app", autoConnect: true });
  service.profileTable = { get: () => undefined, entries: () => [][Symbol.iterator]() };
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].missingResource, true);
  assert.equal(listed.value.bindings[0].profileName, "");
  await assert.rejects(
    service.resolveRemoteToolPath({ path: "a" }, exec("/Users/me/work/app")),
    (error) => error.code === REMOTE_WORKSPACE_OFFLINE
  );
}

// ── deleting a resource drops its bindings ─────────────────────────────────
{
  const profiles = PROFILES.map((profile) => ({ ...profile }));
  const service = withDirectory(makeService(), "/Users/me/work/app");
  service.profileTable = {
    get: (id) => profiles.find((profile) => profile.profileId === id),
    entries: () => profiles.map((profile) => [profile.profileId, profile])[Symbol.iterator](),
    delete: async (id) => { const at = profiles.findIndex((profile) => profile.profileId === id); if (at >= 0) profiles.splice(at, 1); }
  };
  service.ctx.credentials = { unset: async () => {} };
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal((await service.remoteWorkspaceList()).value.bindings.length, 1);

  const deleted = await service.profileDelete({ profileId: PROFILE_ID });
  assert.equal(deleted.ok, true);
  // The editor can only show bindings of an existing resource, so an orphan
  // row would be impossible to remove from the UI: deletion takes them along.
  assert.deepEqual((await service.remoteWorkspaceList()).value.bindings, []);
}

// ── the prompt paragraph: bound only ───────────────────────────────────────
{
  const service = withDirectory(makeService(), "/Users/me/work/app");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  const text = service.remoteWorkspacePromptFor({});
  assert.match(text, /Remote workspace/);
  assert.match(text, /\/srv\/app/);
  assert.match(text, /web-prod/);
  assert.equal(makeService().remoteWorkspacePromptFor({}), "", "an unbound workspace adds nothing to the prompt");
}

// ── DSH 0.4 workspace shape: no path field, directory via the environment ──
{
  // 0.4 removed Workspace.path; the directory lives in the environment record.
  const host04 = [
    { id: "w1", defaultEnvironmentId: "e1", title: "app" },
    { id: "w2", defaultEnvironmentId: "e2", title: "other" }
  ];
  const mainDirs = new Map([["e1", "/Users/me/work/app"], ["e2", "/Users/me/work/other"]]);
  const service = withDirectory(makeService(), "/Users/me/work/app");
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return {
      list: () => host04,
      environments: {
        mainDirectory: (id) => {
          const value = mainDirs.get(id);
          if (value === undefined) throw new Error("EnvironmentUnknownError: no record has the id");
          return value;
        }
      }
    };
    if (name === "workingDirectory") return { get: (session) => session?.header?.cwd ?? "/Users/me/work/app" };
    return undefined;
  };
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.workspaces, [
    { path: "/Users/me/work/app", title: "app", directories: ["/Users/me/work/app"], id: "w1" },
    { path: "/Users/me/work/other", title: "other", directories: ["/Users/me/work/other"], id: "w2" }
  ], "0.4 workspaces are listed with the directory their environment resolves to");
  assert.equal(remoteWorkspaceListResultSchema.safeParse(listed).success, true, "0.4 list satisfies the strict wire schema");

  const saved = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(saved.ok, true, "a path only the environment knows is accepted on save");
  const rejected = await service.remoteWorkspaceSave({ workspacePath: "/tmp/elsewhere", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "no-workspace", "a path no environment resolves is still refused");
}

{
  // A legacy entity that carries BOTH path and defaultEnvironmentId keeps the
  // legacy field: old hosts must behave exactly as before the fallback.
  const mixed = [{ path: "/legacy/app", defaultEnvironmentId: "e1", title: "app" }];
  const service = withDirectory(makeService(), "/Users/me/work/app");
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return {
      list: () => mixed,
      environments: { mainDirectory: () => "/Users/me/work/app" }
    };
    if (name === "workingDirectory") return { get: () => "/Users/me/work/app" };
    return undefined;
  };
  const listed = await service.remoteWorkspaceList();
  assert.deepEqual(listed.value.workspaces, [{ path: "/legacy/app", title: "app", directories: ["/legacy/app"] }], "the legacy path field wins over the environment");
  const saved = await service.remoteWorkspaceSave({ workspacePath: "/legacy/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(saved.ok, true, "save accepts the legacy path");
  const other = await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(other.ok, false, "the environment-only path of a legacy entity is NOT known");
}

{
  // An entry whose directory cannot be resolved is skipped, never listed empty,
  // and mainDirectory throwing (EnvironmentUnknownError) does not crash the RPC.
  const broken = [
    { id: "w1", defaultEnvironmentId: "e-gone", title: "broken" },
    { id: "w2", title: "no-env-id" }
  ];
  const service = withDirectory(makeService(), "/Users/me/work/app");
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return {
      list: () => broken,
      environments: { mainDirectory: () => { throw new Error("EnvironmentUnknownError"); } }
    };
    if (name === "workingDirectory") return { get: () => "/Users/me/work/app" };
    return undefined;
  };
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.workspaces, [], "unresolvable entries are skipped instead of crashing or listing an empty path");
  // The registry holds an entry but resolves nothing: an arbitrary path must
  // NOT slip through the "nothing known yet" gap (W9B).
  const refused = await service.remoteWorkspaceSave({ workspacePath: "/tmp/elsewhere", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(refused.ok, false, "a registry that resolves nothing refuses an arbitrary path");
  assert.equal(refused.error.code, "no-workspace");
  assert.match(refused.error.message, /not registered in DSH/, "the refusal explains itself");
}

{
  // A registry without the 0.4 environments service at all must not crash either.
  const service = withDirectory(makeService(), "/Users/me/work/app");
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return { list: () => [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }] };
    if (name === "workingDirectory") return { get: () => "/Users/me/work/app" };
    return undefined;
  };
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.workspaces, []);
}
// ── DSH 0.4 identity: the binding is keyed by the workspace id ────────────
{
  const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: "/Users/me/work/app" }] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), registry04(workspaces, environments), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");

  const saved = await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(saved.ok, true, "a 0.4 workspace binds through its stable id");
  assert.equal(saved.value.binding.workspaceId, "w1");
  assert.equal(service.remoteWorkspaces.getById("w1")?.profileId, PROFILE_ID, "the row is keyed by the workspace id");
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app"), undefined, "no path-keyed row is left behind");

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].workspaceId, "w1");
  assert.equal(listed.value.bindings[0].workspacePath, "/Users/me/work/app");
  assert.equal(listed.value.workspaces[0].id, "w1");
  assert.deepEqual(listed.value.workspaces[0].directories, ["/Users/me/work/app"]);

  const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/app"));
  assert.equal(resolved.bound, true, "a session in the bound workspace is bound");
  assert.equal(resolved.path, "/srv/app/a.txt");
  assert.equal(resolved.connectionId, "c1");
}

// ── a workspace owns several directories: a session in ANY of them binds ──
{
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/libs" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), registry04(workspaces, environments), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  const saved = await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(saved.ok, true);

  const listed = await service.remoteWorkspaceList();
  assert.deepEqual(listed.value.workspaces[0].directories, ["/Users/me/work/app", "/Users/me/work/libs"], "every directory of the environment is offered");

  const inSecond = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/libs/sub"));
  assert.equal(inSecond.bound, true, "a session in a non-main directory of the bound workspace is bound");
  assert.equal(inSecond.path, "/srv/app/sub/a.txt", "its subdirectory maps under the remote root");
}

// ── a reordered resource list does not orphan the binding ────────────────
{
  const environment = { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/libs" }
  ] };
  const environments = new Map([["e1", environment]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), registry04(workspaces, environments), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });

  // The operator promotes the second directory to the main one.
  environment.resources = [
    { kind: "dir", path: "/Users/me/work/libs" },
    { kind: "dir", path: "/Users/me/work/app" }
  ];
  const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/app"));
  assert.equal(resolved.bound, true, "a changed main directory does not orphan the binding");
  assert.equal(resolved.path, "/srv/app/a.txt");
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].workspacePath, "/Users/me/work/libs", "the binding shows where the workspace lives NOW");
}

// ── membership alone binds a session, whatever directory it works in ──────
{
  const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: "/Users/me/work/app" }] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const sessionWorkspaces = new Map([["sess-1", workspaces[0]]]);
  const service = withRegistry(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), registry04(workspaces, environments, sessionWorkspaces), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });

  const member = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("sess-1", "/tmp/elsewhere"));
  assert.equal(member.bound, true, "membership alone binds the session");
  assert.equal(member.path, "/srv/app/a.txt", "a member outside the workspace directories starts at the remote root");

  const stranger = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("sess-2", "/tmp/elsewhere"));
  assert.equal(stranger.bound, false, "a session of no workspace and no matching directory is not bound");
}

// ── a spelling difference is not a different directory ────────────────────
{
  const root = mkdtempSync(join(tmpdir(), "fleet-binding-"));
  try {
    const real = join(root, "app");
    mkdirSync(join(real, "sub"), { recursive: true });
    const link = join(root, "link");
    let linked = true;
    try { symlinkSync(real, link, "junction"); } catch { linked = false; }
    const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: real }] }]]);
    const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
    const service = withRegistry(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), registry04(workspaces, environments), real);
    service.agentScope().setDefaultConnection("agent-main", "c1");
    await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: real, profileId: PROFILE_ID, remotePath: "/srv/app" });

    const spelling = linked ? join(link, "sub") : `${real}${sep}sub`;
    const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", spelling));
    assert.equal(resolved.bound, true, "a different spelling of the same directory still binds");
    assert.equal(resolved.path, "/srv/app/sub/a.txt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── a legacy record is re-keyed by the workspace id ──────────────────────
{
  const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: "/Users/me/work/app" }] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  // A record written before the redesign: keyed by the directory.
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(service.remoteWorkspaces.getById("w1"), undefined);

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].workspaceId, "w1", "a legacy record is re-keyed by the workspace id");
  assert.equal(service.remoteWorkspaces.getById("w1")?.remotePath, "/srv/app", "the binding survives the re-key");
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app"), undefined, "the old path-keyed row is gone");
}

// ── a legacy row whose path is no longer the main directory ──────────────
{
  // The workspace owns two directories; the main one is what the id row
  // stores, the other one is where the legacy record was written.
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/old-app" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  const legacy = await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/old-app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(service.remoteWorkspaces.getById("w1"), undefined);

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings.length, 1, "the workspace is listed once");
  assert.equal(listed.value.bindings[0].workspaceId, "w1", "the legacy record is re-keyed by the workspace id");
  assert.equal(service.remoteWorkspaces.list().length, 1, "the store holds one row for the workspace");
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/old-app"), undefined, "the legacy row is retired by its own key");
  const migrated = service.remoteWorkspaces.getById("w1");
  assert.equal(migrated.createdAt, legacy.createdAt, "the move keeps the original creation time");
  assert.equal(migrated.remotePath, "/srv/app", "the binding survives the move");
}

// ── a stale legacy row never overwrites the binding that owns the id ─────
{
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/old-app" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  const bound = await service.remoteWorkspaces.save({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/new" });
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/old-app", profileId: OTHER_ID, remotePath: "/srv/old" });

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings.length, 1, "one workspace is listed once");
  assert.equal(listed.value.bindings[0].remotePath, "/srv/new", "the stale row does not revert the binding");
  assert.equal(listed.value.bindings[0].profileId, PROFILE_ID, "the stale row does not change the bound resource");
  assert.equal(service.remoteWorkspaces.list().length, 1, "the stale row is retired");
  assert.equal(service.remoteWorkspaces.getById("w1").createdAt, bound.createdAt, "the id row keeps its own creation time");
}

// ── a re-bound workspace keeps its new binding ───────────────────────────
{
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/old-app" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  await service.remoteWorkspaces.save({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/first" });
  const rebound = await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: OTHER_ID, remotePath: "/srv/second" });
  assert.equal(rebound.ok, true, "the workspace is re-bound on another resource");
  // An old client writes a stale path-keyed row for the same workspace.
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/old-app", profileId: PROFILE_ID, remotePath: "/srv/old" });

  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings.length, 1, "the workspace is listed once");
  assert.equal(listed.value.bindings[0].remotePath, "/srv/second", "the stale row does not revert the re-bind");
  assert.equal(listed.value.bindings[0].profileId, OTHER_ID, "the re-bound resource survives");
  assert.equal(service.remoteWorkspaces.list().length, 1, "the stale row is retired by the list");
}

// ── an unbound workspace does not come back ──────────────────────────────
{
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/old-app" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  await service.remoteWorkspaces.save({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/old-app", profileId: PROFILE_ID, remotePath: "/srv/old" });

  const removed = await service.remoteWorkspaceDelete({ workspaceId: "w1", workspacePath: "/Users/me/work/app" });
  assert.equal(removed.ok, true);
  assert.equal(removed.value.removed, true, "the binding is unbound");
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings.length, 0, "the binding does not come back from the dead");
  assert.equal(service.remoteWorkspaces.list().length, 0, "no row is left behind");
}

// ── an old client's path-only request unbinds a re-keyed row ─────────────
{
  const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: "/Users/me/work/app" }] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService(), registry04(workspaces, environments), "/Users/me/work/app");
  await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app"), undefined, "the row is keyed by the workspace id");

  const removed = await service.remoteWorkspaceDelete({ workspacePath: "/Users/me/work/app" });
  assert.equal(removed.ok, true);
  assert.equal(removed.value.removed, true, "the path-only request of an old client still unbinds");
  assert.equal(service.remoteWorkspaces.getById("w1"), undefined, "the id row is gone");
}

// ── listing twice does not write twice ──────────────────────────────────
{
  const table = countingTable();
  const environments = new Map([["e1", { id: "e1", resources: [
    { kind: "dir", path: "/Users/me/work/app" },
    { kind: "dir", path: "/Users/me/work/old-app" }
  ] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = withRegistry(makeService({ table }), registry04(workspaces, environments), "/Users/me/work/app");
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/old-app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  const before = table.calls.put;

  const first = await service.remoteWorkspaceList();
  const afterFirst = table.calls.put;
  assert.equal(afterFirst - before, 1, "the migration writes the id row exactly once");
  assert.equal(first.value.bindings.length, 1);
  assert.equal(first.value.bindings[0].workspaceId, "w1");
  const createdAt = service.remoteWorkspaces.getById("w1").createdAt;

  const second = await service.remoteWorkspaceList();
  assert.equal(table.calls.put - afterFirst, 0, "a second list writes nothing");
  assert.equal(second.value.bindings.length, 1, "the workspace is still listed once");
  assert.equal(service.remoteWorkspaces.list().length, 1, "no duplicate row");
  assert.equal(service.remoteWorkspaces.getById("w1").createdAt, createdAt, "the row keeps its creation time");
}

// ── a record that resolves to no workspace keeps working ─────────────────
{
  const service = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  service.remoteRealpaths.set("/srv/legacy", "/srv/legacy");
  await service.remoteWorkspaces.save({ workspacePath: "/Users/me/work/legacy", profileId: PROFILE_ID, remotePath: "/srv/legacy" });
  const listed = await service.remoteWorkspaceList();
  assert.equal(listed.value.bindings[0].workspaceId, undefined, "an unresolvable record stays path-keyed");
  const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/legacy/sub"));
  assert.equal(resolved.bound, true, "an unmigrated record still matches by directory");
  assert.equal(resolved.path, "/srv/legacy/sub/a.txt");
}

// ── a session on another execution host is not the fleet's business ───────
{
  const environments = new Map([["e1", { id: "e1", resources: [{ kind: "dir", path: "/Users/me/work/app" }] }]]);
  const workspaces = [{ id: "w1", defaultEnvironmentId: "e1", title: "app" }];
  const service = makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] });
  service.agentScope().setDefaultConnection("agent-main", "c1");
  service.ctx.get = (name) => {
    if (name === "workspaceRegistry") return registry04(workspaces, environments);
    if (name === "workingDirectory") return {
      get: (session) => session?.header?.cwd ?? "/Users/me/work/app",
      host: () => ({ id: "exec-1", cwd: "/on/exec-host" })
    };
    return undefined;
  };
  await service.remoteWorkspaceSave({ workspaceId: "w1", workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });

  const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/app"));
  assert.equal(resolved.bound, false, "a session on another execution host is not bound to the fleet server");
  assert.equal(resolved.connectionId, undefined, "no second remote is addressed");
  assert.equal(resolved.path, "a.txt", "the caller's own path is left alone");

  const prompt = service.remoteWorkspacePromptFor(execSession("s1", "/Users/me/work/app").agent.session);
  assert.match(prompt, /exec-1/, "the prompt names the execution host");
  assert.match(prompt, /does not apply here/, "the prompt says the binding does not apply");
  assert.doesNotMatch(prompt, /operator's machine/, "the prompt never claims the native tools run on the operator's machine");
}

// ── an ordinary local session keeps the historical behavior ──────────────
{
  const service = withDirectory(makeService({ connections: [["c1", connection("c1", PROFILE_ID)]] }), "/Users/me/work/app");
  service.agentScope().setDefaultConnection("agent-main", "c1");
  await service.remoteWorkspaceSave({ workspacePath: "/Users/me/work/app", profileId: PROFILE_ID, remotePath: "/srv/app" });
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app")?.profileId, PROFILE_ID, "a legacy host keeps the path-keyed row");
  assert.equal(service.remoteWorkspaces.get("/Users/me/work/app")?.workspaceId, undefined, "no workspace id is invented for a host that has none");
  const resolved = await service.resolveRemoteToolPath({ path: "a.txt" }, execSession("s1", "/Users/me/work/app"));
  assert.equal(resolved.bound, true);
  assert.equal(resolved.path, "/srv/app/a.txt");
  const prompt = service.remoteWorkspacePromptFor(execSession("s1", "/Users/me/work/app").agent.session);
  assert.match(prompt, /operator's machine/, "the ordinary local session keeps the historical wording");
}
console.log("remote workspace service: panel RPCs, path resolution and connection gating passed");
