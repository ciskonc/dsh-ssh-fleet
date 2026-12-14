/**
 * Progressive tool disclosure (goal ⑤) unit tests: rule matchers, gate
 * enforcement, the four release paths, persistence across resume, and the
 * master switches. Host services are mocked at the seams the controller
 * uses (ctx.on / ctx.get / agent.ctx.tools / storage table).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  CORE_TOOLS,
  DISCLOSURE_PACKS,
  disclosureDomainSpec,
  initDisclosure,
  normalizeDisclosureSessionId,
  suggestPacksForText,
  mentionedPacksForText
} from "../src/progressive-disclosure.js";

const REMOTE_OPS = DISCLOSURE_PACKS.find((pack) => pack.id === "remote-ops");
const DB_PACK = DISCLOSURE_PACKS.find((pack) => pack.id === "db");

/** Event-bus + registry mock shaped like the cordis host ctx seams. */
function makeCtx() {
  const handlers = new Map();
  const agents = { byId: new Map(), list: () => [...agents.byId.values()], get: (id) => agents.byId.get(id) ?? null };
  const ctx = {
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((entry) => entry !== handler));
      };
    },
    get: (name) => (name === "agents" ? agents : null),
    emit: (event, ...args) => {
      for (const handler of handlers.get(event) ?? []) handler(...args);
    }
  };
  return { ctx, agents };
}

/** Storage table mock: synchronous get, async put, like the domain table face. */
function makeTable(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    get: (id) => rows.get(id),
    put: async (id, record) => { rows.set(id, record); },
    rows
  };
}

/**
 * Agent mock: records every restrict call; `visible` decides the schema view;
 * restrictDisabled simulates hosts/scopes where restrict throws.
 * `registryApi` picks the host generation: "schemas" is DSH 0.2.x
 * (`ctx.tools.schemas(agent)`), "getAll" is 0.3.0-rc.1 (`getAll(scope)`, no
 * schemas()), "none" is a registry that offers neither.
 */
function makeAgent({ id = "session-11111111-1111-4111-8111-111111111111", visible = null, restrictDisabled = false, registryApi = "schemas" } = {}) {
  const restrictions = [];
  const scopes = [];
  const catalog = () => (visible === null
    ? [...CORE_TOOLS, ...REMOTE_OPS.tools, ...DB_PACK.tools].map((name) => ({ name }))
    : visible.map((name) => ({ name })));
  const agent = {
    id,
    restrictions,
    scopes,
    sections: [],
    ctx: {
      tools: {
        ...(registryApi === "schemas" ? { schemas: () => catalog() } : {}),
        ...(registryApi === "getAll" ? {
          getAll: (scope) => {
            scopes.push(scope);
            return catalog();
          }
        } : {}),
        restrict: ({ deny }) => {
          if (restrictDisabled) throw new Error("restrict unavailable");
          const entry = { deny: [...deny], lifted: false };
          restrictions.push(entry);
          return () => { entry.lifted = true; };
        }
      },
      inject: (_deps, fn) => {
        fn({
          systemPrompt: {
            getSectionOrder: (name) => (name === "MCP_SERVERS" ? 800 : undefined),
            section: (spec) => { agent.sections.push(spec); return () => {}; }
          }
        });
      }
    }
  };
  return agent;
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function makeService(overrides = {}) {
  return {
    disclosureEnabled: true,
    disclosureAutoRelease: true,
    registeredToolGroups: { dbTools: true, tunnelTools: true, logTools: true },
    log: () => {},
    ...overrides
  };
}

const splicedEvent = (messages) => ({ type: "agent/inbox/spliced", data: { inserted: messages } });
const userMessage = (text) => ({ type: "user/message", source: { kind: "user" }, content: text });
const devMessage = (text) => ({ type: "developer/message", source: { kind: "developer" }, content: text });

test("core tools list anchors on the five executables plus ssh_inspect", () => {
  assert.deepEqual([...CORE_TOOLS], ["ssh_exec", "ssh_connect", "ssh_connect_profile", "ssh_read", "ssh_list", "ssh_inspect"]);
});

test("normalizeDisclosureSessionId strips the session- wire prefix", () => {
  assert.equal(normalizeDisclosureSessionId("session-abc-123"), "abc-123");
  assert.equal(normalizeDisclosureSessionId("abc-123"), "abc-123");
  assert.equal(normalizeDisclosureSessionId(undefined), "");
});

test("rule matcher releases remote-ops on ops wording and db on database wording", () => {
  assert.deepEqual(suggestPacksForText("帮我把这个服务部署到服务器上并看看日志"), ["remote-ops"]);
  assert.deepEqual(suggestPacksForText("check the mysql database and slow queries"), ["db"]);
  assert.deepEqual(suggestPacksForText("写一个快排算法"), []);
  assert.deepEqual(suggestPacksForText("部署到生产环境，然后连接数据库核对表结构"), ["remote-ops", "db"]);
});

test("mention matcher needs an instruction verb or a bare tool name, with negation guard", () => {
  assert.deepEqual(mentionedPacksForText("帮我加载数据库工具"), ["db"]);
  assert.deepEqual(mentionedPacksForText("不要加载数据库工具"), []);
  assert.deepEqual(mentionedPacksForText("用 db_query 看一下这张表"), ["db"]);
  // Bare keyword without a verb and without a tool name must NOT release.
  assert.deepEqual(mentionedPacksForText("这个项目要迁移到新服务器"), []);
  assert.deepEqual(mentionedPacksForText("请启用远程运维"), ["remote-ops"]);
});

test("fresh agent gets both packs restricted with intersected names", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const denied = agent.restrictions.flatMap((entry) => entry.lifted ? [] : entry.deny);
  assert.equal(agent.restrictions.length, 2);
  assert.deepEqual(denied.filter((name) => name === "ssh_exec"), []);
  assert.ok(denied.includes("ssh_write"));
  assert.ok(denied.includes("db_query"));
  assert.equal(agent.sections.length, 1);
  assert.equal(agent.sections[0].name, "FLEET_ON_DEMAND");
  controller.dispose();
});

