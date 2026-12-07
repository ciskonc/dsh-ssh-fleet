// pickDefaultTarget unit tests — the 0.6.2 deadlock regression suite.
//
// Before 0.6.2, "set as default connection" required exactly ONE root
// conversation that looked busy to the fleet working-probe. A thinking or
// searching agent runs no fleet tool while it works, so the probe saw zero
// running agents and the panel answered with a dead-end error message — the
// operator was locked out exactly when the agent was busy. 0.6.2 replaced
// that with an explicit picker and 0.6.3 extracted the decision into this
// pure function (src/client/default-target.js) so the contract is pinned
// where it can never quietly erode again:
//   - zero root conversations at all  → "empty" (honest, not an error);
//   - exactly one RUNNING root        → "auto" (point without asking);
//   - anything else (zero running, or several running) → "picker" carrying
//     every ROOT (subagents excluded; idle conversations included, because
//     pointing is not using — the borrow flow still gates the agent's call).
import test from "node:test";
import assert from "node:assert/strict";
import { pickDefaultTarget } from "../src/client/default-target.js";

const agent = (overrides = {}) => ({
  agentKey: "agent-default00",
  label: "agent-default00",
  isSubagent: false,
  running: false,
  ...overrides
});

test("undefined roster → empty", () => {
  assert.deepEqual(pickDefaultTarget(undefined), { mode: "empty" });
});

test("no conversations at all → empty", () => {
  assert.deepEqual(pickDefaultTarget([]), { mode: "empty" });
});

test("only subagents → empty (subagents never receive a default connection)", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-sub1", isSubagent: true, running: true }),
    agent({ agentKey: "agent-sub2", isSubagent: true })
  ]);
  assert.equal(decision.mode, "empty");
});

test("exactly one running root → auto, pointing at it", () => {
  const worker = agent({ agentKey: "agent-worker1", running: true });
  const decision = pickDefaultTarget([worker]);
  assert.equal(decision.mode, "auto");
  assert.equal(decision.agent.agentKey, "agent-worker1");
});

test("one running root among idle siblings → auto, picking the running one", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-idle1" }),
    agent({ agentKey: "agent-worker2", running: true }),
    agent({ agentKey: "agent-idle2" })
  ]);
  assert.equal(decision.mode, "auto");
  assert.equal(decision.agent.agentKey, "agent-worker2");
});

test("a running SUBAGENT does not make the auto-pick (the root stays the target holder)", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-root-idle" }),
    agent({ agentKey: "agent-sub-busy", isSubagent: true, running: true })
  ]);
  assert.equal(decision.mode, "picker");
  assert.deepEqual(decision.agents.map((entry) => entry.agentKey), ["agent-root-idle"]);
});

test("single idle root → picker (0.6.2 contract: the operator decides, no dead-end error)", () => {
  const decision = pickDefaultTarget([agent({ agentKey: "agent-only1" })]);
  assert.equal(decision.mode, "picker");
  assert.deepEqual(decision.agents.map((entry) => entry.agentKey), ["agent-only1"]);
});

test("several running roots → picker carrying the full root roster", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-run1", running: true }),
    agent({ agentKey: "agent-run2", running: true })
  ]);
  assert.equal(decision.mode, "picker");
  assert.deepEqual(decision.agents.map((entry) => entry.agentKey), ["agent-run1", "agent-run2"]);
});

test("all idle roots → picker (idle conversations are valid targets)", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-idlea" }),
    agent({ agentKey: "agent-idleb" })
  ]);
  assert.equal(decision.mode, "picker");
  assert.equal(decision.agents.length, 2);
});

test("picker roster never contains subagents", () => {
  const decision = pickDefaultTarget([
    agent({ agentKey: "agent-roota", running: true }),
    agent({ agentKey: "agent-subx", isSubagent: true, running: true }),
    agent({ agentKey: "agent-rootb", running: true })
  ]);
  assert.equal(decision.mode, "picker");
  assert.deepEqual(
    decision.agents.map((entry) => entry.agentKey),
    ["agent-roota", "agent-rootb"]
  );
});
