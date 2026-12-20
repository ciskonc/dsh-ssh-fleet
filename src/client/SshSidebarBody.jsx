/**
 * The SSH tab's body in the official right-Sidebar (`sidebar.right.pane.tab`,
 * keyed by this plugin's tab-type id). The Sidebar owns all outer geometry —
 * column width, drag-resize, split, fullscreen, collapse — so this component
 * only fills its pane with the shared workspace and hands it the api face.
 *
 * Lifetime notes:
 * - The Sidebar draws only the ACTIVE tab's body, so switching to the Files
 *   tab unmounts this component. Nothing here disconnects: connections live
 *   host-side, and the workspace's terminal pool keeps every xterm instance
 *   (scrollback included) alive for the next mount.
 * - Mounting is not pane identity. Splitting a single-pane root swaps the
 *   root's `<TabPanel>` for a split `<div>`, which remounts this body; the host
 *   tab id passed down as `viewId` is what keeps the pane's servers across that
 *   remount, and the tab's abort signal distinguishes a vanished tab record.
 * - The Sidebar keeps the panel mounted while collapsed (translated
 *   off-edge), so a collapse with SSH active keeps the workspace's polls and
 *   streams running.
 * - Resize correctness after drag/fullscreen/remount comes from the
 *   workspace's ResizeObserver-driven fit, which re-fits on the first observe
 *   of every fresh mount.
 */
import * as React from "react";
import { SshPanel } from "./SshPanel.jsx";
import { DisclosureStrip } from "./DisclosureStrip.jsx";

const bodyStyles = {
  root: {
    boxSizing: "border-box",
    height: "100%",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    borderRadius: 8,
    overflow: "hidden",
    border: "1px solid var(--dsh-ssh-fleet-border, #262b33)"
  }
};

export function SshSidebarBody({ api, credentials, useTabInfo, sessionId, openOwnerSession, openSettings }) {
  // The seat always injects useTabInfo; the branch keeps the body renderable in
  // a host that registers the tab type without it.
  return useTabInfo === undefined
    ? <div style={bodyStyles.root} data-dsh-ssh-fleet-sidebar-body="true"><SshPanel api={api} credentials={credentials} openSettings={openSettings} /></div>
    : <SidebarPaneBody api={api} credentials={credentials} useTabInfo={useTabInfo} sessionId={sessionId} openOwnerSession={openOwnerSession} openSettings={openSettings} />;
}

/** The chat session id the seat attaches to the tab record, if any. */
const chatSessionIdOf = (tabInfo) => String(tabInfo?.tab?.sessionId ?? tabInfo?.sessionId ?? "");

/**
 * One Sidebar pane. The host tab id — not this component instance — identifies
 * the pane: splitting a single-pane root remounts this body, and the id has to
 * survive that so the pane keeps the servers it already showed. The tab's abort
 * signal reports the record disappearing, which is a different event from a
 * remount and is what releases the pane's connection references.
 */
function SidebarPaneBody({ api, credentials, useTabInfo, sessionId, openOwnerSession, openSettings }) {
  const tabInfo = useTabInfo();
  // props.sessionId is injected by the seat rendering system (official
  // FilesBody contract); the tab record is the fallback when a host omits it.
  const chatSessionId = String(sessionId ?? "") || chatSessionIdOf(tabInfo);
  return (
    <div style={bodyStyles.root} data-dsh-ssh-fleet-sidebar-body="true">
      {/* The workspace declares height:100%, so it gets a flex-sized wrapper
          instead of being a direct sibling of the strip. */}
      <div style={{ flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <SshPanel
          api={api}
          credentials={credentials}
          viewId={tabInfo.tab.id}
          viewSignal={tabInfo.tab.signal}
          chatSessionId={chatSessionId}
          openOwnerSession={openOwnerSession}
          openSettings={openSettings}
        />
      </div>
      <DisclosureStrip api={api} chatSessionId={chatSessionId} />
    </div>
  );
}
