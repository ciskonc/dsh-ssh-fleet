// v0.8.0 step 3b: usage-log day shards, retention pruning and filtered
// queries (design §3 / acceptance S16). Everything is judged by record.at —
// legacy ms keys and new YYYYMMDD keys alike — and no test waits for real
// time (cutoffs are injected via `now`).
import test from "node:test";
import assert from "node:assert/strict";

import {
  createUsageLog,
  isExpiredUsageRecord,
  usageEventRowId,
  usageShardDayKey
} from "../src/usage-log.js";
import { default as SshOpsService, loadSettingsRecord, normalizeRetentionDays } from "../src/index.js";
import { usageLogListRequestSchema, agentSettingsSaveRequestSchema } from "../src/schemas.js";

const CONN = "conn-cccccccc";
const CONN2 = "conn-dddddddd";
const AGENT_A = "agent-aaaaaaaa";
const AGENT_B = "agent-bbbbbbbb";
const DAY_MS = 24 * 60 * 60 * 1000;

/** In-memory stand-in for the ssh_fleet_usage events table. */
function makeUsageTable(initial = []) {
  const rows = new Map(initial);
  return {
    rows,
    put: async (rowId, record) => { rows.set(rowId, record); },
    delete: async (rowId) => { rows.delete(rowId); },
    entries: async () => [...rows.entries()]
  };
}

/** Bare-prototype service world with storage wired to a fake table. */
function makeService({ table = null, index = null, retentionDays = 7 } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map();
  service.usageLog = createUsageLog({ limit: 500 });
  service.usageTable = table;
  service.usageIndex = index;
  service.usageRetentionDays = retentionDays;
  service.lastUsagePruneAt = 0;
  service.usageRetentionTimer = null;
  service.ctx = {
    agents: new Map(),
    credentials: { describe: async () => ({ configured: false }) }
  };
  return service;
}

function record(overrides = {}) {
  return {
    kind: "borrow-granted",
    agentKey: AGENT_A,
    connectionId: CONN,
    digest: "echo hi",
    source: "auto",
    at: new Date().toISOString(),
    ...overrides
  };
}

// ── shard-key convention (design §3 / D12) ───────────────────────────────────

test("shard keys: new events use YYYYMMDD-<ms>-<uuid8>, day prefix is local", () => {
  const at = new Date(2026, 11, 21, 13, 45, 30); // local calendar day 2026-12-21
  assert.equal(usageShardDayKey(at), "20261221", "the prefix is the local calendar day");
  const rowId = usageEventRowId(at);
  assert.match(rowId, /^\d{8}-\d{13}-[0-9a-f]{8}$/, "the key shape is day-ms-uuid8");
  assert.ok(rowId.startsWith(`20261221-${at.getTime()}-`), "prefix + ms stamp lead the key");
  assert.notEqual(rowId, usageEventRowId(at), "the random tail keeps same-ms keys unique");
  // A single-digit month/day zero-pads: 2026-01-05 → 20260105.
  assert.equal(usageShardDayKey(new Date(2026, 0, 5)), "20260105", "month and day zero-pad");
});

test("isExpiredUsageRecord: judges by record.at only, keeps unparseable stamps", () => {
  const now = Date.now();
  const cutoff = now - 7 * DAY_MS;
  assert.equal(isExpiredUsageRecord({ at: new Date(now - 8 * DAY_MS).toISOString() }, cutoff), true, "older than the window");
  assert.equal(isExpiredUsageRecord({ at: new Date(now - 6 * DAY_MS).toISOString() }, cutoff), false, "newer than the window");
  assert.equal(isExpiredUsageRecord({ at: "not-a-date" }, cutoff), false, "an unparseable stamp is kept, never deleted on doubt");
  assert.equal(isExpiredUsageRecord({}, cutoff), false, "a missing stamp is kept");
});

// ── retention pruning ────────────────────────────────────────────────────────

