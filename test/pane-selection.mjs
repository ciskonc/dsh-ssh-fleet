// Pane visibility contract for the split Sidebar. The dock kit renders a
// single-pane root as <TabPanel> and a split root as a <div>, so splitting
// remounts the body of the pane that was already there. The pane's servers must
// survive that remount, a genuinely new pane must start empty, and the last
// pane to close a server must be the one that disconnects it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  adoptIntoView,
  anyViewShowsConnections,
  bindViewSession,
  claimPendingOpens,
  closeInView,
  foreignPaneConnections,
  forgetView,
  hideForeignInView,
  isForeignHiddenInView,
  openInView,
  paneForeignRevision,
  paneOpenRequestsRevision,
  reconcileViews,
  requestPaneOpen,
  resetPaneSessions,
  resolvePaneActiveConnection,
  revealInView,
  selectInView,
  sessionKeyOfView,
  subscribePaneSessions,
  visiblePaneConnections,
  viewSession
} from "../src/client/pane-selection.js";

const connections = [{ connectionId: "a" }, { connectionId: "b" }];

// An unavailable transport is hidden, but reappears if it reconnects.
const transportStates = [{ connectionId: "a", connected: true }, { connectionId: "b", connected: false }];
assert.deepEqual(visiblePaneConnections(transportStates, ["a", "b"]).map((item) => item.connectionId), ["a"]);
transportStates[1].connected = true;
assert.deepEqual(visiblePaneConnections(transportStates, ["a", "b"]).map((item) => item.connectionId), ["a", "b"]);

// ── selection helpers ──
assert.equal(resolvePaneActiveConnection(connections, "a"), "a");
assert.equal(resolvePaneActiveConnection(connections, "b"), "b");
assert.equal(resolvePaneActiveConnection(connections, "gone"), "a");
assert.equal(resolvePaneActiveConnection([], "a"), null);

// ── an unknown view is empty: a freshly split pane shows nothing ──
assert.deepEqual(viewSession("new-pane"), { connectionIds: [], activeConnectionId: null });

// ── opening shows and selects the server in that view only ──
resetPaneSessions();
openInView("tab-left", "a");
assert.deepEqual(viewSession("tab-left"), { connectionIds: ["a"], activeConnectionId: "a" });
assert.deepEqual(viewSession("tab-right"), { connectionIds: [], activeConnectionId: null },
  "a second pane must not inherit the first pane's servers");

// ── requirement 1: a new pane beside a busy pane starts empty ──
adoptIntoView("tab-right", connections);
assert.deepEqual(viewSession("tab-right"), { connectionIds: [], activeConnectionId: null },
  "adoption only ever recovers a cold registry, never a live pane");

// ── the split remount: same view id, state restored, references not doubled ──
// The dock kit unmounts and remounts this body, so the store — not React state —
// is what carries the pane's servers across the split. Re-running the open path
// on remount must stay idempotent instead of adding a second reference.
openInView("tab-left", "a");
assert.deepEqual(viewSession("tab-left").connectionIds, ["a"], "the pane keeps the server it had");
assert.equal(closeInView("tab-left", "a"), true,
  "a remount must not leak a reference that would suppress the final disconnect");

// ── requirement 2: two panes on one server ──
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-right", "a");
assert.equal(closeInView("tab-left", "a"), false, "the first close keeps the host session alive");
assert.deepEqual(viewSession("tab-left"), { connectionIds: [], activeConnectionId: null });
assert.deepEqual(viewSession("tab-right"), { connectionIds: ["a"], activeConnectionId: "a" },
  "closing a tab in one pane does not disturb the other pane");
assert.equal(closeInView("tab-right", "a"), true, "the last visible pane disconnects the server");

// ── a pane whose host tab record disappears releases its references ──
// Closing the whole SSH tab must not disconnect (documented lifetime), but it
// must not leave a stale reference that blocks a later disconnect either.
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-right", "a");
forgetView("tab-left");
assert.equal(closeInView("tab-right", "a"), true,
  "a closed view must not keep the connection alive forever");

// ── each pane keeps its own selection over shared servers ──
resetPaneSessions();
openInView("tab-left", "a");
openInView("tab-left", "b");
openInView("tab-right", "b");
selectInView("tab-left", "a");
assert.equal(viewSession("tab-left").activeConnectionId, "a");
assert.equal(viewSession("tab-right").activeConnectionId, "b");

// ── a connection the host dropped leaves every pane ──
reconcileViews([{ connectionId: "b" }]);
assert.deepEqual(viewSession("tab-left").connectionIds, ["b"]);
assert.equal(viewSession("tab-left").activeConnectionId, "b");
assert.deepEqual(viewSession("tab-right").connectionIds, ["b"]);

