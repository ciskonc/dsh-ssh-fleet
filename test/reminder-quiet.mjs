/**
 * Borrow-reminder noise reduction (v0.7.2). Design:
 * docs/working/v0.7.1_借用提醒降噪_实施方案.md (v3, two adversarial reviews folded in).
 *
 * Five reminders used to fire on every borrow and on nearly every shared
 * exec. What must hold after the change — and what must NOT move:
 * - D1  a SHARED connection (somebody holds a live borrow permission on it) carries no same-host
 *   peer-activity note. The host activity is still recorded, an unshared connection to the same
 *   machine keeps the note, a time-limited grant is folded to revoked before it counts, and a
 *   grant being revoked restores the note.
 * - D2  the remote-shell note shows once per agent per connection; a new connection resets it.
 * - D3  the borrow-start reminder reaches the owner once per (borrower, connection); a repeat
 *   borrow after a revocation stays silent; a disconnect resets it. A reminder that was never
 *   delivered never counts as delivered.
 * - D4  the `borrowReminders` switch (default on) silences the borrow-start and revocation-done
 *   reminders, never the squeeze notice, leaves badges / usage log / ssh_inspect verdicts alone,
 *   and survives a host restart.
 * - Safety semantics do not change: permission table, panel cards, usage log, ssh_inspect verdicts.
 *
 * Service stubs follow test/exec-hints.mjs (prototype + connections Map) and
 * test/reminders-health.mjs (injectable agents). The scope is created lazily
 * by `agentScope()`, so permissions are seeded through the real grant path
 * rather than by poking tables.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import SshOpsService, { loadSettingsRecord, settingsRecordSchema } from "../src/index.js";
import { PEER_ACTIVITY_WINDOW_MS, hostKeyOf, shouldSuppressPeerActivity } from "../src/exec-hints.js";
import { agentSettingsSaveRequestSchema } from "../src/schemas.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";

const OWNER = "owner-session-aaaa0001";
const BORROWER = "borrower-session-bbbb0002";
const STRANGER = "stranger-session-cccc0003";
const CONN = "conn-aaaaaaaa";
const OTHER = "conn-otherbb"; // a second connection to the SAME user@host:port
const T0 = 1_700_000_000_000;

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, sessions: new Set(), ...overrides };
}

const run = (connectionId) => ({ connectionId, host: "10.0.0.5", exitCode: 0, stdout: "", stderr: "", cwd: null });

/** OWNER owns CONN; STRANGER owns OTHER (same machine). No permissions yet. */
function makeService() {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)], [OTHER, connection(OTHER)]]);
  const scope = service.agentScope();
  scope.setOwner(CONN, OWNER);
  scope.setOwner(OTHER, STRANGER);
  return service;
}

/** Grant BORROWER a live operator permission on `connectionId`. */
function approveBorrower(service, connectionId, extra = {}) {
  const scope = service.agentScope();
  scope.requestPermission(BORROWER, connectionId);
  return scope.grantPermission(BORROWER, connectionId, { source: "operator", fingerprint: "fp-e2e", at: T0, ...extra });
}

/** ssh_exec's rendered text for a decorated value, through the real registered tool. */
function renderExec(service, value) {
  const tools = [];
  registerSshSessionTools({ tools: { register(tool) { tools.push(tool); } } }, service);
  return tools.find((tool) => tool.name === "ssh_exec").output.render({}, value)[0].text;
}

// ── D1: a shared connection carries no same-host peer-activity note ─────────

test("D1 rule: only a non-empty list of live borrowers suppresses the note", () => {
  assert.equal(shouldSuppressPeerActivity([]), false, "no borrower: the note stays");
  assert.equal(shouldSuppressPeerActivity(undefined), false, "an absent list is not a shared connection");
  assert.equal(shouldSuppressPeerActivity(null), false);
  assert.equal(shouldSuppressPeerActivity([BORROWER]), true);
  assert.equal(shouldSuppressPeerActivity([BORROWER, STRANGER]), true);
});

