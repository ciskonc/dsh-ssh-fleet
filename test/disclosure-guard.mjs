/**
 * v0.7.4 execution-layer guard tests (design §6.2 T1–T9c). The guard is the
 * second door: it reads the SAME session release state as the per-agent
 * restrictions and refuses only when the two disagree (restriction-mount
 * failure) or when a standalone call meets the operator's strict switch.
 * Host seams are mocked exactly like test/progressive-disclosure.mjs does;
 * the guard itself is driven through ctx.tools.guard / the registered
 * pre-execute fallback listener, so the tests exercise the real installation
 * path, not a re-implementation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  CORE_TOOLS,
  DISCLOSURE_PACKS,
  initDisclosure,
  normalizeDisclosureSessionId
} from "../src/progressive-disclosure.js";

const FTP_PACK = DISCLOSURE_PACKS.find((pack) => pack.id === "ftp");

/** The three fixed-English refusal reasons (design C-S3). */
const REASON_CHAT_ONLY = "This tool belongs to an on-demand family and can only be called from a conversation (chat-only tool calls).";
const reasonUnavailable = (pack) => `The "${pack.enLabel.toLowerCase()}" tool family is not enabled for this conversation, and its availability check did not complete. Contact the operator in the Fleet panel.`;
const REASON_LOADING = "Tool family availability for this conversation is still loading; try again shortly.";

/** Event-bus + registry mock shaped like the cordis host ctx seams. */
function makeCtx({ withGuard = true, guardThrows = false } = {}) {
  const handlers = new Map();
  const guards = [];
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
  if (withGuard) {
    ctx.tools = {
      guard: (fn) => {
        if (guardThrows) throw new Error("guard unavailable");
        guards.push(fn);
        return () => {
          const at = guards.indexOf(fn);
          if (at !== -1) guards.splice(at, 1);
        };
      },
      // The visibility query the guard's step ④ uses: answers from each
      // agent's own restriction state (set by makeAgent below).
      get: (name, scope) => scope?.ctx?.tools?.__visible?.(name) ?? undefined
    };
  }
  return { ctx, agents, guards };
}

/** Storage table mock: synchronous get, async put, like the domain table face. */
function makeTable(initial = {}, { getThrows = false, putDelayMs = 0 } = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    get: (id) => {
      if (getThrows) throw new Error("storage unavailable");
      return rows.get(id);
    },
    put: async (id, record) => {
      if (putDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, putDelayMs));
      rows.set(id, record);
    },
    rows
  };
}

/**
 * Agent mock. `visible` fixes the catalog; `restrictDisabled` makes every
 * restrict() throw (the fail-open anomaly state). The agent answers the
 * guard's visibility query through its OWN restriction state: a tool is
 * visible unless a live (unlifted) restriction denies it — exactly the host
 * semantics, so "restriction failed to mount" reads as visible.
 */