// ── cold start after a page reload still adopts live connections ──
// Host sessions outlive the browser; without adoption they become zombies no
// pane can disconnect.
resetPaneSessions();
assert.equal(anyViewShowsConnections(), false);
adoptIntoView("tab-left", connections);
assert.deepEqual(viewSession("tab-left"), { connectionIds: ["a", "b"], activeConnectionId: "a" });
assert.equal(anyViewShowsConnections(), true);
adoptIntoView("tab-second", connections);
assert.deepEqual(viewSession("tab-second").connectionIds, [],
  "only a cold registry adopts; a pane opened later starts empty");
adoptIntoView("tab-third", []);
assert.deepEqual(viewSession("tab-third").connectionIds, []);

// ── subscribers are notified so sibling panes re-render ──
// The render snapshot is the view object itself, so its identity must stay put
// for an unchanged view (otherwise useSyncExternalStore would loop) and change
// on every real change.
resetPaneSessions();
let notifications = 0;
const unsubscribe = subscribePaneSessions(() => { notifications += 1; });
const emptySnapshot = viewSession("tab-left");
assert.equal(viewSession("tab-left"), emptySnapshot, "an untouched view keeps its snapshot identity");
openInView("tab-left", "a");
assert.equal(notifications, 1);
const openedSnapshot = viewSession("tab-left");
assert.notEqual(openedSnapshot, emptySnapshot, "a real change replaces the snapshot");
selectInView("tab-left", "a");
assert.equal(notifications, 1, "a no-op selection does not notify");
assert.equal(viewSession("tab-left"), openedSnapshot, "a no-op selection keeps the snapshot");
closeInView("tab-left", "a");
assert.equal(notifications, 2);
assert.notEqual(viewSession("tab-left"), openedSnapshot, "closing replaces the snapshot");
unsubscribe();
openInView("tab-left", "a");
assert.equal(notifications, 2, "an unsubscribed pane stops receiving changes");
resetPaneSessions();

// ── a surface with no pane of its own hands its connect to exactly one pane ──
// The resources page connects servers but owns no pane, so it queues them. If
// every pane claimed the queue the server would appear mirrored everywhere; if
// none did it would never appear at all — which is the bug this replaced.
resetPaneSessions();
const revisionBefore = paneOpenRequestsRevision();
const idleSnapshot = viewSession("tab-left");
requestPaneOpen("x");
assert.notEqual(paneOpenRequestsRevision(), revisionBefore, "queuing advances the revision panes subscribe to");
assert.equal(viewSession("tab-left"), idleSnapshot, "queuing alone does not touch a view snapshot");
assert.deepEqual(claimPendingOpens(), [{ connectionId: "x", select: true }], "the first pane to render claims the connection, and an operator's own request selects it");
assert.deepEqual(claimPendingOpens(), [], "the queue is drained, so a second pane gets nothing");

// Two queued connects both land, and the queue is per-request, not per-pane.
requestPaneOpen("x");
requestPaneOpen("y", { select: false });
assert.deepEqual(claimPendingOpens(), [{ connectionId: "x", select: true }, { connectionId: "y", select: false }]);
assert.deepEqual(claimPendingOpens(), [], "the queue is drained");

// Teardown must not leave a stale request that the next pane would adopt.
requestPaneOpen("z");
resetPaneSessions();
assert.deepEqual(claimPendingOpens(), []);
assert.deepEqual(viewSession("tab-left").connectionIds, []);

console.log("pane selection: split-pane visibility survives remount, new panes start empty, last close disconnects, queued connects land in one pane: passed");

// ── an agent's connection is a background tab (decision 8) ───────────────────
// What an agent connected must show up beside the operator's tabs, but the
// operator's selection stays where it is: a background connect must not yank
// the terminal the operator is watching. Only an empty pane selects the tab,
// because there is nothing to take the selection away from.
resetPaneSessions();
openInView("tab-left", "a");
revealInView("tab-left", "b");
assert.deepEqual(viewSession("tab-left").connectionIds, ["a", "b"], "the agent's connection appears as a tab beside the operator's");
assert.equal(viewSession("tab-left").activeConnectionId, "a", "the operator's selection is untouched");
revealInView("tab-left", "b");
assert.equal(viewSession("tab-left").activeConnectionId, "a", "re-announcing a connection the pane already shows changes nothing");
revealInView("tab-right", "c");
assert.equal(viewSession("tab-right").activeConnectionId, "c", "a pane that showed nothing selects the revealed tab — there was no selection to keep");
revealInView("tab-left", "c");
assert.equal(viewSession("tab-left").activeConnectionId, "a", "a tab may be revealed into a second pane without selecting it there either");
closeInView("tab-left", "a");
assert.equal(viewSession("tab-left").activeConnectionId, "b", "closing the watched tab still falls through to a neighbour");
assert.equal(closeInView("tab-left", "c"), false, "a connection revealed into two panes is not orphaned by closing it in the first");
assert.equal(closeInView("tab-right", "c"), true, "the second pane's close is the last one, so the host may disconnect it");
resetPaneSessions();
assert.deepEqual(viewSession("tab-left").connectionIds, []);

