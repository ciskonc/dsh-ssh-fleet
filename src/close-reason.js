/**
 * W1 — the closed vocabulary of WHY a connection went away.
 *
 * Before this module every teardown looked the same in the usage log: the
 * single `connection-lost` event was written by `disconnect()` as well as by
 * the transport-loss path, so an operator's own close, a reclaim, a rollback
 * and a real outage were indistinguishable. The kind stays `connection-lost`
 * (old consumers keep working) and the NEW optional `reason` says which of
 * the closed reasons it was.
 *
 * `transport-lost` is the ONLY failure class. Every other value is a
 * deliberate teardown and must never be read as an outage:
 *   - operator           the panel closed the connection
 *   - agent              an Agent called ssh_disconnect
 *   - profile            the resource page closed every connection of a server
 *   - reclaim-idle       the idle reclaim took it
 *   - reclaim-owner-ended the owner's conversation ended and took it
 *   - rollback           a failed setup rolled the connection back
 *   - cleanup            a temporary/batch connection was torn down
 *
 * The vocabulary is closed on purpose: a caller that misspells a reason gets
 * it dropped (`normalizeCloseReason`), so the stored records can never grow a
 * second, conflicting set of words.
 */
import { t } from "./i18n/core.js";

export const CLOSE_REASON_TRANSPORT_LOST = "transport-lost";
export const CLOSE_REASON_OPERATOR = "operator";
export const CLOSE_REASON_AGENT = "agent";
export const CLOSE_REASON_PROFILE = "profile";
export const CLOSE_REASON_RECLAIM_IDLE = "reclaim-idle";
export const CLOSE_REASON_RECLAIM_OWNER_ENDED = "reclaim-owner-ended";
export const CLOSE_REASON_ROLLBACK = "rollback";
export const CLOSE_REASON_CLEANUP = "cleanup";

/** The whole closed vocabulary, in a stable order. */
export const CLOSE_REASONS = Object.freeze([
  CLOSE_REASON_TRANSPORT_LOST,
  CLOSE_REASON_OPERATOR,
  CLOSE_REASON_AGENT,
  CLOSE_REASON_PROFILE,
  CLOSE_REASON_RECLAIM_IDLE,
  CLOSE_REASON_RECLAIM_OWNER_ENDED,
  CLOSE_REASON_ROLLBACK,
  CLOSE_REASON_CLEANUP
]);

/** Whether a value belongs to the closed close-reason vocabulary. */
export function isCloseReason(value) {
  return typeof value === "string" && CLOSE_REASONS.includes(value);
}

/**
 * The reason a stored event carries, or null when it is missing/unknown.
 * Records written before W1 have no reason: they read as "unknown", never
 * as a silent "operator" or "cleanup".
 */
export function normalizeCloseReason(value) {
  return isCloseReason(value) ? value : null;
}

/**
 * The close reason of a reclaim. The reclaim's own trigger decides which of
 * the two reclaim reasons it is; any other trigger is still a deliberate
 * teardown, so it falls back to the generic cleanup reason (never to
 * `transport-lost` — a reclaim never is a fault).
 */
export function reclaimCloseReason(reason) {
  if (reason === "owner-ended") return CLOSE_REASON_RECLAIM_OWNER_ENDED;
  if (reason === "idle") return CLOSE_REASON_RECLAIM_IDLE;
  return CLOSE_REASON_CLEANUP;
}

/**
 * The transport-loss details that may ride along in `source`. Only these
 * fixed tokens are allowed — a raw error message never reaches the log, so
 * the panel can name the failure without leaking anything from the wire.
 *
 * This list is the SINGLE source of truth: every token
 * `transportCloseSource` can return is declared here (the generic "error"
 * fallback included, so the declared set and the possible set cannot drift
 * apart). The ssh2 tokens (ERR_SOCKET_*) are what ssh2 actually raises when
 * the peer closes, times out or drops the socket mid-handshake.
 */
export const TRANSPORT_CLOSE_SOURCES = Object.freeze([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EAI_AGAIN",
  "EPIPE",
  "ENOTFOUND",
  "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_TIMEOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ERR_SOCKET_PREMATURE_CLOSE",
  "timeout",
  "close",
  "peer-squeeze",
  // The generic fallback: an error arrived but carried no known token.
  "error"
]);

/**
 * Derive the whitelisted detail token for a transport loss. `error` is only
 * inspected for its `code` / `level`; its message is never read.
 */
export function transportCloseSource(error, { squeezed = false } = {}) {
  if (squeezed === true) return "peer-squeeze";
  const code = typeof error?.code === "string" ? error.code : "";
  if (TRANSPORT_CLOSE_SOURCES.includes(code)) return code;
  if (error?.level === "client-timeout") return "timeout";
  return error ? "error" : "close";
}

/**
 * The Chinese label of a close reason (the panel's "为什么断开" column).
 * A missing or unknown reason reads as unknown — never as a fault.
 */
export function closeReasonLabel(reason) {
  switch (normalizeCloseReason(reason)) {
    case CLOSE_REASON_TRANSPORT_LOST: return t("传输中断或对端断开");
    case CLOSE_REASON_OPERATOR: return t("操作者手动关闭");
    case CLOSE_REASON_AGENT: return t("Agent 主动断开");
    case CLOSE_REASON_PROFILE: return t("资源页批量断开");
    case CLOSE_REASON_RECLAIM_IDLE: return t("空闲回收断开");
    case CLOSE_REASON_RECLAIM_OWNER_ENDED: return t("归属结束回收断开");
    case CLOSE_REASON_ROLLBACK: return t("连接失败回滚");
    case CLOSE_REASON_CLEANUP: return t("临时连接清理");
    default: return t("原因未知");
  }
}
