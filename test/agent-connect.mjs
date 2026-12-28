// Agent auto-connect (issue #25): the operator's switch that lets the agent
// connect a *saved* SSH resource by name — ssh_connect_profile — plus the
// structured no-connection guidance that tells the agent which resources exist
// instead of a bare `connection "dev" does not exist`.
import assert from "node:assert/strict";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import SshOpsService, { loadSettingsRecord, normalizeDefaultUsername } from "../src/index.js";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";
import { resolveProfileRef, noConnectionGuidance, formatSavedResources, AUTO_CONNECT_DISABLED_MESSAGE } from "../src/agent-connect.js";
import { agentSettingsGetRequestSchema, agentSettingsSaveRequestSchema, agentSettingsResultSchema, listResultSchema } from "../src/schemas.js";

const PROFILES = [
  { profileId: "11111111-1111-1111-1111-111111111111", name: "dev", host: "dev.example.test", port: 22, username: "deploy" },
  { profileId: "22222222-2222-2222-2222-222222222222", name: "Data", host: "data.example.test", port: 22, username: "root" },
  { profileId: "33333333-3333-3333-3333-333333333333", name: "prod-1", host: "10.1.0.1", port: 22, username: "root" },
  { profileId: "44444444-4444-4444-4444-444444444444", name: "prod-2", host: "10.1.0.2", port: 22, username: "root" }
];

// ── resolveProfileRef: id, exact name, unique substring, ambiguity ──────────
{
  const exactId = resolveProfileRef(PROFILES, "22222222-2222-2222-2222-222222222222");
  assert.equal(exactId.ok, true);
  assert.equal(exactId.name, "Data");

  const exactName = resolveProfileRef(PROFILES, "dev");
  assert.equal(exactName.ok, true);
  assert.equal(exactName.profileId, "11111111-1111-1111-1111-111111111111");

  const caseInsensitive = resolveProfileRef(PROFILES, "DATA");
  assert.equal(caseInsensitive.ok, true);
  assert.equal(caseInsensitive.profileId, "22222222-2222-2222-2222-222222222222");

  const substring = resolveProfileRef(PROFILES, "prod-1");
  assert.equal(substring.ok, true);

  const ambiguousName = resolveProfileRef(PROFILES, "prod");
  assert.equal(ambiguousName.ok, false);
  assert.equal(ambiguousName.code, "profile-ambiguous");
  assert.match(ambiguousName.message, /prod-1, prod-2/);

  const noMatch = resolveProfileRef(PROFILES, "staging");
  assert.equal(noMatch.ok, false);
  assert.equal(noMatch.code, "no-profile");
  assert.match(noMatch.message, /Available resources: Data, dev, prod-1, prod-2/);

  const empty = resolveProfileRef(PROFILES, "  ");
  assert.equal(empty.ok, false);
  assert.match(empty.message, /no saved SSH resource was given/);

  const noResourcesAtAll = resolveProfileRef([], "dev");
  assert.equal(noResourcesAtAll.ok, false);
  assert.match(noResourcesAtAll.message, /\(none\)/);
}

// ── guidance text: names the ask, lists resources, switch-dependent hint ────
{
  const off = noConnectionGuidance("dev", ["dev", "prod"], false);
  assert.match(off, /connection "dev" does not exist/);
  assert.doesNotMatch(off, /dev, prod|Saved SSH resources/, "disabled means saved names stay private even in errors");
  assert.doesNotMatch(off, /ssh_connect_profile/);
  assert.match(off, /Ask the operator/);

  const on = noConnectionGuidance("dev", ["dev", "prod"], true);
  assert.match(on, /Call ssh_connect_profile/);

  const nothingOpen = noConnectionGuidance(undefined, [], false);
  assert.match(nothingOpen, /no active SSH connection/);
  assert.doesNotMatch(nothingOpen, /saved SSH resources/i);

  const nothingOpenOn = noConnectionGuidance(undefined, ["prod"], true);
  assert.match(nothingOpenOn, /Call ssh_connect_profile/);

  assert.equal(formatSavedResources([]), "(none)");
  assert.equal(formatSavedResources(["a", "b"]), "a, b");
}

