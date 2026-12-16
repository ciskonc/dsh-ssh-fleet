/**
 * v0.7.4 approval-gate tests (design §6.2 T10–T10e): the three fleet
 * tools/pre-execute gates (ssh_terminal_context, sftp_delete,
 * ssh_session_log_read/search) now run a two-stage verdict BEFORE asking
 * anything —
 *   ① pass-through when the host already refuses the call for this agent
 *      (audit hidden-tool-probe, no card);
 *   ② deny-with-reason when the disclosure guard refuses it anyway (no
 *      card, reason identical to the T_guard guard's).
 * Everything else keeps the pre-0.7.4 ask behaviour exactly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerSshSessionTools } from "../src/tools/ssh-session.js";
import { registerSftpTools } from "../src/tools/sftp.js";
import { registerSessionLogTools } from "../src/tools/session-log.js";
import { initDisclosure, DISCLOSURE_PACKS } from "../src/progressive-disclosure.js";

const FTP_PACK = DISCLOSURE_PACKS.find((pack) => pack.id === "ftp");
const reasonUnavailable = (pack) => `The "${pack.enLabel.toLowerCase()}" tool family is not enabled for this conversation, and its availability check did not complete. Contact the operator in the Fleet panel.`;

/** Approval-channel calls observed by the current test (owner detection). */
const approvalCalls = [];

/** A minimal service with a usage-log ring and optional disclosure controller. */
function makeService({ disclosure = undefined } = {}) {
  const events = [];
  return {
    disclosure,
    usageLog: { record: (event) => { events.push(event); return event; } },
    events,
    resolveConnection: (id) => ({ ok: true, connectionId: id ?? "conn1", connection: { host: "192.0.2.10", username: "root" } }),
    resolveExecPolicy: () => ({ mode: "standard", source: "global", allow: [] }),
    connections: new Map(),
    resolveRemoteToolPath: async () => ({ connectionId: "conn1", path: "/tmp/a" }),
    pinResolvedConnection: () => {},
    recordOperatorApproval: () => {},
    trackBorrowedCallStart: () => {},
    finishBorrowedCall: () => {},
    log: () => {}
  };
}

/** Register all three gate modules on one ctx and collect the pre-execute handlers. */
function registerAll(service, { visible = true, getThrows = false, noGet = false } = {}) {
  const gates = [];
  const ctx = {
    tools: {
      register: () => {},
      ...(noGet ? {} : {
        get: (name) => {
          if (getThrows) throw new Error("registry down");
          return visible ? { name } : undefined;
        }
      })
    },
    on: (event, handler) => {
      if (event === "tools/pre-execute") gates.push(handler);
      return () => {};
    },
    get: (name) => (name === "approval" ? { request: async (request) => { approvalCalls.push(request); return "allowed-once"; } } : undefined)
  };
  registerSshSessionTools(ctx, service);
  registerSftpTools(ctx, service);
  registerSessionLogTools(ctx, service);
  return gates;
}

const NEXT = { kind: "next-called" };
const next = () => NEXT;
const execFor = (name, agent = { id: "session-1" }) => ({ name, arguments: { path: "/tmp/a" }, agent, callId: "call-1" });

/**
 * Find the gate handler that owns a tool name by its ANSWER: the owner is
 * the one listener whose answer for this name differs from its answer for a
 * foreign name. Both answers are awaited AND JSON-normalised, because
 * sftp_delete's gate answers with a Promise on both paths and an ask
 * decision only survives comparison after settling. Used in the visible /
 * anomaly states, where no audit is written.
 */
const settleShape = async (value) => {
  const settled = await value;
  if (settled === NEXT || settled === undefined) return settled;
  try { return JSON.stringify(settled); } catch { return String(settled); }
};
const gateOwningByAnswer = async (gates, name) => {
  for (const gate of gates) {
    const foreign = await settleShape(gate(execFor("__foreign__"), next));
    const result = await settleShape(gate(execFor(name), next));
    if (result !== foreign) return gate;
  }
  return undefined;
};

/**
 * sftp_delete's gate resolves its target BEFORE it decides, and the mock's
 * resolveRemoteToolPath answers for every path — so in the visible state its
 * answer for a gated name is a Promise that settles to next() (the preview
 * resolved, the approval channel allowed), identical to a foreign name's.
 * The owner is therefore found by its SIDE EFFECT on the approval channel:
 * only the owning gate calls it for the name it owns.
 */
