/**
 * Which conversation should receive a "set as default connection" click.
 *
 * Extracted from SshPanel.setAsDefaultConnection so the three-way decision is
 * unit-testable (test/default-target.mjs) and the 0.6.2 deadlock stays dead.
 * The old inline code filtered for "the one conversation running a fleet tool"
 * and refused to act when zero or several conversations qualified — but a
 * thinking or searching agent looks idle to that probe, so the operator was
 * locked out exactly when the agent was busy. Whenever the auto-pick is
 * ambiguous, the decision is now handed to the operator through an explicit
 * picker (SshPanel's DefaultTargetPickerDialog); idle conversations are valid
 * targets, because pointing is not using — the borrow flow still gates the
 * agent's next call.
 */

/**
 * @param {Array<{ agentKey: string, label?: string, running?: boolean, isSubagent?: boolean } | undefined | null>} agents
 * @returns {{ mode: "auto", agent: object } | { mode: "picker", agents: Array<object> } | { mode: "empty" }}
 *   - "auto": exactly one root is running — point at it without asking.
 *   - "picker": zero or several running roots — list every root (running
 *     first is NOT done here; the dialog renders the working/idle markers)
 *     and let the operator click one.
 *   - "empty": no root conversations at all — nothing to point at.
 */
export function pickDefaultTarget(agents) {
  const roots = (agents ?? []).filter((agent) => !agent.isSubagent);
  if (roots.length === 0) return { mode: "empty" };
  const runningRoots = roots.filter((agent) => agent.running);
  if (runningRoots.length === 1) return { mode: "auto", agent: runningRoots[0] };
  return { mode: "picker", agents: roots };
}