function makeService({ profiles = PROFILES, connections = [], agentAutoConnect = false, settings = null } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map(connections);
  service.activeConnectionId = null;
  service.agentAutoConnect = agentAutoConnect;
  service.profileTable = {
    get: (id) => profiles.find((profile) => profile.profileId === id),
    entries: () => profiles.map((profile) => [profile.profileId, profile])[Symbol.iterator](),
    values: () => profiles[Symbol.iterator]()
  };
  service.settingsTable = {
    stored: settings,
    get: (_id) => service.settingsTable.stored,
    put: async (_id, record) => { service.settingsTable.stored = record; }
  };
  return service;
}

function connection(id, overrides = {}) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, connecting: false, sessions: new Set(["s1"]), ...overrides };
}

// ── list(): saved resources only reach the agent with the switch on ─────────
{
  const off = makeService({ agentAutoConnect: false, connections: [["c1", connection("c1", { profileId: "11111111-1111-1111-1111-111111111111" })]] });
  const offResult = await off.list();
  assert.equal(offResult.ok, true);
  assert.equal(offResult.value.resources, undefined, "with the switch off the agent sees no saved resources");

  const on = makeService({ agentAutoConnect: true, connections: [["c1", connection("c1", { profileId: "22222222-2222-2222-2222-222222222222" })]] });
  const onResult = await on.list();
  assert.equal(onResult.ok, true);
  assert.deepEqual(
    onResult.value.resources.map((resource) => `${resource.name}:${resource.connected}`),
    ["Data:true", "dev:false", "prod-1:false", "prod-2:false"],
    "resources carry the connected flag from live profile-bound connections"
  );
  // RPC transport drops nothing here, but the shape must survive a round trip.
  const wire = JSON.parse(JSON.stringify(onResult.value));
  assert.equal(listResultSchema.safeParse({ ok: true, value: wire }).success, true, "list() with resources satisfies the strict wire schema");

  // The surface handshake: a live agent-opened session flags the connection so
  // the browser can auto-reveal the SSH tab; human-opened sessions never do.
  const agentOpened = makeService({ agentAutoConnect: true, connections: [["ca", connection("ca")]] });
  agentOpened.sessions = new Map([["s1", { openedBy: "agent" }]]);
  assert.equal((await agentOpened.list()).value.connections[0].agentSession, true);
  const humanOpened = makeService({ agentAutoConnect: true, connections: [["ch", connection("ch")]] });
  humanOpened.sessions = new Map([["s1", { openedBy: "panel" }]]);
  assert.equal((await humanOpened.list()).value.connections[0].agentSession, undefined, "absent, not false — strict codec drops undefined");
}

// ── no-connection errors now carry the resource inventory ───────────────────
{
  const service = makeService({ agentAutoConnect: false });
  const failed = await service.selectConnection({ connectionId: "dev" });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "no-connection");
  assert.doesNotMatch(failed.error.message, /Saved SSH resources: Data, dev, prod-1, prod-2/);
  assert.match(failed.error.message, /Ask the operator/);
  assert.equal(service.activeConnectionId, null, "a failed switch still leaves no binding");

  const emptyService = makeService({ profiles: [] });
  const resolved = emptyService.resolveConnection(undefined);
  assert.equal(resolved.ok, false);
  assert.doesNotMatch(resolved.error.message, /saved SSH resources/i);
}

// ── the switch round-trips through the settings table ───────────────────────
{
  const service = makeService();
  assert.equal((await service.agentSettingsGet()).value.agentAutoConnect, false, "default off");
  const saved = await service.agentSettingsSave({ agentAutoConnect: true });
  assert.equal(saved.ok, true);
  assert.equal(saved.value.agentAutoConnect, true);
  assert.equal((await service.agentSettingsGet()).value.agentAutoConnect, true);
  assert.equal(service.settingsTable.stored.agentAutoConnect, true, "the switch survives a host restart via storage");

  service.settingsTable.put = async () => { throw new Error("disk full"); };
  const failed = await service.agentSettingsSave({ agentAutoConnect: false });
  assert.equal(failed.ok, false);
  assert.equal(service.agentAutoConnect, true, "a failed save must preserve the effective permission");

  const wire = JSON.parse(JSON.stringify(saved.value));
  assert.equal(agentSettingsResultSchema.safeParse({ ok: true, value: wire }).success, true);
  assert.equal(agentSettingsGetRequestSchema.safeParse({}).success, true);
  assert.equal(agentSettingsSaveRequestSchema.safeParse({ agentAutoConnect: true }).success, true);
}

