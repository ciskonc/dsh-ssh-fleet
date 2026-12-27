// W4 — "a saved server already has a usable connection": the calling agent
// chooses between a NEW connection and REUSING one (decision 41 revised).
//
// What these cases pin down:
//   - no choice + a usable connection ⇒ NOTHING happens (no connection, no
//     borrow card, no default pointer, no panel change) and the agent gets
//     the candidate list back;
//   - "new" opens the agent's own connection exactly as before;
//   - "reuse" of one's own connection changes only the default pointer;
//   - "reuse" of another agent's connection goes through the SAME borrow gate
//     (auto-grant, operator card, refusal) and never takes the ownership;
//   - "reuse" of the operator's unowned connection does not take it over;
//   - a single-session host keeps its old automatic share/borrow behaviour and
//     refuses an explicit "new";
//   - a stale / foreign / conflicting choice fails loudly with the fresh
//     candidate list — never a silent fallback to "new".
import test from "node:test";
import assert from "node:assert/strict";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";

import { default as SshOpsService } from "../src/index.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";
import { collectProfileCandidates, decideProfileReuse } from "../src/reuse-choice.js";

const PROFILE_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_PROFILE_ID = "22222222-2222-2222-2222-222222222222";
const HOST = "dev.example.test";
const ME = "agent-me-0001";
const OTHER = "agent-other-001";

function makeService({ profile = null, connections = [], allowBorrow = false, agentAutoConnect = true, borrowRequestTimeoutMs = 60_000 } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections.map((record) => [record.id, record]));
  service.sessions = new Map();
  service.borrowWaits = new Map();
  service.borrowDeadConnections = new Set();
  service.allowBorrow = allowBorrow;
  service.borrowRequestTimeoutMs = borrowRequestTimeoutMs;
  service.queueTimeoutMs = 60_000;
  service.leaseTimeoutMs = 60_000;
  service.agentAutoConnect = agentAutoConnect;
  service.usageTable = null;
  service.logUsage = async () => {};
  service.activeConnectionId = null;
  service.profileTable = new Map();
  if (profile !== null) service.profileTable.set(profile.profileId, profile);
  service.requireCredentialTable = () => new Map();
  service.requireGroupTable = () => new Map();
  service.requireProfileTable = () => ({
    get: (id) => service.profileTable.get(id),
    put: async (id, record) => { service.profileTable.set(id, record); },
    entries: () => [...service.profileTable.entries()]
  });
  service.ctx = { agents: new Map(), credentials: { describe: async () => ({ configured: false }) } };
  service.openSession = async ({ connectionId, openedBy, agentKey }) => {
    const session = { id: `s-${connectionId}-${service.sessions.size + 1}`, connectionId, openedBy, openedByAgent: agentKey ?? null, exited: null, stream: {} };
    service.sessions.set(session.id, session);
    service.connections.get(connectionId)?.sessions.add(session.id);
    return { ok: true, value: { sessionId: session.id, connectionId, cols: 80, rows: 24, alive: true } };
  };
  service.disconnect = async ({ connectionId }) => { service.connections.delete(connectionId); return { ok: true }; };
  return service;
}

function liveConnection(overrides = {}) {
  return {
    id: "c1",
    host: HOST,
    port: 22,
    username: "deploy",
    profileId: PROFILE_ID,
    client: {},
    sessions: new Set(["s1"]),
    tunnels: new Map(),
    sftp: null,
    dead: false,
    closing: false,
    connecting: false,
    createdAt: Date.now() - 10_000,
    ...overrides
  };
}