test("restrict throws when a pack names an unregistered tool: deny list shrinks, not crashes", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService({ registeredToolGroups: { dbTools: false, tunnelTools: true, logTools: true } }), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const denied = agent.restrictions.flatMap((entry) => entry.lifted ? [] : entry.deny);
  assert.deepEqual(denied.filter((name) => name.startsWith("db_")), []);
  assert.ok(denied.includes("ssh_write"));
  controller.dispose();
});

test("first user message rule + auto-release frees the pack in the same turn", async () => {
  const { ctx, agents } = makeCtx();
  const table = makeTable();
  const controller = initDisclosure({ ctx, service: makeService(), table });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("session/event", { id: agent.id }, splicedEvent([userMessage("帮我把服务部署到服务器上"), devMessage("ignored")]));
  await settle();
  const remoteOpsRestrictions = agent.restrictions.filter((entry) => entry.deny.includes("ssh_write"));
  assert.equal(remoteOpsRestrictions.length, 1);
  assert.equal(remoteOpsRestrictions[0].lifted, true);
  const dbRestrictions = agent.restrictions.filter((entry) => entry.deny.includes("db_query"));
  assert.equal(dbRestrictions.length, 1);
  assert.equal(dbRestrictions[0].lifted, false);
  assert.deepEqual(table.rows.get(normalizeDisclosureSessionId(agent.id))?.released, ["remote-ops"]);
  controller.dispose();
});

test("auto-release switch off records a suggestion instead of releasing", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService({ disclosureAutoRelease: false }), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("session/event", { id: agent.id }, splicedEvent([userMessage("部署到服务器上")]));
  await settle();
  assert.equal(agent.restrictions.every((entry) => entry.lifted === false), true);
  const described = await controller.describe(agent.id);
  assert.deepEqual(described.suggestion, ["remote-ops"]);
  controller.dispose();
});

