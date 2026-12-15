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
const FTP_PACK = DISCLOSURE_PACKS.find((pack) => pack.id === "ftp");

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
    ? [...CORE_TOOLS, ...DISCLOSURE_PACKS.flatMap((pack) => pack.tools)].map((name) => ({ name }))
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

test("families are permissions, not protocols: file transfer = SFTP + SCP + FTP (0.7.3)", () => {
  // The operator asked for one family to govern every file-moving tool.
  assert.deepEqual([...REMOTE_OPS.tools], [
    "ssh_write", "ssh_disconnect", "ssh_shell_integration", "ssh_terminal_sessions", "ssh_terminal_context",
    "tunnel_start", "tunnel_list", "tunnel_stop", "ssh_batch",
    "ssh_session_log_list", "ssh_session_log_search", "ssh_session_log_read"
  ]);
  assert.equal(REMOTE_OPS.tools.length, 12, "remote ops is 12: terminal 5 + tunnel 3 + batch 1 + session log 3");
  assert.deepEqual([...FTP_PACK.tools], [
    "sftp_list", "sftp_read", "sftp_write", "sftp_mkdir", "sftp_delete", "sftp_rename", "sftp_upload_file", "sftp_upload_dir", "sftp_download_dir",
    "scp_upload", "scp_download",
    "ftp_connect", "ftp_list", "ftp_upload", "ftp_download", "ftp_delete", "ftp_mkdir", "ftp_disconnect"
  ]);
  assert.equal(FTP_PACK.tools.length, 18, "file transfer is 18: sftp 9 + scp 2 + ftp 7");
  assert.equal(DB_PACK.tools.length, 15);
  assert.equal(CORE_TOOLS.length, 6);
  // No tool sits in two families, and the three families plus the core are
  // exactly the 51 tools the README documents.
  const every = [...CORE_TOOLS, ...DISCLOSURE_PACKS.flatMap((pack) => pack.tools)];
  assert.equal(new Set(every).size, every.length, "no tool belongs to two families");
  assert.equal(every.length, 51);
  for (const name of ["sftp_list", "sftp_upload_file", "scp_upload", "scp_download", "ftp_upload"]) {
    assert.equal(REMOTE_OPS.tools.includes(name), false, `${name} left remote ops`);
  }
  // The id stays `ftp` (persisted releases are keyed by it); only the
  // label and the membership changed.
  assert.equal(FTP_PACK.id, "ftp");
  assert.equal(FTP_PACK.zhLabel, "文件传输");
  assert.equal(FTP_PACK.enLabel, "File transfer");
  assert.equal(disclosureDomainSpec.name, "ssh_fleet_disclosure", "the persistence domain is untouched");
});

test("rule matcher releases remote-ops on ops wording and db on database wording", () => {
  assert.deepEqual(suggestPacksForText("帮我把这个服务部署到服务器上并看看日志"), ["remote-ops"]);
  assert.deepEqual(suggestPacksForText("check the mysql database and slow queries"), ["db"]);
  assert.deepEqual(suggestPacksForText("写一个快排算法"), []);
  assert.deepEqual(suggestPacksForText("部署到生产环境，然后连接数据库核对表结构"), ["remote-ops", "db"]);
  // File-moving wording releases the file-transfer family, never remote ops on its own.
  assert.deepEqual(suggestPacksForText("帮我把这个文件通过 sftp 上传到 /tmp"), ["ftp"]);
  assert.deepEqual(suggestPacksForText("用 scp 把日志下载到本地"), ["ftp"]);
  assert.deepEqual(suggestPacksForText("连上 ftp 站点拉一个文件"), ["ftp"]);
+  // A message that also names the server releases both — the families overlap in wording, not in tools.
+  assert.deepEqual(suggestPacksForText("把这个文件通过 sftp 上传到服务器"), ["remote-ops", "ftp"]);
  assert.deepEqual(suggestPacksForText("upload the build to the server"), ["remote-ops", "ftp"], "server → remote ops, upload → file transfer");
+  // The moved keywords belong to file transfer ALONE: no ops wording, no remote ops.
+  assert.deepEqual(suggestPacksForText("upload the release bundle"), ["ftp"]);
+  assert.deepEqual(suggestPacksForText("download the config file"), ["ftp"]);
});

test("mention matcher needs an instruction verb or a bare tool name, with negation guard", () => {
  assert.deepEqual(mentionedPacksForText("帮我加载数据库工具"), ["db"]);
  assert.deepEqual(mentionedPacksForText("不要加载数据库工具"), []);
  assert.deepEqual(mentionedPacksForText("用 db_query 看一下这张表"), ["db"]);
  // Bare keyword without a verb and without a tool name must NOT release.
  assert.deepEqual(mentionedPacksForText("这个项目要迁移到新服务器"), []);
  assert.deepEqual(mentionedPacksForText("请启用远程运维"), ["remote-ops"]);
  // The renamed family answers to its new label (zh / en) and to its tools.
  assert.deepEqual(mentionedPacksForText("帮我加载文件传输工具"), ["ftp"]);
  assert.deepEqual(mentionedPacksForText("please enable file transfer"), ["ftp"]);
  assert.deepEqual(mentionedPacksForText("用 sftp_list 看看远程目录"), ["ftp"]);
  assert.deepEqual(mentionedPacksForText("scp_upload 传一下这个文件"), ["ftp"]);
  assert.deepEqual(mentionedPacksForText("不要加载文件传输工具"), []);
});