function makeAgent({ id = "session-11111111-1111-4111-8111-111111111111", visible = null, restrictDisabled = false } = {}) {
  const restrictions = [];
  const catalog = () => (visible === null
    ? [...CORE_TOOLS, ...DISCLOSURE_PACKS.flatMap((pack) => pack.tools)].map((name) => ({ name }))
    : visible.map((name) => ({ name })));
  const agent = {
    id,
    restrictions,
    sections: [],
    ctx: {
      tools: {
        getAll: () => catalog(),
        __visible: (name) => {
          const hidden = restrictions.some((entry) => !entry.lifted && entry.deny.includes(name));
          return hidden ? undefined : { name };
        },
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
  const events = [];
  return {
    disclosureEnabled: true,
    disclosureAutoRelease: true,
    registeredToolGroups: { dbTools: true, tunnelTools: true, logTools: true },
    usageLog: { record: (event) => { events.push(event); return event; } },
    events,
    log: () => {},
    ...overrides
  };
}

/** Boot a controller + one agent and return the guard fn (or fallback listener). */
async function boot({ ctxOptions = {}, serviceOverrides = {}, tableOptions = {}, agentOptions = {} } = {}) {
  const { ctx, agents, guards } = makeCtx(ctxOptions);
  const service = makeService(serviceOverrides);
  const table = makeTable(tableOptions.initial ?? {}, tableOptions);
  const controller = initDisclosure({ ctx, service, table });
  const agent = makeAgent(agentOptions);
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  const guardFn = guards.length > 0 ? guards[guards.length - 1] : null;
  return { ctx, agents, service, table, controller, agent, guards, guardFn };
}

// ── T1 / T1b: gate present + host-visible (restriction failed) + not released ──

test("T1/T1b: restriction-mount failure → guard refuses with the anomaly reason and self-heals", async () => {
  // restrict() throws for every pack, so the agent stays fully visible while
  // nothing is gated — the exact fail-open state the guard exists for.
  const { controller, agent, guards } = await boot({ agentOptions: { restrictDisabled: true } });
  assert.equal(guards.length, 1, "the guard installed through ctx.tools.guard");
  const reason = guards[0]({ name: "sftp_list", agent });
  assert.equal(reason, reasonUnavailable(FTP_PACK), "second-draft reason with the lowercased family label");
  assert.doesNotMatch(reason, /fleet-ops/, "no self-unlock hint in an anomaly state");
  assert.doesNotMatch(reason, /^Error/, "the host adds the Error prefix itself");
  // The heal ran: restrict was attempted again (and threw again — counted).
  const described = await controller.describe(agent.id);
  assert.ok(described.gateFailures >= 1, `gateFailures surfaced per session (got ${described.gateFailures})`);
  // enforceForAgent was NOT re-run for the gated agent (it returns early):
  // the restriction count only grew through restrictMissingForAgent attempts.
  controller.dispose();
});

test("T1: released family stays callable even when the host still lists it", async () => {
  const { controller, agent, guards } = await boot();
  // Release file transfer through the panel path; the restriction lifts.
  await controller.apply(agent.id, { packs: ["ftp"], action: "release" });
  assert.equal(guards[0]({ name: "sftp_list", agent }), undefined, "a released family is never refused");
  // …and an UNreleased family on the same agent still refuses when visible.
  // (Normal state: the restriction hides it, so step ④ passes first.)
  controller.dispose();
});

// ── T1c: the approval gates' pre-check agrees with the guard word for word ──

test("T1c: guardVerdict returns exactly the guard's reason (or undefined)", async () => {
  const { toolHiddenForCaller, guardVerdict } = await import("../src/tools/approval-gate.js");
  const { controller, agent, guards } = await boot({ agentOptions: { restrictDisabled: true } });
  try {
    for (const name of ["sftp_delete", "ssh_terminal_context", "ssh_session_log_read", "ssh_session_log_search", "sftp_list"]) {
      const exec = { name, agent };
      const fromGuard = guards[0](exec);
      const fromGate = guardVerdict({ disclosure: controller }, exec);
      assert.equal(fromGate, fromGuard, `${name}: gate pre-check and T_guard agree`);
      if (fromGuard !== undefined) {
        assert.equal(typeof fromGuard, "string");
        assert.doesNotMatch(fromGuard, /fleet-ops/);
      }
    }
    // Released / core / switch-off / disposed all read as "no opinion".
    assert.equal(guardVerdict({ disclosure: controller }, { name: "ssh_exec", agent }), undefined, "core family never refused");
    assert.equal(guardVerdict({}, { name: "sftp_list", agent }), undefined, "no controller → no opinion");
    assert.equal(guardVerdict({ disclosure: null }, { name: "sftp_list", agent }), undefined);
    controller.dispose();
    assert.equal(guardVerdict({ disclosure: controller }, { name: "sftp_list", agent }), undefined, "disposed controller → no opinion");
    void toolHiddenForCaller;
  } finally {
    controller.dispose();
  }
});

// ── T2: the guard never speaks for what it does not own ──

test("T2: released / core / foreign / operator-off families all pass", async () => {
  const { ctx, agents, guards } = makeCtx();
  const service = makeService({ registeredToolGroups: { dbTools: false, tunnelTools: true, logTools: true } });
  const controller = initDisclosure({ ctx, service, table: makeTable() });
  try {
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    const guardFn = guards[0];
    assert.equal(guardFn({ name: "ssh_exec", agent }), undefined, "core tool");
    assert.equal(guardFn({ name: "some_other_plugin_tool", agent }), undefined, "foreign tool");
    // db family is operator-off in this build: its tools are not registered,
    // so the guard must not produce a misleading refusal for them.
    assert.equal(guardFn({ name: "db_query", agent }), undefined, "operator-off family contributes no names");
    // Released family passes (normal state hides it anyway; step ④ first).
    await controller.apply(agent.id, { packs: ["ftp"], action: "release" });
    assert.equal(guardFn({ name: "sftp_list", agent }), undefined);
  } finally {
    controller.dispose();
  }
});

// ── T3: master switch off / disposed → the guard is inert ──

test("T3: disclosureEnabled=false and dispose() both silence the guard", async () => {
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService({ disclosureEnabled: false }), table: makeTable() });
  try {
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    assert.equal(guards[0]({ name: "sftp_list", agent }), undefined, "switch off → no opinion");
  } finally {
    controller.dispose();
  }
  // A disposed controller's guard still answers if somehow invoked — but the
  // first line short-circuits on `disposed`.
  const second = await boot();
  const { agent: secondAgent } = second;
  second.controller.dispose();
  assert.equal(second.guardFn({ name: "sftp_list", agent: secondAgent }), undefined, "disposed → undefined even when invoked");
});

// ── T4 / T5: standalone calls (no Agent) ──

test("T4/T5: standalone call — switch off audits and allows; switch on refuses families only", async () => {
  // Switch OFF (default): allow + audit.
  const first = await boot();
  try {
    assert.equal(first.guardFn({ name: "sftp_list" }), undefined, "standalone allowed by default");
    assert.deepEqual(
      first.service.events.filter((event) => event.kind === "standalone").map((event) => event.command),
      ["sftp_list"],
      "the allow is audited"
    );
    assert.equal(first.guardFn({ name: "ssh_exec" }), undefined, "core standalone allowed");
    assert.equal(first.service.events.filter((event) => event.kind === "standalone").length, 1, "core calls are not audited as standalone events... (only on-demand families pass the pack filter)");
  } finally {
    first.controller.dispose();
  }
  // Switch ON: on-demand refused + audited; core still allowed.
  const second = await boot({ serviceOverrides: { disclosureStrictStandalone: true } });
  try {
    assert.equal(second.guardFn({ name: "sftp_list" }), REASON_CHAT_ONLY, "first-draft reason");
    assert.deepEqual(
      second.service.events.filter((event) => event.kind === "standalone-denied").map((event) => event.command),
      ["sftp_list"],
      "the refusal is audited too"
    );
    assert.equal(second.guardFn({ name: "ssh_exec" }), undefined, "core family unaffected by the switch (B4-c)");
    assert.equal(second.service.events.filter((event) => event.kind === "standalone").length, 0, "no allow-audit while strict");
  } finally {
    second.controller.dispose();
  }
});

// ── T6 / T7 / T7b: gate absent (reload window) ──

test("T6: gate absent + persisted release → allow and rebuild the gate", async () => {
  const sessionKey = "66666666-6666-4666-8666-666666666666";
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable({ [sessionKey]: { released: ["ftp"] } }) });
  try {
    // A fresh agent instance WITHOUT going through agent/created (the reload
    // window: the gate has not been built yet).
    const agent = makeAgent({ id: `session-${sessionKey}` });
    agents.byId.set(agent.id, agent);
    // The restriction state is empty, so every tool reads as visible.
    assert.equal(guards[0]({ name: "sftp_list", agent }), undefined, "persisted release wins");
    // The gate was rebuilt: a later call for an UNreleased family now finds
    // restrictions on the agent.
    assert.ok(agent.restrictions.length > 0, "restrictMissingForAgent rebuilt the gate");
    void controller;
  } finally {
    controller.dispose();
  }
});