function ordinaryProfile(overrides = {}) {
  return { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", singleSessionHost: false, ...overrides };
}

// ── the pure decision table ─────────────────────────────────────────────────
test("decideProfileReuse: no choice with a candidate asks instead of acting", () => {
  const candidates = [{ connectionId: "c1", ownership: "self" }];
  const decision = decideProfileReuse({ choice: null, connectionId: null, candidates });
  assert.equal(decision.kind, "choose", "one candidate is still a choice — no silent reuse, no silent new");
  assert.equal(decision.candidates.length, 1);
});

test("decideProfileReuse: no candidate falls through to the historical new path", () => {
  assert.equal(decideProfileReuse({ choice: null, connectionId: null, candidates: [] }).kind, "new");
});

test("decideProfileReuse: 'new' is a new connection, 'reuse' picks the candidate", () => {
  assert.equal(decideProfileReuse({ choice: "new", candidates: [{ connectionId: "c1" }] }).kind, "new");
  const one = decideProfileReuse({ choice: "reuse", candidates: [{ connectionId: "c1" }] });
  assert.equal(one.kind, "reuse");
  assert.equal(one.candidate.connectionId, "c1");
  const two = decideProfileReuse({ choice: "reuse", candidates: [{ connectionId: "c1" }, { connectionId: "c2" }] });
  assert.equal(two.kind, "invalid");
  assert.equal(two.code, "reuse-choice-required", "two candidates must be disambiguated by the caller");
});

test("decideProfileReuse: a connection id alone equals reuse, but only for a candidate", () => {
  const reused = decideProfileReuse({ choice: null, connectionId: "c1", candidates: [{ connectionId: "c1" }] });
  assert.equal(reused.kind, "reuse");
  const stale = decideProfileReuse({ choice: null, connectionId: "gone", candidates: [{ connectionId: "c1" }] });
  assert.equal(stale.kind, "invalid");
  assert.equal(stale.code, "reuse-target-invalid");
});

test("decideProfileReuse: contradictory and unknown choices fail loudly", () => {
  assert.equal(decideProfileReuse({ choice: "new", connectionId: "c1", candidates: [{ connectionId: "c1" }] }).code, "conflicting-reuse-choice");
  assert.equal(decideProfileReuse({ choice: "maybe", candidates: [] }).code, "invalid-reuse-choice");
  assert.equal(decideProfileReuse({ choice: "reuse", candidates: [] }).code, "no-reusable-connection");
});

// ── the candidate list ──────────────────────────────────────────────────────
test("collectProfileCandidates: only live connections of the same resource, with the facts a choice needs", () => {
  const connections = [
    liveConnection({ id: "own" }),
    liveConnection({ id: "other" }),
    liveConnection({ id: "dead", dead: true }),
    liveConnection({ id: "closing", closing: true }),
    liveConnection({ id: "connecting", connecting: true }),
    liveConnection({ id: "foreign", profileId: OTHER_PROFILE_ID })
  ];
  const owners = new Map([["own", ME], ["other", OTHER]]);
  const candidates = collectProfileCandidates(connections, {
    profileId: PROFILE_ID,
    agentKey: ME,
    ownerOf: (id) => owners.get(id) ?? null,
    ownerLabelOf: (owner) => `agent-${owner.slice(-4)}`,
    isRestrictedHost: () => false,
    agentWorkingState: () => true,
    lastUsedAt: () => Date.now() - 5_000
  });
  assert.deepEqual(candidates.map((entry) => entry.connectionId), ["own", "other"]);
  assert.equal(candidates[0].ownership, "self");
  assert.equal(candidates[0].owner, "you");
  assert.equal(candidates[1].ownership, "other");
  assert.equal(candidates[1].owner, "agent--001", "the owner label is a short agent label, never a conversation title");
  assert.equal(candidates[1].owner.includes(OTHER), false, "the owner's session id never leaks into the label");
  assert.equal(candidates[1].ownerWorking, true);
  assert.equal(candidates[0].terminalOpen, true);
  assert.equal(typeof candidates[0].lastUsedAgoMs, "number");
});

// ── the service: no choice ⇒ no side effect at all ──────────────────────────
test("no choice with an existing connection: nothing is opened, nothing is borrowed, nothing is pointed", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", OTHER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "choice_required");
  assert.equal(result.value.candidates.length, 1);
  assert.equal(result.value.candidates[0].connectionId, "c1");
  assert.equal(result.value.candidates[0].ownership, "other");
  assert.equal(connects, 0, "no physical connection was opened");
  assert.equal(service.connections.size, 1, "the connection count did not grow");
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "no default pointer was set");
  assert.equal(service.borrowPendingSummaries().length, 0, "no borrow card was filed");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the other agent still owns its connection");
  assert.match(result.value.message, /choice/);
});

