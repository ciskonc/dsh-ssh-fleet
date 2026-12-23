/**
 * Module-level UI store for the SSH ops panel: connection list, active
 * connection/session, connection form state, and error status. Surface
 * reveal requests (resources page, agent announcements) flow through the
 * registered surface opener; panes share the rest via useSyncExternalStore.
 */
import { useSyncExternalStore } from "react";
import { requestPaneOpen } from "./pane-selection.js";

let snapshot = {
  connections: [],
  activeConnectionId: null,
  features: null,
  // A settings-page "进入项目" request gives the first mounted SSH pane a
  // starting SFTP directory matching the guarded terminal cd.
  projectTarget: null,
  busy: false,
  error: null,
  // Borrow account book (step two): pending requests need an operator
  // decision (approve/reject); active permissions can be revoked
  // (温和收回). Panes render the request card from this.
  borrowPending: [],
  borrowPermissions: [],
  // Ownership confirm gate (step two F, panel UI added in 0.6.2): profiles
  // whose agent owner survived a plugin restart wait for one click here.
  ownershipPending: []
};

const listeners = new Set();

function set(patch) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function getSshUiSnapshot() {
  return snapshot;
}

export function subscribeSshUi(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSshUi() {
  return useSyncExternalStore(subscribeSshUi, getSshUiSnapshot);
}

export function sshUiSetFeatures(features) {
  set({ features });
}

/**
 * How the current host shows the SSH surface: the official Sidebar focuses
 * its tab. Registered when the Sidebar registration succeeds.
 */
let surfaceOpener = null;

export function sshUiSetSurfaceOpener(opener) {
  surfaceOpener = typeof opener === "function" ? opener : null;
}

/**
 * Ask the host to show the SSH surface. Callers that do not own a pane — the
 * resources page, for one — use this instead of manipulating pane state
 * directly, so a connect from the settings page also reveals the terminal.
 */
export function sshUiRequestSurface() {
  surfaceOpener?.();
}

export function sshUiSetConnections(connections) {
  set({ connections });
}

/**
 * Agent-connected servers must surface themselves (issue #25 real-machine
 * feedback): `ssh_connect_profile` opens transport + session on the host, but
 * nothing else happens on screen — the user had to hunt for the terminal, and
 * a second server never appeared beside the first one. Connections whose list
 * metadata carries `agentRevealId` (a saved-resource request) or `agentSession`
 * (a live agent-opened session) are queued for
 * the pane (a new server tab beside the current ones) and the SSH surface is
 * revealed. The tab is a background one: it never takes the selection away
 * from the terminal the operator is watching (decision 8) — only a pane that
 * shows nothing else selects it. Idempotent per request id for the page
 * lifetime; after a page reload a re-announcement is a no-op for every pane
 * that already shows the connection.
 */
const announcedAgentConnections = new Set();

export function sshUiAnnounceAgentConnections(connections) {
  const fresh = [];
  for (const connection of connections) {
    if (connection?.agentRevealId === undefined && connection?.agentSession !== true) continue;
    const announcementId = connection.agentRevealId ?? "agent-session";
    const key = `${connection.connectionId}:${announcementId}`;
    if (announcedAgentConnections.has(key)) continue;
    announcedAgentConnections.add(key);
    fresh.push(connection.connectionId);
  }
  if (fresh.length === 0) return false;
  for (const connectionId of fresh) requestPaneOpen(connectionId, { select: false });
  sshUiRequestSurface();
  return true;
}

/** Select the active connection (the tab whose terminal/files/tunnels show). */
export function sshUiSetActiveConnection(connectionId) {
  set({ activeConnectionId: connectionId });
}

export function sshUiSetProjectTarget(connectionId, path) {
  set({ projectTarget: connectionId && path ? { connectionId, path } : null });
}

export function sshUiSetBusy(busy) {
  set({ busy });
}

export function sshUiSetError(error) {
  set({ error });
}

// v0.8.1: the message the connection-list poll last wrote. A poll that failed
// once used to leave "无法刷新 SSH 连接列表" on screen forever — the next
// successful poll replaced the list but never the error. The store remembers
// which message is the poll's, so recovery clears exactly that one and an
// action's own error ("转交连接拥有权失败：…") is never wiped by a poll.
let pollError = null;

export function sshUiSetPollError(message) {
  pollError = typeof message === "string" && message !== "" ? message : null;
  set({ error: pollError });
}

export function sshUiClearPollError() {
  if (pollError === null || snapshot.error !== pollError) return;
  pollError = null;
  set({ error: null });
}

/** Replace the borrow account book (pending requests + active grants). */
export function sshUiSetBorrowBook(pending, permissions) {
  set({ borrowPending: Array.isArray(pending) ? pending : [], borrowPermissions: Array.isArray(permissions) ? permissions : [] });
}

/** Replace the ownership-pending rows (profiles awaiting confirm after restart). */
export function sshUiSetOwnershipPending(rows) {
  set({ ownershipPending: Array.isArray(rows) ? rows : [] });
}