test("T7: gate absent + nothing released → loading reason and one enforce", async () => {
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const agent = makeAgent({ id: "session-77777777-7777-4777-8777-777777777777" });
    agents.byId.set(agent.id, agent);
    assert.equal(guards[0]({ name: "sftp_list", agent }), REASON_LOADING, "third-draft reason");
    await settle();
    // The self-heal enforce ran exactly once for this agent.
    assert.ok(agent.restrictions.length >= 3, "enforceForAgent mounted the packs");
    void controller;
  } finally {
    controller.dispose();
  }
});

test("T7b: gate absent + storage read throws → treated as not released, no throw", async () => {
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable({}, { getThrows: true }) });
  try {
    const agent = makeAgent({ id: "session-88888888-8888-4888-8888-888888888888" });
    agents.byId.set(agent.id, agent);
    let reason;
    assert.doesNotThrow(() => { reason = guards[0]({ name: "sftp_list", agent }); });
    assert.equal(reason, REASON_LOADING, "read failure fails closed with the loading reason");
    void controller;
  } finally {
    controller.dispose();
  }
});

// ── T8 / T8b / T8c: installation paths and failure isolation ──

test("T8: host without tools.guard falls back to a pre-execute listener", async () => {
  // A probe ctx that records the fallback listener instead of exposing
  // tools.guard — exactly the 0.2.x-shape host the design's R6 covers.
  const handlers = [];
  const agents = { byId: new Map(), list: () => [...agents.byId.values()], get: (id) => agents.byId.get(id) ?? null };
  const probeCtx = {
    on: (event, handler) => {
      if (event === "tools/pre-execute") handlers.push(handler);
      return () => {};
    },
    get: (name) => (name === "agents" ? agents : null)
  };
  const controller = initDisclosure({ ctx: probeCtx, service: makeService(), table: makeTable() });
  try {
    assert.equal(handlers.length, 1, "exactly one pre-execute fallback listener");
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    // No gate for this agent (no agent/created on the probe ctx): the
    // fallback wraps guardDecision, so an unreleased family reads as deny
    // with the loading reason — the wrapper shape, not just the decision.
    const decision = handlers[0]({ name: "sftp_list", agent }, () => "next");
    assert.deepEqual(decision, { kind: "deny", reason: REASON_LOADING });
    // A call the guard does not refuse falls through to next().
    const passed = handlers[0]({ name: "ssh_exec", agent }, () => "next");
    assert.equal(passed, "next");
  } finally {
    controller.dispose();
  }
});