test("no choice with an existing connection of ANOTHER resource: not a candidate", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection({ profileId: OTHER_PROFILE_ID })] });
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    service.connections.set("new-1", liveConnection({ id: "new-1", sessions: new Set() }));
    return { ok: true, value: { connectionId: "new-1", host: HOST, port: 22, username: "deploy" } };
  };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "connected");
  assert.equal(connects, 1, "a connection to another resource is not a reuse candidate");
});

// ── choice: "new" keeps the historical behaviour ───────────────────────────
test("choice 'new': the agent opens its own connection, owns it and defaults to it", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", OTHER);
  let connects = 0;
  service.profileConnect = async (request) => {
    connects += 1;
    assert.equal(request.reuseExisting, false, "'new' always opens a fresh physical connection");
    service.connections.set("own-1", liveConnection({ id: "own-1", sessions: new Set() }));
    return { ok: true, value: { connectionId: "own-1", host: HOST, port: 22, username: "deploy" } };
  };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "new" });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "connected");
  assert.equal(result.value.outcome, "new");
  assert.equal(result.value.reused, false);
  assert.equal(result.value.connectionId, "own-1");
  assert.equal(connects, 1);
  assert.equal(service.agentScope().ownerOf("own-1"), ME, "the new connection belongs to the calling agent");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "own-1");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the other agent's connection is untouched");
  assert.equal(service.connections.size, 2);
});

// ── reuse: one's own connection ─────────────────────────────────────────────
test("reuse of one's own connection: only the default pointer moves", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", ME);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "connected");
  assert.equal(result.value.outcome, "reuse-own");
  assert.equal(result.value.reused, true);
  assert.equal(result.value.borrowed, false);
  assert.equal(result.value.connectionId, "c1");
  assert.equal(connects, 0, "no new physical connection");
  assert.equal(service.connections.size, 1, "the connection count did not grow");
  assert.equal(service.agentScope().ownerOf("c1"), ME, "the ownership did not change");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1", "the default pointer moved to the reused connection");
});

test("reuse of one's own connection without a session id (single candidate)", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", ME);
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse" });
  assert.equal(result.ok, true);
  assert.equal(result.value.connectionId, "c1");
});

// ── reuse: another agent's connection (the borrow gate is unchanged) ───────
test("reuse of another agent's connection with allowBorrow on: granted automatically", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: true });
  service.agentScope().setOwner("c1", OTHER);
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(result.value.outcome, "reuse-borrowed");
  assert.equal(result.value.borrowed, true);
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the ownership stayed with the other agent");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1");
  assert.equal(service.connections.size, 1);
});

test("reuse of another agent's connection with allowBorrow off: the operator's card decides", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 60 });
  service.agentScope().setOwner("c1", OTHER);
  const pending = service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cards = service.borrowPendingSummaries();
  assert.equal(cards.length, 1, "the operator gets a borrow card");
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "nothing is pointed while the request waits");
  service.borrowApprove({ agentKey: ME, connectionId: "c1" });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.value.borrowed, true);
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "an approved borrow does not transfer the ownership");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1");
});

test("reuse of another agent's connection that is refused: no default pointer is left behind", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 60 });
  service.agentScope().setOwner("c1", OTHER);
  const pending = service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  service.borrowReject({ agentKey: ME, connectionId: "c1" });
  const result = await pending;
  assert.equal(result.ok, false, "a refused borrow fails the call");
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "a refusal leaves no default pointer");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER);
  assert.equal(service.connections.size, 1);
});

test("reuse of another agent's connection that times out: no default pointer is left behind", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 30 });
  service.agentScope().setOwner("c1", OTHER);
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined);
});