test("D1 T1: with an approved borrower the connection is shared — no note, activity still recorded, other connections still told", () => {
  const service = makeService();
  approveBorrower(service, CONN);
  assert.deepEqual(service.agentScope().activeBorrowerKeysOf(CONN, T0 + 1), [BORROWER], "the connection is shared");

  service.decorateExecResult(run(CONN), OWNER, "ls -la /tmp", { now: T0 + 10_000 });
  const borrowerRun = service.decorateExecResult(run(CONN), BORROWER, "uptime", { now: T0 + 40_000 });
  assert.equal(borrowerRun.peerActivity, undefined, "the borrower is not told about the owner on a shared connection");
  assert.doesNotMatch(renderExec(service, borrowerRun), /另一个会话/, "and the rendered result carries no warning line");

  const ownerRun = service.decorateExecResult(run(CONN), OWNER, "hostname", { now: T0 + 41_000 });
  assert.equal(ownerRun.peerActivity, undefined, "nor is the owner told about the borrower");

  const activity = service.hostActivity.get(hostKeyOf(connection(CONN)));
  assert.equal(activity.agentKey, OWNER, "the activity itself was still recorded");

  // Positive control for the absences above: a second, UNSHARED connection to
  // the same machine is still told who ran what seconds ago.
  const elsewhere = service.decorateExecResult(run(OTHER), STRANGER, "df -h", { now: T0 + 42_000 });
  assert.equal(elsewhere.peerActivity.secondsAgo, 1);
  assert.equal(elsewhere.peerActivity.agent, "agent-aaaa0001");
  assert.match(renderExec(service, elsewhere), /另一个会话（agent-aaaa0001）/, "the unshared connection renders the warning");
});

test("D1 T2: without any borrower the same-host note stays exactly as in 0.6.4", () => {
  const service = makeService();
  assert.deepEqual(service.agentScope().activeBorrowerKeysOf(CONN, T0), []);
  service.decorateExecResult(run(CONN), OWNER, "ls -la /tmp", { now: T0 });
  const result = service.decorateExecResult(run(OTHER), STRANGER, "uptime", { now: T0 + 30_000 });
  assert.equal(result.peerActivity.secondsAgo, 30);
  assert.equal(result.peerActivity.agent, "agent-aaaa0001");
  assert.match(result.peerActivity.digest, /ls -la \/tmp/);
  assert.equal(result.peerActivity.secondsAgo <= PEER_ACTIVITY_WINDOW_MS / 1000, true);
});

test("D1 T2b: a time-limited grant past its expiry no longer makes the connection shared", () => {
  const service = makeService();
  approveBorrower(service, CONN, { expiresAt: T0 + 60_000 });
  assert.deepEqual(service.agentScope().activeBorrowerKeysOf(CONN, T0 + 30_000), [BORROWER], "inside the grant: shared");
  service.decorateExecResult(run(CONN), OWNER, "ls", { now: T0 + 70_000 });
  const afterExpiry = service.decorateExecResult(run(CONN), BORROWER, "uptime", { now: T0 + 100_000 });
  assert.equal(afterExpiry.peerActivity?.secondsAgo, 30, "after the grant lapsed the note is back");
  assert.equal(service.agentScope().rawPermissionOf(BORROWER, CONN).status, "revoked", "settled through permissionOf (lazy expiry)");
  assert.deepEqual(service.agentScope().activeBorrowerKeysOf(CONN, T0 + 100_000), []);
});

test("D1 T3: a grant being revoked no longer suppresses — the note returns", () => {
  const service = makeService();
  const scope = service.agentScope();
  approveBorrower(service, CONN);
  service.decorateExecResult(run(CONN), OWNER, "ls", { now: T0 + 10_000 });
  assert.equal(service.decorateExecResult(run(CONN), BORROWER, "uptime", { now: T0 + 20_000 }).peerActivity, undefined, "shared while active");
  assert.equal(scope.beginPermissionRevocation(BORROWER, CONN, T0 + 30_000), true);
  assert.deepEqual(scope.activeBorrowerKeysOf(CONN, T0 + 30_000), [], "revoking is not shared");
  const result = service.decorateExecResult(run(CONN), OWNER, "hostname", { now: T0 + 40_000 });
  assert.equal(result.peerActivity.agent, "agent-bbbb0002");
});

test("D1: a pending request alone does not make the connection shared", () => {
  const service = makeService();
  service.agentScope().requestPermission(BORROWER, CONN);
  assert.deepEqual(service.agentScope().activeBorrowerKeysOf(CONN, T0), []);
});

// ── D2: the remote-shell note shows once per agent per connection ───────────

const ZSH = { os: "Linux", shell: "zsh", loginShell: "zsh" };

