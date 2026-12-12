/**
 * Restricted hosts — servers that keep only ONE login session alive.
 *
 * Why this module exists (design: docs/working/v0.7.0_受限主机共用连接_实施方案.md):
 * a second Agent that opens its own connection to such a server does not get
 * a second session — the server drops the older one. The two ways a server
 * behaves are different, and the plugin has to tell them apart:
 *
 *   甲型 (refuses)  the NEW login is rejected outright;
 *   乙型 (squeezes) the NEW login succeeds and the OLDER session is dropped.
 *
 * 乙型 is the common one on routers, NAS boxes and appliances, and it is the
 * case that a "connect failed → therefore restricted" probe can never see,
 * because the connect SUCCEEDS. The squeeze is visible from the other side
 * though: the plugin owns every connection, so when one transport dies it can
 * ask whether a NEWER connection to the same host is still alive. If yes, the
 * server has exactly one session slot and this death was a squeeze.
 *
 * Detection is deliberately conservative. A wrong "restricted" verdict turns
 * ordinary hosts into shared ones, which breaks the isolation decision 41
 * promised (each agent connects on its own). So:
 *
 *   - the automatic verdict is only ever a SUGGESTION (`pending`); it needs an
 *     operator confirmation before the sharing path may use it;
 *   - a server-side error string is attacker-controllable, so the text match
 *     alone never turns sharing on (see the caller in index.js).
 */

import { hostKeyOf } from "./exec-hints.js";

/**
 * How a server words "you already have a session". Matched case-insensitively
 * against the failure text only — never on its own, never to grant anything.
 */
const SESSION_LIMIT_PATTERNS = [
  /maximum number of sessions/i,
  /max\s*sessions/i,
  /too many sessions/i,
  /only one session/i,
  /single session/i,
  /session limit/i,
  /exceeded maxsessions/i,
  /administratively prohibited/i,
  /会话数/i,
  /会话上限/i,
  /只允许一个会话/i,
  /只能(?:有)?一个会话/i
];

/**
 * Whether a connect failure looks like a session-count refusal.
 *
 * @param {string|undefined|null} message - the server's failure text.
 * @returns {boolean} true when the text mentions a session limit.
 */
export function looksLikeSessionLimit(message) {
  const text = String(message ?? "");
  if (text === "") return false;
  return SESSION_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The sharing verdict for one saved resource.
 *
 * `singleSessionHost` is the operator's own tick — it is authoritative and
 * takes effect immediately. `singleSessionDetected` is what the plugin
 * inferred; it stays `pending` until the operator confirms it, because the
 * inference reads a server-controlled string and a hostile server could
 * otherwise downgrade an ordinary host into a shared one.
 *
 * @param {{ singleSessionHost?: boolean, singleSessionDetected?: boolean }|undefined|null} profile
 * @returns {{ restricted: boolean, source: "manual"|"detected"|"none", pending: boolean }}
 *   - `restricted: true` — sharing may be used.
 *   - `pending: true`   — detected but unconfirmed; sharing must NOT be used
 *                         yet, the panel asks the operator first.
 */
export function restrictedHostState(profile) {
  if (profile?.singleSessionHost === true) return { restricted: true, source: "manual", pending: false };
  if (profile?.singleSessionDetected === true) return { restricted: false, source: "detected", pending: true };
  return { restricted: false, source: "none", pending: false };
}

/**
 * The live connection of one saved resource that another agent could share.
 *
 * Same conditions as the panel's reuse helper (profile-connection.js): a
 * connection that is still handshaking, dying or closing is not shareable.
 * Unlike that helper this one ignores any "reuse" switch — the sharing path
 * decides for itself.
 *
 * @param {Iterable<{ profileId?: string, dead?: boolean, closing?: boolean, connecting?: boolean }>} connections
 * @param {string|undefined|null} profileId
 * @returns {object|null} the shareable connection, or null.
 */
export function findRestrictedHostConnection(connections, profileId) {
  if (profileId === undefined || profileId === null) return null;
  for (const connection of connections ?? []) {
    if (connection === undefined || connection === null) continue;
    if (connection.profileId !== profileId) continue;
    if (connection.dead === true || connection.closing === true || connection.connecting === true) continue;
    return connection;
  }
  return null;
}

/** How long a connection may live before its death can be called a squeeze. */
export const SQUEEZE_WINDOW_MS = 60_000;

/**
 * Whether one transport death was caused by a newer connection to the same
 * host taking the only session slot.
 *
 * The evidence has to line up on all four points, otherwise an ordinary
 * network drop on a long-lived connection would mark the host as restricted:
 *
 *  1. a peer on the SAME host key (user + host + port) is still alive;
 *  2. that peer is NEWER than the connection that died (the newcomer
 *     squeezed the old one out, not the other way round);
 *  3. the dead connection was young (it had just been established, so the
 *     session slot it lost was a fresh login);
 *  4. the death was not requested locally (`closing`).
 *
 * @param {object} connection - the connection that just lost its transport.
 * @param {Iterable<object>} peers - every other live connection.
 * @param {{ now?: number }} options
 * @returns {{ squeezed: boolean, peer: object|null }}
 */
export function detectPeerSqueeze(connection, peers, { now = Date.now() } = {}) {
  if (connection === undefined || connection === null) return { squeezed: false, peer: null };
  if (connection.closing === true) return { squeezed: false, peer: null };
  const createdAt = Number.isFinite(connection.createdAt) ? connection.createdAt : null;
  if (createdAt === null) return { squeezed: false, peer: null };
  if (now - createdAt > SQUEEZE_WINDOW_MS) return { squeezed: false, peer: null };
  const key = hostKeyOf(connection);
  for (const peer of peers ?? []) {
    if (peer === undefined || peer === null) continue;
    if (peer.id === connection.id) continue;
    if (peer.dead === true || peer.closing === true) continue;
    if (hostKeyOf(peer) !== key) continue;
    const peerCreatedAt = Number.isFinite(peer.createdAt) ? peer.createdAt : null;
    if (peerCreatedAt === null) continue;
    if (peerCreatedAt <= createdAt) continue;
    return { squeezed: true, peer };
  }
  return { squeezed: false, peer: null };
}
