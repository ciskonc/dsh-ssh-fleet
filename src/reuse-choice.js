/**
 * W4 — "a saved server already has a usable connection": let the calling
 * agent decide between a NEW connection and REUSING one.
 *
 * This module holds the pure part of that decision so it can be tested
 * without a service, a transport or a clock:
 *
 *   - collectProfileCandidates(): which live connections of a saved resource
 *     can be reused, who owns them, and the facts the agent needs to choose
 *     (ownership, terminal state, whether the owner is busy, last use).
 *   - decideProfileReuse(): what a call means, given `choice`, an optional
 *     `connection_id` and the candidate list.
 *
 * Two rules shape the whole thing:
 *
 *   1. NO SILENT FALLBACK. Without an explicit choice the caller is told to
 *      choose (kind "choose"); an unknown/foreign connection id is an error
 *      (kind "invalid"), never a quiet "new connection instead".
 *   2. NO SILENT TAKEOVER. Reuse never changes ownership; the caller only
 *      points its default at the adopted connection.
 *
 * The ownership vocabulary mirrors ssh_inspect: "self" / "unowned" / "other",
 * with a short owner label that never carries another conversation's title,
 * command digest or credentials (decision 51).
 */

/** The two choices a caller may make. */
export const REUSE_CHOICE_VALUES = ["new", "reuse"];

/** Whether a connection record is usable right now (live transport). */
export function isLiveConnection(connection) {
  if (connection === undefined || connection === null) return false;
  return connection.dead !== true && connection.closing !== true && connection.connecting !== true;
}

/**
 * The reusable connections of one saved resource.
 *
 * @param {Iterable<object>} connections - live connection records.
 * @param {object} options
 * @param {string} options.profileId - the saved resource.
 * @param {string} options.agentKey - the calling agent.
 * @param {(id: string) => string|null} options.ownerOf - owner of a connection.
 * @param {(owner: string) => string} options.ownerLabelOf - short owner label.
 * @param {(profileId: string) => boolean} options.isRestrictedHost - shared-mode host.
 * @param {(owner: string) => boolean} options.agentWorkingState - owner busy?
 * @param {(id: string) => number|null} options.lastUsedAt - last use stamp.
 * @param {number} [options.now]
 * @returns {Array<object>} candidate descriptors.
 */
export function collectProfileCandidates(connections, {
  profileId,
  agentKey,
  ownerOf,
  ownerLabelOf,
  isRestrictedHost,
  agentWorkingState,
  lastUsedAt,
  now = Date.now()
} = {}) {
  const candidates = [];
  for (const connection of connections ?? []) {
    if (connection === undefined || connection === null) continue;
    // Only connections bound to THIS saved resource are candidates; a
    // connection opened by hand for the same host is a different route.
    if (connection.profileId !== profileId) continue;
    if (!isLiveConnection(connection)) continue;
    const owner = ownerOf(connection.id);
    const ownership = owner === null ? "unowned" : owner === agentKey ? "self" : "other";
    const used = lastUsedAt(connection.id);
    candidates.push({
      connectionId: connection.id,
      ownership,
      owner: ownership === "self" ? "you" : ownership === "unowned" ? "unowned" : ownerLabelOf(owner),
      ownerWorking: owner === null ? null : agentWorkingState(owner) === true,
      restrictedHost: connection.restrictedHost === true || isRestrictedHost(connection.profileId) === true,
      terminalOpen: (connection.sessions?.size ?? 0) > 0,
      ...(used === null || used === undefined ? {} : { lastUsedAgoMs: Math.max(0, now - used) }),
      host: connection.host,
      port: connection.port,
      username: connection.username,
      ...(connection.name !== undefined ? { name: connection.name } : {})
    });
  }
  return candidates;
}

/**
 * What a call means.
 *
 * - "new": open the agent's own new connection (the historical behaviour).
 * - "choose": there are candidates but the caller did not say which path to
 *   take — answer with the candidate list and ask for an explicit choice.
 * - "reuse": adopt one candidate (the descriptor is in `candidate`).
 * - "invalid": the request contradicts itself or names a connection that is
 *   not a candidate — answer with an error that lists the fresh candidates.
 */
export function decideProfileReuse({ choice = null, connectionId = null, candidates = [] } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const askedConnectionId = typeof connectionId === "string" && connectionId !== "" ? connectionId : null;

  if (choice !== null && choice !== undefined && !REUSE_CHOICE_VALUES.includes(choice)) {
    return { kind: "invalid", code: "invalid-reuse-choice", message: "invalid-choice" };
  }
  if (choice === "new" && askedConnectionId !== null) {
    return { kind: "invalid", code: "conflicting-reuse-choice", message: "conflicting-choice" };
  }
  // An explicit "new" is a task of its own: it opens the agent's own
  // connection even when candidates exist.
  if (choice === "new") return { kind: "new" };
  // A connection id alone is an explicit choice: it is equivalent to
  // choice:"reuse" with that id.
  if (askedConnectionId !== null) {
    const candidate = list.find((entry) => entry.connectionId === askedConnectionId) ?? null;
    if (candidate === null) return { kind: "invalid", code: "reuse-target-invalid", message: "invalid-target" };
    return { kind: "reuse", candidate };
  }
  if (choice === "reuse") {
    if (list.length === 0) return { kind: "invalid", code: "no-reusable-connection", message: "no-candidate" };
    if (list.length > 1) return { kind: "invalid", code: "reuse-choice-required", message: "ambiguous-candidates" };
    return { kind: "reuse", candidate: list[0] };
  }
  // No choice at all: with candidates present the caller MUST choose; with
  // none, the historical "open your own connection" path applies.
  if (list.length > 0) return { kind: "choose", candidates: list };
  return { kind: "new" };
}