test("D2 T4: the shell note is attached once per agent per connection; another agent gets its own one", () => {
  const service = makeService();
  service.connections.get(CONN).remoteEnv = ZSH;
  const first = service.decorateExecResult(run(CONN), OWNER, "uname -a", { now: T0 });
  assert.deepEqual(first.remote, { os: "Linux", shell: "zsh" }, "the owner's first result carries the shell note");
  assert.match(renderExec(service, first), /远端 shell：zsh Linux/, "rendered under the cwd line");

  const second = service.decorateExecResult(run(CONN), OWNER, "uptime", { now: T0 + 1_000 });
  assert.equal(second.remote, undefined, "the same agent on the same connection is not told again");
  assert.doesNotMatch(renderExec(service, second), /远端 shell/);

  const other = service.decorateExecResult(run(CONN), BORROWER, "uptime", { now: T0 + 2_000 });
  assert.deepEqual(other.remote, { os: "Linux", shell: "zsh" }, "another agent gets its own one note");
  assert.equal(service.decorateExecResult(run(CONN), BORROWER, "id", { now: T0 + 3_000 }).remote, undefined);

  // Callers that are not agents (the panel) are never deduplicated.
  assert.deepEqual(service.decorateExecResult(run(CONN), null, "whoami", { now: T0 + 4_000 }).remote, { os: "Linux", shell: "zsh" });
  assert.deepEqual(service.decorateExecResult(run(CONN), "", "whoami", { now: T0 + 5_000 }).remote, { os: "Linux", shell: "zsh" });
  assert.deepEqual(service.connections.get(CONN).shellHintShownTo, new Set([OWNER, BORROWER]), "only agents are remembered");
});

test("D2: a result produced before the probe answered remembers nothing — the note can still arrive later", () => {
  const service = makeService();
  const early = service.decorateExecResult(run(CONN), OWNER, "uname -a", { now: T0 });
  assert.equal(early.remote, undefined, "no probe result yet: no note");
  assert.equal(service.connections.get(CONN).shellHintShownTo, undefined, "and nothing was remembered");

  service.connections.get(CONN).remoteEnv = ZSH;
  assert.deepEqual(service.decorateExecResult(run(CONN), OWNER, "uptime", { now: T0 + 1_000 }).remote, { os: "Linux", shell: "zsh" }, "the next result is the one that tells the agent");
  assert.equal(service.decorateExecResult(run(CONN), OWNER, "id", { now: T0 + 2_000 }).remote, undefined, "and only that one");
});

test("D2 T5: a new connection record starts over; a self-healed transport (same record) keeps the memory", () => {
  const service = makeService();
  service.connections.get(CONN).remoteEnv = ZSH;
  assert.deepEqual(service.decorateExecResult(run(CONN), OWNER, "uname -a", { now: T0 }).remote, { os: "Linux", shell: "zsh" });

  // A transport loss that self-heals reuses the same record object.
  service.connections.get(CONN).dead = true;
  service.connections.get(CONN).dead = false;
  assert.equal(service.decorateExecResult(run(CONN), OWNER, "uptime", { now: T0 + 1_000 }).remote, undefined, "the shell did not change: still silent");

  // A disconnect discards the record (the service's `disconnect` does exactly
  // `connections.delete`); a new connection to the same machine is a new record.
  service.connections.delete(CONN);
  const fresh = connection(CONN, { remoteEnv: ZSH });
  service.connections.set(CONN, fresh);
  assert.deepEqual(service.decorateExecResult(run(CONN), OWNER, "hostname", { now: T0 + 2_000 }).remote, { os: "Linux", shell: "zsh" }, "a new connection tells the agent once more");
  assert.deepEqual(fresh.shellHintShownTo, new Set([OWNER]));
});

// ── D4: the borrowReminders switch crosses the wire and survives a restart ──

/** A service with only the settings surface (test/agent-connect.mjs pattern). */
function makeSettingsService(settings = null) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map();
  service.activeConnectionId = null;
  service.agentAutoConnect = false;
  service.settingsTable = {
    stored: settings,
    get: (_id) => service.settingsTable.stored,
    put: async (_id, record) => { service.settingsTable.stored = record; }
  };
  return service;
}