test("chat mention releases even with auto-release off", async () => {
  const { ctx, agents } = makeCtx();
  const table = makeTable();
  const controller = initDisclosure({ ctx, service: makeService({ disclosureAutoRelease: false }), table });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("session/event", { id: agent.id }, splicedEvent([userMessage("部署到服务器")]));
  await settle();
  ctx.emit("session/event", { id: agent.id }, splicedEvent([userMessage("好，那帮我加载远程运维工具")]));
  await settle();
  assert.equal(agent.restrictions.find((entry) => entry.deny.includes("ssh_write"))?.lifted, true);
  assert.deepEqual(table.rows.get(normalizeDisclosureSessionId(agent.id))?.released, ["remote-ops"]);
  controller.dispose();
});

test("developer messages never release anything", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("session/event", { id: agent.id }, splicedEvent([devMessage("部署到服务器上，加载数据库工具")]));
  await settle();
  assert.equal(agent.restrictions.every((entry) => entry.lifted === false), true);
  controller.dispose();
});

test("resume honours persisted releases: only the still-gated pack is restricted", async () => {
  const { ctx, agents } = makeCtx();
  const sessionKey = "22222222-2222-4222-8222-222222222222";
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable({ [sessionKey]: { released: ["db"], updatedAt: "2026-11-30T00:00:00.000Z" } }) });
  const agent = makeAgent({ id: `session-${sessionKey}` });
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "resume" });
  await settle();
  const denied = agent.restrictions.flatMap((entry) => entry.lifted ? [] : entry.deny);
  assert.deepEqual(denied.filter((name) => name.startsWith("db_")), []);
  assert.ok(denied.includes("ssh_write"));
  const described = await controller.describe(agent.id);
  assert.equal(described.packs.find((pack) => pack.id === "db")?.released, true);
  assert.equal(described.packs.find((pack) => pack.id === "remote-ops")?.released, false);
  controller.dispose();
});

test("a resumed agent of a gated session is gated on its own", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const sessionKey = "33333333-3333-4333-8333-333333333333";
  const bootAgent = makeAgent({ id: `session-${sessionKey}` });
  agents.byId.set(bootAgent.id, bootAgent);
  ctx.emit("agent/created", { agent: bootAgent, source: "fresh" });
  await settle();
  assert.equal(bootAgent.restrictions.length, 2);
  // The browser resume swaps in a fresh agent instance for the same session.
  const resumedAgent = makeAgent({ id: `session-${sessionKey}` });
  agents.byId.set(resumedAgent.id, resumedAgent);
  ctx.emit("agent/created", { agent: resumedAgent, source: "resume" });
  await settle();
  assert.equal(resumedAgent.restrictions.length, 2);
  assert.equal(resumedAgent.restrictions.every((entry) => entry.lifted === false), true);
  // Re-enforcing the already-gated instances stays a no-op.
  ctx.emit("agent/created", { agent: bootAgent, source: "resume" });
  await settle();
  assert.equal(bootAgent.restrictions.length, 2);
  controller.dispose();
});

test("master switch off gates nothing", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService({ disclosureEnabled: false }), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  assert.equal(agent.restrictions.length, 0);
  assert.equal(agent.sections.length, 0);
  controller.dispose();
});

test("loading the fleet-ops skill unlocks both families", async () => {
  const { ctx, agents } = makeCtx();
  const table = makeTable();
  const controller = initDisclosure({ ctx, service: makeService(), table });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("tools/result", { agent, name: "skill", arguments: { name: "fleet-ops" } }, { isError: false });
  await settle();
  assert.equal(agent.restrictions.every((entry) => entry.lifted === true), true);
  assert.deepEqual(table.rows.get(normalizeDisclosureSessionId(agent.id))?.released.sort(), ["db", "ftp", "remote-ops"]);
  controller.dispose();
});

test("a failing skill load releases nothing", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  ctx.emit("tools/result", { agent, name: "skill", arguments: { name: "fleet-ops" } }, { isError: true });
  await settle();
  ctx.emit("tools/result", { agent, name: "skill", arguments: { name: "other-skill" } }, { isError: false });
  await settle();
  assert.equal(agent.restrictions.every((entry) => entry.lifted === false), true);
  controller.dispose();
});

