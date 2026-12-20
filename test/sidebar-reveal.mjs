// The v0.7.6 jump-reveal: after uiWorkspace.openSession switches conversations,
// the SSH tab of the TARGET conversation must be opened/focused and the column
// expanded — never acting on the session being left. `mounted` changes before
// React renders the switch, so the reveal waits for it to reach the target.
// Driven here with a mock controller and a fake clock (no DOM, no timers).
import assert from "node:assert/strict";
import { revealSshTabAfterJump } from "../src/client/sidebar-reveal.js";

const TARGET = "session-target-0001";
const OTHER = "session-other-0002";

/** A mock right-Sidebar controller recording what the reveal asked of it. */
function mockSidebar(readMounted, { expanded = false } = {}) {
  const calls = { openTab: [], toggleExpanded: 0 };
  return {
    calls,
    mounted: { getSnapshot: () => readMounted() },
    openTab: (kind) => { calls.openTab.push(kind); },
    isExpanded: () => expanded.value,
    toggleExpanded: () => { calls.toggleExpanded += 1; expanded.value = true; }
  };
}

/** A fake clock: schedule() queues, run() drains in time order. */
function fakeClock() {
  let t = 0;
  const pending = [];
  return {
    now: () => t,
    schedule: (fn, ms) => { pending.push({ fn, at: t + ms }); },
    run: () => {
      let guard = 0;
      while (pending.length > 0 && guard < 10000) {
        guard += 1;
        pending.sort((a, b) => a.at - b.at);
        const item = pending.shift();
        t = Math.max(t, item.at);
        item.fn();
      }
    }
  };
}

// ── mounted already the target: open immediately, expand when collapsed ──
{
  const clock = fakeClock();
  const expanded = { value: false };
  const sidebar = mockSidebar(() => TARGET, { expanded });
  revealSshTabAfterJump(sidebar, TARGET, { kind: "ssh", ...clock });
  assert.deepEqual(sidebar.calls.openTab, ["ssh"], "an already-mounted target opens its SSH tab at once");
  assert.equal(sidebar.calls.toggleExpanded, 1, "a collapsed column is expanded");
  assert.equal(expanded.value, true);
}

// ── mounted already the target and expanded: open but do NOT collapse ──
{
  const clock = fakeClock();
  const expanded = { value: true };
  const sidebar = mockSidebar(() => TARGET, { expanded });
  revealSshTabAfterJump(sidebar, TARGET, { kind: "ssh", ...clock });
  assert.deepEqual(sidebar.calls.openTab, ["ssh"]);
  assert.equal(sidebar.calls.toggleExpanded, 0, "an expanded column is left alone (toggle would collapse it)");
}

// ── mounted arrives later: poll until it does, then open ──
{
  const clock = fakeClock();
  let mountedValue = OTHER;
  const sidebar = mockSidebar(() => mountedValue, { expanded: { value: false } });
  // Flip the mount once the clock passes 100ms (mid-poll).
  const realSchedule = clock.schedule;
  clock.schedule = (fn, ms) => {
    realSchedule(fn, ms);
    realSchedule(() => { mountedValue = TARGET; }, 0);
  };
  revealSshTabAfterJump(sidebar, TARGET, { kind: "ssh", ...clock });
  assert.deepEqual(sidebar.calls.openTab, [], "nothing opens while the old session is still mounted");
  clock.run();
  assert.deepEqual(sidebar.calls.openTab, ["ssh"], "the tab opens once mounted reaches the target");
}

// ── mounted never reaches the target: give up without opening ──
{
  const clock = fakeClock();
  const sidebar = mockSidebar(() => OTHER, { expanded: { value: false } });
  revealSshTabAfterJump(sidebar, TARGET, { kind: "ssh", timeoutMs: 300, ...clock });
  clock.run();
  assert.deepEqual(sidebar.calls.openTab, [], "a jump that never lands opens nothing (no acting on the stale session)");
  assert.equal(sidebar.calls.toggleExpanded, 0);
}

// ── degenerate inputs are inert ──
{
  const clock = fakeClock();
  const sidebar = mockSidebar(() => TARGET);
  revealSshTabAfterJump(sidebar, "", { kind: "ssh", ...clock });
  revealSshTabAfterJump(sidebar, null, { kind: "ssh", ...clock });
  revealSshTabAfterJump(null, TARGET, { kind: "ssh", ...clock });
  assert.deepEqual(sidebar.calls.openTab, []);
}

// ── a throwing controller is absorbed, not propagated ──
{
  const clock = fakeClock();
  const sidebar = {
    mounted: { getSnapshot: () => TARGET },
    openTab: () => { throw new Error("sidebar gone"); },
    isExpanded: () => false,
    toggleExpanded: () => {}
  };
  assert.doesNotThrow(() => revealSshTabAfterJump(sidebar, TARGET, { kind: "ssh", ...clock }));
}

console.log("revealSshTabAfterJump: immediate / expanded-guard / late mount / timeout / inert / throwing all passed");