test("D4 T9: borrowReminders survives the wire schema, round-trips, and defaults to ON", async () => {
  // (1) Wire key survival — the 0.6.0 / 0.6.1 regression pattern: a request
  // key missing from the strict schema is stripped silently and the panel
  // then saves the OLD value forever with no error anywhere.
  const parsed = agentSettingsSaveRequestSchema.safeParse({ borrowReminders: false });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.borrowReminders, false, "the key survives the strict request schema");
  assert.equal(agentSettingsSaveRequestSchema.safeParse({ borrowReminders: "off" }).success, false, "and it is typed as a boolean");

  // (2) Default ON, in every direction it can be read from.
  const service = makeSettingsService();
  assert.equal((await service.agentSettingsGet()).value.borrowReminders, true, "default on (Get)");
  assert.equal(service.borrowReminders, undefined, "an unstubbled service is not switched off by the default direction");
  assert.equal(loadSettingsRecord({}).borrowReminders, true, "default on (a record that predates the field)");
  assert.equal(loadSettingsRecord({ borrowReminders: false }).borrowReminders, false, "an explicit off is off");
  assert.equal(loadSettingsRecord({ borrowReminders: "nope" }).borrowReminders, true, "garbage keeps reminding (default-on direction)");
  assert.equal(loadSettingsRecord({ allowBorrow: "yes" }).allowBorrow, false, "the default-OFF switch keeps its own direction");

  // (3) off → on through a simulated wire boundary: parse first, then only
  // `data` reaches the handler.
  const off = await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ borrowReminders: false }));
  assert.equal(off.ok, true);
  assert.equal(off.value.borrowReminders, false, "off is served back");
  assert.equal(service.borrowReminders, false, "and takes effect in this process at once — no restart needed");
  assert.equal(service.settingsTable.stored.borrowReminders, false, "and is persisted");

  const kept = await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ agentAutoConnect: true }));
  assert.equal(kept.value.borrowReminders, false, "a request that omits the key keeps the stored value");

  const on = await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ borrowReminders: true }));
  assert.equal(on.value.borrowReminders, true);
  assert.equal(service.borrowReminders, true);
  assert.equal(service.settingsTable.stored.borrowReminders, true);
});

test("D4 T9b: a host restart reads the switch back; both runtime loaders carry it (pinned)", async () => {
  const service = makeSettingsService();
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ borrowReminders: false }));
  // A restart = a fresh service whose boot loads the stored row. The storage
  // domain parses every record it returns and zod DROPS undeclared keys, so
  // the replay must go through the real storage schema — a stub table that
  // hands back the raw object hides exactly that (the v0.7.2 E2E found the
  // switch saved as false but back to true after a restart this way).
  const afterRestart = loadSettingsRecord(settingsRecordSchema.parse(service.settingsTable.stored));
  assert.equal(afterRestart.borrowReminders, false, "the switch survives a host restart via storage");
  assert.equal(settingsRecordSchema.parse({ borrowReminders: false }).borrowReminders, false, "the storage read filter declares the key — an undeclared key is stripped on read");

  // loadSettingsRecord only PRODUCES the value: two places copy it onto the
  // instance, field by field — boot in Service.init, and the tail of
  // agentSettingsSave. A missing line in the first means "reverts after a
  // restart", in the second "only works after a restart". Neither can be
  // reached from a unit test (boot needs the storage domain), so both lines
  // are pinned in the source.
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const assignments = source.match(/this\.borrowReminders = loaded\.borrowReminders;/g) ?? [];
  assert.equal(assignments.length, 2, "exactly two runtime loaders carry the switch: boot and agentSettingsSave");
  const declared = source.match(/^\s+borrowReminders: z\.boolean\(\)\.optional\(\),\s*$/m);
  assert.ok(declared !== null, "settingsRecordSchema declares borrowReminders (the storage layer strips undeclared keys on read)");
});

// ── D3 + D4: the borrow-start reminder — once per borrower, behind a switch ──

const FOURTH = "fourth-session-eeee0004";

/** An injectable owner agent (test/reminders-health.mjs pattern). */
function makeInjectableAgent() {
  const agent = { injected: [], inject(input) { agent.injected.push(input); } };
  return agent;
}

/**
 * OWNER owns CONN through an injectable agent; `allowBorrow` is off, so every
 * borrow takes the real request → operator-approval path (acquireBorrow /
 * borrowApprove) and every revocation the real panel path (borrowRevoke). The
 * connection carries an empty tunnel map like a real record does.
 */