test("panel apply(release) and apply(rehide) round-trip against a live agent", async () => {
  const { ctx, agents } = makeCtx();
  const table = makeTable();
  const controller = initDisclosure({ ctx, service: makeService(), table });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const released = await controller.apply(agent.id, { packs: ["db"], action: "release" });
  assert.equal(released.ok, true);
  assert.equal(agent.restrictions.find((entry) => entry.deny.includes("db_query"))?.lifted, true);
  const rehidden = await controller.apply(agent.id, { packs: ["db"], action: "rehide" });
  assert.equal(rehidden.ok, true);
  const dbRestrictions = agent.restrictions.filter((entry) => entry.deny.includes("db_query"));
  assert.equal(dbRestrictions.length, 2);
  assert.equal(dbRestrictions[1].lifted, false);
  assert.deepEqual(table.rows.get(normalizeDisclosureSessionId(agent.id))?.released, []);
  controller.dispose();
});

test("dispose lifts every restriction and detaches the listeners", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  controller.dispose();
  assert.equal(agent.restrictions.every((entry) => entry.lifted === true), true);
  assert.equal(controller.isDisposed, true);
  // Events after dispose are inert.
  ctx.emit("session/event", { id: agent.id }, splicedEvent([userMessage("加载数据库工具")]));
  await settle();
  assert.equal(controller.isDisposed, true);
});

test("domain spec stays on the ssh_fleet_disclosure name", () => {
  assert.equal(disclosureDomainSpec.name, "ssh_fleet_disclosure");
});

test("visibleTools intersects the live twins' registry views (third-layer evidence)", async () => {
  // A boot-restored stale twin may still hide every gated family while the
  // live twin has some released — the reported set must be the INTERSECTION,
  // so a half-gated twin can never inflate the mechanical evidence.
  const stale = makeAgent({ visible: [...CORE_TOOLS] });
  const live = makeAgent({});
  const registry = {
    list: () => [stale, live],
    get: (id) => (normalizeDisclosureSessionId(id) === normalizeDisclosureSessionId(live.id) ? live : null)
  };
  const ctx = { on: () => () => {}, get: (name) => (name === "agents" ? registry : null) };
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const outcome = await controller.visibleTools(live.id);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.tools, [...CORE_TOOLS].sort());
    assert.equal(outcome.agents, 2);
  } finally {
    controller.dispose();
  }
});

test("visibleTools reports no-live-agent without a registry hit", async () => {
  const { ctx } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const outcome = await controller.visibleTools("session-99999999-9999-4999-8999-999999999999");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, "no-live-agent");
  } finally {
    controller.dispose();
  }
});

test("DSH 0.3.0-rc.1 lists an agent's tools through getAll(scope); the gate and the panel read follow", async () => {
  // 0.3.0-rc.1 removed ctx.tools.schemas(agent); the agent's root registry
  // answers getAll(agent) instead. Reading schemas() alone made
  // visibleNames() null on that host: every deny list skipped the
  // intersection, and the panel's visibleTools() fell to "no-registry",
  // taking the mechanical E2E evidence with it.
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const visible = [...CORE_TOOLS, "ssh_write", "sftp_read", "db_query"];
    const agent = makeAgent({ registryApi: "getAll", visible });
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    assert.equal("schemas" in agent.ctx.tools, false, "the 0.3.0-rc.1 mock must not carry the removed schemas()");
    // Two packs gate (remote-ops and db), each with exactly the names the
    // getAll() view lists: the intersection survives the host change.
    assert.equal(agent.restrictions.length, 2);
    assert.deepEqual(agent.restrictions.flatMap((entry) => entry.deny).sort(), ["db_query", "sftp_read", "ssh_write"]);
    // The scope argument is the agent itself, the 0.3.0-rc.1 ScopeKey form.
    assert.equal(agent.scopes.length > 0 && agent.scopes.every((scope) => scope === agent), true);
    const outcome = await controller.visibleTools(agent.id);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.tools, [...visible].sort());
    assert.equal(outcome.agents, 1);
  } finally {
    controller.dispose();
  }
});

test("a registry with neither schemas() nor getAll() reports no-registry instead of guessing", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const agent = makeAgent({ registryApi: "none" });
    agents.byId.set(agent.id, agent);
    const outcome = await controller.visibleTools(agent.id);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, "no-registry");
  } finally {
    controller.dispose();
  }
});
