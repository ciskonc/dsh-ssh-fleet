#!/usr/bin/env node
/**
 * Host admission smoke — checks the message this plugin injects into OTHER
 * sessions against the REAL host's session-format v4 row admission.
 *
 * Why this exists (2026-12-09 incident): the dev dependency dsh-llm is
 * 0.1.2-rc.1, whose createUserMessage still accepts the retired `plugin`
 * source wrapper, so every unit test stayed green while the running host
 * 0.2.2-rc.5 refused the borrow-start reminder ("format v4 message requires a
 * producer-owned source kind") and failed the connection owner's session on
 * every later step. Unit tests cannot see that gap — only the host's own
 * admission code can. Run this before a release, next to `npm test`.
 *
 * Usage:
 *   node scripts/host-admission-smoke.mjs             # locates the host from DSH_INSTALL_DIR
 *   node scripts/host-admission-smoke.mjs <pkg-dir>   # explicit @deepseek-ai/dsh-session-format-v3-to-v4 directory
 *
 * Exit codes:
 *   0  pass, or not applicable (the host does not enforce the refusal)
 *   1  the host refuses the fixed source (regression — do not release)
 *   2  the host package could not be located (set DSH_INSTALL_DIR or pass a path)
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import SshOpsService, { BORROW_REMINDER_SOURCE_KIND } from "../src/index.js";

const HOST_PACKAGE = "@deepseek-ai/dsh-session-format-v3-to-v4";

/** Resolve the host admission module from an explicit path or DSH_INSTALL_DIR. */
function locateHostEntry(explicit) {
  if (explicit) return join(explicit, "lib", "index.js");
  if (!process.env.DSH_INSTALL_DIR) return null;
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, "package.json"));
  try {
    return require.resolve(HOST_PACKAGE);
  } catch {
    return null;
  }
}

/**
 * Capture the exact notices the service injects, with the real service code:
 * the borrow-start reminder and the revocation-complete notice (0.6.4). Both
 * go through the same injection path and must carry the same source kind.
 */
function captureNotices() {
  const OWNER = "owner-session-0001";
  const STRANGER = "stranger-session-0001";
  const CONN = "conn-aaaaaaaa";
  const agent = { injected: [], inject(input) { agent.injected.push(input); } };
  const service = Object.create(SshOpsService.prototype);
  service.ctx = { agents: new Map([[OWNER, agent]]) };
  // A connection record, like the real service has: since v0.7.2 the borrow
  // reminder keeps its "already announced" memory on that record.
  service.connections = new Map([[CONN, { id: CONN, sessions: new Set() }]]);
  service.agentScope = () => ({ ownerOf: (id) => (id === CONN ? OWNER : null) });
  service.shortConnectionLabel = () => "aaaa";
  service.notifyOwnerOfBorrow(CONN, STRANGER);
  service.notifyOwnerOfBorrowEnd(CONN, STRANGER);
  return agent.injected;
}

/**
 * Capture the async-queue wake (v0.8.0 step 3d, design §5): the follow-up a
 * contended caller receives when its FIFO turn comes. It travels through
 * agent.followup (a WAKING delivery) but must carry the SAME producer-owned
 * source kind as the inject reminders, or session format v4 would refuse it on
 * the woken agent's next step.
 */
function captureWakeNotice() {
  const TARGET = "wake-target-0001";
  const CONN = "conn-aaaaaaaa";
  const wakes = [];
  const agent = { followup(input) { wakes.push(input); } };
  const service = Object.create(SshOpsService.prototype);
  service.ctx = { agents: new Map([[TARGET, agent]]) };
  service.asyncWakeAt = new Map();
  const record = { ticket: "q-smoke", agentKey: TARGET, connectionId: CONN, seq: 1, deadline: null, tool: "ssh_exec", wakes: 0, state: "queued" };
  const delivered = service.wakeAsyncTicket(record, { now: Date.now() });
  if (delivered !== true) throw new Error("host-admission-smoke: the async wake was not delivered (stub wiring is broken)");
  return wakes;
}

/** One durable inbox row carrying `message`, shaped like the host's own log. */
function inboxRow(message) {
  return { type: "agent/inbox/spliced", seq: 6, time: 1796746616468, data: { target: "next-step", start: 0, inserted: [message] } };
}

function admit(host, message) {
  try {
    host.assertV4RowAdmission(inboxRow(message));
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

const entry = locateHostEntry(process.argv[2]);
if (entry === null) {
  console.error(`host-admission-smoke: could not locate ${HOST_PACKAGE}; set DSH_INSTALL_DIR or pass the package directory`);
  process.exit(2);
}
const host = await import(pathToFileURL(entry).href);
if (typeof host.assertV4RowAdmission !== "function") {
  console.error("host-admission-smoke: the host package does not export assertV4RowAdmission");
  process.exit(2);
}

console.log("host admission smoke");
console.log(`  host package: ${entry}`);

// Self-check: a host that does not refuse the retired wrapper cannot judge
// the fix, so say so instead of reporting a meaningless pass.
// The retired wrapper, assembled indirectly so this negative sample does not
// trip the repo-wide source scan in test/reminders-health.mjs.
// Two admission tiers exist: row admission (assertV4RowAdmission, checked
// here) and the stricter event-level rules a session restore runs, which also
// refuse an empty kind, a non-object source and a non-string kind. The
// reminder this build injects was checked against both in the 0.6.4
// robustness pass; re-check both when touching the reminder's source.
const retired = { role: "user", id: "m-retired", content: [{ type: "text", text: "x" }], source: { kind: ["plugin"].join(""), plugin: "dsh-ssh-fleet" } };
const retiredVerdict = admit(host, retired);
console.log(`  retired wrapper (as shipped in 0.6.3): ${retiredVerdict.ok ? "ADMITTED" : `REFUSED — ${retiredVerdict.reason}`}`);
if (retiredVerdict.ok) {
  console.log("RESULT: NOT APPLICABLE — this host does not enforce the retired-wrapper refusal");
  process.exit(0);
}

const notices = [...captureNotices(), ...captureWakeNotice()];
if (notices.length !== 3) {
  console.error(`host-admission-smoke: the service injected ${notices.length} notices, expected 3 (stub wiring is broken)`);
  process.exit(1);
}
const names = ["borrow-start reminder", "revocation-complete notice", "async-queue wake"];
let failed = false;
notices.forEach((notice, index) => {
  const verdict = admit(host, notice);
  console.log(`  ${names[index]} source kind "${notice.source?.kind}": ${verdict.ok ? "ADMITTED" : `REFUSED — ${verdict.reason}`}`);
  if (notice.source?.kind !== BORROW_REMINDER_SOURCE_KIND) {
    console.error(`RESULT: FAIL — the ${names[index]} carries "${notice.source?.kind}", expected "${BORROW_REMINDER_SOURCE_KIND}"`);
    failed = true;
  }
  if (!verdict.ok) {
    console.error(`RESULT: FAIL — the host refuses the ${names[index]} this build injects; do not release`);
    failed = true;
  }
});
if (failed) process.exit(1);
console.log(`RESULT: PASS — the host admits all ${notices.length} injected notices (source kind "${BORROW_REMINDER_SOURCE_KIND}")`);
