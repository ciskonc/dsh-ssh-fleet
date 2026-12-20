/**
 * v0.7.6: reveal a conversation's SSH tab after jumping to it (the owner
 * badge's "jump" action).
 *
 * The host's `sidebarRight.mounted` names the on-screen Session and changes
 * BEFORE React renders the switch, so acting on it immediately could still hit
 * the session being left. This waits for `mounted` to reach the target —
 * checking first, since it may already be there — and only then opens/focuses
 * the SSH tab there. The column is expanded in the same step: openTab reveals
 * a docked column itself, and a host variant that leaves it collapsed gets one
 * `toggleExpanded` (guarded by isExpanded so a already-expanded column is
 * never collapsed by mistake).
 *
 * Pure and dependency-injected (`sidebarRight`, `schedule`, `now`) so the unit
 * test can drive it with a mock controller and a fake clock.
 */

/**
 * @param {object} sidebarRight - the host's right-Sidebar controller (mounted /
 *   openTab / isExpanded / toggleExpanded).
 * @param {string} sessionId - the conversation the jump is heading to.
 * @param {object} [options]
 * @param {string} [options.kind] - the tab kind to open (the plugin's SSH kind).
 * @param {number} [options.timeoutMs] - give up after this long without a mount.
 * @param {number} [options.pollMs] - polling interval.
 * @param {(fn: Function, ms: number) => unknown} [options.schedule] - timer hook.
 * @param {() => number} [options.now] - clock hook.
 */
export function revealSshTabAfterJump(sidebarRight, sessionId, options = {}) {
  const { timeoutMs = 4000, pollMs = 60, kind = "ssh", schedule = (fn, ms) => setTimeout(fn, ms), now = () => Date.now() } = options;
  if (typeof sessionId !== "string" || sessionId === "" || sidebarRight == null) return;
  const open = () => {
    try {
      sidebarRight.openTab(kind);
      if (!sidebarRight.isExpanded()) sidebarRight.toggleExpanded();
    } catch (error) {
      console.warn("[dsh-ssh-fleet] reveal SSH tab after jump failed:", error?.message ?? error);
    }
  };
  const mountedSession = () => {
    try { return sidebarRight.mounted?.getSnapshot?.(); } catch { return undefined; }
  };
  if (mountedSession() === sessionId) { open(); return; }
  const startedAt = now();
  const tick = () => {
    if (mountedSession() === sessionId) { open(); return; }
    if (now() - startedAt > timeoutMs) return;
    schedule(tick, pollMs);
  };
  tick();
}