// ── reuse: the operator's unowned connection ───────────────────────────────
test("reuse of the operator's unowned connection: used without taking it over", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(result.value.outcome, "reuse-unowned");
  assert.equal(result.value.borrowed, false, "an unowned connection needs no borrow");
  assert.equal(service.agentScope().ownerOf("c1"), null, "the operator's connection was NOT taken over");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1");
  assert.equal(service.borrowPendingSummaries().length, 0, "no borrow card for an unowned connection");
});

// ── the single-session host keeps its old behaviour ─────────────────────────
test("single-session host: no choice prompt, the existing connection is shared", async () => {
  const service = makeService({ profile: ordinaryProfile({ singleSessionHost: true }), connections: [liveConnection()], allowBorrow: true });
  service.agentScope().setOwner("c1", OTHER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME });
  assert.equal(result.ok, true);
  assert.equal(result.value.shared, true, "the restricted host still shares");
  assert.equal(result.value.status, "connected", "and never asks the agent to choose");
  assert.equal(connects, 0);
});

test("single-session host: an explicit 'new' is refused with an explanation", async () => {
  const service = makeService({ profile: ordinaryProfile({ singleSessionHost: true }), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", OTHER);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "new" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "restricted-host-new-refused");
  assert.match(result.error.message, /1 个登录会话|single login session/i);
  assert.equal(connects, 0, "the refused new connection was not opened");
  assert.equal(service.connections.size, 1);
});

// ── invalid ids and contradictory choices ──────────────────────────────────
test("a connection id of ANOTHER resource is refused with the fresh candidate list", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", ME);
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "somebody-elses" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "reuse-target-invalid");
  assert.match(result.error.message, /c1/, "the error names the candidates that ARE valid");
  assert.equal(connects, 0, "an invalid id never falls back to a new connection");
  assert.equal(service.connections.size, 1);
});

test("two candidates: 'reuse' without an id is refused (the caller must pick)", async () => {
  const service = makeService({
    profile: ordinaryProfile(),
    connections: [liveConnection({ id: "c1" }), liveConnection({ id: "c2" })]
  });
  service.agentScope().setOwner("c1", ME);
  service.agentScope().setOwner("c2", OTHER);
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "reuse-choice-required");
  assert.match(result.error.message, /c1/);
  assert.match(result.error.message, /c2/);
});

test("choice 'new' together with a connection id is refused", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", ME);
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "new", connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "conflicting-reuse-choice");
});