// ── default username for new servers (issue #36) ────────────────────────────
{
  // Hardening: trim, blank/absent/non-string → null, capped at 128 chars.
  assert.equal(normalizeDefaultUsername("  deploy "), "deploy");
  assert.equal(normalizeDefaultUsername(""), null);
  assert.equal(normalizeDefaultUsername("   "), null);
  assert.equal(normalizeDefaultUsername(undefined), null);
  assert.equal(normalizeDefaultUsername(42), null);
  assert.equal(normalizeDefaultUsername("x".repeat(200)).length, 128);
  assert.equal(loadSettingsRecord({ defaultUsername: " ubuntu " }).defaultUsername, "ubuntu");
  assert.equal(loadSettingsRecord({}).defaultUsername, null, "records from older builds load as 'no preference'");

  const service = makeService();
  assert.equal((await service.agentSettingsGet()).value.defaultUsername, null, "unset reads as null, never as an empty string");

  const set = await service.agentSettingsSave({ agentAutoConnect: false, defaultUsername: " ubuntu " });
  assert.equal(set.ok, true);
  assert.equal(set.value.defaultUsername, "ubuntu");
  assert.equal(service.settingsTable.stored.defaultUsername, "ubuntu", "the preference survives a host restart via storage");
  assert.equal((await service.agentSettingsGet()).value.defaultUsername, "ubuntu");

  // A save that omits the field (older panes, the policy pill) keeps it.
  const kept = await service.agentSettingsSave({ agentAutoConnect: true });
  assert.equal(kept.value.defaultUsername, "ubuntu");
  assert.equal(service.settingsTable.stored.defaultUsername, "ubuntu");
  assert.equal(kept.value.agentAutoConnect, true);

  // Explicit null (or blank) clears it back to the root fallback.
  const cleared = await service.agentSettingsSave({ agentAutoConnect: true, defaultUsername: "   " });
  assert.equal(cleared.value.defaultUsername, null);
  assert.equal(service.settingsTable.stored.defaultUsername, undefined);
  assert.equal(service.defaultUsername, null);

  assert.equal(agentSettingsSaveRequestSchema.safeParse({ agentAutoConnect: true, defaultUsername: "deploy" }).success, true);
  assert.equal(agentSettingsSaveRequestSchema.safeParse({ agentAutoConnect: true, defaultUsername: null }).success, true, "null is the wire form of 'clear'");
  assert.equal(agentSettingsSaveRequestSchema.safeParse({ agentAutoConnect: true, defaultUsername: "x".repeat(129) }).success, false);
  const wire = JSON.parse(JSON.stringify(set.value));
  assert.equal(agentSettingsResultSchema.safeParse({ ok: true, value: wire }).success, true);
}

// ── allow-borrow settings survive the WIRE boundary (0.6.0 regression) ──────
{
  // Regression: agentSettingsSaveRequestSchema lacked the four borrow fields,
  // so the host's strict codec zod-parsed the request and SILENTLY STRIPPED
  // them — the panel saved old values forever with no error. These cases call
  // the service through a simulated wire boundary (safeParse first, then only
  // the parsed data), the same path the real gateway takes.
  const borrowRequest = {
    allowBorrow: true,
    borrowRequestTimeoutMs: 300_000,
    queueTimeoutMs: 600_000,
    leaseTimeoutMs: 600_000
  };
  const parsed = agentSettingsSaveRequestSchema.safeParse(borrowRequest);
  assert.equal(parsed.success, true);
  for (const key of Object.keys(borrowRequest)) {
    assert.equal(key in parsed.data, true, `wire schema must keep "${key}" — a stripped key is a silent no-op`);
  }

  const service = makeService();
  assert.equal((await service.agentSettingsGet()).value.allowBorrow, false, "default off");

  // Through the wire boundary: flip on, verify the effective value and storage.
  const on = await service.agentSettingsSave(parsed.data);
  assert.equal(on.ok, true);
  assert.equal(on.value.allowBorrow, true);
  assert.equal((await service.agentSettingsGet()).value.allowBorrow, true);
  assert.equal(service.settingsTable.stored.allowBorrow, true, "the switch survives a host restart via storage");

  // Flip back off through the same boundary.
  const off = await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ allowBorrow: false }));
  assert.equal(off.value.allowBorrow, false);
  assert.equal(service.settingsTable.stored.allowBorrow, false);

  // An absent field keeps the stored value (documented semantics).
  const kept = await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ agentAutoConnect: true }));
  assert.equal(kept.value.allowBorrow, false);
}