const gateOwningByApproval = async (gates, name) => {
  for (const gate of gates) {
    const before = approvalCalls.length;
    await gate(execFor(name), next);
    if (approvalCalls.length > before && approvalCalls[approvalCalls.length - 1].toolName === name) return gate;
  }
  return undefined;
};

// ── T10: host-hidden → pass-through + audit, no ask ─────────────────────────

test("T10: a host-hidden gated tool passes through with a hidden-tool-probe audit", async () => {
  for (const name of ["ssh_terminal_context", "sftp_delete", "ssh_session_log_read", "ssh_session_log_search"]) {
    const service = makeService();
    const gates = registerAll(service, { visible: false });
    // In the hidden state EVERY listener answers with next(), so the owner is
    // identified by its side effect: call each gate once and keep the one
    // that wrote the probe audit for this name.
    let owner;
    for (const gate of gates) {
      const before = service.events.filter((event) => event.kind === "hidden-tool-probe").length;
      await gate(execFor(name), next);
      const after = service.events.filter((event) => event.kind === "hidden-tool-probe");
      if (after.length > before && after[after.length - 1].command === name) { owner = gate; break; }
    }
    assert.ok(owner, `${name}: a gate owns this tool`);
    // Exactly one probe audit for the name — and no audits for other names.
    assert.deepEqual(
      service.events.filter((event) => event.kind === "hidden-tool-probe").map((event) => event.command),
      [name],
      `${name}: exactly one hidden-tool-probe audit`
    );
    // The owner's answer for the hidden call is the pass-through sentinel.
    const decision = await owner(execFor(name), next);
    assert.equal(decision, NEXT, `${name}: the hidden call passed through to next()`);
  }
});

// ── T10d: anomaly state → deny directly, approval channel untouched ────────

test("T10d: an anomaly-state gated call denies without ever reaching the approval channel", async () => {
  // A real controller whose guard refuses (restrictDisabled agent).
  const handlers = new Map();
  const agents = { byId: new Map(), list: () => [...agents.byId.values()], get: (id) => agents.byId.get(id) ?? null };
  const guards = [];
  const ctx = {
    tools: {
      register: () => {},
      guard: (fn) => { guards.push(fn); return () => {}; },
      // The agent's own view: everything visible (the restriction failed).
      get: (name) => ({ name })
    },
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    get: (name) => (name === "agents" ? agents : null),
    emit: (event, ...args) => { for (const handler of handlers.get(event) ?? []) handler(...args); }
  };
  const service = makeService();
  const controller = initDisclosure({ ctx, service, table: { get: () => undefined, put: async () => {} } });
  try {
    // An agent whose restrict() throws: fully visible, nothing gated.
    const agent = {
      id: "session-bbbb0001",
      restrictions: [],
      ctx: {
        tools: {
          getAll: () => [],
          restrict: () => { throw new Error("restrict unavailable"); }
        },
        inject: () => {}
      }
    };
    agents.byId.set(agent.id, agent);
    ctx.emit("agent/created", { agent, source: "fresh" });
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    service.disclosure = controller;

    // The three gate modules on a ctx whose visibility query answers from the
    // agent's OWN state (all visible — the anomaly).
    const gates = [];
    const gateCtx = {
      tools: { register: () => {}, get: (name, scope) => (scope === agent ? { name } : undefined) },
      on: (event, handler) => { if (event === "tools/pre-execute") gates.push(handler); return () => {}; },
      get: (name) => (name === "approval" ? { request: async () => { throw new Error("approval channel must not be touched"); } } : undefined)
    };
    registerSshSessionTools(gateCtx, service);
    registerSftpTools(gateCtx, service);
    registerSessionLogTools(gateCtx, service);

    for (const name of ["ssh_terminal_context", "sftp_delete", "ssh_session_log_read", "ssh_session_log_search"]) {
      // The anomaly state answers with deny on EVERY listener that owns the
      // name; identify the owner by its differential answer (foreign names
      // pass through, gated names deny). sftp_delete's gate resolves its
      // preview first but still returns the deny synchronously-shaped object
      // through its async wrapper — the differential comparison holds after
      // awaiting. The family in the reason depends on the tool's pack:
      // ssh_terminal_context / ssh_session_log_* are remote ops, sftp_delete
      // is file transfer.
      const expectedPack = name === "sftp_delete" ? FTP_PACK : DISCLOSURE_PACKS.find((pack) => pack.id === "remote-ops");
      // The differential probe must use the SAME agent as the real call: the
      // gate ctx's visibility query answers {name} only for this agent.
      let owner;
      for (const gate of gates) {
        const foreign = await settleShape(gate({ name: "__foreign__", arguments: {}, agent, callId: "probe" }, next));
        const result = await settleShape(gate({ name, arguments: { path: "/tmp/a" }, agent, callId: "probe" }, next));
        if (result !== foreign) { owner = gate; break; }
      }
      assert.ok(owner, `${name}: a gate owns this tool`);
      const decision = await owner(execFor(name, agent), next);
      assert.deepEqual(decision, { kind: "deny", reason: reasonUnavailable(expectedPack) }, `${name}: denied with the guard's exact reason`);
    }
    // No hidden-tool-probe audit on this path (the host did NOT hide it).
    assert.equal(service.events.filter((event) => event.kind === "hidden-tool-probe").length, 0, "no probe audit when the tool is visible");
  } finally {
    controller.dispose();
  }
});