// ── concurrency: no duplicate connection, no duplicate card ─────────────────
test("two concurrent calls of the same agent on the same resource do not both connect", async () => {
  const service = makeService({ profile: ordinaryProfile() });
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    const id = `own-${connects}`;
    service.connections.set(id, liveConnection({ id, sessions: new Set() }));
    return { ok: true, value: { connectionId: id, host: HOST, port: 22, username: "deploy" } };
  };
  const [first, second] = await Promise.all([
    service.agentConnectProfile({ resource: "dev", agentKey: ME }),
    service.agentConnectProfile({ resource: "dev", agentKey: ME })
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(connects, 1, "the second call saw the first call's connection and asked instead of racing it");
  const statuses = [first.value.status, second.value.status].sort();
  assert.deepEqual(statuses, ["choice_required", "connected"]);
  assert.equal(service.connections.size, 1, "exactly one physical connection");
});

test("two concurrent calls of DIFFERENT agents: the second one is asked, not silently given a new connection", async () => {
  const service = makeService({ profile: ordinaryProfile() });
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    const id = `own-${connects}`;
    service.connections.set(id, liveConnection({ id, sessions: new Set() }));
    return { ok: true, value: { connectionId: id, host: HOST, port: 22, username: "deploy" } };
  };
  const [a, b] = await Promise.all([
    service.agentConnectProfile({ resource: "dev", agentKey: ME }),
    service.agentConnectProfile({ resource: "dev", agentKey: OTHER })
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const statuses = [a.value.status, b.value.status].sort();
  assert.deepEqual(statuses, ["choice_required", "connected"], "the second agent is asked to choose, exactly as a sequential second call would be");
  assert.equal(connects, 1, "no second physical connection was opened behind the operator's back");
});

test("two concurrent EXPLICIT 'new' calls of different agents each get their own connection", async () => {
  const service = makeService({ profile: ordinaryProfile() });
  let connects = 0;
  service.profileConnect = async () => {
    connects += 1;
    const id = `own-${connects}`;
    service.connections.set(id, liveConnection({ id, sessions: new Set() }));
    return { ok: true, value: { connectionId: id, host: HOST, port: 22, username: "deploy" } };
  };
  const [a, b] = await Promise.all([
    service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "new" }),
    service.agentConnectProfile({ resource: "dev", agentKey: OTHER, choice: "new" })
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(connects, 2, "an explicit 'new' is a task of its own — different agents are not serialized against each other");
  assert.notEqual(a.value.connectionId, b.value.connectionId);
});

// ── the tool contract: both output shapes pass the REAL host validator ─────
test("the tool output schema accepts both shapes and rejects undeclared fields", async () => {
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, {});
  const connectTool = tools.find((tool) => tool.name === "ssh_connect_profile");
  assert.ok(connectTool, "ssh_connect_profile is registered");
  const connected = {
    status: "connected", connectionId: "c1", profileId: PROFILE_ID, name: "dev",
    host: HOST, port: 22, username: "deploy", reused: false, terminalOpened: true,
    outcome: "new", ownership: "self", owner: "you"
  };
  const choice = {
    status: "choice_required", profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy",
    reused: false, terminalOpened: false, outcome: "choice_required",
    candidates: [{
      connectionId: "c1", ownership: "other", owner: "agent-0001", restrictedHost: false,
      terminalOpen: true, ownerWorking: null, lastUsedAgoMs: 1200, host: HOST, port: 22, username: "deploy"
    }],
    message: "choose"
  };
  assert.deepEqual(validateJsonSchemaValue(connectTool.output.schema, connected, "value"), []);
  assert.deepEqual(validateJsonSchemaValue(connectTool.output.schema, choice, "value"), []);
  assert.ok(
    validateJsonSchemaValue(connectTool.output.schema, { ...connected, surpriseKey: 1 }, "value").length > 0,
    "an undeclared field is still rejected"
  );
  const rendered = connectTool.output.render({}, choice)[0].text;
  assert.equal(rendered, "choose", "the choice answer renders the guidance for the model");
  assert.match(connectTool.description, /choice/, "the tool description explains the choice");
  assert.doesNotMatch(connectTool.description, /each agent opens its own connection/i, "the old 'always opens its own' wording is gone");
});

// ── T1: the shared-terminal disclosure reaches the operator's card ──────────
test("T1: reusing another agent's connection marks the pending card as shared-terminal and as a reuse request", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 60 });
  service.agentScope().setOwner("c1", OTHER);
  const pending = service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cards = service.borrowPendingSummaries();
  assert.equal(cards.length, 1, "the operator gets a borrow card");
  assert.equal(cards[0].sharedTerminal, true, "the card discloses the shared terminal");
  assert.equal(cards[0].reuseRequest, true, "the card says the request is a REUSE, not a command");
  assert.equal(cards[0].commandDigest, null, "a reuse request has no command to summarize");
  service.borrowApprove({ agentKey: ME, connectionId: "c1" });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.value.borrowed, true);
});

test("T1: an EXISTING pending exec borrow upgraded by a later reuse also discloses the shared terminal", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 60 });
  service.agentScope().setOwner("c1", OTHER);
  // A plain exec borrow files the card first (no shared-terminal flag).
  service.acquireBorrow("c1", ME, { command: "uptime" }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.borrowPendingSummaries()[0].sharedTerminal, false, "a plain exec borrow does not share the terminal");
  // The agent now switches to the reuse choice on the SAME connection: the
  // card on screen must disclose the risk too.
  const reuseBorrow = service.acquireBorrow("c1", ME, { command: "", sharedTerminal: true, reuseRequest: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cards = service.borrowPendingSummaries();
  assert.equal(cards.length, 1, "the same card is reused, not a second one");
  assert.equal(cards[0].sharedTerminal, true, "the card now discloses the shared terminal");
  assert.equal(cards[0].reuseRequest, true);
  service.borrowApprove({ agentKey: ME, connectionId: "c1" });
  assert.equal((await reuseBorrow).ok, true);
});