function makeBorrowService({ ownerLive = true } = {}) {
  const service = Object.create(SshOpsService.prototype);
  const ownerAgent = makeInjectableAgent();
  service.connections = new Map([[CONN, connection(CONN, { tunnels: new Map() })]]);
  service.sessions = new Map();
  service.activeConnectionId = null;
  service.allowBorrow = false;
  service.borrowRequestTimeoutMs = 60_000;
  service.borrowWaits = new Map();
  service.borrowDeadConnections = new Set();
  service.execKicks = new Map();
  service.usage = [];
  service.logUsage = (kind, info = {}) => { service.usage.push(`${kind}:${info.source ?? ""}`); };
  service.ctx = { agents: new Map(ownerLive ? [[OWNER, ownerAgent]] : []) };
  service.ownerAgent = ownerAgent;
  service.agentScope().setOwner(CONN, OWNER);
  return service;
}

/** `agentKey` asks for CONN and the operator clicks 同意. Resolves when the call went through. */
async function borrowAndApprove(service, agentKey) {
  const call = service.acquireBorrow(CONN, agentKey, { command: "uptime" });
  await new Promise((resolve) => setImmediate(resolve));
  const approved = await service.borrowApprove({ agentKey, connectionId: CONN });
  assert.equal(approved.ok, true, "the operator approved");
  const outcome = await call;
  assert.equal(outcome.ok, true, "the borrower's call went through");
}

/** The operator clicks 收回; nothing is in flight, so it completes at once. */
async function revokeNow(service, agentKey) {
  const revoked = await service.borrowRevoke({ agentKey, connectionId: CONN });
  assert.equal(revoked.ok, true, "the panel accepted the revocation");
  assert.equal(service.agentScope().rawPermissionOf(agentKey, CONN).status, "revoked", "completed at once");
}

const noticeText = (message) => message.content?.[0]?.text ?? "";
const BORROW_START = /刚被同一宿主上的某个 Agent 借用/;
const REVOCATION_DONE = /收回借用的操作已完成/;

test("D3 T6: the owner is told once per (borrower, connection); a repeat borrow after a revocation stays silent", async () => {
  const service = makeBorrowService();
  const owner = service.ownerAgent;

  await borrowAndApprove(service, BORROWER);
  assert.equal(owner.injected.length, 1, "first borrow: one reminder");
  assert.match(noticeText(owner.injected[0]), BORROW_START);

  await revokeNow(service, BORROWER);
  assert.equal(owner.injected.length, 2, "the revocation-done notice is its own event, never deduplicated");
  assert.match(noticeText(owner.injected[1]), REVOCATION_DONE);

  await borrowAndApprove(service, BORROWER);
  assert.equal(owner.injected.length, 2, "the same borrower borrowing the same connection again is not re-announced");
  assert.deepEqual(service.connections.get(CONN).borrowReminderShownTo, new Set([BORROWER]));

  await revokeNow(service, BORROWER);
  assert.equal(owner.injected.length, 3, "each completed revocation still tells the owner");

  await borrowAndApprove(service, STRANGER);
  assert.equal(owner.injected.length, 4, "another borrower gets its own first reminder");

  // A disconnect discards the record and with it the memory; a new connection
  // to the same machine, owned by the same owner, starts over.
  service.connections.set(CONN, connection(CONN, { tunnels: new Map() }));
  await borrowAndApprove(service, FOURTH);
  assert.equal(owner.injected.length, 5, "a new connection record resets the memory");
  assert.deepEqual(service.connections.get(CONN).borrowReminderShownTo, new Set([FOURTH]));
});

test("D3 T6b: a reminder that could not be delivered never counts — the owner is told when it is back", async () => {
  const service = makeBorrowService({ ownerLive: false });
  await borrowAndApprove(service, BORROWER);
  assert.equal(service.connections.get(CONN).borrowReminderShownTo, undefined, "nothing delivered, nothing remembered");

  // The owner's session comes back while the borrow is still live.
  service.ctx.agents.set(OWNER, service.ownerAgent);
  await revokeNow(service, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 1, "the revocation notice reaches the owner who is back");

  await borrowAndApprove(service, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 2, "the next borrow is the first one this owner actually hears about");
  assert.match(noticeText(service.ownerAgent.injected[1]), BORROW_START);
});

test("D3 T7: a silent borrow leaves the same usage-log trail as an announced one", async () => {
  const service = makeBorrowService();
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  service.usage.length = 0;
  await borrowAndApprove(service, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 2, "silent this time");
  assert.deepEqual(service.usage, ["borrow-granted:operator"], "the audit trail is written at the call site, whatever the reminder did");
});