test("fresh agent gets all three packs restricted with intersected names", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const denied = agent.restrictions.flatMap((entry) => entry.lifted ? [] : entry.deny);
  assert.equal(agent.restrictions.length, 3, "remote ops, file transfer and database each gate once");
  assert.deepEqual(denied.filter((name) => name === "ssh_exec"), []);
  assert.ok(denied.includes("ssh_write"));
  assert.ok(denied.includes("sftp_list"), "file transfer is gated on a fresh agent");
  assert.ok(denied.includes("scp_upload"));
  assert.ok(denied.includes("ftp_upload"));
  assert.ok(denied.includes("db_query"));
  assert.equal(agent.sections.length, 1);
  assert.equal(agent.sections[0].name, "FLEET_ON_DEMAND");
  assert.match(agent.sections[0].text, /"file transfer" \(sftp_\*, scp_\*, ftp_\*\)/, "the system-prompt hint names the new family");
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
  assert.equal(bootAgent.restrictions.length, 3);
  // The browser resume swaps in a fresh agent instance for the same session.
  const resumedAgent = makeAgent({ id: `session-${sessionKey}` });
  agents.byId.set(resumedAgent.id, resumedAgent);
  ctx.emit("agent/created", { agent: resumedAgent, source: "resume" });
  await settle();
  assert.equal(resumedAgent.restrictions.length, 3);
  assert.equal(resumedAgent.restrictions.every((entry) => entry.lifted === false), true);
  // Re-enforcing the already-gated instances stays a no-op.
  ctx.emit("agent/created", { agent: bootAgent, source: "resume" });
  await settle();
  assert.equal(bootAgent.restrictions.length, 3);
  controller.dispose();
});

test("releasing file transfer frees sftp/scp/ftp and nothing else; remote ops no longer carries them", async () => {
  const { ctx, agents } = makeCtx();
  const table = makeTable();
  const controller = initDisclosure({ ctx, service: makeService(), table });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const lifted = () => agent.restrictions.filter((entry) => entry.lifted).flatMap((entry) => entry.deny);
  const stillDenied = () => agent.restrictions.filter((entry) => !entry.lifted).flatMap((entry) => entry.deny);
  const outcome = await controller.apply(agent.id, { packs: ["ftp"], action: "release" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(lifted().sort(), [...FTP_PACK.tools].sort(), "exactly the 18 file-transfer tools are freed by one release");
  assert.ok(stillDenied().includes("ssh_write") && stillDenied().includes("tunnel_start") && stillDenied().includes("db_query"),
    "terminal, tunnel and database tools stay gated — file transfer does not depend on, nor release, remote ops");
  assert.ok(!stillDenied().includes("sftp_list") && !stillDenied().includes("scp_upload"), "remote ops' gate no longer holds sftp/scp");
  // The other direction: releasing remote ops leaves file transfer gated.
  const agent2 = makeAgent({ id: "session-44444444-4444-4444-8444-444444444444" });
  agents.byId.set(agent2.id, agent2);
  ctx.emit("agent/created", { agent: agent2, source: "fresh" });
  await settle();
  const denied2 = () => agent2.restrictions.filter((entry) => !entry.lifted).flatMap((entry) => entry.deny);
  await controller.apply(agent2.id, { packs: ["remote-ops"], action: "release" });
  assert.ok(!denied2().includes("ssh_write"), "remote ops is released on the second agent");
  for (const name of FTP_PACK.tools) assert.ok(denied2().includes(name), `${name} stays gated after releasing remote ops alone`);
  assert.deepEqual(table.rows.get(normalizeDisclosureSessionId(agent.id))?.released, ["ftp"], "the release is persisted under the unchanged id");
  controller.dispose();
});

test("a session that had released the old remote-ops family must release file transfer once more after 0.7.3", async () => {
  // Released families are persisted per session BY ID. Before 0.7.3 the
  // `remote-ops` id covered sftp/scp; after it, a resumed session keeps the
  // terminal/tunnel/log tools released and finds the file tools gated.
  const { ctx, agents } = makeCtx();
  const sessionKey = "55555555-5555-4555-8555-555555555555";
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable({ [sessionKey]: { released: ["remote-ops"], updatedAt: "2026-12-01T00:00:00.000Z" } }) });
  const agent = makeAgent({ id: `session-${sessionKey}` });
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "resume" });
  await settle();
  const denied = agent.restrictions.filter((entry) => !entry.lifted).flatMap((entry) => entry.deny);
  assert.ok(!denied.includes("ssh_write"), "the persisted remote-ops release still holds");
  assert.ok(denied.includes("sftp_list") && denied.includes("scp_upload"), "but file transfer is gated until released on its own");
  const described = await controller.describe(agent.id);
  assert.equal(described.packs.find((pack) => pack.id === "remote-ops")?.released, true);
  assert.equal(described.packs.find((pack) => pack.id === "ftp")?.released, false);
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
    // Three packs gate (remote-ops, ftp and db), each with exactly the names
    // the getAll() view lists: the intersection survives the host change.
    assert.equal(agent.restrictions.length, 3);
    assert.deepEqual(agent.restrictions.flatMap((entry) => entry.deny).sort(), ["db_query", "sftp_read", "ssh_write"]);
    assert.ok(agent.restrictions.some((entry) => entry.deny.length === 1 && entry.deny[0] === "sftp_read"), "sftp_read is denied by the file-transfer pack alone");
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
