/**
 * Panel-facing conversation titles (v0.7.2).
 *
 * Why: since 0.6.3 the operator's panel words an agent-owned connection as
 * "由对话「<title>」建立…" — but on DSH 0.3.0-rc.1 the only source it had (the
 * live `ctx.sessionTitle` projection) answered nothing for sessions that were
 * not the active one, so every owner silently fell back to "agent-xxxx" (the
 * screenshot the operator sent). The same host generation also dropped
 * `AgentRegistry.entries()`, which left the target picker's `agentsList` empty.
 *
 * What must hold:
 * - source order: live projection → log-backed `sessionQuery.readTitle` →
 *   nothing (null). The panel turns null into the short label, so the wording
 *   degrades in one step and never shows a stale or invented name;
 * - a missing session is a normal outcome: `readTitle` throwing is swallowed,
 *   the agent is remembered as untitled for a short while, and the host is not
 *   asked again on every panel poll;
 * - titles are cut to PANEL_TITLE_MAX_CHARS with an ellipsis, by code points;
 * - agent-facing views never carry a title (decision 51 stays in force);
 * - `agentsList` works on both host shapes (`list()` on 0.3.0, `entries()`
 *   before) and carries the title; the borrow ledger rows carry it too.
 * - the stub host reproduces Cordis' inject guard: a service that is not
 *   injected throws on PROPERTY access and is reachable only via
 *   `ctx.get(name)`. The first v0.7.2 build read both title services as
 *   properties, every read threw, every catch returned null, and the panel
 *   showed "agent-xxxx" for everyone while this file stayed green.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import SshOpsService, { PANEL_TITLE_MAX_CHARS, truncatePanelTitle } from "../src/index.js";

const OWNER = "session-aaaa0001-0000-4000-8000-000000000001";
const BORROWER = "session-bbbb0002-0000-4000-8000-000000000002";
const CONN = "conn-aaaaaaaa";

function connection(id) {
  return { id, profileId: null, host: "10.0.0.5", port: 22, username: "root", dead: false, closing: false, sessions: new Set(), tunnels: new Map() };
}

/**
 * A service with one owner-owned connection and a pluggable host title surface:
 * `live` is what `ctx.sessionTitle.get(session)` knows, `log` is what the
 * log-backed `readTitle(id)` folds, `throwFor` makes readTitle throw.
 */
function makeService({ live = {}, log = {}, throwFor = new Set(), registry = "list", parents = {}, withAgents = true } = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.connections = new Map([[CONN, connection(CONN)]]);
  service.agentScope().setOwner(CONN, OWNER);
  const known = [...new Set([...Object.keys(live), ...Object.keys(log), ...Object.keys(parents)])].map((id) => ({
    id,
    session: { id, header: typeof parents[id] === "string" ? { parentSession: parents[id] } : {} },
    status: "idle"
  }));
  const find = (id) => known.find((agent) => agent.id === id);
  // `registry` picks the host shape: "list" = DSH 0.3.0 (`list()` + `get`),
  // "entries" = older (`entries()` + `get`), "list-only" = `list()` without
  // `get` (the root walk must index it itself), "none" = no registry at all.
  const agents = registry === "list"
    ? { list: () => known, get: find }
    : registry === "entries" ? { entries: () => known.map((agent) => [agent.id, agent]), get: find }
      : { list: () => known };
  const services = withAgents ? { agents } : {};
  service.readTitleCalls = [];
  Object.assign(services, {
    sessionTitle: { get: (session) => (session && Object.hasOwn(live, session.id) ? { title: live[session.id] } : undefined) },
    sessionQuery: {
      async readTitle(id) {
        service.readTitleCalls.push(id);
        if (throwFor.has(id)) throw new Error("session not found");
        return Object.hasOwn(log, id) ? { title: log[id], source: "llm" } : undefined;
      }
    }
  });
  // Like the real host: `agents` is injected (property access works); every
  // other service is reachable ONLY through `ctx.get(name)`.
  service.ctx = new Proxy(services, {
    get(target, name) {
      if (name === "get") return (serviceName) => target[serviceName];
      if (name === "agents" || typeof name !== "string") return Reflect.get(target, name);
      throw new Error(`cannot get property "${name}" without inject`);
    }
  });
  return service;
}

test("title truncation: null for nothing, verbatim when short, ellipsis at the cap, never splitting a code point", () => {
  assert.equal(truncatePanelTitle(null), null);
  assert.equal(truncatePanelTitle(""), null);
  assert.equal(truncatePanelTitle("舆情分析"), "舆情分析");
  const long = truncatePanelTitle("标".repeat(PANEL_TITLE_MAX_CHARS + 20));
  assert.equal(Array.from(long).length, PANEL_TITLE_MAX_CHARS, "cut to exactly the cap");
  assert.ok(long.endsWith("…"), "and ends with an ellipsis");
  const emoji = truncatePanelTitle("😀".repeat(PANEL_TITLE_MAX_CHARS + 5));
  assert.equal(Array.from(emoji).length, PANEL_TITLE_MAX_CHARS, "surrogate pairs stay whole");
  assert.equal(emoji.endsWith("…"), true);
});