// ── agent-connected servers announce themselves (issue #25) ──────────────────
// ssh_connect_profile opens transport + session host-side; the browser learns
// through list() metadata (agentSession) and must queue the connection for a
// pane and reveal the SSH surface. Announcing is idempotent per connection id
// for the page lifetime — the poll runs every couple of seconds.
{
  const { sshUiAnnounceAgentConnections } = await import("../src/client/store.js");
  resetPaneSessions();
  const listed = [
    { connectionId: "agent-1", agentSession: true },
    { connectionId: "human-1" },
    { connectionId: "agent-2", agentSession: true }
  ];
  assert.equal(sshUiAnnounceAgentConnections(listed), true, "fresh agent connections announce");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: false }, { connectionId: "agent-2", select: false }], "only agent-opened connections are queued, humans never — and as background tabs");
  assert.equal(sshUiAnnounceAgentConnections(listed), false, "re-announcing the same connections is a no-op");
  assert.deepEqual(claimPendingOpens(), [], "the dedupe did not re-queue anything");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentSession: true }]), false, "per-connection memory survives later polls");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-1" }]), true, "a saved-resource request reopens an existing human session");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: false }]);
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-1" }]), false, "the same request is not replayed each poll");
  assert.equal(sshUiAnnounceAgentConnections([{ connectionId: "agent-1", agentRevealId: "request-2" }]), true, "a later request can reopen a closed pane");
  assert.deepEqual(claimPendingOpens(), [{ connectionId: "agent-1", select: false }]);
  resetPaneSessions();
}

// ── v0.7.3: read-only tabs for connections the pane is not a member of ──────
// A conversation that owns nothing used to see "还没有连接" while other
// conversations' connections existed: the agent announcement queue is claimed
// by whichever pane renders first, and adoption only ever recovers a cold
// registry. The pane now lists the rest as read-only tabs — minus whatever
// ANOTHER pane of the same conversation shows, so a split's second pane still
// starts empty (requirement 1) — and never takes a reference for them.
{
  resetPaneSessions();
  const live = [
    { connectionId: "mine", connected: true },
    { connectionId: "theirs", connected: true },
    { connectionId: "operator", connected: true },
    { connectionId: "dead", connected: false }
  ];
  const ids = (list) => list.map((item) => item.connectionId);

  // Without a session binding the rule cannot keep split panes clean → nothing.
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), [], "an unbound pane shows no read-only tabs");
  assert.equal(sessionKeyOfView("pane-b"), "");

  // Conversation B (owns nothing) binds its session: everything live that it is
  // not a member of becomes a read-only tab — including its own connection if
  // another pane claimed it, the other conversation's, and the operator's.
  bindViewSession("pane-b", "session-b");
  const before = paneForeignRevision();
  bindViewSession("pane-b", "session-b");
  assert.equal(paneForeignRevision(), before, "re-binding the same session does not churn every pane");
  bindViewSession("pane-b", "");
  assert.ok(paneForeignRevision() > before, "a real change bumps the revision panes subscribe to");
  bindViewSession("pane-b", "session-b");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["mine", "theirs", "operator"], "live, not a member; a dead transport is hidden");

  // Becoming a member removes it from the read-only set; no reference was taken before.
  openInView("pane-b", "theirs");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["mine", "operator"], "a connection the pane opened is no longer read-only");
  assert.equal(closeInView("pane-b", "theirs"), true, "the pane that opened it is the last one showing it — read-only tabs never counted");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["mine", "theirs", "operator"], "and it is back to read-only after the close");

  // A split of the SAME conversation: the first pane's servers must not shadow the second.
  bindViewSession("pane-b", "session-b");
  openInView("pane-b", "mine");
  bindViewSession("pane-b2", "session-b");
  assert.deepEqual(viewSession("pane-b2").connectionIds, [], "requirement 1 still holds: the second pane is empty");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b2")), ["theirs", "operator"], "and it does not shadow its sibling pane's server either");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["theirs", "operator"], "nor does the first pane shadow the second's (symmetric)");

  // Another CONVERSATION's pane holding a server does not hide it — that is the whole point.
  bindViewSession("pane-a", "session-a");
  openInView("pane-a", "operator");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["theirs", "operator"], "a server shown by another conversation's pane stays visible here as read-only");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-a")), ["mine", "theirs"], "and likewise from that side");

  // Forgetting a pane drops its binding (and its membership), so nothing leaks across reloads.
  forgetView("pane-a");
  assert.equal(sessionKeyOfView("pane-a"), "");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), ["theirs", "operator"], "'operator' is read-only again for pane-b: pane-a no longer holds it");

  // The list may change under the pane (a poll); the rule reads it fresh every call.
  assert.deepEqual(ids(foreignPaneConnections([], "pane-b")), []);
  resetPaneSessions();
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-b")), [], "reset clears every binding");
}