// ── saving an unrelated setting never revokes live borrows (E2E 3d defect) ───
{
  // Regression (E2E 3d): agentSettingsSave ended with
  // `if (!loaded.allowBorrow) revokeAllBorrowPermissions("switch-off")` — a
  // final-STATE check with no transition guard. An instance whose allowBorrow
  // was never on (the default) revoked every live borrow permission —
  // operator-approved included — on every settings save: flipping queueMode to
  // "async" alone fired a switch-off revocation of both live connections.
  // Only a genuine on→off flip may revoke (decision 55: "flipping the switch
  // off is revoking every live permission"); saving any other setting while
  // the switch stays off must not.
  const service = makeService();
  service.allowBorrow = false; // the default posture — never enabled here
  let revokeCalls = 0;
  service.revokeAllBorrowPermissions = () => { revokeCalls += 1; };

  // Saving unrelated settings (3d queueMode, 3a reclaim, 3b retention) while
  // allowBorrow stays off: no revocation.
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ queueMode: "async" }));
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ reclaimEndDisconnect: true }));
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ usageRetentionDays: 14 }));
  assert.equal(revokeCalls, 0, "saving unrelated settings never revokes borrows while allowBorrow stays off");

  // A genuine on→off flip DOES revoke (decision 55).
  service.allowBorrow = true;
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ allowBorrow: false }));
  assert.equal(revokeCalls, 1, "flipping allowBorrow on→off revokes live borrows");

  // Saving allowBorrow:false again while already off is not a transition.
  await service.agentSettingsSave(agentSettingsSaveRequestSchema.parse({ allowBorrow: false }));
  assert.equal(revokeCalls, 1, "saving allowBorrow:false while already off is not a transition");
}

// ── profileSave auto-remembers the last-used username (issue #36 feedback) ──
{
  const profiles = [];
  const service = makeService();
  service.profileTable = {
    get: (id) => profiles.find((profile) => profile.profileId === id),
    entries: () => profiles.map((profile) => [profile.profileId, profile])[Symbol.iterator](),
    values: () => profiles[Symbol.iterator](),
    put: async (id, record) => { profiles.push({ profileId: id, ...record }); }
  };
  service.requireCredentialTable = () => ({ get: () => undefined });
  service.requireGroupTable = () => ({ get: () => undefined });
  service.profilePublic = async (id, record) => ({ ...record, profileId: id });

  const saved = await service.profileSave({ name: "web", host: "10.0.0.9", port: 22, username: "  deploy  ", authKind: "password" });
  assert.equal(saved.ok, true);
  assert.equal(service.settingsTable.stored.defaultUsername, "deploy", "the last saved username becomes the next new-server default");
  assert.equal(service.defaultUsername, "deploy");
  assert.equal((await service.agentSettingsGet()).value.defaultUsername, "deploy");

  // 编辑另一台换成别的用户名 → 默认跟随最近一次保存。
  await service.profileSave({ name: "db", host: "10.0.0.8", port: 22, username: "postgres", authKind: "password" });
  assert.equal(service.settingsTable.stored.defaultUsername, "postgres");

  // settingsTable 缺失（桩场景/存储异常）：保存本身不受影响。
  const bare = makeService();
  bare.profileTable = {
    get: () => undefined,
    entries: () => [][Symbol.iterator](),
    values: () => [][Symbol.iterator](),
    put: async () => {}
  };
  bare.requireCredentialTable = () => ({ get: () => undefined });
  bare.requireGroupTable = () => ({ get: () => undefined });
  bare.profilePublic = async (id, record) => ({ ...record, profileId: id });
  bare.settingsTable = undefined;
  const ok = await bare.profileSave({ name: "x", host: "10.0.0.1", port: 22, username: "root", authKind: "password" });
  assert.equal(ok.ok, true, "a missing settings table must not fail the profile save");
}