// ── T10e: normal visible state → ask unchanged ──────────────────────────────

test("T10e: a normally visible gated tool still asks (behaviour unchanged)", async () => {
  for (const name of ["ssh_terminal_context", "sftp_delete", "ssh_session_log_read", "ssh_session_log_search"]) {
    approvalCalls.length = 0;
    const service = makeService();
    const gates = registerAll(service, { visible: true });
    // sftp_delete's gate answers with a settled next() in this mock (its
    // preview resolves and the approval channel allows), so its ownership is
    // detected through the approval-channel side effect; the other three
    // answer with a literal ask and are found by their differential answer.
    const gate = name === "sftp_delete"
      ? await gateOwningByApproval(gates, name)
      : await gateOwningByAnswer(gates, name);
    assert.ok(gate, `${name}: a gate owns this tool`);
    approvalCalls.length = 0;
    const decision = await gate(execFor(name), next);
    if (name === "sftp_delete") {
      // The delete gate's ask travels through the approval channel: with the
      // mock allowing it, the settled answer is next() and the voucher path
      // ran — assert the channel was actually consulted for this tool.
      assert.equal(approvalCalls.length, 1, `${name}: the approval channel was consulted`);
      assert.equal(approvalCalls[0].toolName, "sftp_delete");
    } else {
      assert.equal(decision.kind, "ask", `${name}: still asks when visible and not refused`);
      assert.equal(typeof decision.reason, "string");
    }
  }
});

// ── T10b / T10c: degradations keep the ask behaviour ────────────────────────

test("T10b: get throwing or missing keeps the ask (no opinion either way)", async () => {
  for (const options of [{ getThrows: true }, { noGet: true }]) {
    const service = makeService();
    const gates = registerAll(service, options);
    const gate = await gateOwningByAnswer(gates, "ssh_terminal_context");
    assert.ok(gate, "a gate owns ssh_terminal_context");
    const decision = await gate(execFor("ssh_terminal_context"), next);
    assert.equal(decision.kind, "ask", "the ask survives a throwing or missing get");
  }
});

test("T10c: a 0.2.x-shaped execution (no definition field) still asks when visible", async () => {
  // The r1 design keyed the pass-through on execution.definition === undefined,
  // which is true for EVERY 0.2.x call — all three gates would have closed
  // silently. The v0.7.4 verdict reads the host's visibility query instead.
  const service = makeService();
  const gates = registerAll(service, { visible: true });
  const legacyExec = { name: "ssh_terminal_context", arguments: {}, agent: { id: "session-1" }, callId: "call-1" };
  assert.equal("definition" in legacyExec, false, "the mock really lacks the field");
  const gate = await gateOwningByAnswer(gates, "ssh_terminal_context");
  const decision = await gate(legacyExec, next);
  assert.equal(decision.kind, "ask", "a visible legacy-shaped call still asks");
});

// ── the ssh_exec danger gate: pass-through only, never a guard pre-check ────

test("ssh_exec danger gate passes a hidden call through but keeps its own ask logic", async () => {
  // Hidden ssh_exec (never happens in practice — it is a core tool — but the
  // listener must not register a borrow entry or deny for it).
  const service = makeService();
  const gates = registerAll(service, { visible: false });
  const tracked = [];
  service.trackBorrowedCallStart = (execution) => { tracked.push(execution); };
  const gate = gates[0];
  const decision = await gate(execFor("ssh_exec"), next);
  assert.equal(decision, NEXT, "a hidden ssh_exec passes through");
  assert.deepEqual(tracked, [], "no borrow entry registered for a refused call");
});