test("T8b: a throwing ctx.tools.guard does not take the first door down", async () => {
  const { ctx, agents } = makeCtx({ guardThrows: true });
  const service = makeService();
  const events = [];
  service.usageLog = { record: (event) => { events.push(event); return event; } };
  const controller = initDisclosure({ ctx, service, table: makeTable() });
  try {
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    // The restriction path still works: three packs gated.
    assert.equal(agent.restrictions.length, 3, "restrict is unaffected by the guard-install failure");
    assert.ok(events.some((event) => event.kind === "guard-install-failed"), "the install failure is audited");
  } finally {
    controller.dispose();
  }
});

test("T8c: an internal guard error never throws — the call goes to the first door", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    // Poison the execution object so the decision path throws internally.
    const poisoned = {
      get name() { throw new Error("boom"); },
      agent
    };
    let reason;
    assert.doesNotThrow(() => { reason = controller.guardDecision(poisoned); });
    assert.equal(reason, undefined, "an internal error reads as 'no opinion'");
  } finally {
    controller.dispose();
  }
});

// ── B10 / R11: dispose uninstalls the guard explicitly ──

test("dispose() uninstalls the guard; re-arm installs exactly one", async () => {
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  assert.equal(guards.length, 1);
  controller.dispose();
  assert.equal(guards.length, 0, "the disposer ran — no ghost guard survives");
  // Re-arm (master switch back on) installs a fresh single guard.
  const second = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    assert.equal(guards.length, 1, "re-arm installs exactly one guard");
  } finally {
    second.dispose();
  }
});

// ── B5: the host-hidden probe path (approval-gate helper) ──

test("toolHiddenForCaller reads the host's visibility query and never throws", async () => {
  const { toolHiddenForCaller } = await import("../src/tools/approval-gate.js");
  const agent = makeAgent();
  const ctx = { tools: { get: (name, scope) => scope?.ctx?.tools?.__visible?.(name) } };
  assert.equal(toolHiddenForCaller(ctx, { name: "sftp_list", agent }), false, "unrestricted tool is visible");
  // Mount a restriction by hand → the tool becomes hidden.
  agent.ctx.tools.restrict({ deny: ["sftp_list"] });
  assert.equal(toolHiddenForCaller(ctx, { name: "sftp_list", agent }), true, "restricted tool reads as hidden");
  assert.equal(toolHiddenForCaller(ctx, { name: "ssh_exec", agent }), false, "other tools unaffected");
  // Degradations all read as "not hidden".
  assert.equal(toolHiddenForCaller({}, { name: "sftp_list", agent }), false, "no get → no opinion");
  assert.equal(toolHiddenForCaller({ tools: { get: () => { throw new Error("registry down"); } } }, { name: "sftp_list", agent }), false, "throwing get → no opinion");
});

// ── B11: rehide order — state first, synchronous re-mount, persist last ──

