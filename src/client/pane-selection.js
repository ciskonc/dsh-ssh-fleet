/**
 * Which servers each Sidebar pane shows. A split pane is a sibling React tree
 * over one shared host-side connection list, so this cannot be React state:
 * the dock kit renders a single-pane root as a `<TabPanel>` and a split root as
 * a `<div>`, so splitting swaps the element type at the root and REMOUNTS the
 * body. Per-instance state is lost there (the pane's server tabs vanished) and a
 * per-instance random pane id leaks a reference, which suppressed the final
 * disconnect.
 *
 * A view is therefore identified by the host's own tab id, which survives that
 * remount and disappears exactly when the tab does, and every view's state
 * lives in this module-level store. Reference counting answers one question:
 * after this view drops a connection, does any other view still show it?
 */

/**
 * Fallback view id for a degenerate host that registers the tab type without
 * handing the body a `useTabInfo`: one view for the whole page lifetime.
 */
export const DEFAULT_VIEW_ID = "default";

/** The pane's selection over its own visible connections. */
export function resolvePaneActiveConnection(connections, preferredConnectionId) {
  if (connections.some((connection) => connection.connectionId === preferredConnectionId)) return preferredConnectionId;
  return connections[0]?.connectionId ?? null;
}

/** Hide unavailable transports while retaining their pane membership for recovery. */
export function visiblePaneConnections(connections, connectionIds) {
  return connections.filter((connection) => connection.connected !== false && connectionIds.includes(connection.connectionId));
}

/**
 * A view with no recorded state yet: a freshly split pane shows nothing. The
 * frozen sentinel is returned unchanged for every unknown view so a pane can
 * read it through `useSyncExternalStore` without looping.
 */
const NO_VIEW = Object.freeze({ connectionIds: [], activeConnectionId: null });

/** viewId → { connectionIds, activeConnectionId }; survives body remounts. */
const views = new Map();
/** connectionId → Set<viewId> that currently show it. */
const references = new Map();
/** viewId → the pane is mounted (it may show nothing yet). */
const liveViews = new Set();
/** viewId → the chat session the pane belongs to ("" when the host gave none). */
const viewSessions = new Map();
/** viewId → Set<connectionId> hidden from this view's read-only tabs (v0.7.6 middle-click hide). */
const hiddenForeign = new Map();
const listeners = new Set();
/** Bumped whenever a pane→session binding changes (see paneForeignRevision). */
let foreignRevision = 0;

function emit() {
  for (const listener of listeners) listener();
}