test("source 1: the live projection wins and the log is not asked", async () => {
  const service = makeService({ live: { [OWNER]: "舆情分析" }, log: { [OWNER]: "日志里的旧标题" } });
  await service.refreshAgentTitles([OWNER]);
  assert.equal(service.agentTitle(OWNER), "舆情分析");
  assert.deepEqual(service.readTitleCalls, [], "no log query when the projection answers");
});

test("source 2: when the projection is silent the log-backed readTitle supplies the title", async () => {
  const service = makeService({ log: { [OWNER]: "数据库巡检" } });
  await service.refreshAgentTitles([OWNER]);
  assert.equal(service.agentTitle(OWNER), "数据库巡检");
  assert.deepEqual(service.readTitleCalls, [OWNER], "one log query");
  const fields = service.connectionScopeFields(CONN);
  assert.equal(fields.ownerTitle, "数据库巡检", "the panel's connection row carries it");
});

test("source 3: nothing known → null, and the connection row has no ownerTitle key at all", async () => {
  const service = makeService();
  await service.refreshAgentTitles([OWNER]);
  assert.equal(service.agentTitle(OWNER), null);
  const fields = service.connectionScopeFields(CONN);
  assert.equal(Object.hasOwn(fields, "ownerTitle"), false, "absent, not an empty string — the panel's wording falls back to the short label");
  assert.equal(fields.owner, "agent-00000001", "the short label is still there");
});

test("a missing session is normal: readTitle throwing is swallowed and not retried on the next poll", async () => {
  const service = makeService({ throwFor: new Set([OWNER]) });
  await service.refreshAgentTitles([OWNER]);
  assert.equal(service.agentTitle(OWNER), null, "null, never a throw");
  await service.refreshAgentTitles([OWNER]);
  await service.refreshAgentTitles([OWNER]);
  assert.equal(service.readTitleCalls.length, 1, "remembered as untitled for a while (miss TTL)");
});

test("decision 51 holds: agent-facing views never carry the conversation title", async () => {
  const service = makeService({ log: { [OWNER]: "机密项目复盘" } });
  service.agentScope().requestPermission(BORROWER, CONN);
  await service.refreshAgentTitles([OWNER]);
  const view = service.inspectAgentView(BORROWER, CONN);
  assert.equal(JSON.stringify(view).includes("机密项目复盘"), false, "ssh_inspect for another agent does not leak the owner's title");
  assert.equal(view.value.target.owner, "agent-00000001", "it still names the owner by the short label");
});

test("agentsList works on the 0.3.0 registry shape (list) and the older one (entries), with titles", async () => {
  for (const registry of ["list", "entries"]) {
    const service = makeService({ log: { [OWNER]: "舆情分析", [BORROWER]: " nightly job" }, registry });
    const { ok, value } = await service.agentsList();
    assert.equal(ok, true, `${registry}: answers`);
    assert.equal(value.agents.length, 2, `${registry}: both live agents are listed`);
    const owner = value.agents.find((agent) => agent.agentKey === OWNER);
    assert.equal(owner.title, "舆情分析", `${registry}: the title rides along`);
    assert.equal(owner.label, "agent-00000001", `${registry}: the short label stays for the fallback`);
  }
});

test("the borrow ledger carries the borrower's title next to its short label", async () => {
  const service = makeService({ log: { [BORROWER]: "夜间巡检对话" } });
  const scope = service.agentScope();
  scope.requestPermission(BORROWER, CONN);
  scope.grantPermission(BORROWER, CONN, { source: "operator", fingerprint: "fp" });
  await service.refreshAgentTitles([BORROWER]);
  const [row] = service.borrowPermissionSummaries();
  assert.equal(row.agentLabel, "agent-00000002");
  assert.equal(row.agentTitle, "夜间巡检对话");
  const fields = service.connectionScopeFields(CONN);
  assert.equal(fields.borrowers[0].title, "夜间巡检对话", "the connection row's borrower badge gets it too");
});

test("synchronous callers keep working without a refresh: a cache miss tries the live projection on the spot", () => {
  const service = makeService({ live: { [OWNER]: "即时标题" } });
  assert.equal(service.agentTitle(OWNER), "即时标题");
  assert.equal(service.agentTitle("panel"), null, "a non-agent key has no title");
});