test("rehide re-mounts before the persist lands (no both-doors-open window)", async () => {
  const { ctx, agents } = makeCtx();
  // The persist stalls until the test releases it; everything up to the put
  // must already have happened by then. Each stall gets a FRESH gate — a
  // resolved promise would let the next put through silently.
  let releasePut;
  let putGate = new Promise((resolve) => { releasePut = resolve; });
  const table = makeTable();
  const originalPut = table.put.bind(table);
  table.put = async (id, record) => { await putGate; return originalPut(id, record); };
  const controller = initDisclosure({ ctx, service: makeService(), table });
  try {
    const agent = makeAgent();
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    // Release first so the rehide has a released family to take back. The
    // release's own persist ALSO stalls — release it right away.
    const releasing = controller.apply(agent.id, { packs: ["ftp"], action: "release" });
    await settle();
    releasePut();
    await releasing;
    // Now rehide with a FRESHLY stalled persist (new gate).
    putGate = new Promise((resolve) => { releasePut = resolve; });
    const pending = controller.apply(agent.id, { packs: ["ftp"], action: "rehide" });
    await settle();
    // B11's window, observed from the INSIDE: during the stalled put the
    // released state must already be dropped AND the restriction must
    // already be back on. Under the pre-0.7.4 order (persist first) the
    // re-mount is still waiting on the put, so the second assertion goes
    // red — that is the both-doors-open window this test exists to close.
    const describedDuringWindow = await controller.describe(agent.id);
    assert.equal(describedDuringWindow.packs.find((pack) => pack.id === "ftp").released, false, "the released state is already dropped during the persist window");
    const denied = agent.restrictions.filter((entry) => !entry.lifted).flatMap((entry) => entry.deny);
    assert.ok(denied.includes("sftp_list"), "the re-mount happened before the persist completed");
    releasePut();
    const outcome = await pending;
    assert.equal(outcome.ok, true);
  } finally {
    controller.dispose();
  }
});

// ── B6: gateFailures is per session key and surfaced by describe() ──

test("gateFailures counts per session key (T9)", async () => {
  const { ctx, agents } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const broken = makeAgent({ id: "session-99999999-9999-4999-8999-999999999999", restrictDisabled: true });
    agents.byId.set(broken.id, broken);
    ctx.emit("agent/created", { agent: broken, source: "fresh" });
    await settle();
    const described = await controller.describe(broken.id);
    assert.equal(described.gateFailures, 3, "three packs each failed once at enforce time");
    // A second session is unaffected.
    const other = makeAgent({ id: "session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    agents.byId.set(other.id, other);
    ctx.emit("agent/created", { agent: other, source: "fresh" });
    await settle();
    const otherDescribed = await controller.describe(other.id);
    assert.equal(otherDescribed.gateFailures, 0, "the count is per session key");
  } finally {
    controller.dispose();
  }
});

// ── T9c: dispose → re-arm leaves exactly one guard (R11) ──

test("T9c: after dispose + re-init the old guard is gone and only one remains", async () => {
  const { ctx, agents, guards } = makeCtx();
  const first = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  const agent = makeAgent();
  agents.byId.set(agent.id, agent);
  ctx.emit("agent/created", { agent, source: "fresh" });
  await settle();
  assert.equal(guards.length, 1, "one guard while the controller lives");
  first.dispose();
  assert.equal(guards.length, 0, "dispose uninstalled it explicitly");
  // Master switch back on → re-arm in place (the service's disclosureSet path).
  const second = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    assert.equal(guards.length, 1, "re-arm installs exactly one guard — no ghost");
    // The old controller's guardDecision is inert even if something still
    // holds a reference to it.
    assert.equal(first.guardDecision({ name: "sftp_list", agent }), undefined);
  } finally {
    second.dispose();
  }
});

// ── guard reason hygiene (design §5.1.1 hard constraints) ──

test("guard reasons carry no Error prefix, no security wording, no fleet-ops hint", async () => {
  const { ctx, agents, guards } = makeCtx();
  const controller = initDisclosure({ ctx, service: makeService(), table: makeTable() });
  try {
    const agent = makeAgent({ restrictDisabled: true });
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    await settle();
    for (const pack of DISCLOSURE_PACKS) {
      const name = pack.tools[0];
      const reason = guards[0]({ name, agent });
      assert.equal(typeof reason, "string");
      assert.doesNotMatch(reason, /^Error/);
      assert.doesNotMatch(reason, /security policy/i);
      assert.doesNotMatch(reason, /do not retry/i);
      assert.doesNotMatch(reason, /fleet-ops/);
      assert.ok(reason.includes(pack.enLabel.toLowerCase()), `the reason names the family (${pack.id})`);
    }
  } finally {
    controller.dispose();
  }
});

test("normalizeDisclosureSessionId keeps the guard's session keys aligned with persistence", () => {
  assert.equal(normalizeDisclosureSessionId("session-abc"), "abc");
});