// ── T2: an aborted reuse leaves nothing behind ─────────────────────────────
test("T2: a reuse that is aborted opens nothing and leaves no default pointer or ownership", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: false, borrowRequestTimeoutMs: 5_000 });
  service.agentScope().setOwner("c1", OTHER);
  const controller = new AbortController();
  const pending = service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false, "an aborted reuse fails");
  assert.equal(service.connections.size, 1, "no connection was opened");
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "no default pointer was left behind");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the ownership did not change");
  assert.equal(service.agentScope().defaultConnectionOf(OTHER), undefined, "the owner's own default was not touched");
});

// ── T3: the borrower's default pointer does not survive the revocation ─────
test("T3: a manual revocation clears the borrower's default pointer, not the owner's", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: true });
  service.agentScope().setOwner("c1", OTHER);
  service.agentScope().setDefaultConnection(OTHER, "c1");
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1", "the reuse pointed the borrower's default at the borrowed connection");
  // The operator revokes the borrow from the panel.
  service.borrowRevoke({ agentKey: ME, connectionId: "c1" });
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "the revoked borrow leaves no dangling default pointer");
  assert.equal(service.agentScope().defaultConnectionOf(OTHER), "c1", "the OWNER's default is untouched");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the ownership did not change");
  // The next default call falls back to the no-default guidance.
  const next = service.resolveConnection(undefined, ME);
  assert.equal(next.ok, false);
  assert.equal(next.error.code, "no-default-connection");
});

test("T3: revoking EVERY borrow (switch off) clears the borrower's default pointer too", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: true });
  service.agentScope().setOwner("c1", OTHER);
  service.agentScope().setDefaultConnection(OTHER, "c1");
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME, choice: "reuse", connectionId: "c1" });
  assert.equal(result.ok, true);
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1");
  service.revokeAllBorrowPermissions();
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "the sweep leaves no dangling default pointer");
  assert.equal(service.agentScope().defaultConnectionOf(OTHER), "c1", "the OWNER's default is untouched");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER);
});

test("T3: a default pointing at an UNOWNED connection is never cleared by a revocation", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()], allowBorrow: true });
  // The operator's own connection: unowned, and the agent merely points at it.
  service.agentScope().setDefaultConnectionUnowned(ME, "c1");
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1");
  service.revokeAllBorrowPermissions();
  assert.equal(service.agentScope().defaultConnectionOf(ME), "c1", "a pointer at an unowned connection the agent never borrowed stays");
});

// ── T4: the first choice_required really has no side effect at all ─────────
test("T4: the first choice_required writes no reveal token, no ownership record and no default", async () => {
  const service = makeService({ profile: ordinaryProfile(), connections: [liveConnection()] });
  service.agentScope().setOwner("c1", OTHER);
  const ownershipPuts = [];
  service.ownershipTable = { put: async (profileId, record) => { ownershipPuts.push([profileId, record]); } };
  let connects = 0;
  service.profileConnect = async () => { connects += 1; return { ok: false, error: { message: "must not connect" } }; };
  const result = await service.agentConnectProfile({ resource: "dev", agentKey: ME });
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "choice_required");
  assert.equal(connects, 0, "no physical connection was opened");
  assert.equal(ownershipPuts.length, 0, "no ownership record was written");
  assert.equal(service.agentScope().ownerOf("c1"), OTHER, "the ownership table was not touched");
  assert.equal(service.agentScope().defaultConnectionOf(ME), undefined, "no default pointer was set");
  assert.equal(service.connections.get("c1").agentRevealId, undefined, "no reveal token was written (the panel is not touched)");
});

console.log("W4 reuse-or-new choice: candidates, no-choice gate, new, reuse (own/unowned/borrowed), restricted host, invalid ids, concurrency, disclosure and revocation cleanup all passed");