// ── v0.7.6 middle-click hide: a foreign (read-only) tab can be dismissed from
// THIS view without touching the owner's connection; opening it un-hides. ──
{
  const live = [{ connectionId: "own" }, { connectionId: "foreign" }];
  const ids = (list) => list.map((item) => item.connectionId);
  resetPaneSessions();
  bindViewSession("pane-m", "session-m");
  openInView("pane-m", "own");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-m")), ["foreign"], "the foreign connection starts as a read-only tab");

  const before = paneForeignRevision();
  assert.equal(hideForeignInView("pane-m", "foreign"), true, "the first hide reports a change");
  assert.equal(hideForeignInView("pane-m", "foreign"), false, "hiding the same one twice is a no-op");
  assert.ok(paneForeignRevision() > before, "the hide bumps the revision so a subscribed pane re-renders");
  assert.equal(isForeignHiddenInView("pane-m", "foreign"), true);
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-m")), [], "the hidden connection leaves the read-only set");
  assert.deepEqual(viewSession("pane-m").connectionIds, ["own"], "hiding never touches pane membership");

  // Explicitly opening it un-hides it — showing on purpose outranks hiding.
  openInView("pane-m", "foreign");
  assert.equal(isForeignHiddenInView("pane-m", "foreign"), false, "openInView clears the hide");
  assert.deepEqual(ids(foreignPaneConnections(live, "pane-m")), [], "and it is now a member, not read-only");

  // Forgetting the pane drops its hide set too, so nothing leaks across reloads.
  resetPaneSessions();
  bindViewSession("pane-h", "session-h");
  openInView("pane-h", "own");
  hideForeignInView("pane-h", "foreign");
  assert.equal(isForeignHiddenInView("pane-h", "foreign"), true);
  forgetView("pane-h");
  assert.equal(isForeignHiddenInView("pane-h", "foreign"), false, "forgetView drops the hide set");
  resetPaneSessions();
}

// ── v0.8.2: the strip's rows keep the host list's order ─────────────────────
// The strip used to be two blocks — members first, read-only tabs after —
// so clicking a read-only tab (which makes it a member) moved it to the end
// of the member block and the tab jumped to another row. What must hold:
//   - rows come out in the host list's order, members and read-only interleaved;
//   - turning a read-only row into a member changes its flag, never its place;
//   - connections in neither list are absent; nothing listed → no rows.
{
  const { stripRows } = await import("../src/client/pane-selection.js");
  const row = (connectionId) => ({ connectionId, connected: true });
  const connections = [row("A"), row("B"), row("C"), row("D"), row("E")];

  let rows = stripRows(connections, ["A", "C"], ["B", "D"]);
  assert.deepEqual(rows.map(({ connection, foreign }) => `${connection.connectionId}:${foreign ? "ro" : "member"}`),
    ["A:member", "B:ro", "C:member", "D:ro"],
    "rows follow the host list's order with members and read-only interleaved (not members first)");

  // the click that used to move the tab: B becomes a member
  rows = stripRows(connections, ["A", "C", "B"], ["D"]);
  assert.deepEqual(rows.map(({ connection }) => connection.connectionId), ["A", "B", "C", "D"],
    "a read-only tab that became a member stays exactly where it was");
  assert.equal(rows[1].foreign, false, "and is no longer read-only");

  assert.deepEqual(stripRows(connections, [], []), [], "nothing member, nothing readable → no rows");
  assert.deepEqual(stripRows([], ["A"], ["B"]), [], "no host connections → no rows");

  const panel = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(panel, /stripRows\(\s*ui\.connections,\s*paneConnections\.map/, "the strip renders stripRows over the host list");
  assert.equal((panel.match(/\{foreignConnections\.map\(\(/g) ?? []).length, 0, "the read-only block is gone — no second map after the members");
  const stripStart = panel.indexOf('role="tablist"');
  const stripEnd = panel.indexOf("</div>", panel.indexOf("onAuxClose={foreign ? hideForeignTab : closePaneTab}", stripStart));
  const stripBlock = panel.slice(stripStart, stripEnd);
  assert.match(stripBlock, /key=\{conn\.connectionId\}/, "every strip row carries a stable key");
}