test("D4 T8: borrowReminders OFF silences both reminders; ON restores them", async () => {
  const service = makeBorrowService();
  service.borrowReminders = false;
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 0, "neither the borrow-start nor the revocation-done notice while off");
  assert.equal(service.connections.get(CONN).borrowReminderShownTo, undefined, "a switch-off borrow is not remembered as announced");
  assert.ok(service.usage.includes("borrow-granted:operator"), "the grant is still logged");
  assert.ok(service.usage.includes("borrow-revoking:panel") && service.usage.includes("borrow-revoked:panel"), "so is the revocation");

  service.borrowReminders = true;
  await borrowAndApprove(service, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 1, "back on: the next borrow is announced");
});

test("D4 T8b: off → borrow → on → borrow again gives exactly one reminder (the memory was not polluted while off)", async () => {
  const service = makeBorrowService();
  service.borrowReminders = false;
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  service.borrowReminders = true;
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  const texts = service.ownerAgent.injected.map(noticeText);
  assert.equal(texts.filter((text) => BORROW_START.test(text)).length, 1, "exactly one borrow-start reminder after the round trip");
  assert.equal(texts.filter((text) => REVOCATION_DONE.test(text)).length, 2, "the two revocations completed while ON are both reported");
});

test("D4: the squeeze notice is NOT behind the switch — a connection that lost its transport must still be reported", () => {
  const service = makeBorrowService();
  service.borrowReminders = false;
  assert.equal(service.notifyOwnerOfSqueeze(service.connections.get(CONN)), true, "delivered even with reminders off");
  assert.equal(service.ownerAgent.injected.length, 1);
  assert.match(noticeText(service.ownerAgent.injected[0]), /挤掉/);
});

test("D3: a service without a connections map (smoke stubs) is still told every time — never silently dropped", () => {
  const service = makeBorrowService();
  delete service.connections;
  service.notifyOwnerOfBorrow(CONN, BORROWER);
  service.notifyOwnerOfBorrow(CONN, BORROWER);
  assert.equal(service.ownerAgent.injected.length, 2, "no record → no memory → no dedup (rather a duplicate than a missed first use)");
});

// ── the ssh_inspect outlook agrees with what the reminder will really do ────

/** ssh_inspect through the real registered tool: the service value and its rendered text. */
async function inspectBorrow(service, agentKey) {
  const tools = [];
  registerSshSessionTools({ tools: { register(tool) { tools.push(tool); } } }, service);
  const inspect = tools.find((tool) => tool.name === "ssh_inspect");
  const value = await inspect.execute({ connection_id: CONN }, { agent: { id: agentKey } });
  return { value, text: inspect.output.render({ connection_id: CONN }, value).map((part) => part.text).join("\n") };
}

test("D3/D4 T10: ssh_inspect's ownerNotified matches what the reminder will really do", async () => {
  const service = makeBorrowService();

  // A borrower not yet announced, reminders on: the outlook promises the reminder.
  const fresh = await inspectBorrow(service, STRANGER);
  assert.equal(fresh.value.borrow.outcome, "needs-operator");
  assert.equal(fresh.value.borrow.ownerNotified, true, "a first borrow announces the owner");
  assert.match(fresh.text, /non-waking reminder/, "the rendered outlook says so");
  assert.ok(fresh.value.advice.some((line) => line.includes("首次借用会提醒") && line.includes("不唤醒")), "the advice states the once-per-borrower rule and keeps the non-waking disclosure");

  // The switch off: no promise — and back on: the promise returns.
  service.borrowReminders = false;
  const quiet = await inspectBorrow(service, STRANGER);
  assert.equal(quiet.value.borrow.ownerNotified, false, "reminders off: the outlook says no reminder");
  assert.doesNotMatch(quiet.text, /non-waking reminder/);
  service.borrowReminders = true;
  assert.equal((await inspectBorrow(service, STRANGER)).value.borrow.ownerNotified, true, "back on: the promise returns");

  // An already-announced borrower (borrowed once, revoked since): no reminder next time.
  await borrowAndApprove(service, BORROWER);
  await revokeNow(service, BORROWER);
  const again = await inspectBorrow(service, BORROWER);
  assert.equal(again.value.borrow.outcome, "needs-operator", "the borrower may ask again");
  assert.equal(again.value.borrow.ownerNotified, false, "…but the owner was already told about this borrower");
  assert.doesNotMatch(again.text, /non-waking reminder/);

  // Verdicts that grant nothing never promise a reminder.
  assert.equal((await inspectBorrow(service, OWNER)).value.borrow, null, "the owner's own connection involves no borrow");
});