test("prune: drops expired events under BOTH key shapes, keeps the rest", async () => {
  const now = Date.now();
  const legacyKey = `${now - 10 * DAY_MS}-deadbeef`; // legacy ms key, untouched shape
  const freshKey = usageEventRowId(new Date(now - DAY_MS)); // new day-shard key
  const table = makeUsageTable([
    [legacyKey, record({ at: new Date(now - 10 * DAY_MS).toISOString(), kind: "lease-acquired" })],
    [freshKey, record({ at: new Date(now - DAY_MS).toISOString() })]
  ]);
  const index = new Map(table.rows);
  const service = makeService({ table, index });
  const removed = await service.pruneUsageLog({ now });
  assert.equal(removed, 1, "only the expired event goes");
  assert.equal(table.rows.has(legacyKey), false, "the legacy ms key is pruned too (record.at judgment)");
  assert.equal(table.rows.has(freshKey), true, "the fresh event stays");
  assert.equal(index.has(legacyKey), false, "the index drops with the table");
  assert.equal(index.has(freshKey), true);
});

test("retention: a changed usageRetentionDays takes effect at once", async () => {
  const now = Date.now();
  const table = makeUsageTable([
    ["k-old", record({ at: new Date(now - 3 * DAY_MS).toISOString() })],
    ["k-new", record({ at: new Date(now - DAY_MS).toISOString() })]
  ]);
  const index = new Map(table.rows);
  const service = makeService({ table, index, retentionDays: 7 });
  assert.equal(await service.pruneUsageLog({ now }), 0, "a 7-day window keeps a 3-day-old event");
  service.usageRetentionDays = 2; // the operator tightens the window
  assert.equal(await service.pruneUsageLog({ now }), 1, "a 2-day window drops it");
  assert.equal(table.rows.has("k-old"), false);
  assert.equal(table.rows.has("k-new"), true);
});

test("prune: no storage means no-op, not a crash", async () => {
  const service = makeService({ table: null, index: null });
  assert.equal(await service.pruneUsageLog(), 0, "the bare-prototype world prunes nothing");
});

test("normalizeRetentionDays: clamps to 1–90, default 7 (outline ruling 4)", () => {
  assert.equal(normalizeRetentionDays(undefined), 7, "absent lands on the default");
  assert.equal(normalizeRetentionDays(0), 7, "zero lands on the default");
  assert.equal(normalizeRetentionDays(-3), 7, "negatives land on the default");
  assert.equal(normalizeRetentionDays("9"), 7, "non-numbers land on the default");
  assert.equal(normalizeRetentionDays(0.4), 1, "fractional days round up to the floor of 1");
  assert.equal(normalizeRetentionDays(95), 90, "the ceiling holds");
  assert.equal(normalizeRetentionDays(30.6), 31, "rounds to the nearest whole day");
});

test("settings: usageRetentionDays round-trips through loadSettingsRecord", () => {
  assert.equal(loadSettingsRecord({ usageRetentionDays: 30 }).usageRetentionDays, 30);
  assert.equal(loadSettingsRecord({}).usageRetentionDays, 7, "a pre-3b record lands on the default");
  assert.equal(loadSettingsRecord({ usageRetentionDays: 999 }).usageRetentionDays, 90, "the read clamps too");
});

// ── filtered queries (design §3: after / before / agentKey / connectionId) ──