test("the inject guard is real: both title services are reached through ctx.get, never as a property", async () => {
  // The stub must throw like Cordis, or the tests above prove nothing.
  const service = makeService({ live: { [OWNER]: "即时标题" }, log: { [OWNER]: "日志标题" } });
  assert.throws(() => service.ctx.sessionTitle, /without inject/);
  assert.throws(() => service.ctx.sessionQuery, /without inject/);
  assert.equal(service.agentTitle(OWNER), "即时标题", "the live projection is read through ctx.get");
  const folded = makeService({ log: { [OWNER]: "日志标题" } });
  await folded.refreshAgentTitles([OWNER]);
  assert.equal(folded.agentTitle(OWNER), "日志标题", "the log-backed fold is read through ctx.get");

  // Source sentinel (comments excluded): no property access to either service.
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const code = source.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n");
  assert.equal(/ctx\??\.\s*(sessionTitle|sessionQuery)\b/.test(code), false, "a property read throws on Cordis — use hostService(ctx, name)");
  assert.equal(/hostService\((?:ctx|this\.ctx), "sessionTitle"\)/.test(code), true, "the live projection goes through hostService");
  assert.equal(/hostService\((?:ctx|this\.ctx), "sessionQuery"\)/.test(code), true, "the log fold goes through hostService");
});

// ── v0.7.3: full owner key + root conversation on the panel row ─────────────
// The panel receives `owner` as a tail-8 label (agent-xxxx) and cannot compare
// it with the session id the host injects; `ownerKey` is the full key and
// `ownerRootKey` the root conversation a sub-agent's connection belongs to.

const SUB = "session-cccc0003-0000-4000-8000-000000000003";
const GRANDCHILD = "session-dddd0004-0000-4000-8000-000000000004";

test("v0.7.3: a root owner's row carries ownerKey = ownerRootKey = itself", () => {
  const service = makeService({ parents: { [SUB]: OWNER } });
  const fields = service.connectionScopeFields(CONN);
  assert.equal(fields.ownerKey, OWNER, "the full key, not the tail-8 label");
  assert.equal(fields.ownerRootKey, OWNER, "a root session is its own root");
  assert.equal(fields.owner, "agent-00000001", "the short label is unchanged for the fallback wording");
});

test("v0.7.3: a sub-agent's connection reads as its root conversation's", () => {
  const service = makeService({ parents: { [SUB]: OWNER } });
  service.agentScope().setOwner(CONN, SUB);
  const fields = service.connectionScopeFields(CONN);
  assert.equal(fields.ownerKey, SUB, "the sub-agent stays the owner");
  assert.equal(fields.ownerRootKey, OWNER, "but the root is the conversation it was spawned from");
  const grandchild = makeService({ parents: { [SUB]: OWNER, [GRANDCHILD]: SUB } });
  grandchild.agentScope().setOwner(CONN, GRANDCHILD);
  assert.equal(grandchild.connectionScopeFields(CONN).ownerRootKey, OWNER, "two levels up still land on the root");
});

test("v0.7.3: every registry failure degrades to the owner itself, never to a guess", () => {
  // No registry at all.
  const none = makeService({ withAgents: false });
  none.agentScope().setOwner(CONN, SUB);
  assert.equal(none.connectionScopeFields(CONN).ownerRootKey, SUB, "without a registry the owner is its own root");
  // A parent the registry does not know ends the walk.
  const cut = makeService({ parents: { [SUB]: "session-zzzz0009-0000-4000-8000-000000000009" } });
  cut.agentScope().setOwner(CONN, SUB);
  assert.equal(cut.connectionScopeFields(CONN).ownerRootKey, "session-zzzz0009-0000-4000-8000-000000000009", "an unknown parent is still the last known ancestor — never a throw");
  // A cycle terminates (bounded, ids remembered).
  const cycle = makeService({ parents: { [OWNER]: BORROWER, [BORROWER]: OWNER } });
  assert.equal(typeof cycle.rootAgentKeyOf(OWNER), "string", "a cyclic chain still answers with a string");
  // The older `entries()` shape and a `list()` without `get` both work.
  for (const registry of ["entries", "list-only"]) {
    const service = makeService({ parents: { [SUB]: OWNER }, registry });
    service.agentScope().setOwner(CONN, SUB);
    assert.equal(service.connectionScopeFields(CONN).ownerRootKey, OWNER, `${registry}: the walk indexes whichever shape the host has`);
  }
  // A non-agent key passes through untouched (panel/system owns nothing).
  assert.equal(makeService().rootAgentKeyOf(null), null);
});

test("v0.7.3 decision 51: the full owner key and root stay off the agent-facing view", async () => {
  const service = makeService({ parents: { [SUB]: OWNER }, log: { [SUB]: "子任务" } });
  service.agentScope().setOwner(CONN, SUB);
  service.agentScope().requestPermission(BORROWER, CONN);
  const view = service.inspectAgentView(BORROWER, CONN);
  const json = JSON.stringify(view);
  assert.equal(json.includes("ownerKey"), false, "ssh_inspect never names the panel-only ownerKey field");
  assert.equal(json.includes("ownerRootKey"), false, "nor ownerRootKey");
  assert.equal(json.includes("子任务"), false, "nor the owner's title (0.7.2 sentinel, unchanged)");
  const list = await service.listAgentView(BORROWER);
  // The default mode builds its own rows and never copies the panel fields.
  assert.equal(JSON.stringify(list).includes("ownerKey"), false, "the default ssh_list rows carry neither");
});