/** Subscribe a pane's render to any view change. */
export function subscribePaneSessions(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * This view's visible connections and selection, or the empty view. The object
 * identity is the render snapshot: unchanged for an unchanged view (so a pane
 * reading it through `useSyncExternalStore` never loops) and replaced on every
 * real change.
 */
export function viewSession(viewId) {
  return views.get(viewId) ?? NO_VIEW;
}

/** Views are replaced, never mutated, so a pane's snapshot identity tracks changes. */
function setView(viewId, view) {
  views.set(viewId, view);
  emit();
}

function addReference(viewId, connectionId) {
  let viewIds = references.get(connectionId);
  if (viewIds === undefined) {
    viewIds = new Set();
    references.set(connectionId, viewIds);
  }
  viewIds.add(viewId);
}

/** Returns true when this was the connection's last visible view. */
function removeReference(viewId, connectionId) {
  const viewIds = references.get(connectionId);
  if (viewIds === undefined || !viewIds.delete(viewId)) return false;
  if (viewIds.size > 0) return false;
  references.delete(connectionId);
  return true;
}

/** Whether any view still shows any connection. */
export function anyViewShowsConnections() {
  for (const view of views.values()) {
    if (view.connectionIds.length > 0) return true;
  }
  return false;
}

/** Show `connectionId` in this view and select it. */
export function openInView(viewId, connectionId) {
  liveViews.add(viewId);
  const view = viewSession(viewId);
  if (view.connectionIds.includes(connectionId)) {
    if (view.activeConnectionId === connectionId) return;
    setView(viewId, { ...view, activeConnectionId: connectionId });
    return;
  }
  // v0.7.6: explicitly opening a connection clears any read-only hide left on
  // it — showing it on purpose outranks having hidden it by accident.
  unhideForeign(viewId, connectionId);
  addReference(viewId, connectionId);
  setView(viewId, {
    connectionIds: [...view.connectionIds, connectionId],
    activeConnectionId: connectionId
  });
}

/**
 * v0.7.6: hide one connection from this view's READ-ONLY tabs without touching
 * its host session — the foreign tab's middle-click. The owner's connection
 * keeps running for everyone; only this pane stops showing it as a read-only
 * tab. `openInView` un-hides it. Bumps the foreign revision so a pane already
 * subscribed to it re-renders (its own view snapshot is identity-stable).
 * @returns true when this view had not hidden it before.
 */
export function hideForeignInView(viewId, connectionId) {
  const hidden = hiddenForeign.get(viewId) ?? new Set();
  if (hidden.has(connectionId)) return false;
  hidden.add(connectionId);
  hiddenForeign.set(viewId, hidden);
  foreignRevision += 1;
  emit();
  return true;
}

/** Whether this view hides `connectionId` from its read-only tabs. */
export function isForeignHiddenInView(viewId, connectionId) {
  return hiddenForeign.get(viewId)?.has(connectionId) === true;
}

/** Drop one connection from a view's hide set (openInView). */
function unhideForeign(viewId, connectionId) {
  const hidden = hiddenForeign.get(viewId);
  if (hidden === undefined || !hidden.delete(connectionId)) return;
  if (hidden.size === 0) hiddenForeign.delete(viewId);
  foreignRevision += 1;
}

/**
 * Show `connectionId` in this view as a background tab. The operator's
 * selection is kept: a connection an agent opened in the background appears
 * beside the terminal the operator is watching, not in front of it (decision
 * 8). Only a view that shows nothing else selects the new tab, since there is
 * nothing to take the selection away from. Revealing a connection the view
 * already shows is a no-op — a re-announcement after a page reload must not
 * pull the selection either.
 */
export function revealInView(viewId, connectionId) {
  liveViews.add(viewId);
  const view = viewSession(viewId);
  if (view.connectionIds.includes(connectionId)) return;
  addReference(viewId, connectionId);
  setView(viewId, {
    connectionIds: [...view.connectionIds, connectionId],
    activeConnectionId: view.activeConnectionId ?? connectionId
  });
}

/** Select an already-visible connection without changing the visible set. */
export function selectInView(viewId, connectionId) {
  const view = viewSession(viewId);
  if (view.activeConnectionId === connectionId) return;
  setView(viewId, { ...view, activeConnectionId: connectionId });
}

/**
 * Hide one server tab from this view.
 * @returns true when no view shows that connection any more, so its host
 * session can be disconnected; false while another pane still shows it.
 */
export function closeInView(viewId, connectionId) {
  const view = viewSession(viewId);
  const remaining = view.connectionIds.filter((id) => id !== connectionId);
  if (remaining.length === view.connectionIds.length) return false;
  const orphaned = removeReference(viewId, connectionId);
  setView(viewId, {
    connectionIds: remaining,
    activeConnectionId: view.activeConnectionId === connectionId
      ? remaining[0] ?? null
      : view.activeConnectionId
  });
  return orphaned;
}

/** Drop connections the host no longer reports (closed remotely or by another pane). */
export function reconcileViews(connections) {
  const live = new Set(connections.map((connection) => connection.connectionId));
  // W2: a connection the host no longer reports is gone for good — its
  // record was cleaned up (the grace window expired) or it was closed. The
  // pending "it was dead, restore it when it recovers" note dies with it,
  // so nothing can resurrect a connection that no longer exists.
  for (const connectionId of [...deferredDead.keys()]) {
    if (!live.has(connectionId)) deferredDead.delete(connectionId);
  }
  for (const [viewId, view] of [...views]) {
    const remaining = view.connectionIds.filter((connectionId) => live.has(connectionId));
    const selectionGone = view.activeConnectionId !== null && !live.has(view.activeConnectionId);
    if (remaining.length === view.connectionIds.length && !selectionGone) continue;
    for (const connectionId of view.connectionIds) {
      if (!live.has(connectionId)) removeReference(viewId, connectionId);
    }
    setView(viewId, {
      connectionIds: remaining,
      activeConnectionId: selectionGone ? remaining[0] ?? null : view.activeConnectionId
    });
  }
}

/**
 * The view is gone for good (its host tab record disappeared, or the plugin
 * unloaded). Release its references so a later close in another pane can still
 * be recognized as the last one — but never disconnect here: connection
 * lifetime is independent of the view.
 */
export function forgetView(viewId) {
  const view = views.get(viewId);
  viewSessions.delete(viewId);
  hiddenForeign.delete(viewId);
  liveViews.delete(viewId);
  // W2: the pane is gone for good, so its "this connection was dead, restore
  // it when it recovers" notes go with it. Left behind, a later recovery
  // would rebuild a GHOST view for the destroyed pane — and the reference it
  // takes would stop the last real pane's close from disconnecting the
  // connection (an invisible live connection nobody can close).
  for (const [connectionId, owner] of [...deferredDead]) {
    if (owner === viewId) deferredDead.delete(connectionId);
  }
  foreignRevision += 1;
  if (view === undefined) {
    emit();
    return;
  }
  for (const connectionId of view.connectionIds) removeReference(viewId, connectionId);
  views.delete(viewId);
  emit();
}

/**
 * Record which conversation a pane belongs to — the session id the host
 * injects into the Sidebar body (v0.7.3). Read-only tabs (see
 * `foreignPaneConnections`) use it to tell "another conversation's server"
 * from "this conversation's server, shown in my other pane". A pane whose
 * host gave no session id binds "" and shows no read-only tabs at all.
 */
export function bindViewSession(viewId, sessionKey) {
  const next = typeof sessionKey === "string" ? sessionKey : "";
  if (viewSessions.get(viewId) === next) return;
  viewSessions.set(viewId, next);
  foreignRevision += 1;
  emit();
}

/** The session a pane is bound to, or "" while none is known. */
export function sessionKeyOfView(viewId) {
  return viewSessions.get(viewId) ?? "";
}

/** Whether another pane of the SAME conversation is a member of `connectionId`. */
function heldBySameSession(connectionId, viewId, sessionKey) {
  if (sessionKey === "") return false;
  for (const otherViewId of references.get(connectionId) ?? []) {
    if (otherViewId !== viewId && viewSessions.get(otherViewId) === sessionKey) return true;
  }
  return false;
}

/**
 * Connections this pane shows as READ-ONLY tabs (v0.7.3): live connections
 * it is not a member of, minus the ones another pane of the same
 * conversation already shows (a split's second pane still starts empty —
 * requirement 1 above). Nothing here takes a reference: a read-only tab
 * never counts towards "the last view showing this server", so closing
 * tabs and the final disconnect are untouched. Clicking one calls
 * `openInView`, which is when it becomes a member. Empty while the pane's
 * session is unknown: without it the rule could not keep split panes clean.
 */
export function foreignPaneConnections(connections, viewId) {
  const sessionKey = sessionKeyOfView(viewId);
  if (sessionKey === "") return [];
  const view = viewSession(viewId);
  const hidden = hiddenForeign.get(viewId);
  return connections.filter((connection) =>
    connection.connected !== false
    && !view.connectionIds.includes(connection.connectionId)
    && !(hidden?.has(connection.connectionId) === true)
    && !heldBySameSession(connection.connectionId, viewId, sessionKey));
}

/**
 * v0.8.2: the server strip's rows in ONE stable order — the host list's —
 * instead of "members first, read-only tabs after". Clicking a read-only tab
 * makes it a member (openInView); under the two-block layout that moved it
 * from the end of the strip to the end of the member block, so the tab the
 * operator had just clicked jumped to another row. Membership now decides
 * only how a row looks and behaves (dashed edge, no ×), never where it sits.
 *
 * `memberIds` / `readableIds` are the ids of the two already-filtered row
 * lists; both are order-preserving subsets of `connections`, so walking
 * `connections` once yields their union in the host's order.
 */
export function stripRows(connections, memberIds, readableIds) {
  const members = new Set(memberIds);
  const readable = new Set(readableIds);
  const rows = [];
  for (const connection of connections) {
    const id = connection.connectionId;
    if (members.has(id)) rows.push({ connection, foreign: false });
    else if (readable.has(id)) rows.push({ connection, foreign: true });
  }
  return rows;
}

/**
 * Revision of the pane→session bindings. A pane subscribes to it beside its
 * own view snapshot, which is identity-stable and would not re-render when
 * another pane's binding changes what this pane's read-only set is.
 */
export function paneForeignRevision() {
  return foreignRevision;
}

/**
 * connectionId → the view that saw the connection while it was dead.
 *
 * W2: a confirmed-dead connection is not adopted into a view (it must not
 * show up as a tab after a reload), but it is remembered here, so the
 * automatic reconnect inside the grace window can bring the SAME tab back
 * to the SAME pane — same id, no duplicate row.
 */
const deferredDead = new Map();

/**
 * Cold-start recovery. Host-side connections outlive the client registry (a
 * page reload wipes it), and a connection no pane shows cannot be disconnected
 * from the panel. Only while NO view tracks anything does the first mounting
 * view adopt the live list; a pane opened beside a pane that already shows
 * servers deliberately starts empty.
 *
 * W2: a record the host reports as NOT connected (its transport is confirmed
 * dead, or the close is in progress) is skipped here — it must never be
 * adopted into a tab. It is remembered instead (see `deferredDead`), so a
 * reconnect inside the grace window restores it.
 */
export function adoptIntoView(viewId, connections) {
  if (connections.length === 0 || anyViewShowsConnections()) return;
  // The pane is mounted — even when it ends up showing nothing.
  liveViews.add(viewId);
  const connectionIds = [];
  for (const connection of connections) {
    if (connection.connected === false) {
      deferredDead.set(connection.connectionId, viewId);
      continue;
    }
    connectionIds.push(connection.connectionId);
  }
  if (connectionIds.length === 0) return;
  for (const connectionId of connectionIds) addReference(viewId, connectionId);
  setView(viewId, { connectionIds, activeConnectionId: connectionIds[0] ?? null });
}

/**
 * W2: a connection that was dead when this pane cold-started is alive again
 * (the automatic reconnect won the race inside the grace window). It returns
 * to the SAME tab in the SAME pane — the host keeps one record per
 * connection, so the id is unchanged and no duplicate row can appear.
 */
export function adoptRecoveredIntoView(viewId, connections) {
  if (deferredDead.size === 0) return;
  // W2: the pane is gone (its tab was closed, or the plugin unloaded). Its
  // notes die with it: rebuilding a ghost view here would take a reference
  // that no live pane can release, and the last REAL pane's close would no
  // longer disconnect the connection — an invisible live connection.
  if (!liveViews.has(viewId)) {
    for (const [connectionId, owner] of [...deferredDead]) {
      if (owner === viewId) deferredDead.delete(connectionId);
    }
    return;
  }
  for (const connection of connections) {
    if (connection.connected === false) continue;
    const owner = deferredDead.get(connection.connectionId);
    if (owner !== viewId) continue;
    deferredDead.delete(connection.connectionId);
    revealInView(viewId, connection.connectionId);
  }
}

/** Test/plugin-teardown helper. */
export function resetPaneSessions() {
  views.clear();
  references.clear();
  liveViews.clear();
  viewSessions.clear();
  hiddenForeign.clear();
  deferredDead.clear();
  foreignRevision = 0;
  pendingOpens.length = 0;
  emit();
}

/**
 * Connections an outside surface asked a pane to show. The resources page
 * connects servers without owning a pane, so it cannot put a connection into
 * one itself — it queues the request and the first pane to render claims it.
 * Before this queue existed such a connect stayed invisible: panes only ever
 * showed what they had opened themselves (plus cold-start adoption).
 */
const pendingOpens = [];
let pendingRevision = 0;

/**
 * Queue one connection for whichever pane renders next. `select: false` asks
 * for a background tab (see `revealInView`): what an agent connected uses, so
 * the operator's own selection survives. The default selects the tab, which is
 * what the operator's own connect from a surface without a pane expects.
 * @param {{ select?: boolean }} [options]
 */
export function requestPaneOpen(connectionId, { select = true } = {}) {
  pendingOpens.push({ connectionId, select });
  pendingRevision += 1;
  emit();
}

/**
 * Revision of the pending queue. Panes subscribe to it separately from their
 * own view snapshot, which is deliberately identity-stable and so would not
 * re-render just because the queue changed.
 */
export function paneOpenRequestsRevision() {
  return pendingRevision;
}

/**
 * Take every queued request (`{ connectionId, select }`); the first pane to
 * call this owns them.
 * @returns {Array<{ connectionId: string, select: boolean }>}
 */
export function claimPendingOpens() {
  return pendingOpens.splice(0, pendingOpens.length);
}