test("usageLogList: reads the storage domain, newest first, filters and limit", async () => {
  const now = Date.now();
  const rows = [
    ["a", record({ at: new Date(now - 5 * DAY_MS).toISOString(), agentKey: AGENT_A, connectionId: CONN, kind: "borrow-granted" })],
    ["b", record({ at: new Date(now - 4 * DAY_MS).toISOString(), agentKey: AGENT_B, connectionId: CONN, kind: "lease-acquired" })],
    ["c", record({ at: new Date(now - 3 * DAY_MS).toISOString(), agentKey: AGENT_A, connectionId: CONN2, kind: "ownership-transfer" })],
    ["d", record({ at: new Date(now - 2 * DAY_MS).toISOString(), agentKey: AGENT_B, connectionId: CONN2, kind: "reclaim" })]
  ];
  const table = makeUsageTable(rows);
  const index = new Map(table.rows);
  const service = makeService({ table, index });
  // The ring is deliberately EMPTY: everything must come from storage.
  const listed = await service.usageLogList({});
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.value.events.map((entry) => entry.at),
    rows.map(([, r]) => r.at).sort().reverse(),
    "newest first, all four storage events show, ring or no ring"
  );

  const byAgent = await service.usageLogList({ agentKey: AGENT_A });
  assert.deepEqual(
    byAgent.value.events.map((entry) => entry.kind).sort(),
    ["borrow-granted", "ownership-transfer"],
    "agentKey filter (ended conversations keep their events)"
  );

  const byConn = await service.usageLogList({ connectionId: CONN2 });
  assert.deepEqual(
    byConn.value.events.map((entry) => entry.kind).sort(),
    ["ownership-transfer", "reclaim"],
    "connectionId filter"
  );

  const window = await service.usageLogList({ after: now - 4 * DAY_MS, before: now - 1 * DAY_MS });
  assert.deepEqual(
    window.value.events.map((entry) => entry.at).sort(),
    [new Date(now - 3 * DAY_MS).toISOString(), new Date(now - 2 * DAY_MS).toISOString()].sort(),
    "after/before are exclusive bounds on record.at (the exact-after event is out)"
  );

  const limited = await service.usageLogList({ limit: 2 });
  assert.equal(limited.value.events.length, 2, "limit truncates");
  assert.equal(limited.value.events[0].at, rows[3][1].at, "the newest event leads");
});

test("usageLogList: legacy ms-keyed events are visible without migration", async () => {
  const now = Date.now();
  const legacyKey = `${now - 2 * DAY_MS}-cafe1234`;
  const table = makeUsageTable([[legacyKey, record({ at: new Date(now - 2 * DAY_MS).toISOString(), kind: "connection-lost" })]]);
  const service = makeService({ table, index: new Map(table.rows) });
  const listed = await service.usageLogList({});
  assert.equal(listed.value.events.length, 1, "the legacy event is queryable as-is");
  assert.equal(listed.value.events[0].kind, "connection-lost");
});

test("usageLogList: with no index but a live table, scans storage (boot-failure path)", async () => {
  const now = Date.now();
  const table = makeUsageTable([["k1", record({ at: new Date(now - DAY_MS).toISOString(), kind: "default-set" })]]);
  const service = makeService({ table, index: null });
  const listed = await service.usageLogList({});
  assert.equal(listed.value.events.length, 1, "the storage scan answers without the index");
});

test("usageLogList: falls back to the in-memory ring when storage is unavailable", async () => {
  const service = makeService({ table: null, index: null });
  service.usageLog.record({ kind: "guard-install-failed", source: "guard" });
  const listed = await service.usageLogList({});
  assert.equal(listed.value.events.length, 1, "the ring is the last resort");
  assert.equal(listed.value.events[0].kind, "guard-install-failed");
});

// ── write path: dual-write, shard key, index sync ────────────────────────────

test("logUsage: writes the day-shard key to storage AND keeps the index in sync", async () => {
  const table = makeUsageTable();
  const index = new Map();
  const service = makeService({ table, index });
  await service.logUsage("borrow-granted", { agentKey: AGENT_A, connectionId: CONN, command: "echo hi", source: "auto" });
  assert.equal(table.rows.size, 1, "the event landed in storage");
  const [rowId, stored] = [...table.rows.entries()][0];
  assert.match(rowId, /^\d{8}-\d{13}-[0-9a-f]{8}$/, "new events carry the day-shard key");
  assert.equal(index.get(rowId), stored, "the index mirrors the row");
  assert.equal(index.size, 1);
  // The ring still has it (the decoration path is unchanged).
  assert.equal(service.usageLog.list().some((entry) => entry.kind === "borrow-granted"), true);
});

// ── wire contracts carry the 3b fields ───────────────────────────────────────

test("contracts: the wire schemas keep every 3b field", () => {
  const parsed = usageLogListRequestSchema.parse({ limit: 10, after: 1, before: 2, agentKey: "a", connectionId: "c" });
  assert.deepEqual(parsed, { limit: 10, after: 1, before: 2, agentKey: "a", connectionId: "c" }, "the request schema keeps every filter");
  const save = agentSettingsSaveRequestSchema.parse({ usageRetentionDays: 14 });
  assert.equal(save.usageRetentionDays, 14, "the save request keeps the retention key (wire would strip it otherwise)");
});