// ── agentConnectProfile: gated, resolving, and visible ──────────────────────
{
  const gated = makeService({ agentAutoConnect: false });
  const refused = await gated.agentConnectProfile({ resource: "dev" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "auto-connect-disabled");
  assert.equal(refused.error.message, AUTO_CONNECT_DISABLED_MESSAGE);

  const service = makeService({ agentAutoConnect: true });
  service.profileConnect = async (request) => {
    service.profileConnectCalls = (service.profileConnectCalls ?? 0) + 1;
    assert.equal(request.profileId, "11111111-1111-1111-1111-111111111111");
    assert.equal(request.reuseExisting, false, "multi-agent scoping: an agent never reuses a live connection for the same resource");
    // connectInternal always registers the live record before returning.
    service.connections.set("new-1", connection("new-1", { profileId: "11111111-1111-1111-1111-111111111111", sessions: new Set() }));
    return { ok: true, value: { connectionId: "new-1", host: "dev.example.test", port: 22, username: "deploy" } };
  };
  service.openSession = async (request) => {
    assert.equal(request.openedBy, "agent");
    assert.equal(request.agentKey, "agent-main", "the terminal session records who opened it");
    return { ok: true, value: { sessionId: "s-new" } };
  };
  const connected = await service.agentConnectProfile({ resource: "DEV", agentKey: "agent-main" });
  assert.equal(connected.ok, true);
  assert.equal(connected.value.connectionId, "new-1");
  assert.equal(connected.value.name, "dev");
  assert.equal(connected.value.reused, false);
  assert.equal(connected.value.terminalOpened, true, "the agent's own new connection gets its own terminal");
  assert.equal(typeof service.connections.get("new-1").agentRevealId, "string", "visibility: the panel can show the machine the agent connected to");
  assert.equal(service.activeConnectionId, null, "decision 8: an agent's connect must not switch the terminal the panel is watching");
  assert.equal(service.agentScope().ownerOf("new-1"), "agent-main", "the calling agent owns the new connection");
  assert.equal(service.agentScope().defaultConnectionOf("agent-main"), "new-1", "and it is that agent's default, nobody else's");
  assert.equal(service.agentScope().defaultConnectionOf("agent-other"), undefined);

  const unknown = await service.agentConnectProfile({ resource: "staging" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "no-profile");
  assert.match(unknown.error.message, /Available resources: Data, dev, prod-1, prod-2/);

  const ambiguous = await service.agentConnectProfile({ resource: "prod" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, "profile-ambiguous");

  // Already-connected resource (someone else's live connection): W4 revised
  // decision 41 — the agent is ASKED first; nothing is opened, borrowed or
  // adopted until it chooses.
  const reuseService = makeService({
    agentAutoConnect: true,
    connections: [["live-1", connection("live-1", { profileId: "33333333-3333-3333-3333-333333333333" })]]
  });
  reuseService.activeConnectionId = null;
  reuseService.agentScope().setOwner("live-1", "agent-other");
  const connectRequests = [];
  reuseService.profileConnect = async (request) => {
    connectRequests.push(request);
    const id = `own-${connectRequests.length}`;
    reuseService.connections.set(id, connection(id, { profileId: request.profileId, sessions: new Set() }));
    return { ok: true, value: { connectionId: id, host: "10.1.0.1", port: 22, username: "root" } };
  };
  reuseService.openSession = async () => ({ ok: true, value: { sessionId: "s-own" } });
  const asked = await reuseService.agentConnectProfile({ resource: "prod-1", agentKey: "agent-me" });
  assert.equal(asked.ok, true);
  assert.equal(asked.value.status, "choice_required", "the agent is asked before anything is opened");
  assert.equal(asked.value.candidates[0].connectionId, "live-1");
  assert.equal(asked.value.candidates[0].ownership, "other");
  assert.equal(connectRequests.length, 0, "nothing was opened while the agent was being asked");
  assert.equal(reuseService.agentScope().ownerOf("live-1"), "agent-other", "the other agent's connection is left alone");
  assert.equal(reuseService.agentScope().defaultConnectionOf("agent-me"), undefined, "no default pointer while the agent is being asked");

  // An explicit "new" opens the agent's own connection — the historical path.
  const reused = await reuseService.agentConnectProfile({ resource: "prod-1", agentKey: "agent-me", choice: "new" });
  assert.equal(reused.ok, true);
  assert.equal(reused.value.connectionId, "own-1", "a brand-new connection, not the other agent's live one");
  assert.equal(reused.value.reused, false);
  assert.equal(reused.value.terminalOpened, true, "the agent's own new connection gets its own terminal");
  assert.equal(connectRequests.every((request) => request.reuseExisting === false), true);
  assert.equal(reuseService.agentScope().ownerOf("live-1"), "agent-other", "the other agent's connection is left alone");
  assert.equal(reuseService.agentScope().defaultConnectionOf("agent-me"), "own-1");
  const firstReveal = reuseService.connections.get("own-1").agentRevealId;
  assert.equal(typeof firstReveal, "string", "the new connection becomes visible to the browser");
  await reuseService.agentConnectProfile({ resource: "prod-1", agentKey: "agent-me", choice: "new" });
  assert.notEqual(reuseService.connections.get("own-2")?.agentRevealId, firstReveal, "a later agent request opens yet another connection with a fresh reveal token");
  assert.equal(reuseService.agentScope().defaultConnectionOf("agent-me"), "own-2", "the latest connection becomes the default");

  const failedPty = makeService({ agentAutoConnect: true });
  failedPty.connections.set("previous", connection("previous"));
  failedPty.activeConnectionId = "previous";
  failedPty.profileConnect = async () => {
    failedPty.connections.set("new-pty", connection("new-pty", { sessions: new Set() }));
    failedPty.activeConnectionId = "new-pty";
    return { ok: true, value: { connectionId: "new-pty", host: "h", port: 22, username: "u" } };
  };
  failedPty.openSession = async () => ({ ok: false, error: { code: "shell-failed", message: "PTY refused" } });
  failedPty.disconnect = async ({ connectionId }) => { failedPty.connections.delete(connectionId); return { ok: true }; };
  const invisible = await failedPty.agentConnectProfile({ resource: "dev", agentKey: "agent-x" });
  assert.equal(invisible.ok, false, "a connection without the promised terminal must fail");
  assert.equal(failedPty.connections.has("new-pty"), false, "a newly opened invisible transport is cleaned up");
  assert.equal(failedPty.agentScope().defaultConnectionOf("agent-x"), undefined, "a failed connect leaves no default behind");
}

// ── restart auto-clear (0.7.5): after boot's clear any agent re-binds ────────
{
  // Decision 5 as revised on 2026-12-17: boot clears the persisted ownership
  // table and `staleOwnership` stays empty, so after a restart no agent is
  // ever refused with ownership-unconfirmed — same owner key or a stranger's.
  // (The gate branch itself is inert lazy code; the init-clear case in
  // test/reminders-health.mjs pins that boot never repopulates the map.)
  const profileId = "11111111-1111-1111-1111-111111111111";

  // Same-key re-bind: the pre-restart owner may reconnect right away.
  const withLive = makeService({
    agentAutoConnect: true,
    connections: [["conn-live1", connection("conn-live1", { profileId })]]
  });
  withLive.profileConnect = async () => {
    withLive.connections.set("new-same", connection("new-same", { profileId, sessions: new Set() }));
    return { ok: true, value: { connectionId: "new-same", host: "dev.example.test", port: 22, username: "deploy" } };
  };
  withLive.openSession = async () => ({ ok: true, value: { sessionId: "s-same" } });
  const sameKey = await withLive.agentConnectProfile({ resource: "dev", agentKey: "agent-new" });
  assert.equal(sameKey.ok, true, "after the boot clear the pre-restart owner re-binds without a gate");
  assert.notEqual(sameKey.error?.code, "ownership-unconfirmed");

  // Stranger-key re-bind: a different agent may bind the profile too — the
  // old wall (归属待确认) is gone by design since v0.7.5.
  const withoutLive = makeService({ agentAutoConnect: true });
  withoutLive.profileConnect = async () => {
    withoutLive.connections.set("new-stranger", connection("new-stranger", { profileId, sessions: new Set() }));
    return { ok: true, value: { connectionId: "new-stranger", host: "dev.example.test", port: 22, username: "deploy" } };
  };
  withoutLive.openSession = async () => ({ ok: true, value: { sessionId: "s-stranger" } });
  const stranger = await withoutLive.agentConnectProfile({ resource: "dev", agentKey: "agent-new" });
  assert.equal(stranger.ok, true, "a stranger agent binds the profile right after a restart");
  assert.notEqual(stranger.error?.code, "ownership-unconfirmed");
}

// ── agent tool contract: output schemas accept the real service literals ────
// Same guard as #23: one undeclared field and DSH rejects the whole result.
{
  const tools = [];
  registerSshSessionTools({ tools: { register: (tool) => tools.push(tool) } }, {});
  const listTool = tools.find((tool) => tool.name === "ssh_list");
  const connectTool = tools.find((tool) => tool.name === "ssh_connect_profile");
  assert.ok(listTool && connectTool, "both tools are registered");

  // ssh_list now has two shapes (multi-agent scoping): the default per-agent
  // rows, and detail:"full" carrying the complete list(). Both must satisfy
  // the strict schema with every optional field both present and absent.
  assert.ok(listTool && connectTool, "both tools are registered");

  const fullValue = JSON.parse(JSON.stringify({
    mode: "full",
    agentKey: "agent-main",
    defaultConnections: [],
    activeConnectionId: null,
    connections: [],
    resources: [{ profileId: "11111111-1111-1111-1111-111111111111", name: "dev", host: "dev.example.test", port: 2222, username: "deploy", connected: false }]
  }));
  assert.deepEqual(
    validateJsonSchemaValue(
      { type: "object", additionalProperties: false, properties: { resources: listTool.output.schema.properties.resources } },
      { resources: fullValue.resources },
      "value"
    ),
    [],
    "ssh_list.resources satisfies its declared tool-output schema"
  );
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, { mode: "full", agentKey: null, defaultConnections: [], activeConnectionId: null, connections: [] }, "value"), [], "the switch-off full shape (no resources key) stays valid");
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, { mode: "default", agentKey: null, defaultConnections: [], activeConnectionId: null }, "value"), [], "the default shape without any agent default stays valid");
  const defaultValue = JSON.parse(JSON.stringify({
    mode: "default",
    agentKey: "agent-main",
    defaultConnections: [{
      connectionId: "c1", name: "dev", host: "dev.example.test", port: 22, username: "deploy",
      owner: "you", mine: true, restrictedHost: false, connected: true, ownerWorking: null, lastUsedAt: "2026-11-26T00:00:00.000Z", lastUsedAgoMs: 5
    }],
    activeConnectionId: "c1"
  }));
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, defaultValue, "value"), [], "a default-mode row with every optional field satisfies the strict tool schema");
  const realAgentList = makeService({ agentAutoConnect: true, connections: [["agent-c", connection("agent-c", { sessions: new Set(["s1"]) })]] });
  realAgentList.sessions = new Map([["s1", { openedBy: "agent" }]]);
  realAgentList.agentScope().setDefaultConnection("agent-main", "agent-c");
  const fullService = await realAgentList.listAgentView("agent-main", { detail: "full" });
  // Register the same tools against a REAL service so execute() runs end to end.
  const liveTools = [];
  registerSshSessionTools({ tools: { register: (tool) => liveTools.push(tool) } }, realAgentList);
  const liveListTool = liveTools.find((tool) => tool.name === "ssh_list");
  const actualListValue = JSON.parse(JSON.stringify(await liveListTool.execute({ detail: "full" }, { agent: { id: "agent-main" } })));
  assert.equal(actualListValue.mode, "full");
  assert.equal(actualListValue.connections[0].owner, "agent-ent-main", "the full list carries the owner as a short agent label");
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, actualListValue, "value"), [], "the actual full list satisfies the strict tool schema");
  realAgentList.connections.get("agent-c").agentRevealId = "request-1";
  const revealedListValue = JSON.parse(JSON.stringify(await liveListTool.execute({ detail: "full" }, { agent: { id: "agent-main" } })));
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, revealedListValue, "value"), [], "a saved-resource reveal token also satisfies the strict tool schema");
  const defaultActual = JSON.parse(JSON.stringify(await liveListTool.execute({}, { agent: { id: "agent-main" } })));
  assert.equal(defaultActual.mode, "default");
  assert.equal(defaultActual.defaultConnections.length, 1, "one row per agent default");
  assert.equal(defaultActual.defaultConnections[0].mine, true);
  assert.equal(defaultActual.defaultConnections[0].owner, "you");
  assert.deepEqual(validateJsonSchemaValue(listTool.output.schema, defaultActual, "value"), [], "the actual default view satisfies the strict tool schema");
  assert.equal(fullService.value.connections.length, 1);
  const listRendered = listTool.output.render({}, fullValue)[0].text;
  assert.match(listRendered, /dev → deploy@dev\.example\.test:2222/);
  assert.match(listRendered, /ssh_connect_profile/);
  const defaultRendered = listTool.output.render({}, defaultValue)[0].text;
  assert.match(defaultRendered, /^\* dev: deploy@dev\.example\.test:22 — 归属 你 \(id: c1\)$/);
  // W2: a row whose transport is confirmed dead says so in the render too.
  const deadRendered = listTool.output.render({}, {
    ...defaultValue,
    defaultConnections: defaultValue.defaultConnections.map((row) => ({ ...row, connected: false }))
  })[0].text;
  assert.match(deadRendered, /已断开/);
  const emptyRendered = listTool.output.render({}, { mode: "default", agentKey: null, defaultConnections: [], activeConnectionId: null })[0].text;
  assert.match(emptyRendered, /还没有任何 Agent 建立默认连接/);

  const connectValue = JSON.parse(JSON.stringify({
    status: "connected", connectionId: "c1", profileId: "11111111-1111-1111-1111-111111111111", name: "dev",
    host: "dev.example.test", port: 22, username: "deploy", reused: false, terminalOpened: true,
    outcome: "new", ownership: "self", owner: "you"
  }));
  assert.deepEqual(validateJsonSchemaValue(connectTool.output.schema, connectValue, "value"), []);
  assert.deepEqual(validateJsonSchemaValue(connectTool.output.schema, { ...connectValue, warning: "legacy fallback used" }, "value"), [], "the optional warning shape stays valid");
  const connectRendered = connectTool.output.render({}, connectValue)[0].text;
  assert.match(connectRendered, /已连接保存的服务器「dev」/);
  assert.match(connectRendered, /可在右侧 SSH 面板查看/);
  assert.match(connectRendered, /你的默认 SSH 连接/, "the result says the connection is the agent's own default");
  assert.match(listTool.description, /OWN default connection|own default/i, "ssh_list describes per-agent defaults");
  assert.match(connectTool.description, /single-session host|one login session/i, "ssh_connect_profile says a single-session host is shared instead of opened twice");
  assert.match(connectTool.description, /choice_required/, "ssh_connect_profile says it asks when the server already has a connection");
  assert.match(connectTool.description, /choice: "new"|choice: \\"new\\"/, "ssh_connect_profile says how to ask for a new connection");
  assert.doesNotMatch(connectTool.description, /each agent opens its own connection/i, "the old 'always opens its own' wording is gone (decision 41 revised)");
  assert.match(tools.find((tool) => tool.name === "ssh_connect").description, /YOUR default connection/i);
}

console.log("agent auto-connect: resolution, guidance, gating and tool contracts passed");
