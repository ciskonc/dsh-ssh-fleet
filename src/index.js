/**
 * dsh-ssh-fleet host half: a Typert Remote service named `sshOps` that manages
 * ssh2 connections and PTY shell sessions, streaming output to the browser
 * through long-poll reads. Also registers agent tools (ssh_connect, ssh_exec,
 * ...) so the main conversation can drive the same sessions the panel shows.
 */
import { createTerminalOutput } from "./terminal-output.js";
import { createByteDecoder, normalizeTerminalEncoding, truncateUtf8Head, truncateUtf8Tail } from "./terminal-codec.js";
import { extractCliPrompt, promptReturned, cliPageRequested, stripCliOutput, sanitizeCliCommand } from "./network-cli.js";
import { createHash, randomUUID } from "node:crypto";
import { findReusableProfileConnection } from "./profile-connection.js";
import { collectProfileCandidates, decideProfileReuse } from "./reuse-choice.js";
import { resolveProfileRef, noConnectionGuidance, AUTO_CONNECT_DISABLED_MESSAGE, formatSavedResources } from "./agent-connect.js";
import { agentKeyOf, ancestorsFromHeader, BORROWED_CALL_MAX_AGE_MS, createAgentScope, isAgentKey } from "./agent-scope.js";
import { migrateLegacyStorageDomains } from "./legacy-migration.js";
import net from "node:net";
import ssh2 from "ssh2";
import { Service } from "@deepseek-ai/cordis";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
// Borrow-start reminders (step two F): the same message factory the DSH
// scheduler uses for its own agent.inject deliveries — frozen user messages
// with branded ids, dropped into the owner's inbox WITHOUT waking it.
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { z } from "zod";
import { assessShellCommand, normalizeAllowList, normalizeExactRules, normalizePolicy, shellQuote, CATEGORY_DELETE_FILES, ALL_CATEGORY_KEYS, CATEGORY_LABELS } from "./safety.js";
import { EXEC_CWD_ERROR_PREFIX, buildAgentCwdCommand, buildCwdAwareCommand, execEchoWarning, extractExecCwd, normalizePosixPath, posixLoginShell } from "./exec-cwd.js";
import { buildTrashCommand, parseSimpleDeleteCommand, parseTrashOutput } from "./trash.js";
import { scpCommand, scpDownload, scpDownloadToFile, scpUpload, scpUploadFromFile } from "./scp.js";
import { redactForModel } from "./redact.js";
import { resolvePartialLogDir, writePartialExecLog } from "./exec-partial-log.js";
import { createUsageLog, digestCommand, isExpiredUsageRecord, usageEventRowId } from "./usage-log.js";
import {
  CLOSE_REASON_AGENT,
  CLOSE_REASON_CLEANUP,
  CLOSE_REASON_OPERATOR,
  CLOSE_REASON_PROFILE,
  CLOSE_REASON_ROLLBACK,
  CLOSE_REASON_TRANSPORT_LOST,
  isCloseReason,
  normalizeCloseReason,
  reclaimCloseReason,
  transportCloseSource
} from "./close-reason.js";
import { PEER_ACTIVITY_WINDOW_MS, REMOTE_PROBE_COMMAND, REMOTE_PROBE_RETRY_MS, hostKeyOf, maskPeerDigest, parseRemoteProbe, shouldSuppressPeerActivity, shellSyntaxNoteKey } from "./exec-hints.js";
import { isTransientConnectError } from "./net-errors.js";
import { buildSingleSessionEvidence, detectPeerSqueeze, findRestrictedHostConnection, looksLikeSessionLimit, parseSshdConfig, restrictedHostState } from "./restricted-host.js";
import { isIdentMismatchError, withRepairedBanner } from "./ssh-banner.js";
import { createAuthTracker, makeAuthHandler, classifyConnectFailure, formatConnectFailure, wasAuthCut, CONNECT_FAILURE_STAGES } from "./ssh-auth.js";
import { applyAgentForwarding } from "./ssh-agent.js";
import { processTerminalInput } from "./terminal-input.js";
import { fail } from "./envelope.js";
import { POLICY_NOTICE_PREFIX } from "./policy-messages.js";
import { DbOpsManager } from "./db-ops.js";
import { defaultDbPort } from "./db-drivers.js";
import { attachSocks5 } from "./socks5.js";
import { SessionLogStore } from "./session-log.js";
import { SHELL_FAMILY_PROBE, ShellIntegrationTracker, parseShellFamilyProbe, shellIntegrationCommand } from "./shell-integration.js";
import { homedir } from "node:os";
import { join as joinPath, dirname as dirnamePath, relative as relativePath, posix } from "node:path";
import { mkdir as fsMkdir, readdir as fsReaddir, stat as fsStat, unlink as fsUnlink } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline as streamPipeline } from "node:stream/promises";
import { runTransferTasks, joinRemotePath, splitRemotePath } from "./sftp-dir.js";
import { uploadPipeline } from "./sftp-pipeline.js";
import { readRemoteUploadDigest } from "./sftp-upload-digest.js";
import { hasInteractiveTerminal, INTERACTIVE_UPLOAD_CHUNK_BYTES, noteTerminalInput, scheduleUploadWrite } from "./ssh-upload-scheduling.js";
import { saveEditorFile } from "./sftp-editor-save.js";
import { encryptResourceBackup, decryptResourceBackup } from "./resource-backup-crypto.js";
import { scanOpenSshConfig } from "./openssh-import.js";
import { collectResourceBackup, previewResourceBackup, restoreResourceBackup } from "./resource-backup-store.js";
import { TransferTasks, hashTransferStream, transferConnectionIdentity } from "./transfer-tasks.js";
import {
  KnownHosts,
  decideHostKey,
  keyFingerprint,
  blobAlgorithm,
  DEFAULT_HOST_KEY_MODE
} from "./hostkey.js";
import {
  RemoteWorkspaceStore,
  RemoteWorkspacePathError,
  remoteWorkspaceDomainSpec,
  remoteWorkspacePromptText,
  normalizeRemoteRoot,
  resolveRemotePath,
  isRemotePathInside,
  canonicalizeHostDirectory,
  hostDirectoryDepth,
  hostDirectoryRelative,
  REMOTE_WORKSPACE_OFFLINE,
  REMOTE_WORKSPACE_OUTSIDE
} from "./remote-workspace.js";
import { registerSshSessionTools } from "./tools/ssh-session.js";
import { registerSftpTools } from "./tools/sftp.js";
import { registerScpTools } from "./tools/scp.js";
import { registerFtpTools } from "./tools/ftp.js";
import { createFtpHub } from "./ftp.js";
import { registerTunnelTools } from "./tools/tunnel.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerDbTools } from "./tools/db.js";
import { registerSessionLogTools } from "./tools/session-log.js";
import {
  CORE_TOOLS,
disclosureDomainSpec,
  initDisclosure,
  registerFleetOpsSkill
} from "./progressive-disclosure.js";
import { t, setLanguage } from "./i18n/core.js";
import { featureSettingsSchema } from "./schemas.js";

const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const MAX_CAPTURE_BYTES = 128 * 1024;
const READ_TIMEOUT_MS = 300;
const MAX_SESSIONS = 64;
const OPERATOR_APPROVAL_TTL_MS = 5 * 60 * 1000;
const SFTP_DIR_FILE_IDLE_TIMEOUT_MS = 60 * 1000;
// ssh2 disables keepalives by default; without them NATs and cloud firewalls
// silently drop idle connections and every later operation fails on a dead
// transport. Keep the mapping alive and detect a truly dead link fast.
const KEEPALIVE_INTERVAL_MS = 20000;
const KEEPALIVE_COUNT_MAX = 3;
// Transient connect failures (resets, timeouts, scanner-induced refusals) are
// retried with backoff; authentication failures are never retried.
const CONNECT_RETRIES = 3;

/**
 * Key-exchange algorithms for Huawei legacy VRP (S12712 and similar switches,
 * also some old IOS/Comware builds). Such devices offer ONLY SHA-1 group14 and
 * reject every modern KEX, so the handshake dies with "no matching key
 * exchange algorithm" and the device looks simply unreachable.
 *
 * ssh2 ships `diffie-hellman-group14-sha1` in SUPPORTED_KEX but deliberately
 * leaves it out of DEFAULT_KEX (SHA-1 KEX is no longer considered secure), so
 * it must be opted into explicitly. `append` places these after every modern
 * algorithm: a modern peer still negotiates modern, and only a peer that
 * speaks nothing else lands on SHA-1. Scope is deliberately KEX-only — host
 * key and cipher policy are left at ssh2's defaults.
 */
export const LEGACY_VRP_ALGORITHMS = Object.freeze({
  kex: { append: ["diffie-hellman-group14-sha1"] }
});

/**
 * True when the handshake failed because the two sides share no KEX algorithm
 * (as opposed to a wrong password, an unreachable host, or a timeout). Only
 * this specific failure justifies retrying with legacy algorithms — matching
 * anything broader would silently weaken every failing connection.
 */
export function isKexMismatchError(error) {
  const message = String(error?.message ?? error ?? "");
  return /no matching key exchange|no matching kex|key exchange algorithm/i.test(message);
}
const { Client } = ssh2;

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
// W2: how long a CONFIRMED-dead connection keeps its record before the plugin
// cleans it up for good. The tab is gone the moment the transport loss is
// confirmed (the record reports connected:false); this window only decides
// how long the automatic reconnect may still bring the SAME record — and so
// the SAME tab — back. Five minutes per the user's ruling: a short network
// blip heals itself, a real outage does not leave a dead record behind.
const DEAD_CONNECTION_GRACE_MS = 5 * 60_000;
// A local tunnel whose transport is gone keeps accepting but every accept's
// forwardOut fails — a half-dead port that invites callers to hunt down the
// "process holding the port" (which IS this host process, since ssh2 tunnels
// are in-process). After this many consecutive rejections the listener shuts
// itself down so the port is released honestly instead of lingering (#20261226
// crash: an agent traced the half-dead port to the DSH pid and killed it).
const TUNNEL_FORWARD_FAILURE_LIMIT = 3;
// v0.8.0 step 3a: the reconcile backstop + idle-reclaim sweep cadence (design
// §2.1/§2.4: 30s). Unref'd and effect-owned, so it never holds the process.
const RECLAIM_SWEEP_INTERVAL_MS = 30_000;
// v0.8.0 step 3b: usage-log retention (design §3, outline ruling 4 — 7 days,
// NOT the design doc's stale 3). The daily timer is unref'd + effect-owned;
// the write-time prune is debounced so a chatty connection never scans the
// index per event.
const USAGE_RETENTION_DEFAULT_DAYS = 7;
const USAGE_RETENTION_TIMER_MS = 24 * 60 * 60 * 1000;
const USAGE_PRUNE_MIN_INTERVAL_MS = 60 * 60 * 1000;
// v0.8.0 step 3d: async-queue wake pacing (design §5). The host applies NO
// message-rate or hop limit on follow-up wakes (dsh-tool-session-control
// README), so the plugin paces itself: one wake per agent per 30s, and a
// ticket is woken at most 3 times before it is dropped.
const QUEUE_WAKE_RATE_LIMIT_MS = 30_000;
const QUEUE_TICKET_MAX_WAKES = 3;
const RECONNECT_WAIT_MS = 30000;
// How long a second agent waits for a first, still-connecting attempt to the
// same single-session host before it gives up on sharing and opens its own.
const RESTRICTED_HOST_WAIT_MS = 30000;
// v0.8.0 step 3c: per-command timeout for the signal-C sshd-config probe
// (`sshd -T`, then the /etc/ssh/sshd_config fallback). Short on purpose —
// the probe is best-effort background work and must never stall a connect.
const SINGLE_SESSION_PROBE_TIMEOUT_MS = 8000;
// Stream push keepalive: when the terminal is idle the generator still yields
// an empty item at this cadence, so the client can tell a live-but-quiet
// terminal from a dead WebSocket mux.
const STREAM_HEARTBEAT_MS = 15000;
// Streaming file plane (workbench S6 patch): plain-HTTP byte routes registered
// on the DSH webserver, guarded by the connection service's Host/Origin +
// browser-cookie fence (the same guard the typert gateway applies to /api and
// /api/remote.mux). Raw bytes on the wire — no base64 envelope, and no
// whole-file buffering on either side of the ssh2 SFTP streams.
const STREAM_ROUTE_PREFIX = "/ssh-fleet/stream";
const STREAM_HIGH_WATER_MARK = 256 * 1024;
// Zombie-upload bound: a paused request cannot observe the client's FIN while
// unread body bytes precede it (Node reports request close only after the body
// drains), so an idle-socket timeout backstops the cancelled-upload cleanup.
const STREAM_IDLE_TIMEOUT_MS = 30000;

/**
 * The request-source fence of the streaming byte routes, across host
 * generations. DSH 0.2.x exposes `connection.requestRejection(req)` and this
 * route runs it itself. DSH 0.3.0-rc.1 removed that method: the webServer now
 * admits every named route before its handler runs (`auth` defaults to
 * `required`, decided through `webserver/authorize` by
 * `connection.admit(request)`) and hands the admitted Peer to the handler as
 * its third argument. Order: the legacy verdict, then an already admitted
 * Peer, then `admit()`. A host offering none of the three is refused, so the
 * byte plane never ships without a fence.
 * @param {object} connection - the host's `connection` service.
 * @param {object} req - Node HTTP request (headers, method, url, socket).
 * @param {object|undefined} peer - Peer the webServer admitted for this call.
 * @returns {number|undefined} 401/403/503 to refuse with, or undefined to serve.
 */
export function streamRequestRejection(connection, req, peer) {
  if (typeof connection?.requestRejection === "function") {
    return connection.requestRejection(req);
  }
  if (peer !== undefined && peer !== null) return undefined;
  if (typeof connection?.admit === "function") {
    const verdict = connection.admit({
      headers: req.headers,
      ...(req.method !== undefined ? { method: req.method } : {}),
      ...(req.url !== undefined ? { url: req.url } : {}),
      ...(req.socket !== undefined && req.socket !== null ? { socket: { destroyed: req.socket.destroyed === true } } : {})
    });
    if (verdict !== null && typeof verdict === "object" && "rejection" in verdict) return verdict.rejection;
    return undefined;
  }
  return 403;
}

// batchRun opens a full SSH connect + exec per target; an unbounded Promise.all
// would storm every selected server (and any rate-limited network path between)
// at once. Worker-pool the targets instead.
const BATCH_MAX_CONCURRENCY = 4;
// Upper bound for one SFTP/SCP read (agent tools may lower it via max_bytes).
const MAX_FILE_READ_BYTES = 4 * 1024 * 1024;
// Late readers can still see the exit status of the N most recently exited
// sessions (session tombstones).
const MAX_EXIT_TOMBSTONES = 64;
const DEFAULT_DB_ROWS = 200;
const HARD_MAX_DB_ROWS = 5000;

function parseDbRows(raw = process.env.DSH_SSH_FLEET_MAX_DB_ROWS ?? process.env.DSH_SSH_OPS_MAX_DB_ROWS) {
  if (raw === undefined) return DEFAULT_DB_ROWS;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error("DSH_SSH_FLEET_MAX_DB_ROWS must be a positive integer <= 5000");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > HARD_MAX_DB_ROWS) throw new Error("DSH_SSH_FLEET_MAX_DB_ROWS must be a positive integer <= 5000");
  return value;
}

function parseDbToolRegistration(raw = process.env.DSH_SSH_FLEET_REGISTER_DB_TOOLS ?? process.env.DSH_SSH_OPS_REGISTER_DB_TOOLS) {
  if (raw === undefined || raw === "1" || raw?.toLowerCase() === "true") return true;
  if (raw === "0" || raw?.toLowerCase() === "false") return false;
  throw new Error("DSH_SSH_FLEET_REGISTER_DB_TOOLS must be 0, 1, true, or false");
}

/**
 * The encoding of the remote's output. UTF-8 is the default and the only
 * safe automatic choice: a GBK byte pair such as `c2 a1` is also a valid
 * UTF-8 sequence, so guessing would lock the whole stream onto the wrong
 * decoding. An operator who knows the remote speaks GBK/GB18030 can say so
 * explicitly (env var or plugin config).
 */
export function parseTerminalEncoding(raw = process.env.DSH_SSH_FLEET_TERMINAL_ENCODING ?? process.env.DSH_SSH_OPS_TERMINAL_ENCODING) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const name = String(raw).trim().toLowerCase();
  if (name === "utf8" || name === "utf-8") return "utf-8";
  if (name === "gbk" || name === "gb18030" || name === "gb-18030") return "gb18030";
  throw new Error("DSH_SSH_FLEET_TERMINAL_ENCODING must be utf-8, gbk or gb18030");
}

const profileRecordSchema = z.object({
  name: z.string(),
  host: z.string(),
  port: z.number().int(),
  username: z.string(),
  authKind: z.enum(["password", "key"]),
  groupId: z.string().uuid().nullable(),
  // Host-key TOFU mode persisted per saved server; optional so records saved
  // before this feature existed still load (treated as the accept-new default).
  hostKeyMode: z.string().optional(),
  agentForward: z.boolean().optional(),
  // Optional shared credential and jump chain.  Both are optional so the
  // domain can read every pre-0.3.3 resource without migration.
  credentialId: z.string().uuid().nullable().optional(),
  // Optional so already-saved resources load without a storage migration.
  // Nullable because profileSave persists `null` for "no project directory"
  // (the request schema accepts an explicit null to clear the entry) and DSH
  // re-validates every stored record when it reopens the domain at boot.
  // This is metadata only; it never contains credentials or shell syntax.
  defaultProjectPath: z.string().nullable().optional(),
  // Optional so pre-0.3.x resources load without a migration. Unlike
  // defaultProjectPath this IS shell syntax: it replaces the login shell of
  // terminal sessions (exec + pty) and runs with the resource's own authority,
  // so it is operator-authored config, never agent-writable mid-session.
  loginCommand: z.string().nullable().optional(),
  // Resource-level execution policy tier; null/absent follows the global
  // setting. Only the tier lives here — the custom tier's released-category
  // set is one operator-maintained global list.
  execPolicy: z.string().nullable().optional(),
  // Operator-ticked single-session host (step two G). Optional so records
  // saved before the flag existed keep loading without a migration.
  singleSessionHost: z.boolean().nullable().optional(),
  // What the plugin inferred on its own: the host squeezed a peer connection
  // off (or refused a second login with a session-limit message). Optional —
  // a record saved before this field existed simply has no verdict. It only
  // records an OBSERVATION; the operator confirms it by ticking
  // `singleSessionHost`, and only that tick enables sharing.
  singleSessionDetected: z.boolean().nullable().optional(),
  // Signal C (v0.8.0 3c): the sshd-config evidence behind `singleSessionDetected`
  // and when it was last checked. Optional so pre-3c records load without a
  // migration. The evidence is display-only — it never enables sharing on its
  // own (D10); only the `singleSessionHost` tick does.
  singleSessionEvidence: z.string().nullable().optional(),
  singleSessionCheckedAt: z.number().nullable().optional(),
  proxyJump: z.array(z.union([z.object({ profileId: z.string().uuid() }), z.object({
    host: z.string(), port: z.number().int(), username: z.string(),
    authKind: z.enum(["credential", "password", "key"]).optional(), credentialId: z.string().uuid().optional(), hostKeyMode: z.string().optional()
  })])).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const credentialRecordSchema = z.object({
  name: z.string(),
  authKind: z.enum(["password", "key"]),
  createdAt: z.string(),
  updatedAt: z.string()
});

const groupRecordSchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

// Exported (with the credential, DB-profile and known-host specs below) so
// tests can assert that the records each save path writes satisfy the schemas
// DSH re-validates when it reopens the domain at boot.
export const profileDomainSpec = defineDomain({
  name: "ssh_fleet_profiles",
  version: 1,
  tables: {
    profiles: domainTable(profileRecordSchema),
    groups: domainTable(groupRecordSchema)
  }
});

// Keep shared credentials in a new unit rather than bumping the established
// profile unit. DSH's JSON storage rejects in-place unit-version changes, and
// users' existing server profiles must never prevent the host from booting.
export const credentialDomainSpec = defineDomain({
  name: "ssh_fleet_credentials",
  version: 1,
  tables: { credentials: domainTable(credentialRecordSchema) }
});

const dbProfileRecordSchema = z.object({
  name: z.string(),
  type: z.enum(["mysql", "postgresql", "opengauss", "sqlite", "clickhouse", "redis", "mongodb"]),
  // SQLite records carry their file path in `database` and leave these empty.
  host: z.string(),
  port: z.number().int(),
  database: z.string().nullable(),
  username: z.string().nullable(),
  ssl: z.string(),
  sshProfileId: z.string().uuid().nullable(),
  // Connect-time statement deadline (0 = unlimited; null/absent = default).
  // Optional so records written by older builds keep loading.
  queryTimeoutMs: z.number().int().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const dbProfileDomainSpec = defineDomain({
  name: "db_fleet_profiles",
  version: 1,
  tables: {
    profiles: domainTable(dbProfileRecordSchema)
  }
});

const knownHostRecordSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  algorithm: z.string(),
  fingerprint: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string()
});

export const knownHostDomainSpec = defineDomain({
  name: "ssh_fleet_known_hosts",
  version: 1,
  tables: {
    known_hosts: domainTable(knownHostRecordSchema)
  }
});

// Restart semantics (step two F, decision 5; revised 2026-12-17): when the
// plugin reloads, its in-memory ownership dies with it — and so does the
// persisted record: boot now clears the table instead of reading it back into
// `staleOwnership`, so any agent may re-bind a saved server right after a
// restart (the operator made this call: every physical connection is gone
// after a restart, so there is nothing left for a confirm gate to protect).
// The record is still written at connect time as runtime bookkeeping; it is
// simply wiped on the next boot.
const ownershipRecordSchema = z.object({
  ownerKey: z.string(),
  at: z.string()
});

export const ownershipDomainSpec = defineDomain({
  name: "ssh_fleet_borrow_ownership",
  version: 1,
  tables: {
    ownership: domainTable(ownershipRecordSchema)
  }
});

// Step-two G: the usage log's durable half. Events are the same shape the
// in-memory ring keeps (see src/usage-log.js); `digest` is the redacted,
// 80-character command summary — never raw commands, never secrets.
const usageRecordSchema = z.object({
  kind: z.string(),
  agentKey: z.string().nullable(),
  connectionId: z.string().nullable(),
  digest: z.string().nullable(),
  source: z.string().nullable(),
  // W1: the optional close reason. It MUST be declared here or the storage
  // domain's read filter strips it and the reason is gone after a restart.
  // Optional (not required): records written before W1 have no reason and
  // must still load — they read as "unknown", never as a silent "operator".
  reason: z.string().nullable().optional(),
  at: z.string()
});

export const usageDomainSpec = defineDomain({
  name: "ssh_fleet_usage",
  version: 1,
  tables: {
    events: domainTable(usageRecordSchema)
  }
});

// Operator-level plugin settings (one row, id "main"). New fields must be
// optional so records written by older builds keep loading.
//
// This schema is ALSO the read filter of the stored row: the storage domain
// parses every record it hands back, and zod drops keys the schema does not
// declare. A field that is written but not declared here is saved to disk and
// silently missing again after a restart (found by the v0.7.2 E2E for
// `borrowReminders`). Exported so tests can replay the storage read.
export const settingsRecordSchema = z.object({
  agentAutoConnect: z.boolean().optional(),
  features: featureSettingsSchema.optional(),
  // Interface language chosen by the operator ("zh" | "en"). Absent means
  // "never chosen explicitly", so the settings page adopts whatever DSH
  // Settings → Language is showing and writes that back.
  language: z.enum(["zh", "en"]).optional(),
  // When false, the host language is never followed or written back: the
  // stored `language` value is authoritative. Absent means "true" so first
  // installs behave exactly as before this flag existed.
  autoApplySystemLanguage: z.boolean().optional(),
  // Global default execution policy (standard | custom | allowAll) and, for
  // the custom tier, the released deny-list category keys. Optional so records
  // written by older builds keep loading; invalid values fall back to the
  // standard tier at read time, never widen it.
  execPolicy: z.string().optional(),
  execPolicyAllow: z.array(z.string()).optional(),
  execPolicyExact: z.array(z.string()).optional(),
  // Username the panel prefills into its new-server form; auto-remembered
  // from the last profileSave (issue #36). Empty/absent falls back to "root".
  defaultUsername: z.string().max(128).optional(),
  // Progressive tool disclosure switches (goal ⑤). Absent means enabled:
  // the core-five/advanced-family split is the default posture of 0.5.0+.
  disclosureEnabled: z.boolean().optional(),
  disclosureAutoRelease: z.boolean().optional(),
  // v0.7.4: "chat-only tool calls" (design §5.3). Absent means OFF — a
  // record that predates the field keeps the pre-0.7.4 posture (standalone
  // calls allowed + audited). The disclosure strip is the only write entry;
  // agentSettingsSaveRequestSchema deliberately does not declare it.
  disclosureStrictStandalone: z.boolean().optional(),
  // Borrowing (step two). allowBorrow defaults OFF (decision 32: 关). When it
  // flips off, every live borrow permission is gently revoked. The request
  // timeout bounds how long a borrower's call stays suspended on the panel's
  // borrow-request card; 60s..1h, default 5 minutes (decision in the design
  // doc: 借用申请超时默认 5 分钟).
  allowBorrow: z.boolean().optional(),
  // v0.7.2: borrow reminders to the owner (default ON, see loadSettingsRecord).
  borrowReminders: z.boolean().optional(),
  borrowRequestTimeoutMs: z.number().optional(),
  // Step two C: how long one exec may sit in a connection's FIFO before it
  // is dropped with queue-timeout (separate from the command's own timeout).
  queueTimeoutMs: z.number().optional(),
  leaseTimeoutMs: z.number().optional(),
  // v0.8.0 step 3a: connection reclaim switches (design §2.2). BOTH default
  // OFF (decision D1: 默认关＝不断开 — a record that predates the field keeps
  // the pre-0.8.0 "never disconnect" posture). reclaimIdleMinutes bounds the
  // idle judgment (1–120, default 5). MUST be declared here: this schema is
  // also the storage read filter, and an undeclared key is silently dropped
  // after a restart (the v0.7.2 borrowReminders lesson).
  reclaimEndDisconnect: z.boolean().optional(),
  reclaimIdleDisconnect: z.boolean().optional(),
  reclaimIdleMinutes: z.number().optional(),
  // v0.8.0 step 3b: usage-log retention window in days (design §3). Default
  // 7, operator-adjustable 1–90; the boot prune and the daily timer read it.
  // MUST be declared here: this schema is also the storage read filter, and
  // an undeclared key is silently dropped after a restart.
  usageRetentionDays: z.number().optional(),
  // v0.8.0 step 3d: queue mode (design §5). "sync" (default) parks a queued
  // call in the FIFO until its turn; "async" returns a receipt immediately
  // and wakes the caller with a follow-up when the turn comes. MUST be
  // declared here: this schema is also the storage read filter, and an
  // undeclared key is silently dropped after a restart.
  queueMode: z.enum(["sync", "async"]).optional(),
  updatedAt: z.string().optional()
});

export const settingsDomainSpec = defineDomain({
  name: "ssh_fleet_settings",
  version: 1,
  tables: {
    settings: domainTable(settingsRecordSchema)
  }
});

// ── panel-facing conversation titles (v0.7.2) ────────────────────────────────

/** Longest conversation title a panel row, tab or card will show. */
export const PANEL_TITLE_MAX_CHARS = 48;
/** How long a known title is reused before the host is asked again. */
const PANEL_TITLE_TTL_MS = 120_000;
/** How long an agent is remembered as untitled (so a missing session is not
 * re-queried on every panel poll, yet a title that arrives soon shows up). */
const PANEL_TITLE_MISS_TTL_MS = 15_000;

/**
 * One conversation title, cut to PANEL_TITLE_MAX_CHARS with an ellipsis, or
 * null for nothing. Cut by code points so a surrogate pair is never split.
 */
export function truncatePanelTitle(title) {
  const chars = Array.from(String(title ?? ""));
  if (chars.length === 0) return null;
  return chars.length > PANEL_TITLE_MAX_CHARS ? `${chars.slice(0, PANEL_TITLE_MAX_CHARS - 1).join("")}…` : chars.join("");
}

/**
 * An optional host service by name, or null when this host generation does
 * not provide it.
 *
 * Cordis refuses PROPERTY access to a service the plugin did not list in
 * `inject`: touching it throws `cannot get property "sessionTitle" without
 * inject`. Swallowed by a caller's try/catch, that reads as "the host has
 * no title" — which, on DSH 0.3.0-rc.1, is how every panel title fell back
 * to the short label in the first v0.7.2 build. `ctx.get(name)` is the
 * optional lookup (same as `workingDirectory` / `workspaceRegistry` below).
 * These services stay OUT of `inject` on purpose: a required entry would
 * keep the whole plugin "pending" on an older host that lacks them.
 */
function hostService(ctx, name) {
  try {
    return ctx?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/** The live in-memory title projection the host keeps for a live agent. */
function liveAgentTitle(agentKey, ctx) {
  try {
    const agent = ctx?.agents?.get?.(agentKey);
    const title = hostService(ctx, "sessionTitle")?.get?.(agent?.session)?.title;
    return typeof title === "string" ? truncatePanelTitle(title) : null;
  } catch {
    return null;
  }
}

const SETTINGS_ROW_ID = "main";

/**
 * The stored default username, hardened: trim, cap the length, collapse
 * blank/absent/non-string to null ("no preference").
 */
export function normalizeDefaultUsername(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.slice(0, 128);
}

/**
 * Interpret one persisted settings record into the runtime switches. Absent
 * `autoApplySystemLanguage` means "true" (follow the host), which is also what
 * a first install must behave like. Extracted so boot and tests share one
 * reading of the record.
 */
export function loadSettingsRecord(record = {}) {
  return {
    agentAutoConnect: record.agentAutoConnect === true,
    language: record.language === "zh" || record.language === "en" ? record.language : null,
    autoApplySystemLanguage: record.autoApplySystemLanguage !== false,
    // normalizePolicy hardens the tier (unknown values land on standard) and
    // normalizeAllowList hardens the checklist (unknown keys dropped). The two
    // are read independently on purpose: a record whose tier is not "custom"
    // still carries the operator's ticks, so switching tiers back and forth
    // never empties the checklist.
    execPolicy: normalizePolicy({ mode: record.execPolicy }).mode,
    execPolicyAllow: normalizeAllowList(record.execPolicyAllow),
    execPolicyExact: normalizeExactRules(record.execPolicyExact),
    defaultUsername: normalizeDefaultUsername(record.defaultUsername),
    disclosureEnabled: record.disclosureEnabled !== false,
    disclosureAutoRelease: record.disclosureAutoRelease !== false,
    // v0.7.4: default OFF — the opposite direction of the two above on
    // purpose (a pre-0.7.4 record must keep standalone calls allowed).
    disclosureStrictStandalone: record.disclosureStrictStandalone === true,
    // v0.7.2: borrow reminders default ON. Like the disclosure switches this
    // reads `!== false`, NOT the `=== true` of allowBorrow below (which
    // defaults off): a record that predates the field, or a non-boolean,
    // must keep reminding rather than silently switch existing users off.
    borrowReminders: record.borrowReminders !== false,
    allowBorrow: record.allowBorrow === true,
    borrowRequestTimeoutMs: normalizeDuration(record.borrowRequestTimeoutMs, { min: 60_000, max: 3_600_000, fallback: 300_000 }),
    queueTimeoutMs: normalizeDuration(record.queueTimeoutMs, { min: 60_000, max: 3_600_000, fallback: 600_000 }),
    leaseTimeoutMs: normalizeDuration(record.leaseTimeoutMs, { min: 60_000, max: 3_600_000, fallback: 600_000 }),
    // v0.8.0 step 3a: reclaim switches default OFF (`=== true`, decision D1);
    // a record that predates the field must keep the pre-0.8.0 posture.
    reclaimEndDisconnect: record.reclaimEndDisconnect === true,
    reclaimIdleDisconnect: record.reclaimIdleDisconnect === true,
    reclaimIdleMinutes: normalizeIdleMinutes(record.reclaimIdleMinutes),
    // v0.8.0 step 3b: retention window (design §3). A record that predates
    // the field lands on the 7-day default.
    usageRetentionDays: normalizeRetentionDays(record.usageRetentionDays),
    // v0.8.0 step 3d: queue mode (design §5). Anything that is not exactly
    // "async" lands on "sync" — a record that predates the field keeps the
    // pre-0.8.0 blocking posture.
    queueMode: normalizeQueueMode(record.queueMode)
  };
}

/**
 * Clamp the operator-configured idle-reclaim window into 1..120 minutes;
 * anything that is not a finite positive number lands on the default (5).
 * Extracted so boot, the save path and the tests share one reading (D1).
 */
export function normalizeIdleMinutes(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 5;
  return Math.min(120, Math.max(1, Math.round(value)));
}

/**
 * Clamp the operator-configured usage-log retention into 1..90 days; anything
 * that is not a finite positive number lands on the default (7 — outline
 * ruling 4, design §3). Extracted so boot, the save path, the prune and the
 * tests share one reading.
 */
export function normalizeRetentionDays(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return USAGE_RETENTION_DEFAULT_DAYS;
  return Math.min(90, Math.max(1, Math.round(value)));
}

/**
 * Clamp the operator-configured queue mode to "sync" | "async"; anything else
 * (absent, a typo, a non-string) lands on "sync" — the pre-0.8.0 blocking
 * posture (design §5, step 3d). Extracted so boot, the save path and the
 * tests share one reading.
 */
export function normalizeQueueMode(value) {
  return value === "async" ? "async" : "sync";
}

/**
 * Clamp one operator-configured duration into [min, max]; anything that is
 * not a finite positive number lands on the fallback. Bounds keep a typo from
 * suspending borrowers forever (or instantly failing every borrow).
 */
export function normalizeDuration(value, { min, max, fallback }) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function profileCredentialRefs(profileId) {
  const stem = profileId.replaceAll("-", "").toUpperCase();
  return {
    password: `DSH_SSH_OPS_${stem}_PASSWORD`,
    privateKey: `DSH_SSH_OPS_${stem}_PRIVATE_KEY`,
    passphrase: `DSH_SSH_OPS_${stem}_PASSPHRASE`
  };
}

function sharedCredentialRefs(credentialId) {
  const stem = credentialId.replaceAll("-", "").toUpperCase();
  return {
    password: `DSH_SSH_OPS_SHARED_${stem}_PASSWORD`,
    privateKey: `DSH_SSH_OPS_SHARED_${stem}_PRIVATE_KEY`,
    passphrase: `DSH_SSH_OPS_SHARED_${stem}_PASSPHRASE`
  };
}

/**
 * Assemble the wire `auth` object from a primary factor plus an optional
 * opposite-kind secondary factor (dual-factor devices such as firewalls or
 * switches configured with `AuthenticationMethods password,publickey`, or
 * the reverse, require both factors on the SAME connection). For a password
 * primary the secondary is a key and takes the shared passphrase slot; for a
 * key primary the secondary is a plain password.
 */
function assembleAuth(authKind, primaryValue, { secondaryValue, passphraseValue, secondaryPassphraseValue } = {}) {
  const primary = authKind === "password"
    ? { kind: "password", password: primaryValue }
    : { kind: "key", privateKey: primaryValue, ...(passphraseValue === undefined ? {} : { passphrase: passphraseValue }) };
  if (secondaryValue === undefined) return primary;
  const secondary = authKind === "password"
    ? { kind: "key", privateKey: secondaryValue, ...(secondaryPassphraseValue === undefined ? {} : { passphrase: secondaryPassphraseValue }) }
    : { kind: "password", password: secondaryValue };
  return { ...primary, secondary };
}

function profileJumpPasswordRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSWORD`;
}

function profileJumpPrivateKeyRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PRIVATE_KEY`;
}

function profileJumpPassphraseRef(profileId, index) {
  return `DSH_SSH_OPS_${profileId.replaceAll("-", "").toUpperCase()}_JUMP_${index}_PASSPHRASE`;
}

function dbProfileCredentialRefs(dbProfileId) {
  const stem = dbProfileId.replaceAll("-", "").toUpperCase();
  return { password: `DSH_DB_OPS_${stem}_PASSWORD` };
}

/** Base64-decode a wire payload to a UTF-8 string. */
function decodeData(data) {
  return Buffer.from(data, "base64").toString("utf8");
}

/** Base64-encode a UTF-8 string for the wire. */
function encodeData(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function appendCapped(current, next, maxBytes) {
  const existing = Buffer.byteLength(current, "utf8");
  const incoming = Buffer.from(next, "utf8");
  if (existing >= maxBytes) return { text: current, truncated: incoming.length > 0 };
  const remaining = maxBytes - existing;
  if (incoming.length <= remaining) return { text: current + next, truncated: false };
  // The cut must not land inside a character: a half character would become
  // U+FFFD and corrupt the very text the cap is supposed to protect.
  return { text: current + truncateUtf8Head(next, remaining), truncated: true };
}

function tailCapped(text, maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= maxBytes ? text : truncateUtf8Tail(text, maxBytes);
}

/**
 * Transport-level error codes: the connection died rather than the remote
 * refusing anything. A run that failed with one of these may or may not have
 * reached the far side, so it stays in the "unknown" bucket.
 */
const TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNABORTED", "ECONNREFUSED", "EPIPE", "ETIMEDOUT",
  "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "ENETRESET",
  "ESOCKETTIMEDOUT", "ERR_SOCKET_CONNECTION_TIMEOUT", "ERR_SOCKET_CLOSED"
]);

/**
 * An explicit refusal: the remote answered, and the answer was "no". These
 * are the shapes ssh2 produces when the channel or the exec request is
 * refused (sshd's MaxSessions / MaxStartups, ForceCommand, an AllowUsers
 * rule, a policy gate). The command was NEVER dispatched, so its outcome is
 * known — it did not run.
 */
const NOT_DISPATCHED_ERROR_PATTERN = /channel open failure|administratively prohibited|open session|open failed|exec request failed|pty request failed|too many open sessions|maximum number of (open )?sessions/i;

/**
 * Whether one error means "the command never reached the remote". Only an
 * explicit refusal qualifies. Everything else — a reset socket, a closed
 * client, a handshake timeout — is a transport failure whose dispatch state
 * is unknown, and those stay unknown (with the reason kept).
 */
function isNotDispatchedError(error) {
  if (typeof error?.code === "string" && TRANSPORT_ERROR_CODES.has(error.code)) return false;
  return NOT_DISPATCHED_ERROR_PATTERN.test(String(error?.message ?? ""));
}

/**
 * A short, redacted, single-line description of one failure. The original
 * reason is never swallowed: it travels with the result and into the local
 * log, after the credential patterns have been masked.
 */
function describeExecError(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  const safe = redactForModel(String(error?.message ?? ""));
  const message = safe.text.replace(/\s+/g, " ").trim().slice(0, 300);
  return { code, message, text: code === "" ? message : `${code}: ${message}`, redacted: safe.redacted };
}

/** Why a run ended without an exit status. */
function describeUnknownExecEnd(state, conn, client) {
  if (state?.streamError === true) {
    const text = "exec stream errored before the command finished";
    return { code: "", message: text, text };
  }
  if (conn?.dead === true || conn?.client !== client) {
    const text = "the SSH connection was lost before the command finished";
    return { code: "", message: text, text };
  }
  const text = "the channel closed without an exit status";
  return { code: "", message: text, text };
}

function promptFromTerminalData(text) {
  const visible = String(text)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const match = visible.match(/(?:^|[\r\n])([^\r\n]*[#$] )$/);
  return match?.[1] ?? null;
}

/**
 * ssh2 exec channels return LF-delimited text. xterm keeps the current column
 * on a bare LF, which makes multi-line agent output drift diagonally. Agent
 * output is synthetic terminal data, so normalize it to the terminal CRLF.
 */
export function normalizeTerminalEol(text) {
  return String(text ?? "").replace(/\r\n|\r|\n/g, "\r\n");
}

/**
 * SshOpsService: one cordis service (and Typert Remote) that owns all SSH
 * connections and their PTY shell sessions for the web profile.
 */
/**
 * Producer-owned message source kind for the borrow-start reminder. Session
 * format v4 admission requires "an object source with a nonempty, non-`plugin`
 * kind" and refuses the retired catch-all `plugin` wrapper outright (DSH
 * 0.2.2-rc.5: "format v4 message requires a producer-owned source kind"). For
 * a producer outside the host's same-name list the host's own V3→V4
 * conversion derives `plugin:` + the complete original name, so this kind is
 * also what the host writes when it lifts historical fleet reminders.
 * Source: dsh-session-format-v3-to-v4 README, "Message-source conversion" and
 * "Producer attribution". Exported for the admission sentinel in
 * test/reminders-health.mjs.
 */
export const BORROW_REMINDER_SOURCE_KIND = "plugin:dsh-ssh-fleet";

/**
 * The host directory a DSH workspace stands for. Hosts up to 0.3 expose it
 * as `workspace.path`; DSH 0.4 removed that field and moved the directory
 * into the environment record, readable through
 * `registry.environments.mainDirectory` with the workspace's
 * `defaultEnvironmentId` (which throws when the record is gone). The legacy
 * field keeps priority so old hosts behave exactly as before; undefined is
 * returned when no directory can be resolved so callers skip the entry
 * instead of listing or binding an empty path.
 */
export function workspaceHostPath(workspace, registry) {
  if (typeof workspace?.path === "string" && workspace.path !== "") return workspace.path;
  try {
    const main = registry?.environments?.mainDirectory?.(workspace?.defaultEnvironmentId);
    return typeof main === "string" && main !== "" ? main : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every local directory a workspace stands for, main directory first.
 * Legacy hosts expose one `workspace.path`; DSH 0.4 stores the directories
 * on the workspace's default environment (`environments.get`), and any
 * resource may be a session's cwd — membership, not the main directory
 * alone, decides which workspace a session belongs to. Returns `[]` when no
 * directory can be resolved; never throws.
 */
export function workspaceDirectories(workspace, registry) {
  if (typeof workspace?.path === "string" && workspace.path !== "") return [workspace.path];
  const environmentId = workspace?.defaultEnvironmentId;
  const directories = [];
  try {
    const env = registry?.environments?.get?.(environmentId);
    for (const resource of env?.resources ?? []) {
      if (resource?.kind === "dir" && typeof resource.path === "string" && resource.path !== "") directories.push(resource.path);
    }
  } catch {}
  // The main directory leads the list: the host documents it as the first
  // resource, and `environments.mainDirectory` is its own reader.
  const main = workspaceHostPath(workspace, registry);
  if (main !== undefined) {
    const at = directories.indexOf(main);
    if (at > 0) directories.splice(at, 1);
    if (at !== 0) directories.unshift(main);
  }
  return directories;
}

/** The main directory of a workspace, or `undefined` when unresolvable. */
export function workspaceMainDirectory(workspace, registry) {
  return workspaceDirectories(workspace, registry)[0];
}

/** The stable DSH 0.4 identity of a workspace, or `undefined` on old hosts. */
export function workspaceIdOf(workspace) {
  return typeof workspace?.id === "string" && workspace.id !== "" ? workspace.id : undefined;
}

/**
 * Resolve a local directory spelling to the workspace that owns it, through
 * the registry's async lookups (`resolveByPath`, then `findByMainDirectory`),
 * falling back to a canonicalized scan of `list()`. `undefined` when no
 * workspace claims the directory; never throws.
 */
export async function resolveWorkspaceByDirectory(registry, directory) {
  if (typeof directory !== "string" || directory === "" || registry === undefined || registry === null) return undefined;
  try {
    const found = await registry.resolveByPath?.(directory);
    if (found !== undefined && found !== null) return found;
  } catch {}
  try {
    const found = await registry.findByMainDirectory?.(directory);
    if (Array.isArray(found) && found.length > 0) return found[0];
  } catch {}
  try {
    const target = canonicalizeHostDirectory(directory);
    for (const workspace of registry.list?.() ?? []) {
      for (const candidate of workspaceDirectories(workspace, registry)) {
        if (canonicalizeHostDirectory(candidate) === target) return workspace;
      }
    }
  } catch {}
  return undefined;
}

/** The workspace that accounts a session, by session id. `undefined` when none. */
export function workspaceForSessionId(registry, sessionId) {
  if (typeof sessionId !== "string" || sessionId === "" || typeof registry?.resolveBySession !== "function") return undefined;
  try {
    const workspace = registry.resolveBySession(sessionId);
    return workspace !== undefined && workspace !== null ? workspace : undefined;
  } catch {
    return undefined;
  }
}

/** The non-local execution host a session selected, or `undefined` (local). */
export function sessionExecHost(service, session) {
  try {
    const host = service?.ctx?.get?.("workingDirectory")?.host?.(session);
    return host !== undefined && host !== null && typeof host.id === "string" && host.id !== "" ? host : undefined;
  } catch {
    return undefined;
  }
}

export default class SshOpsService extends TypertRemoteService {
  /**
   * Host-owned profiles and secrets never cross the agent tool boundary.
   * `agents` is the host's live AgentRegistry (ctx.agents): the borrow flow
   * reads it for ancestor chains, idle checks, reminders (inject), and the
   * panel's agentsList. Optional in every consumer — a host without the
   * registry degrades gracefully (empty lists, reminders skipped).
   */
  static inject = ["tools", "storageDomain", "credentials", "agents"];

  /** connectionId -> live connection record */
  connections = new Map();
  /** sessionId -> live PTY shell session record */
  sessions = new Map();
  /** sessionId -> tombstoned exit records for late reads */
  exitedSessions = new Map();
  /**
   * callId -> operator approval voucher for one agent-originated dangerous
   * command. The tools/pre-execute gate asks through the host's approval
   * channel and records the grant here; the tool body consumes it exactly
   * once (and only for the same connection/command) to proceed past the
   * inner safety gate. TTL-bounded so an aborted execution cannot leak a
   * live grant. This replaced the 0.3.x confirmation-card queue: the ask
   * suspends the tool call itself, so nothing waits in a panel-side queue
   * anymore.
   */
  operatorApprovals = new Map();
  /** batchId -> operator-selected batch exec task awaiting selection/execution. */
  batchTasks = new Map();
  transferTasks = new TransferTasks({ journalPath: joinPath(homedir(), ".dsh", "ssh-fleet-transfer-journal.json") });

  /**
   * The connection the right-side panel is WATCHING. It is a pure viewing
   * pointer: it never routes an agent tool call (each agent has its own
   * default connection, see agentScope()), and the panel-context fallback in
   * resolveConnection is the only place that still reads it.
   */
  activeConnectionId = null;
  /**
   * Agent auto-connect switch (issue #25): when true the agent may connect
   * saved SSH resources itself (ssh_connect_profile, and ssh_list shows the
   * saved resources). Persisted in ssh_fleet_settings; default OFF.
   */
  agentAutoConnect = false;
  /**
   * Global default execution policy ("standard" | "custom" | "allowAll") and
   * the custom tier's released deny-list category keys. Persisted in
   * ssh_fleet_settings; the default keeps the historical behavior where every
   * destructive pattern is held for the operator. Resource records may
   * override the tier per server; a session switch (execPolicySet) overrides
   * both in memory for one connection and never persists.
   */
  execPolicy = "standard";
  execPolicyAllow = [];
  execPolicyExact = [];
  /**
   * Last username the operator saved a server with; the panel prefills its
   * new-server form with it (issue #36 feedback — no manual knob). Persisted
   * in ssh_fleet_settings on every profileSave; null falls back to "root".
   */
  defaultUsername = null;
  /**
   * Borrowing (step two). OFF by default (decision 32). When on, a borrower
   * is granted directly (source "auto"); when off, the same-conversation
   * idle-root branch still grants directly, and everything else files a
   * borrow-request card on the panel and suspends the call until the
   * operator answers or the request times out.
   */
  allowBorrow = false;
  /** How long a borrow request may stay unanswered on the panel. */
  borrowRequestTimeoutMs = 300_000;
  /**
   * `${agentKey}\u0000${connectionId}` -> { resolve, timer } for a call
   * suspended on a pending borrow request. The panel's approve/reject RPC
   * resolves the wait; the timeout and the caller's abort signal remove it.
   */
  borrowWaits = new Map();
  /** Connections whose transport dropped while borrows were in flight;
   * new borrow requests refuse immediately until the transport is restored. */
  borrowDeadConnections = new Set();
  /**
   * How long an exec may wait in a connection's FIFO slot before it is
   * dropped with queue-timeout (step two C). Separate from any command
   * timeout; the settings page carries it from step two H on.
   */
  queueTimeoutMs = 600_000;
  /**
   * v0.8.0 step 3a: connection reclaim switches (design §2.2). Both OFF by
   * default (decision D1: 默认关＝不断开); the idle window is 1–120 minutes,
   * default 5. Persisted in ssh_fleet_settings; the settings page owns them.
   */
  reclaimEndDisconnect = false;
  reclaimIdleDisconnect = false;
  reclaimIdleMinutes = 5;
  /**
   * v0.8.0 step 3d: queue mode (design §5). "sync" (default) parks a queued
   * call in the FIFO until its turn; "async" returns a receipt immediately
   * and wakes the caller with a follow-up when the turn comes. Persisted in
   * ssh_fleet_settings; the settings page owns it.
   */
  queueMode = "sync";
  /**
   * v0.8.0 step 3d: async-queue bookkeeping (design §5). ticket id ->
   * { agentKey, connectionId, seq, deadline, wakes, tool, state }; and
   * agentKey -> the timestamp of its last wake, the 30s rate-limit clock.
   */
  asyncTickets = new Map();
  asyncWakeAt = new Map();
  /**
   * Reconcile backstop (design §2.1, D8): agentKey -> consecutive sweeps
   * where the key owned a connection but the host registry no longer lists
   * it. An owner is only treated as ENDED after consecutive misses — a
   * single miss may be a resume gap or a missed event. Only the owner's OWN
   * in-flight calls / held lease / working state count as liveness evidence
   * (M7: never another agent's pending borrow request).
   */
  reconcileMissing = new Map();
  /** The 30s reconcile + idle-sweep timer handle (unref'd; cleared on unload). */
  reclaimSweepTimer = null;
  /** connectionId -> true while a reclaim/transfer is draining this connection
   * (re-entry guard: a second event on the same connection is a no-op). */
  reclaimInFlight = new Set();
  /** connectionId -> [resolve, …]: sleepers waiting for a queue kick. */
  execKicks = new Map();
  /** connectionId -> seq of the slot currently RUNNING (the FIFO head leaves
   * the queue when it starts, so the next waiter must not mistake itself for
   * the head before the running one has finished). */
  execRunning = new Map();
  /** agentKey -> count of live queue slots (queued or running); drives the
   * shared working flag so concurrent calls do not clear each other's state. */
  workingCounts = new Map();
  /**
   * Interface language last resolved from DSH's own Settings → Language by
   * the browser half ("zh" | "en"), or null before the first write-back.
   * There is no manual language switch: the plugin always follows the host,
   * and this stored value lets the host half (agent-visible messages) speak
   * the same language from the first message built after boot.
   */
  language = null;
  /**
   * Whether the plugin follows DSH's own Settings → Language ("true", the
   * default) or is pinned to the stored `language` value ("false", operator
   * edit of ssh_fleet_settings.json). When false the host language is neither
   * followed nor written back by the browser half.
   */
  autoApplySystemLanguage = true;
  profileTable = null;
  groupTable = null;
  credentialTable = null;
  /** known_hosts table (host:port → fingerprint record); null until [Service.init]. */
  knownHostTable = null;
  /** KnownHosts adapter over `knownHostTable`; null until [Service.init]. */
  knownHosts = null;
  /** Operator settings table; null until [Service.init]. */
  settingsTable = null;
  /** Remote-workspace bindings table and its adapter; null until [Service.init]. */
  remoteWorkspaceTable = null;
  remoteWorkspaces = null;
  /** Borrow-ownership persistence (step two F); null until [Service.init]. */
  ownershipTable = null;
  /**
   * Profile connections whose agent owner died with the previous plugin
   * instance (restart semantics, decision 5). Kept for the panel's confirm
   * surface, but since v0.7.5 boot clears the persisted ownership table and
   * never repopulates this map — the gate below is inert by design: after a
   * restart any agent may re-bind a saved server directly. profileId → {ownerKey, at}.
   */
  staleOwnership = new Map();
  /** Usage-log durable half (step two G); null until [Service.init]. */
  usageTable = null;
  /** Usage-log in-memory ring (step two G): bounded, redacted, panel-safe. */
  usageLog = createUsageLog();
  /**
   * v0.8.0 step 3b: the in-memory day index (design §3) — rowId → record,
   * filled by the boot scan and kept in sync by logUsage/pruneUsageLog, so
   * queries and prunes never scan the storage table per call. null until
   * [Service.init] opens the domain.
   */
  usageIndex = null;
  /** v0.8.0 step 3b: retention window in days (default 7, operator 1–90). */
  usageRetentionDays = USAGE_RETENTION_DEFAULT_DAYS;
  /** v0.8.0 step 3b: the daily retention timer handle (unref'd). */
  usageRetentionTimer = null;
  /** v0.8.0 step 3b: last write-time prune stamp (debounce). */
  lastUsagePruneAt = 0;

  constructor(ctx, config = {}) {
    super(ctx, "sshOps");
    this.config = {
      defaultReadTimeoutMs: READ_TIMEOUT_MS,
      maxBufferBytes: MAX_BUFFER_BYTES,
      maxCommandOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
      maxCaptureBytes: MAX_CAPTURE_BYTES,
      streamHeartbeatMs: STREAM_HEARTBEAT_MS,
      registerDbAgentTools: parseDbToolRegistration(),
      dbToolsOnDemand: !/^(0|false)$/i.test(process.env.DSH_SSH_FLEET_DB_TOOLS_ON_DEMAND ?? process.env.DSH_SSH_OPS_DB_TOOLS_ON_DEMAND ?? ""),
      maxDbRows: parseDbRows(),
      // Session recording is on by default; the directory defaults to
      // ~/.dsh/ssh-fleet-logs and is resolved lazily on first use.
      sessionLogEnabled: true,
      sessionLogDir: undefined,
      // The remote's output encoding. Undefined means UTF-8; an operator who
      // knows the remote speaks GBK/GB18030 sets it explicitly.
      terminalEncoding: parseTerminalEncoding(),
      // W3: the local partial-output log directory. `false` turns the write
      // off, a string overrides the default location.
      execPartialLogDir: undefined,
      ...config
    };
    // Where the W3 partial-output logs go. Undefined on a service built
    // without the constructor (the panel and the unit tests build one with
    // Object.create): those never write a file to the operator's home.
    // The environment is read HERE, in the production path: the operator can
    // switch the log off (DSH_SSH_FLEET_EXEC_PARTIAL_LOG=off) or move it
    // (DSH_SSH_FLEET_EXEC_PARTIAL_LOG_DIR=…) without touching the profile.
    this.partialLogDirPath = resolvePartialLogDir({ config: this.config.execPartialLogDir, env: process.env });
    // Tear down all connections when the plugin fiber unloads.
    ctx.effect(() => () => {
      for (const task of this.transferTasks.entries.values()) task.controller.abort(new Error("Plugin unloaded"));
      this.transferTasks.close();
      for (const conn of this.connections.values()) {
        conn.closing = true;
        if (conn.reconnectTimer !== null) clearTimeout(conn.reconnectTimer);
        // W2: the pending cleanup of a dead record dies with the plugin.
        this.cancelDeadGrace(conn);
        // Unload closes tunnel listeners too: a surviving listener's late
        // accept would call forwardOut on an ended client (#32).
        this.closeConnectionTunnels(conn);
        // Decision 5 (restart semantics): in-flight commands are left to
        // finish on their own — NO conn.client.end() here. Closing the
        // transport would hang up the remote session mid-command (the remote
        // sshd SIGHUPs its children), which is exactly the interruption the
        // operator declined. The orphaned client dies with the host process,
        // or earlier when the remote side drops the idle session; the
        // persisted ownership records + the panel's confirm gate keep an
        // agent from immediately re-binding the same single-session host
        // while that orphan session is still holding the seat.
      }
      this.connections.clear();
      this.sessions.clear();
      this.exitedSessions.clear();
      for (const voucher of this.operatorApprovals.values()) {
        if (voucher.timer !== undefined) clearTimeout(voucher.timer);
      }
      this.operatorApprovals.clear();
      // Waiting borrowers get a clean refusal: the plugin is going away, so
      // nobody will ever answer the card.
      for (const wait of this.borrowWaits.values()) {
        if (wait.timer !== undefined) clearTimeout(wait.timer);
        try { wait.resolve({ granted: false, reason: "unloaded" }); } catch {}
      }
      this.borrowWaits.clear();
      this.borrowDeadConnections.clear();
      // Queued execs wake with a clean refusal too: no plugin, no turn.
      for (const sleepers of this.execKicks.values()) {
        for (const resolve of sleepers) {
          try { resolve(false); } catch {}
        }
      }
      this.execKicks.clear();
      // Parked lease waiters wake with a clean refusal too.
      for (const sleepers of (this.leaseKicks?.values() ?? [])) {
        for (const resolve of sleepers) {
          try { resolve(false); } catch {}
        }
      }
      this.leaseKicks?.clear();
      this.activeConnectionId = null;
      this.pinnedConnections?.clear();
      this.agentScopeStore?.clear();
      try { this.dbOps?.closeAll().catch(() => {}); } catch {}
    }, "ssh-fleet: cleanup");
    this.dbOps = new DbOpsManager(this, this.config.maxDbRows);
    // Streaming file routes (workbench S6 patch): reactive inject — no hard
    // activation dependency, so compositions without a webserver simply never
    // serve the byte plane. Same registration pattern the typert gateway uses
    // for the /api/remote.mux WebSocket (connection.requestRejection guard +
    // webServer.register prefix route, disposed with this fiber).
    ctx.inject(["connection", "webServer"], (hostCtx) => {
      hostCtx.effect(() => hostCtx.webServer.register({
        kind: "prefix",
        path: STREAM_ROUTE_PREFIX,
        // The webServer admits the route first (DSH 0.3.0-rc.1) and passes the
        // admitted Peer as the third handler argument; older hosts pass none.
        handler: (req, res, peer) => {
          this.handleStreamRoute(req, res, hostCtx.connection, peer);
        }
      }), "ssh-fleet: streaming file routes");

    });
  }

  async [Service.init]() {
    // One-time rebrand migration (0.5.0): the JSON storage backend rejects a
    // unit file whose embedded `unit.name` does not match the opened domain,
    // so every pre-rebrand ssh_ops_* file must be copied to its ssh_fleet_*
    // name (header rewritten) before the first open. Every pair fails
    // independently and never blocks the service from starting.
    try {
      // The migration must target the SAME root the storage backend serves:
      // a profile patch can override dsh-storage-json's `root`, which no env
      // variable can see. Ask the storage hub for the json backend and read
      // its root; fall back to the env/home heuristic only when the hub is
      // unavailable (tests, exotic assemblies).
      let migrationRoot;
      try {
        const hub = this.ctx.get?.("storage") ?? this.ctx.storage;
        const backend = hub?.backend?.get?.("json");
        if (typeof backend?.root === "string" && backend.root.trim() !== "") migrationRoot = backend.root;
      } catch {}
      const migratedDomains = migrateLegacyStorageDomains({
        root: migrationRoot,
        log: (message) => this.ctx.logger?.warn?.(`[dsh-ssh-fleet] ${message}`)
      });
      if (migratedDomains > 0) this.ctx.logger?.warn?.(`[dsh-ssh-fleet] migrated ${migratedDomains} legacy storage domain(s)`);
    } catch {}
    const domain = await this.ctx.storageDomain.open(profileDomainSpec);
    this.profileTable = domain.table("profiles");
    this.groupTable = domain.table("groups");
    this.ctx.effect(() => () => domain.close(), "ssh-fleet: profile domain close");
    const credentialDomain = await this.ctx.storageDomain.open(credentialDomainSpec);
    this.credentialTable = credentialDomain.table("credentials");
    this.ctx.effect(() => () => credentialDomain.close(), "ssh-fleet: credential domain close");
    const dbDomain = await this.ctx.storageDomain.open(dbProfileDomainSpec);
    this.dbProfileTable = dbDomain.table("profiles");
    this.ctx.effect(() => () => dbDomain.close(), "ssh-fleet: db profile domain close");
    const knownHostDomain = await this.ctx.storageDomain.open(knownHostDomainSpec);
    this.knownHostTable = knownHostDomain.table("known_hosts");
    this.knownHosts = new KnownHosts(this.knownHostTable);
    this.ctx.effect(() => () => knownHostDomain.close(), "ssh-fleet: known-host domain close");
    const settingsDomain = await this.ctx.storageDomain.open(settingsDomainSpec);
    this.settingsTable = settingsDomain.table("settings");
    this.ctx.effect(() => () => settingsDomain.close(), "ssh-fleet: settings domain close");
    // Load the persisted operator switch; a missing row (first boot) keeps the
    // safe default off, and a read failure must not block service startup.
    try {
      const settingsRecord = this.settingsTable.get(SETTINGS_ROW_ID) ?? {};
      const loaded = loadSettingsRecord(settingsRecord);
      this.agentAutoConnect = loaded.agentAutoConnect;
      this.featureSettings = settingsRecord.features;
      this.execPolicy = loaded.execPolicy;
      this.execPolicyAllow = loaded.execPolicyAllow;
      this.execPolicyExact = loaded.execPolicyExact;
      this.defaultUsername = loaded.defaultUsername;
      // An explicit choice drives the host half from the first message it
      // builds. With no choice stored, the host keeps its default (zh) and
      // the browser half adopts DSH's language and writes it back.
      this.language = loaded.language;
      // "false" pins the stored language: the browser half must never follow
      // (or write back) the host language. Absent defaults to true so first
      // installs keep the auto-follow behaviour.
      this.autoApplySystemLanguage = loaded.autoApplySystemLanguage;
      // Progressive disclosure switches (goal ⑤): default enabled.
      this.disclosureEnabled = loaded.disclosureEnabled;
      this.disclosureAutoRelease = loaded.disclosureAutoRelease;
      // v0.7.4: "chat-only tool calls", default off (see loadSettingsRecord).
      this.disclosureStrictStandalone = loaded.disclosureStrictStandalone;
      // Borrowing switches (step two): OFF by default; the request timeout
      // bounds a borrower's suspension on the panel card.
      this.allowBorrow = loaded.allowBorrow;
      // v0.7.2: borrow reminders to the owner, ON by default (see loadSettingsRecord).
      this.borrowReminders = loaded.borrowReminders;
      this.borrowRequestTimeoutMs = loaded.borrowRequestTimeoutMs;
      this.queueTimeoutMs = loaded.queueTimeoutMs;
      this.leaseTimeoutMs = loaded.leaseTimeoutMs;
      // v0.8.0 step 3a: reclaim switches (both default OFF, decision D1);
      // the idle window clamps to 1–120 minutes (default 5).
      this.reclaimEndDisconnect = loaded.reclaimEndDisconnect;
      this.reclaimIdleDisconnect = loaded.reclaimIdleDisconnect;
      this.reclaimIdleMinutes = loaded.reclaimIdleMinutes;
      // v0.8.0 step 3b: usage-log retention window (1–90 days, default 7).
      this.usageRetentionDays = loaded.usageRetentionDays;
      // v0.8.0 step 3d: queue mode (default "sync"; design §5).
      this.queueMode = loaded.queueMode;
      // Materialize the default: the flag is an operator-editable field of
      // ssh_fleet_settings.json, so a record that predates it must gain the
      // explicit "true" on first load after the upgrade — otherwise the
      // settings file would never show the knob the operator can flip.
      if (settingsRecord.autoApplySystemLanguage === undefined) {
        await this.settingsTable.put(SETTINGS_ROW_ID, {
          ...settingsRecord,
          autoApplySystemLanguage: true,
          updatedAt: new Date().toISOString()
        });
      }
      // The browser half refreshes this from the live host on every load;
      // until then it is the best-known host language.
      if (this.language !== null) setLanguage(this.language);
    } catch {}
    const workspaceDomain = await this.ctx.storageDomain.open(remoteWorkspaceDomainSpec);
    this.remoteWorkspaceTable = workspaceDomain.table("workspaces");
    this.remoteWorkspaces = new RemoteWorkspaceStore(this.remoteWorkspaceTable);
    this.ctx.effect(() => () => workspaceDomain.close(), "ssh-fleet: remote workspace domain close");
    this.registerTools(this.ctx);
    // Progressive tool disclosure (goal ⑤): core six stay visible, the
    // remote-ops, file-transfer and database families hide until a release
    // path fires.
    // Wired after registerTools so pack lists can honour the operator's
    // tunnel/db family switches. Graceful when the host lacks the agents or
    // skills service: the gate simply stays off.
    try {
      const disclosureDomain = await this.ctx.storageDomain.open(disclosureDomainSpec);
      this.disclosureTable = disclosureDomain.table("sessions");
      this.ctx.effect(() => () => disclosureDomain.close(), "ssh-fleet: disclosure domain close");
      this.disclosure = initDisclosure({ ctx: this.ctx, service: this, table: this.disclosureTable });
      this.ctx.effect(() => () => this.disclosure?.dispose?.(), "ssh-fleet: disclosure controller dispose");
      const skillDispose = registerFleetOpsSkill(this.ctx);
      if (skillDispose !== null) this.ctx.effect(() => () => { try { skillDispose(); } catch {} }, "ssh-fleet: fleet-ops skill provider");
    } catch (error) {
      this.log?.(`progressive disclosure unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Restart semantics (step two F, revised 2026-12-17): clear the persisted
    // ownership table instead of reading it back. Every physical connection is
    // gone after a restart, so the operator's ruling (c) is that any agent may
    // re-bind a saved server right away — `staleOwnership` stays empty and the
    // confirm gate below never fires. Storage trouble degrades to "nothing to
    // clear": same as before, the gate simply stays open.
    try {
      const ownershipDomain = await this.ctx.storageDomain.open(ownershipDomainSpec);
      this.ownershipTable = ownershipDomain.table("ownership");
      this.ctx.effect(() => () => ownershipDomain.close(), "ssh-fleet: ownership domain close");
      let cleared = 0;
      for (const [profileId] of await this.ownershipTable.entries()) {
        try { await this.ownershipTable.delete(profileId); cleared += 1; } catch { /* best effort per row */ }
      }
      if (cleared > 0) {
        this.log?.(`borrow ownership: cleared ${cleared} persisted record(s) at boot; agents may re-bind saved servers without confirmation`);
      }
    } catch (error) {
      this.log?.(`borrow ownership persistence unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Step-two G: the usage log's durable half. v0.8.0 step 3b (design §3):
    // the boot scan fills the in-memory day index (rowId → record) so queries
    // and prunes never touch the storage table per call, the ring still loads
    // the newest 500 events for the legacy decoration view, and retention
    // pruning runs once at boot — an install that was off for a month comes
    // up trimmed. A failed read only means the panel starts from an empty
    // ring; the judgment is by record.at, so old ms keys need no migration.
    try {
      const usageDomain = await this.ctx.storageDomain.open(usageDomainSpec);
      this.usageTable = usageDomain.table("events");
      this.ctx.effect(() => () => usageDomain.close(), "ssh-fleet: usage-log domain close");
      this.usageIndex = new Map();
      const history = [];
      for (const [rowId, record] of await this.usageTable.entries()) {
        history.push({ rowId, record });
        this.usageIndex.set(rowId, record);
      }
      history.sort((left, right) => String(left.record?.at ?? "").localeCompare(String(right.record?.at ?? "")));
      for (const { record } of history.slice(-500)) {
        if (typeof record?.kind === "string") {
          this.usageLog.record({ kind: record.kind, agentKey: record.agentKey ?? null, connectionId: record.connectionId ?? null, source: record.source ?? null, command: record.digest === null ? undefined : record.digest, reason: normalizeCloseReason(record.reason) });
        }
      }
      // Boot-time retention prune (design §3): drops events older than the
      // configured window, old ms keys included.
      await this.pruneUsageLog();
      this.armUsageRetentionTimer();
    } catch (error) {
      this.log?.(`usage log persistence unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // v0.8.0 step 3a: lifecycle wiring (design §2.1). `agent/disposed` is the
    // host's paired disposal edge (dsh-agent AgentRegistry.emitDisposed): the
    // agent is ALREADY removed from the registry when it fires, and the payload
    // { agent } carries the exact removed agent (agent.id === agentKey). A
    // sub-agent's DESTROY fires the same event (dsh-subagent's manager relies
    // on it); a continuable child's task completion does NOT dispose it, so
    // this edge cleanly separates "gone for good" from "idle but resumable".
    // Registered through ctx.effect so unload removes it. Same subscription
    // shape as the agent/created listener in progressive-disclosure.js.
    try {
      if (typeof this.ctx?.on === "function") {
        const offDisposed = this.ctx.on("agent/disposed", (payload) => {
          const agentKey = payload?.agent?.id;
          if (isAgentKey(agentKey)) void this.handleAgentEnded(agentKey);
        });
        this.ctx.effect(() => () => { try { offDisposed?.(); } catch { /* best effort */ } }, "ssh-fleet: agent/disposed subscription");
      }
    } catch (error) {
      this.log?.(`agent/disposed subscription unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The reconcile backstop + idle-reclaim sweep (30s, unref'd, effect-owned).
    this.armReclaimSweeps();
    this.ftpHub = createFtpHub();
    this.ctx.effect(() => () => this.ftpHub?.disposeAll(), "ssh-fleet: ftp hub dispose");
    // The model must know which of its tools reach which filesystem. Announced
    // only for a bound workspace, so an ordinary local workspace keeps the
    // system prompt it always had (issue #38).
    this.ctx.inject(["systemPrompt"], (promptCtx) => {
      promptCtx.effect(() => promptCtx.systemPrompt.context({
        name: "ssh-fleet:remote-workspace",
        order: promptCtx.systemPrompt.getContextOrder("WORKING_DIRECTORY") + 1,
        required: false,
        interpolate: false,
        text: (context) => {
          try {
            return this.remoteWorkspacePromptFor(context?.agent?.session);
          } catch {
            return "";
          }
        }
      }), "ssh-fleet: remote workspace prompt");
    });
  }

  // ── Remote workspaces (issue #38) ──────────────────────────────────────────

  /**
   * The binding that governs one host directory, deepest workspace wins.
   * @param {string|undefined} directory - canonical host path.
   * @returns {{record: object, relative: string}|undefined} binding, if any.
   */
  remoteBindingFor(directory) {
    if (this.remoteWorkspaces === null || typeof directory !== "string") return undefined;
    try {
      return this.remoteWorkspaces.findForPath(directory);
    } catch {
      return undefined;
    }
  }

  /**
   * The binding governing one Session, by identity first and directory second.
   * DSH 0.4 workspaces have no `path` and may own several directories: a
   * session whose cwd sits in ANY directory of the workspace its id belongs
   * to (`registry.resolveBySession`) matches that workspace's id binding,
   * regardless of where the cwd is. Failing that, every stored binding is
   * tried against its directory set (the workspace's live directories for id
   * bindings, the stored path for legacy ones), canonicalized, deepest win.
   * A non-local execution host (`workingDirectory.host`) makes the binding
   * inapplicable: the caller must treat the session as unbound, and `execHost`
   * carries the host for prompt wording. Never throws.
   * @param {object|undefined} session - Agent Session.
   * @returns {{record: object|undefined, relative: string|undefined, execHost: object|undefined}|undefined}
   *   binding plus relative part (undefined when the session has no binding),
   *   and the execution host when the session runs off the local host.
   */
  remoteBindingForSession(session) {
    if (this.remoteWorkspaces === null || session === undefined || session === null) return undefined;
    const execHost = sessionExecHost(this, session);
    const directory = this.sessionDirectory(session);
    let registry;
    try { registry = this.ctx.get("workspaceRegistry"); } catch { registry = undefined; }
    // Membership first: the workspace that accounts this session id decides,
    // even when the cwd is elsewhere. `relative` is computed against every
    // directory of that workspace; `null` (cwd in none of them) is a valid
    // answer meaning "bound, but from the remote root".
    const member = workspaceForSessionId(registry, session.id);
    if (member !== undefined && typeof member.id === "string") {
      const byId = this.remoteWorkspaces.getById(member.id);
      if (byId !== undefined) {
        let relative = null;
        if (typeof directory === "string" && directory !== "") {
          let deepest = -1;
          for (const candidate of workspaceDirectories(member, registry)) {
            const part = hostDirectoryRelative(candidate, directory);
            if (part === null) continue;
            const depth = hostDirectoryDepth(candidate);
            if (depth > deepest) {
              relative = part;
              deepest = depth;
            }
          }
        }
        return { record: byId, relative, execHost };
      }
    }
    if (typeof directory !== "string" || directory === "") return { record: undefined, relative: undefined, execHost };
    let best;
    for (const record of this.remoteWorkspaces.list()) {
      let directories;
      if (typeof record.workspaceId === "string" && registry !== undefined) {
        let workspace;
        try { workspace = registry.get?.(record.workspaceId); } catch { workspace = undefined; }
        directories = workspace !== undefined ? workspaceDirectories(workspace, registry) : [];
        if (directories.length === 0 && typeof record.workspacePath === "string" && record.workspacePath !== "") {
          directories = [record.workspacePath];
        }
      } else {
        directories = typeof record.workspacePath === "string" && record.workspacePath !== "" ? [record.workspacePath] : [];
      }
      for (const candidate of directories) {
        const relative = hostDirectoryRelative(candidate, directory);
        if (relative === null) continue;
        const depth = hostDirectoryDepth(candidate);
        if (best === undefined || depth > best.depth) best = { record, relative, depth };
      }
    }
    if (best !== undefined) return { record: best.record, relative: best.relative, execHost };
    return { record: undefined, relative: undefined, execHost };
  }

  /**
   * The committed working directory of one Agent Session. New hosts expose the
   * live projection through `workingDirectory`; older supported hosts only
   * carry the original directory in `session.header.cwd`. Prefer the projection
   * and fall back to the header so a remote workspace never becomes a silent
   * no-op on DSH 0.2.0 or a profile that omits the optional service.
   * @param {object|undefined} session - Agent Session.
   * @returns {string|undefined} absolute host directory.
   */
  sessionDirectory(session) {
    if (session === undefined || session === null) return undefined;
    const directories = this.ctx.get("workingDirectory");
    if (typeof directories?.get === "function") {
      try {
        const current = directories.get(session);
        if (typeof current === "string" && current !== "") return current;
      } catch {}
    }
    return typeof session.header?.cwd === "string" && session.header.cwd !== ""
      ? session.header.cwd
      : undefined;
  }

  /**
   * The committed working directory of the Agent that issued a tool call.
   * Reading a projection (when available) keeps this a pure lookup.
   * @param {object|undefined} exec - tool execution context.
   * @returns {string|undefined} absolute host directory.
   */
  sessionDirectoryOf(exec) {
    return this.sessionDirectory(exec?.agent?.session);
  }

  /**
   * Resolve the nearest existing SFTP path through `realpath`, appending any
   * missing suffix. This closes the symbolic-link escape left by lexical
   * containment: `/root/link/new-file` is checked against the real target of
   * `link`, not the visible spelling under the bound root.
   * @param {object} sftp - raw ssh2 SFTP subsystem.
   * @param {string} target - absolute POSIX path.
   * @returns {Promise<string>} canonical absolute path with the missing suffix.
   */
  async canonicalRemotePath(sftp, target) {
    const suffix = [];
    let candidate = target;
    for (;;) {
      try {
        const resolved = await this.sftpCall(sftp, (cb) => sftp.realpath(candidate, cb));
        return posix.join(resolved, ...suffix.reverse());
      } catch (error) {
        if (suffix.length === 0) {
          const attrs = await this.sftpCall(sftp, (cb) => sftp.lstat(target, cb)).catch(() => undefined);
          if (attrs !== undefined && (attrs.mode & 0o170000) === 0o120000) {
            throw new RemoteWorkspacePathError(
              `refusing to operate through an unresolved symbolic link: ${JSON.stringify(target)}`,
              REMOTE_WORKSPACE_OUTSIDE
            );
          }
        }
        const parent = posix.dirname(candidate);
        if (parent === candidate) throw error;
        suffix.push(posix.basename(candidate));
        candidate = parent;
      }
    }
  }

  /**
   * Verify that the path's real target stays under the binding's real root.
   * The operation still uses the operator-visible spelling; this check only
   * decides whether that spelling is safe to follow.
   * @param {object} connection - live SSH connection record.
   * @param {string} root - bound remote root.
   * @param {string} target - resolved remote path.
   * @returns {Promise<void>} rejects on symlink escape or verification failure.
   */
  async assertRemoteWorkspaceTarget(connection, root, target) {
    const sftp = await this.requireSftp(connection);
    if (!sftp.ok) {
      throw new RemoteWorkspacePathError(
        `remote workspace path could not be verified: ${sftp.error.message}`,
        REMOTE_WORKSPACE_OFFLINE
      );
    }
    let canonicalRoot;
    let canonicalTarget;
    try {
      canonicalRoot = await this.canonicalRemotePath(sftp.sftp, root);
      canonicalTarget = await this.canonicalRemotePath(sftp.sftp, target);
    } catch (error) {
      if (error instanceof RemoteWorkspacePathError) throw error;
      throw new RemoteWorkspacePathError(
        `remote workspace path could not be verified: ${error.message}`,
        REMOTE_WORKSPACE_OFFLINE
      );
    }
    if (!isRemotePathInside(canonicalRoot, canonicalTarget)) {
      throw new RemoteWorkspacePathError(
        `path resolves outside the remote workspace root ${JSON.stringify(root)} through a symbolic link: ${JSON.stringify(target)}`,
        REMOTE_WORKSPACE_OUTSIDE
      );
    }
  }

  /**
   * Resolve one SFTP tool request for the calling session. Unbound sessions
   * keep the historical behaviour (absolute path, caller's default
   * connection). A bound session resolves relative paths under its remote
   * root, refuses escapes, and never silently talks to another server than
   * the one the binding names. A session that sits in a subdirectory of the
   * workspace maps that subdirectory under the remote root, so `.` means the
   * same place on both sides.
   *
   * Multi-agent scoping — the connection, in order: explicit id (must be the
   * bound server AND the caller's own), else the caller's own default
   * connection when it is the bound server, else a NEW connection to the
   * bound server owned by the caller (binding autoConnect permitting). No
   * scanning for, and no reuse of, another agent's connection. The panel
   * context (no agent key) keeps reusing any live connection to the bound
   * server, as before.
   * @param {{connectionId?: string, path: string}} request - tool arguments.
   * @param {object|undefined} exec - tool execution context.
   * @returns {Promise<{connectionId: string|undefined, path: string, bound: boolean}>} resolved target.
   * @throws {RemoteWorkspacePathError} on an escape or an offline binding.
   */
  async resolveRemoteToolPath(request, exec) {
    const session = exec?.agent?.session;
    // A session identifies its workspace by id; the panel context has no
    // session and keeps the directory lookup it always had.
    const binding = session !== undefined && session !== null
      ? this.remoteBindingForSession(session)
      : this.remoteBindingFor(this.sessionDirectoryOf(exec));
    // A session on a non-local execution host keeps its own file tools: never
    // point fleet's sftp at the bound server, which would be a second remote.
    if (binding?.execHost !== undefined) return { connectionId: request.connectionId, path: request.path, bound: false };
    if (binding === undefined || binding.record === undefined) return { connectionId: request.connectionId, path: request.path, bound: false };
    const agentKey = agentKeyOf(exec);
    const record = binding.record;
    // `relative` is null when the session belongs to the bound workspace but
    // works outside every one of its directories: the remote root is then the
    // correct base, and the stored main directory must not override it.
    const subdirectory = binding.relative ?? null;
    const base = subdirectory === null || subdirectory === "" ? record.remotePath : `${record.remotePath}/${subdirectory}`;
    let resolvedPath;
    try {
      resolvedPath = resolveRemotePath(base, request.path, record.remotePath);
    } catch (error) {
      throw new RemoteWorkspacePathError(error.message, REMOTE_WORKSPACE_OUTSIDE);
    }
    let connection;
    if (request.connectionId !== undefined) {
      const selected = this.resolveConnection(request.connectionId, agentKey);
      if (!selected.ok) {
        throw new RemoteWorkspacePathError(selected.error.message, selected.error.code === "borrow-required" ? "borrow-required" : REMOTE_WORKSPACE_OFFLINE);
      }
      const matchesBinding = selected.connection.profileId === record.profileId
        && findReusableProfileConnection([selected.connection], record.profileId, { reuseExisting: true }) !== null;
      if (!matchesBinding) {
        throw new RemoteWorkspacePathError(
          `this workspace is bound to ${record.remotePath} on another server; omit connection_id or pass your own live connection to its saved SSH resource`,
          REMOTE_WORKSPACE_OFFLINE
        );
      }
      connection = selected.connection;
    } else {
      connection = await this.requireRemoteWorkspaceConnection(record, agentKey);
    }
    await this.assertRemoteWorkspaceTarget(connection, record.remotePath, resolvedPath);
    return { connectionId: connection.id ?? connection.connectionId, path: resolvedPath, bound: true, workspaceRoot: record.remotePath };
  }

  /**
   * Make a workspace connection visibly usable in the right-side panel. A
   * healthy transport without a live PTY is not enough: the operator must see
   * the server the agent is reading or writing. Revealing never moves the
   * panel's viewing pointer (that is the operator's click alone) — the
   * `agentRevealId` token is what lets the browser open the pane.
   * @param {object} connection - live connection record.
   * @param {{reused: boolean, agentKey: string|null}} state - rollback context.
   * @returns {Promise<object>} the same connection after its terminal is open.
   */
  async revealRemoteWorkspaceConnection(connection, state) {
    const connectionId = connection.id ?? connection.connectionId;
    let openedSessionId = null;
    const liveSession = [...connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== undefined && session.exited === null && session.stream !== null;
    });
    const rollback = async (error) => {
      if (!state.reused) await this.disconnect({ connectionId }, { reason: CLOSE_REASON_ROLLBACK }).catch(() => {});
      else if (openedSessionId !== null) await this.closeSession({ sessionId: openedSessionId }).catch(() => {});
      throw new RemoteWorkspacePathError(error.message, REMOTE_WORKSPACE_OFFLINE);
    };
    if (!liveSession) {
      const opened = await this.openSession({ connectionId, openedBy: "agent", agentKey: state.agentKey ?? null });
      if (!opened.ok) return rollback(opened.error);
      openedSessionId = opened.value.sessionId;
    }
    connection.agentRevealId = randomUUID();
    return connection;
  }

  /**
   * The live connection a binding works through for one caller.
   *
   * Agent caller: its OWN default connection when that is the bound server;
   * otherwise a new connection to the bound server, owned by the caller —
   * inside the operator-wide agentAutoConnect switch and the binding's own
   * autoConnect flag, exactly like ssh_connect_profile. Another agent's live
   * connection to the same server is never picked up.
   *
   * Panel caller (agentKey null): reuse any live connection to the bound
   * server, otherwise honor the binding's auto-connect flag (historical
   * behavior, unchanged).
   * @param {object} record - binding record.
   * @param {string|null} agentKey - calling agent's session id, or null.
   * @returns {Promise<object>} live connection record.
   * @throws {RemoteWorkspacePathError} when it cannot be brought up.
   */
  async requireRemoteWorkspaceConnection(record, agentKey = null) {
    if (!isAgentKey(agentKey)) {
      const reusable = findReusableProfileConnection([...this.connections.values()], record.profileId, { reuseExisting: true });
      if (reusable !== null) return this.revealRemoteWorkspaceConnection(reusable, { reused: true, agentKey: null });
      const connected = await this.profileConnect({ profileId: record.profileId, reuseExisting: true });
      if (!connected.ok) throw new RemoteWorkspacePathError(`remote workspace is offline: ${connected.error.message}`, REMOTE_WORKSPACE_OFFLINE);
      const connection = this.connections.get(connected.value.connectionId);
      if (connection === undefined) throw new RemoteWorkspacePathError("remote workspace connection disappeared while connecting", REMOTE_WORKSPACE_OFFLINE);
      return this.revealRemoteWorkspaceConnection(connection, { reused: false, agentKey: null });
    }
    const profile = this.requireProfileTable().get(record.profileId);
    if (profile === undefined) {
      throw new RemoteWorkspacePathError(`the SSH resource bound to this workspace no longer exists`, REMOTE_WORKSPACE_OFFLINE);
    }
    const scope = this.agentScope();
    const defaultId = scope.defaultConnectionOf(agentKey);
    const own = defaultId === undefined ? undefined : this.connections.get(defaultId);
    if (own !== undefined && own.profileId === record.profileId
      && findReusableProfileConnection([own], record.profileId, { reuseExisting: true }) !== null) {
      return this.revealRemoteWorkspaceConnection(own, { reused: true, agentKey });
    }
    // A single-session host keeps ONE login session: opening a second
    // connection for this workspace would take that slot away from whoever
    // holds it. Reuse the live connection instead — as a borrow when it
    // belongs to somebody else, so the gate still decides.
    if (this.isRestrictedHost(record.profileId)) {
      const live = this.restrictedHostConnection(record.profileId);
      if (live !== null) {
        const ownerKey = scope.ownerOf(live.id);
        if (ownerKey !== null && ownerKey !== agentKey) {
          const borrow = await this.acquireBorrow(live.id, agentKey, { command: "" });
          if (!borrow.ok) throw new RemoteWorkspacePathError(borrow.error.message, REMOTE_WORKSPACE_OFFLINE);
        }
        scope.setDefaultConnectionUnowned(agentKey, live.id);
        return this.revealRemoteWorkspaceConnection(live, { reused: true, agentKey });
      }
    }
    if (record.autoConnect !== true) {
      throw new RemoteWorkspacePathError(`remote workspace is offline: connect ${JSON.stringify(profile.name)} in the SSH panel, or enable auto-connect for this workspace`, REMOTE_WORKSPACE_OFFLINE);
    }
    if (!this.agentAutoConnect) {
      throw new RemoteWorkspacePathError(t(AUTO_CONNECT_DISABLED_MESSAGE), REMOTE_WORKSPACE_OFFLINE);
    }
    // Always the caller's own, new connection: never another agent's live one.
    const connected = await this.profileConnect({ profileId: record.profileId, reuseExisting: false });
    if (!connected.ok) {
      throw new RemoteWorkspacePathError(`remote workspace is offline: ${connected.error.message}`, REMOTE_WORKSPACE_OFFLINE);
    }
    const connection = this.connections.get(connected.value.connectionId);
    if (connection === undefined) {
      throw new RemoteWorkspacePathError("remote workspace connection disappeared while connecting", REMOTE_WORKSPACE_OFFLINE);
    }
    scope.setDefaultConnection(agentKey, connected.value.connectionId);
    return this.revealRemoteWorkspaceConnection(connection, { reused: false, agentKey });
  }

  /**
   * The prompt paragraph for one Session, empty unless its directory is bound.
   * @param {object|undefined} session - Session whose prompt is assembled.
   * @returns {string} declaration of the remote root and the tools that reach it.
   */
  remoteWorkspacePromptFor(session) {
    if (session === undefined || session === null || this.remoteWorkspaces === null) return "";
    const binding = this.remoteBindingForSession(session);
    if (binding === undefined || binding.record === undefined) return "";
    const profile = this.requireProfileTable().get(binding.record.profileId);
    if (profile === undefined) return "";
    // The stored directory is a snapshot from save time; the registry knows
    // where the workspace lives now.
    let workspacePath = binding.record.workspacePath ?? "";
    if (typeof binding.record.workspaceId === "string" && binding.record.workspaceId !== "") {
      try {
        const registry = this.ctx.get("workspaceRegistry");
        const workspace = registry?.get?.(binding.record.workspaceId);
        const main = workspace !== undefined ? workspaceMainDirectory(workspace, registry) : undefined;
        if (main !== undefined) workspacePath = main;
      } catch {}
    }
    return remoteWorkspacePromptText({
      workspacePath,
      remotePath: binding.record.remotePath,
      resourceName: profile.name,
      username: profile.username,
      host: profile.host,
      port: profile.port,
      relative: binding.relative,
      ...(binding.execHost !== undefined ? { execHostId: binding.execHost.id } : {})
    });
  }

  /**
   * Move legacy path-keyed bindings onto their stable workspace id.
   *
   * A legacy row names a DIRECTORY; a 0.4 workspace has an id and may own
   * several directories, so a directory-keyed row cannot follow a workspace
   * whose main directory moved. Re-keying it keeps the binding attached to
   * the workspace it was made for.
   *
   * The move never overwrites a binding the operator already owns: a row
   * that exists under the workspace id WINS (its data and its creation time
   * stay untouched) and the legacy rows are retired by their OWN key. When
   * no id row exists, the legacy data is carried over with its original
   * creation time. Either way the workspace ends up with exactly one row,
   * so a re-bind is not silently reverted by a stale row and an unbind is
   * not silently undone by the next list.
   *
   * @param {object} registry - DSH's workspace registry.
   * @returns {Promise<void>} resolves when every legacy row was handled.
   */
  async migrateLegacyRemoteWorkspaces(registry) {
    if (this.remoteWorkspaces === null || registry === undefined || registry === null) return;
    const legacyRows = this.remoteWorkspaces.listEntries().filter((row) => {
      const id = row.record?.workspaceId;
      return typeof id !== "string" || id === "";
    });
    if (legacyRows.length === 0) return;
    // Group the legacy rows by the workspace they name: one workspace keeps
    // one binding, so its rows converge onto a single id row.
    const groups = new Map();
    for (const row of legacyRows) {
      const path = row.record?.workspacePath;
      if (typeof path !== "string" || path === "") continue;
      let workspace;
      try { workspace = await resolveWorkspaceByDirectory(registry, path); } catch { continue; }
      const id = workspaceIdOf(workspace);
      if (id === undefined) continue;
      const group = groups.get(id);
      if (group === undefined) groups.set(id, [row]);
      else group.push(row);
    }
    for (const [id, rows] of groups) {
      let workspace;
      try { workspace = registry.get?.(id); } catch { workspace = undefined; }
      const main = workspace !== undefined ? workspaceMainDirectory(workspace, registry) : undefined;
      await this.remoteWorkspaces.migrateToWorkspaceId(id, main ?? rows[0].record.workspacePath, rows);
    }
  }

  /**
   * The row key of the legacy path-keyed binding of one workspace, if the
   * store still holds one. A save that re-keys the workspace retires that
   * row, so one workspace never shows two bindings.
   * @param {string} workspaceId - stable DSH 0.4 workspace id.
   * @param {object} registry - DSH's workspace registry.
   * @returns {Promise<string|undefined>} the row key to retire.
   */
  async legacyRemoteWorkspaceKey(workspaceId, registry) {
    if (typeof workspaceId !== "string" || workspaceId === "") return undefined;
    for (const row of this.remoteWorkspaces.listEntries()) {
      const id = row.record?.workspaceId;
      if (typeof id === "string" && id !== "") continue;
      const path = row.record?.workspacePath;
      if (typeof path !== "string" || path === "") continue;
      let workspace;
      try { workspace = await resolveWorkspaceByDirectory(registry, path); } catch { continue; }
      if (workspaceIdOf(workspace) === workspaceId) return row.key;
    }
    return undefined;
  }

  /**
   * Bindings the operator may edit, plus the workspace and resource choices to
   * bind them to. Workspace candidates come from DSH's own registry, so the
   * browser never guesses a canonical path.
   */
  async remoteWorkspaceList() {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", t("远程工作区存储尚未就绪")) };
    try {
      let registry;
      try { registry = this.ctx.get("workspaceRegistry"); } catch { registry = undefined; }
      // Legacy rows are re-keyed onto their workspace id before the panel
      // reads the store, so one workspace is never listed twice.
      if (registry !== undefined) await this.migrateLegacyRemoteWorkspaces(registry);
      // W2: only a live connection counts as connected here.
      const connectedProfileIds = new Set([...this.connections.values()]
        .filter((connection) => connection.dead !== true && connection.closing !== true)
        .map((connection) => connection.profileId).filter(Boolean));
      const bindings = [];
      for (const record of this.remoteWorkspaces.list()) {
        const profile = this.requireProfileTable().get(record.profileId);
        let workspacePath = record.workspacePath ?? "";
        const workspaceId = typeof record.workspaceId === "string" && record.workspaceId !== "" ? record.workspaceId : undefined;
        if (workspaceId !== undefined && registry !== undefined) {
          // Refresh the human-readable main directory from the registry;
          // the stored snapshot may be stale after a move or reorder.
          try {
            const workspace = registry.get?.(workspaceId);
            const main = workspace !== undefined ? workspaceMainDirectory(workspace, registry) : undefined;
            if (main !== undefined) workspacePath = main;
          } catch {}
        }
        bindings.push({
          workspacePath,
          remotePath: record.remotePath,
          profileId: record.profileId,
          profileName: profile?.name ?? "",
          host: profile?.host ?? "",
          port: profile?.port ?? 22,
          username: profile?.username ?? "",
          autoConnect: record.autoConnect === true,
          connected: connectedProfileIds.has(record.profileId),
          ...(profile === undefined ? { missingResource: true } : {}),
          ...(workspaceId !== undefined ? { workspaceId } : {})
        });
      }
      // DSH 0.4 removed Workspace.path: resolve each directory through the
      // workspace's default environment and skip entries whose main directory
      // cannot be resolved. `directories` carries every resource directory,
      // so a session in a non-main directory still maps to its workspace.
      const workspaces = [];
      for (const workspace of registry?.list?.() ?? []) {
        const directories = workspaceDirectories(workspace, registry);
        if (directories.length === 0) continue;
        const path = directories[0];
        workspaces.push({
          path,
          title: workspace.title ?? path,
          directories,
          ...(workspaceIdOf(workspace) !== undefined ? { id: workspaceIdOf(workspace) } : {})
        });
      }
      return { ok: true, value: { bindings, workspaces } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-list-failed", error.message) };
    }
  }

  /**
   * Create or replace one binding. The target must be one DSH itself
   * registered — by stable workspace id, or by a directory its registry
   * knows (a typo would otherwise bind a directory no session ever uses) —
   * and the resource must still exist. When the registry holds any entry
   * but the target resolves to no known directory, the save is refused
   * instead of silently accepting an arbitrary path (the W9B hole: a
   * registry whose entries all fail to resolve used to pass anything).
   */
  async remoteWorkspaceSave(request) {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", t("远程工作区存储尚未就绪")) };
    try {
      const profile = this.requireProfileTable().get(request.profileId);
      if (profile === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${request.profileId}" does not exist`) };
      const registry = this.ctx.get("workspaceRegistry");
      let workspace;
      let workspaceId;
      if (typeof request.workspaceId === "string" && request.workspaceId !== "") {
        try { workspace = registry?.get?.(request.workspaceId); } catch { workspace = undefined; }
        if (workspace !== undefined && workspace !== null) workspaceId = workspace.id;
      }
      if (workspace === undefined && typeof request.workspacePath === "string" && request.workspacePath !== "") {
        workspace = await resolveWorkspaceByDirectory(registry, request.workspacePath);
        if (workspace !== undefined && typeof workspace.id === "string" && workspace.id !== "") workspaceId = workspace.id;
      }
      if (workspace === undefined && workspaceId === undefined && typeof request.workspacePath === "string" && request.workspacePath !== "") {
        // Legacy hosts (no registry) and unresolved directories keep the
        // path as the binding identity; the validation below still guards it.
        workspaceId = undefined;
      }
      const listed = registry?.list?.() ?? [];
      const known = new Set();
      for (const candidate of listed) {
        for (const directory of workspaceDirectories(candidate, registry)) known.add(canonicalizeHostDirectory(directory));
      }
      const targetMain = workspace !== undefined ? workspaceMainDirectory(workspace, registry) : undefined;
      const targetDirectory = targetMain ?? request.workspacePath;
      if (listed.length > 0 && (targetDirectory === undefined || !known.has(canonicalizeHostDirectory(targetDirectory)))) {
        return { ok: false, error: fail("no-workspace", `workspace "${request.workspacePath ?? request.workspaceId ?? ""}" is not registered in DSH`) };
      }
      let remotePath;
      try {
        remotePath = normalizeRemoteRoot(request.remotePath);
      } catch (error) {
        return { ok: false, error: fail(REMOTE_WORKSPACE_OUTSIDE, error.message) };
      }
      // One workspace holds one binding: a save that re-keys it retires the
      // legacy path-keyed row it replaces, and that row's creation time
      // carries over into the new one.
      const replacesKey = workspaceId !== undefined ? await this.legacyRemoteWorkspaceKey(workspaceId, registry) : undefined;
      const record = await this.remoteWorkspaces.save({
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(typeof targetDirectory === "string" && targetDirectory !== "" ? { workspacePath: targetDirectory } : {}),
        ...(replacesKey !== undefined ? { replacesKey } : {}),
        profileId: request.profileId,
        remotePath,
        autoConnect: request.autoConnect === true
      });
      return { ok: true, value: { binding: {
        ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
        workspacePath: record.workspacePath,
        remotePath: record.remotePath,
        profileId: record.profileId,
        profileName: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        autoConnect: record.autoConnect === true,
        // W2: a dead/closing connection is not "connected" for the binding.
        connected: [...this.connections.values()].some((connection) =>
          connection.profileId === record.profileId && connection.dead !== true && connection.closing !== true)
      } } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-save-failed", error.message) };
    }
  }

  /** Unbind one workspace, by id or by directory. Unknown keys are an idempotent no-op. */
  async remoteWorkspaceDelete(request) {
    if (this.remoteWorkspaces === null) return { ok: false, error: fail("storage-not-ready", t("远程工作区存储尚未就绪")) };
    try {
      let registry;
      try { registry = this.ctx.get("workspaceRegistry"); } catch { registry = undefined; }
      // A workspace can still carry a legacy path-keyed row next to its id
      // row. Converge the rows first: removing only the id row would let the
      // leftover migrate back and the binding would come back from the dead.
      if (registry !== undefined) await this.migrateLegacyRemoteWorkspaces(registry);
      const removed = await this.removeRemoteWorkspaceBinding(request, registry);
      return { ok: true, value: { removed } };
    } catch (error) {
      return { ok: false, error: fail("remote-workspace-delete-failed", error.message) };
    }
  }

  /**
   * Remove the binding one request names.
   *
   * The request names a workspace either by its id or by the directory it
   * lives in (the shape an old client sends). A directory is resolved
   * through the registry to the workspace id, so an old client can unbind a
   * binding the redesign re-keyed; the id row and every row that stores that
   * directory go together, so no leftover row brings the binding back.
   * @param {object} request - delete request.
   * @param {object|undefined} registry - DSH's workspace registry.
   * @returns {Promise<boolean>} whether a row was removed.
   */
  async removeRemoteWorkspaceBinding(request, registry) {
    const id = typeof request?.workspaceId === "string" && request.workspaceId !== "" ? request.workspaceId : undefined;
    if (id !== undefined && this.remoteWorkspaces.getById(id) !== undefined) {
      return this.remoteWorkspaces.remove({ workspaceId: id });
    }
    const directory = typeof request?.workspacePath === "string" && request.workspacePath !== "" ? request.workspacePath : undefined;
    if (directory === undefined) return this.remoteWorkspaces.remove(request);
    // The workspace was re-keyed: resolve the directory to its id.
    if (registry !== undefined) {
      let workspace;
      try { workspace = await resolveWorkspaceByDirectory(registry, directory); } catch { workspace = undefined; }
      const workspaceId = workspaceIdOf(workspace);
      if (workspaceId !== undefined && this.remoteWorkspaces.getById(workspaceId) !== undefined) {
        return this.remoteWorkspaces.remove({ workspaceId });
      }
    }
    // A row keyed by the directory itself, or one that only stores it.
    return this.remoteWorkspaces.remove({ workspacePath: directory });
  }

  // ── Remote methods ─────────────────────────────────────────────────────────

  async list() {
    // Panel rows carry each owner's conversation title; fill the cache first.
    await this.refreshAgentTitles(this.connectionOwnerKeys());
    const connections = [];
    for (const [connectionId, c] of this.connections) {
      const connection = {
        connectionId,
        host: c.host,
        port: c.port,
        username: c.username,
        connected: !c.dead && !c.closing,
        sessions: [...c.sessions]
      };
      // Lets the panel word an empty terminal area as "never opened" rather
      // than "closed" (an agent's ssh_connect opens no terminal by design).
      if (c.terminalOpened === true) connection.terminalOpened = true;
      // Strict Typert results must be JSON-safe: optional fields must be
      // absent, rather than present with an `undefined` value.
      if (c.name !== undefined) connection.name = c.name;
      // The browser reveals agent-opened sessions, and a new request token
      // also reveals reused connections whose existing PTY was human-opened.
      if ([...c.sessions].some((sessionId) => this.sessions?.get(sessionId)?.openedBy === "agent")) connection.agentSession = true;
      if (c.agentRevealId !== undefined) connection.agentRevealId = c.agentRevealId;
      // Ownership/status (multi-agent scoping). Optional: absent rather than
      // `undefined`, and never present on the historical shape's own keys.
      Object.assign(connection, this.connectionScopeFields(connectionId));
      // v0.7.6 top-line signal: whether an agent is operating on this
      // connection right now. Panel-only — the agent-facing views project
      // rows through their own output schema (src/tools/ssh-session.js) and this
      // key is not declared there — so it rides list() here rather than
      // connectionScopeFields, keeping the decision-51 boundary untouched.
      connection.agentActive = this.connectionAgentActive(connectionId);
      connections.push(connection);
    }
    const value = { connections, activeConnectionId: this.activeConnectionId };
    // Saved resources reach the agent only after the operator opted in
    // (issue #25); with the switch off, ssh_list keeps today's strict
    // live-connections-only stance.
    if (this.agentAutoConnect) {
      try {
        value.resources = this.savedResourceSummaries();
      } catch {}
    }
    return { ok: true, value };
  }

  /**
   * The agent-facing list (ssh_list). Default mode: one row per agent that
   * has a default connection, plus the caller's own row marked as such.
   * `detail: "full"`: the complete list() value with the same ownership
   * fields. Conversation titles are never included (decision 51).
   */
  async listAgentView(agentKey = null, { detail = "default" } = {}) {
    const base = await this.list();
    if (!base.ok) return base;
    if (detail === "full") return base;
    const scope = this.agentScope();
    const rows = [];
    for (const [ownerKey, connectionId] of scope.entries().defaults) {
      const connection = this.connections.get(connectionId);
      if (connection === undefined) continue;
      rows.push({
        ...this.connectionScopeFields(connectionId),
        connectionId,
        host: connection.host,
        port: connection.port,
        username: connection.username,
        owner: ownerKey === agentKey ? "you" : `agent-${ownerKey.slice(-8)}`,
        mine: ownerKey === agentKey,
        restrictedHost: connection.restrictedHost === true,
        // W2: the agent-facing row says whether the transport is LIVE. A
        // record whose transport is confirmed dead (or closing) must not
        // look like a usable connection.
        connected: connection.dead !== true && connection.closing !== true,
        // Strict Typert results: an absent name is omitted, never null.
        ...(connection.name !== undefined ? { name: connection.name } : {})
      });
    }
    return { ok: true, value: { agentKey, defaultConnections: rows, activeConnectionId: base.value.activeConnectionId } };
  }

  /**
   * What WOULD happen if `agentKey` used `connectionId` right now — the
   * acquireBorrow decision order with every side effect removed: no grant, no
   * request card, no owner reminder. Returns null when no borrow is involved
   * (the caller owns the connection, or it is unowned). `ownerNotified`
   * states whether a grant would drop a non-waking reminder into the owner's
   * session: true only when the borrow-reminder switch is on AND this borrower
   * was not already announced on this connection (v0.7.2 — the rule
   * notifyOwnerOfBorrow applies, so the outlook and the reminder agree).
   * Verdicts that grant nothing say `false`.
   */
  borrowOutlook(agentKey, connectionId) {
    if (!isAgentKey(agentKey)) return null;
    const scope = this.agentScope();
    const owner = scope.ownerOf(connectionId);
    if (owner === null || owner === agentKey) return null;
    const outlook = {
      outcome: "needs-operator",
      waitsForOperator: true,
      maxWaitSeconds: null,
      ownerNotified: this.borrowReminders !== false && this.connections?.get?.(connectionId)?.borrowReminderShownTo?.has(agentKey) !== true,
      requestCap: null
    };
    const existing = scope.permissionOf(agentKey, connectionId, Date.now());
    if (existing?.status === "active") return { ...outlook, outcome: "already-active", waitsForOperator: false, ownerNotified: false };
    if (existing?.status === "revoking") return { ...outlook, outcome: "revoking", waitsForOperator: false, ownerNotified: false };
    if (this.borrowDeadConnections?.has(connectionId)) return { ...outlook, outcome: "unavailable", waitsForOperator: false, ownerNotified: false };
    // Same source as acquireBorrow: a connection flagged dead or closing is
    // refused at once there, so the outlook refuses it too instead of
    // promising an operator wait that would never be answered.
    const target = this.connections.get(connectionId);
    if (target?.dead === true || target?.closing === true) return { ...outlook, outcome: "unavailable", waitsForOperator: false, ownerNotified: false };
    const requestCap = scope.pendingReasonOf(agentKey, connectionId) ?? null;
    if (requestCap !== null) return { ...outlook, outcome: "request-capped", waitsForOperator: false, ownerNotified: false, requestCap };
    const meta = this.resolveAgentMeta(agentKey);
    if (this.allowBorrow === true) return { ...outlook, outcome: "auto-allowed", waitsForOperator: false };
    if (meta !== null && Array.isArray(meta.ancestors) && meta.ancestors.includes(owner)) {
      const rootId = meta.ancestors[meta.ancestors.length - 1] ?? owner;
      if (this.isConversationRootIdle(rootId)) return { ...outlook, outcome: "auto-same-conversation", waitsForOperator: false };
    }
    outlook.maxWaitSeconds = Math.max(1, Math.round((this.borrowRequestTimeoutMs ?? 300_000) / 1000));
    return outlook;
  }

  /**
   * Remember who last ran a command on a host: the session (null = the
   * operator's panel), the time, and a digest that went through BOTH the
   * shared redactor and the cross-session credential mask. Returns the
   * previous record so the caller can report it before this run replaces it.
   */
  noteHostActivity(connection, agentKey, command, at = Date.now()) {
    this.hostActivity ??= new Map();
    const key = hostKeyOf(connection);
    const previous = this.hostActivity.get(key) ?? null;
    // A clock that went backwards must not overwrite the last real anchor.
    if (previous !== null && at < previous.at) return previous;
    this.hostActivity.set(key, { agentKey: isAgentKey(agentKey) ? agentKey : null, at, digest: maskPeerDigest(digestCommand(command ?? "")) });
    // One entry per host; drop the ones nobody would be told about again.
    for (const [staleKey, record] of this.hostActivity) {
      if (at - record.at > PEER_ACTIVITY_WINDOW_MS) this.hostActivity.delete(staleKey);
    }
    return previous;
  }

  /** The syntax note for a remote shell, or null when none is needed. */
  remoteShellNote(shell) {
    switch (shellSyntaxNoteKey(shell)) {
      case "zsh":
        return t("zsh：通配符没有匹配到文件时会直接报错（no matches found），请给通配符加引号，或改用 find。");
      case "fish":
        return t("fish：语法与 POSIX sh 差异较大（变量用 set 赋值，命令替换用括号），请按 fish 规则书写。");
      case "csh":
        return t("csh/tcsh：语法与 POSIX sh 不同，请按 csh 规则书写。");
      case "powershell":
        return t("PowerShell：命令是 cmdlet 而不是 POSIX 工具，请用 PowerShell 语法。");
      default:
        return null;
    }
  }

  /**
   * Hints attached to one FINISHED ssh_exec (0.6.4): same-host peer activity
   * and the remote shell identity. The earlier host record is read before
   * this run replaces it, so a caller is never reported as its own peer.
   * Returns the value itself (same object) when there is nothing to add.
   *
   * Noise rule D1 (v0.7.2): on a SHARED connection — an agent holds a live
   * borrow permission on it — the peer-activity note stays off. Everybody on
   * a shared connection knows about everybody else, so the line would fire on
   * nearly every call and say nothing new. Judged here, at decoration time,
   * without locks: a grant that lapses or is revoked while the command was in
   * flight simply restores the note on this result. The activity is still
   * recorded above either way, so a third, unshared connection to the same
   * machine keeps being told.
   *
   * Noise rule D2 (v0.7.2): the remote-shell note is shown ONCE per agent per
   * connection. Who was told is remembered on the connection record
   * (`shellHintShownTo`): a disconnect discards the record and with it the
   * memory, a self-healed transport keeps both (the shell did not change). An
   * agent joins the set only when the note was really produced here — a probe
   * that has not answered yet produces nothing and remembers nothing, so a
   * later result can still be the one that tells it. Callers that are not
   * agents (the panel) are never deduplicated.
   */
  decorateExecResult(value, agentKey, command, { now = Date.now() } = {}) {
    const connection = this.connections.get(value.connectionId);
    if (connection === undefined) return value;
    const previous = this.noteHostActivity(connection, agentKey, command, now);
    const me = isAgentKey(agentKey) ? agentKey : null;
    // Session ids are UUIDs, but a caller spelled in another case or with
    // stray whitespace is still the same caller, never its own peer.
    const sameCaller = (left, right) => left === right
      || (left !== null && right !== null && String(left).trim().toLowerCase() === String(right).trim().toLowerCase());
    const hints = {};
    const shared = shouldSuppressPeerActivity(this.agentScope().activeBorrowerKeysOf(value.connectionId, now));
    if (!shared && previous !== null && (previous.agentKey === null || isAgentKey(previous.agentKey))
      && !sameCaller(previous.agentKey, me) && now >= previous.at && now - previous.at <= PEER_ACTIVITY_WINDOW_MS) {
      hints.peerActivity = {
        secondsAgo: Math.max(1, Math.round((now - previous.at) / 1000)),
        agent: previous.agentKey === null ? "panel" : this.shortAgentLabel(previous.agentKey),
        digest: previous.digest
      };
    }
    if (connection.remoteEnv !== undefined && connection.remoteEnv !== null) {
      const told = isAgentKey(agentKey) && connection.shellHintShownTo?.has(agentKey) === true;
      if (!told) {
        hints.remote = { os: connection.remoteEnv.os ?? null, shell: connection.remoteEnv.shell ?? null };
        if (isAgentKey(agentKey)) (connection.shellHintShownTo ??= new Set()).add(agentKey);
      }
    }
    void this.probeRemoteShell(value.connectionId, { now });
    return hints.peerActivity === undefined && hints.remote === undefined ? value : { ...value, ...hints };
  }

  /**
   * Identify the remote OS and shell once per connection, in the background,
   * over a separate exec channel — the caller's own command output and exit
   * code are never touched. Started by the connect tools and after each
   * ssh_exec; the result is cached on the connection and surfaces on later
   * results. A failed probe leaves no hint and is not retried for a while.
   */
  probeRemoteShell(connectionId, { now = Date.now(), timeoutMs = 8000 } = {}) {
    const connection = this.connections.get(connectionId);
    if (connection === undefined || connection.remoteEnv !== undefined || connection.remoteProbing === true) return Promise.resolve(null);
    if (connection.dead === true || connection.closing === true || typeof connection.client?.exec !== "function") return Promise.resolve(null);
    // A stamp in the future (clock set back, VM restored) counts as expired:
    // it must never suppress the probe forever.
    if (connection.remoteProbedAt !== undefined) {
      const age = now - connection.remoteProbedAt;
      if (age >= 0 && age < REMOTE_PROBE_RETRY_MS) return Promise.resolve(null);
    }
    connection.remoteProbing = true;
    return new Promise((resolve) => {
      let settled = false;
      let stdout = "";
      let stream = null;
      let timer = null;
      const finish = (env) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        connection.remoteProbing = false;
        connection.remoteProbedAt = Date.now();
        if (env !== null) connection.remoteEnv = env;
        resolve(env);
      };
      timer = setTimeout(() => {
        try { stream?.close(); } catch { /* the channel is already gone */ }
        finish(null);
      }, timeoutMs);
      try {
        connection.client.exec(REMOTE_PROBE_COMMAND, { pty: false }, (error, execStream) => {
          if (error) { finish(null); return; }
          // This callback runs OUTSIDE the Promise executor's try/catch: an
          // error thrown here would escape as an uncaught exception and take
          // the whole host process down, so guard the stream and absorb.
          if (typeof execStream?.on !== "function") {
            try { execStream?.close?.(); } catch { /* nothing to close */ }
            finish(null);
            return;
          }
          try {
            stream = execStream;
            execStream.on("data", (chunk) => {
              if (stdout.length < 4096) stdout += String(chunk).slice(0, 4096 - stdout.length);
            });
            execStream.on("error", () => { /* the close event reports the outcome */ });
            execStream.on("close", () => finish(parseRemoteProbe(stdout)));
          } catch {
            try { execStream.close?.(); } catch { /* the channel is already gone */ }
            finish(null);
          }
        });
      } catch { finish(null); }
    });
  }

  /** The caller's session header, or null when the host exposes none. */
  sessionHeaderOf(agentKey) {
    try {
      return this.ctx?.agents?.get?.(agentKey)?.session?.header ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Ownership diagnosis for one caller (ssh_inspect). Read-only: it runs
   * nothing, files no borrow request and wakes nobody. It answers from the
   * same tables the borrow flow consults: who the caller is, which
   * connections are theirs, who owns the named connection, what using it
   * would do now, and the advised next step. It exists because ownership is
   * recorded per conversation session — a forked, rewound or resumed session
   * inherits the transcript but not the connections named in it, and on
   * 2026-12-09 such a session borrowed its parent's connection blind.
   * Conversation titles are never included (decision 51).
   */
  inspectAgentView(agentKey = null, connectionId = null) {
    const scope = this.agentScope();
    const isAgent = isAgentKey(agentKey);
    const meta = this.resolveAgentMeta(agentKey);
    const header = this.sessionHeaderOf(agentKey);
    const ownConnections = [];
    for (const [ownerKey, ownedId] of scope.entries().defaults) {
      if (ownerKey !== agentKey) continue;
      const connection = this.connections.get(ownedId);
      if (connection === undefined) continue;
      ownConnections.push({
        connectionId: ownedId,
        host: connection.host,
        port: connection.port,
        username: connection.username,
        connected: connection.dead !== true && connection.closing !== true,
        ...(connection.name !== undefined ? { name: connection.name } : {})
      });
    }
    const caller = {
      label: isAgent ? this.shortAgentLabel(agentKey) : "panel",
      isAgent,
      defaultConnectionId: isAgent ? (scope.defaultConnectionOf(agentKey) ?? null) : null,
      isSubagent: isAgent ? meta.isSubagent === true : null,
      seeded: isAgent && header !== null ? header.isSeeded === true : null
    };
    const advice = [];
    if (isAgent && caller.seeded === true) {
      advice.push(t("本会话由回退或分叉产生：对话历史里提到的连接编号归原会话所有，不会随历史继承到本会话。"));
    }
    if (!isAgent) {
      advice.push(t("调用者不是对话中的 Agent，不存在归属与借用问题。"));
      return { ok: true, value: { mode: "self", agentKey: null, caller, ownConnections, advice } };
    }
    if (ownConnections.length === 0) {
      advice.push(t("你还没有自己的连接：用 ssh_connect_profile 连接已保存的服务器，或用 ssh_connect 新建。"));
    } else {
      advice.push(t("上面是你自己的连接，调用时可省略 connection_id 直接使用。"));
    }
    if (typeof connectionId !== "string" || connectionId === "") {
      advice.push(t("对话历史里出现的其他连接编号可能属于别的会话：用 ssh_inspect 带上 connection_id 再查一次，即可确认归属与借用后果。"));
      return { ok: true, value: { mode: "self", agentKey, caller, ownConnections, advice } };
    }
    const connection = this.connections.get(connectionId);
    if (connection === undefined) {
      advice.push(t(`没有编号为 ${connectionId} 的连接。编号来自 ssh_connect 的返回或 ssh_list，不要凭记忆或名称拼写。`));
      return { ok: true, value: { mode: "connection", agentKey, caller, ownConnections, target: { connectionId, exists: false }, advice } };
    }
    const owner = scope.ownerOf(connectionId);
    const ownership = owner === null ? "unowned" : owner === agentKey ? "self" : "foreign";
    const target = {
      connectionId,
      exists: true,
      host: connection.host,
      port: connection.port,
      username: connection.username,
      connected: connection.dead !== true && connection.closing !== true,
      restrictedHost: connection.restrictedHost === true,
      ownership,
      owner: ownership === "self" ? "you" : ownership === "unowned" ? "unowned" : this.shortAgentLabel(owner),
      ownerWorking: owner !== null ? this.agentWorkingState(owner) : null,
      ...(connection.name !== undefined ? { name: connection.name } : {})
    };
    const lastUsedAt = scope.lastUsedAt(connectionId);
    if (lastUsedAt !== null && lastUsedAt !== undefined) {
      target.lastUsedAt = new Date(lastUsedAt).toISOString();
      target.lastUsedAgoMs = Math.max(0, Date.now() - lastUsedAt);
    }
    // Settle expiry first so `permission` and `borrow` describe one state:
    // permissionOf rewrites an expired grant to revoked in place, and the
    // outlook reads through the same call.
    const livePermission = scope.permissionOf(agentKey, connectionId, Date.now()) ?? scope.rawPermissionOf(agentKey, connectionId);
    const permission = livePermission ? { status: String(livePermission.status), source: typeof livePermission.source === "string" ? livePermission.source : null } : null;
    const borrow = this.borrowOutlook(agentKey, connectionId);
    if (ownership === "self") advice.push(t("这条连接属于你，可直接使用。"));
    else if (ownership === "unowned") advice.push(t("这条连接目前无主，任何会话都可以直接使用。"));
    else if (borrow !== null) {
      switch (borrow.outcome) {
        case "already-active":
          advice.push(t("你持有这条连接的有效借用许可，可直接使用；拥有者可在 SSH 面板收回。"));
          break;
        case "revoking":
          advice.push(t("你对这条连接的借用正在被收回，现在不能使用；请改用自己的连接。"));
          break;
        case "unavailable":
          advice.push(t("这条连接已断开，暂时不能借用。"));
          break;
        case "auto-allowed":
          advice.push(t("操作者已开启「允许借用」：直接使用会自动获得许可。首次借用会提醒拥有者会话（不唤醒它），再次借用不再提醒；操作者可在设置中关闭借用提醒。"));
          break;
        case "auto-same-conversation":
          advice.push(t("你与拥有者属于同一对话且主 Agent 空闲：直接使用会自动获得许可。首次借用会提醒拥有者会话（不唤醒它），再次借用不再提醒；操作者可在设置中关闭借用提醒。"));
          break;
        case "request-capped":
          advice.push(borrow.requestCap === "agent-cap"
            ? t("你已有一条待批的借用申请，现在再申请会被拒绝；等它处理完，或改用自己的连接。")
            : t("这条连接的待批借用申请已满，现在再申请会被拒绝；稍后再试，或改用自己的连接。"));
          break;
        default:
          advice.push(t(`这条连接属于别的会话。直接使用会挂起，直到操作者在 SSH 面板批准，最长等待约 ${borrow.maxWaitSeconds} 秒；批准后首次借用会提醒拥有者会话（不唤醒它），再次借用不再提醒；操作者可在设置中关闭借用提醒。`));
      }
      if (borrow.outcome !== "already-active" && ownConnections.length === 0) {
        advice.push(t("如非必要，优先建立你自己的连接：同一台服务器可以各建各的，互不影响。"));
      }
    }
    return { ok: true, value: { mode: "connection", agentKey, caller, ownConnections, target, permission, borrow, advice } };
  }

  /**
   * Saved SSH resources as the agent may see them: coordinates only. The
   * caller gates on `agentAutoConnect`; a storage failure must not take
   * `list()` down, so callers wrap this in try/catch.
   */
  savedResourceSummaries() {
    // W2: a dead (or closing) connection is not a live connection — the
    // agent-facing saved-server list must not claim it is connected.
    const connectedProfileIds = new Set(
      [...this.connections.values()]
        .filter((connection) => connection.dead !== true && connection.closing !== true)
        .map((connection) => connection.profileId).filter(Boolean)
    );
    return [...this.requireProfileTable().entries()]
      .map(([profileId, record]) => ({
        profileId,
        name: record.name,
        host: record.host,
        port: record.port,
        username: record.username,
        connected: connectedProfileIds.has(profileId)
      }))
      .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
  }

  /** Saved resource names for error guidance; failures degrade to an empty list. */
  savedResourceNameList() {
    if (!this.agentAutoConnect) return [];
    try {
      return [...this.requireProfileTable().values()]
        .map((record) => record.name)
        .sort((left, right) => left.localeCompare(right, "zh-Hans-CN"));
    } catch {
      return [];
    }
  }

  /**
   * Point the PANEL at one connection. This is a pure viewing pointer: it
   * decides which terminal the right-side pane shows and nothing else. No
   * agent's default connection changes here — each agent routes through its
   * own default (agentScope()), so a click can no longer retarget a tool
   * call in flight. A refused switch leaves the previous pointer intact.
   */
  async selectConnection(request) {
    const connection = this.connections.get(request.connectionId);
    if (connection === void 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    }
    if (connection.dead || connection.closing) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is not usable`) };
    }
    this.activeConnectionId = request.connectionId;
    return { ok: true, value: { activeConnectionId: this.activeConnectionId } };
  }

  /**
   * Resolve a credential's primary factor plus its optional opposite-kind
   * secondary (dual-factor auth) from a refs triple. The passphrase slot is
   * shared: it holds the primary key's passphrase for key-primary records
   * and the secondary key's passphrase for password-primary records. The
   * secondary is optional — an unconfigured slot yields a single-factor auth.
   */
  async resolveCredentialAuth(refs, authKind) {
    const primary = await this.ctx.credentials.resolve(credentialRef(authKind === "password" ? refs.password : refs.privateKey));
    if (primary === undefined) return undefined;
    const passphrase = authKind === "key"
      ? await this.ctx.credentials.resolve(credentialRef(refs.passphrase))
      : undefined;
    const secondary = await this.ctx.credentials.resolve(credentialRef(authKind === "password" ? refs.privateKey : refs.password));
    const secondaryPassphrase = authKind === "password"
      ? await this.ctx.credentials.resolve(credentialRef(refs.passphrase))
      : undefined;
    return assembleAuth(authKind, primary.value, {
      passphraseValue: passphrase?.value,
      secondaryValue: secondary?.value,
      secondaryPassphraseValue: secondaryPassphrase?.value
    });
  }

  /**
   * Open an SSH connection. `agentKey` (the calling agent's session id) makes
   * the caller the connection's owner and its default connection; the panel
   * passes none and the connection stays unowned.
   */
  async connect(request) {
    let resolvedRequest = request;
    const agentKey = isAgentKey(request.agentKey) ? request.agentKey : null;
    if (request.credentialId !== undefined) {
      try {
        const credential = this.requireCredentialTable().get(request.credentialId);
        if (credential === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${request.credentialId}" does not exist`) };
        const refs = sharedCredentialRefs(request.credentialId);
        const auth = await this.resolveCredentialAuth(refs, credential.authKind);
        if (auth === undefined) return { ok: false, error: fail("credential-missing", `shared credential "${credential.name}" has no saved ${credential.authKind === "password" ? "password" : "private key"}`) };
        resolvedRequest = { ...request, auth };
      } catch (error) { return { ok: false, error: fail("credential-connect-failed", error.message) }; }
    }
    if (Array.isArray(resolvedRequest.proxyJumpProfileIds) && resolvedRequest.proxyJumpProfileIds.length > 0) {
      try {
        const seen = new Set();
        const proxyJump = [];
        for (const profileId of request.proxyJumpProfileIds) {
          if (seen.has(profileId)) return { ok: false, error: fail("jump-duplicate", t("同一条跳板链不能重复选择同一台服务器")) };
          seen.add(profileId);
          const profile = this.requireProfileTable().get(profileId);
          if (profile === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${profileId}" does not exist`) };
          const refs = profile.credentialId ? sharedCredentialRefs(profile.credentialId) : profileCredentialRefs(profileId);
          const auth = await this.resolveCredentialAuth(refs, profile.authKind);
          if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${profile.name}" has no saved credential`) };
          proxyJump.push({ host: profile.host, port: profile.port, username: profile.username, hostKeyMode: profile.hostKeyMode, auth });
        }
        return await this.connectInternal({ ...resolvedRequest, proxyJump }, undefined, agentKey);
      } catch (error) { return { ok: false, error: fail("profile-jump-connect-failed", error.message) }; }
    }
    return this.connectInternal(resolvedRequest, undefined, agentKey);
  }

  async connectInternal(request, profileId = undefined, agentKey = null) {
    const id = request.name ? `${request.name}-${randomUUID().slice(0, 8)}` : randomUUID();
    const connectConfig = {
      host: request.host,
      port: request.port ?? 22,
      username: request.username,
      readyTimeout: request.readyTimeout ?? 20000,
      keepaliveInterval: request.keepaliveInterval ?? KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: request.keepaliveCountMax ?? KEEPALIVE_COUNT_MAX
    };
    // Dual-factor devices require both factors on the same connection: apply
    // the primary and, when present, the secondary to the ssh2 config so the
    // auth handler can walk password → publickey in either server order.
    if (request.auth.password !== undefined) connectConfig.password = request.auth.password;
    if (request.auth.privateKey !== undefined) connectConfig.privateKey = request.auth.privateKey;
    if (request.auth.passphrase !== void 0) connectConfig.passphrase = request.auth.passphrase;
    if (request.auth.secondary?.kind === "key") {
      connectConfig.privateKey = request.auth.secondary.privateKey;
      if (request.auth.secondary.passphrase !== void 0) connectConfig.passphrase = request.auth.secondary.passphrase;
    } else if (request.auth.secondary?.kind === "password") {
      connectConfig.password = request.auth.secondary.password;
    }
    // Opt-in SSH agent forwarding (jump-host workflows): wire the local agent
    // into the config BEFORE the record exists — a missing agent is an
    // environment problem the user must fix, not a transient failure worth
    // retrying. On success every shell/exec channel on this connection
    // requests forwarding (ssh2 handles the auth-agent channel plumbing), and
    // the agent also becomes an additional auth method for the handshake.
    const agentApplied = applyAgentForwarding(connectConfig, request.agentForward === true);
    if (!agentApplied.ok) {
      return { ok: false, error: fail(agentApplied.error.code, agentApplied.error.message) };
    }
    const record = {
      id,
      client: null,
      hops: [],
      // When this transport was established. The restricted-host squeeze
      // detector compares it against a NEWER connection to the same host
      // (src/restricted-host.js): only a fresh login can have lost the
      // server's single session slot to a newcomer.
      createdAt: Date.now(),
      host: connectConfig.host,
      port: connectConfig.port,
      username: connectConfig.username,
      name: request.name,
      profileId,
      sessions: new Set(),
      // Whether any terminal was ever opened on this connection. The panel
      // tells "a terminal was opened and has since closed" from "no terminal
      // was ever opened" (an agent's ssh_connect opens none by design).
      terminalOpened: false,
      sftp: null,
      tunnels: new Map(),
      // Transport health / self-healing state: keep the auth config around so
      // a dropped transport can be re-established transparently instead of
      // forcing the user to open a brand-new session.
      connectConfig,
      // Legacy-KEX policy for this connection: an explicit request disables
      // the automatic retry, because the user already told us what to use.
      legacyAlgorithms: request.legacy === true,
      legacyFallback: false,
      // Identification-string repair: ssh2's parser refuses a few banners that
      // OpenSSH accepts, reporting them as a bare "Invalid identification
      // string". Set only after such a real rejection, so a healthy peer never
      // takes that path; `bannerRepairNote` explains what was rewritten.
      bannerRepair: false,
      bannerRepairNote: null,
      // `legacy: false` is an explicit "modern only, do NOT downgrade" — the
      // automatic retry is opt-out, not merely opt-in.
      allowLegacyDowngrade: request.legacy === undefined,
      // Authentication-stage telemetry: which methods were offered, what the
      // server still accepts, whether a keyboard-interactive prompt was
      // served. Feeds the structured connect-failure diagnosis and the
      // one-shot keyboard-interactive → plain-password fallback.
      authTracker: createAuthTracker(),
      kbdFallbackTried: false,
      proxyJump: Array.isArray(request.proxyJump) ? request.proxyJump : [],
      // Host-key TOFU mode for this connection (undefined → accept-new default
      // resolved in attachHostVerifier). Persisted on the record so transparent
      // reconnects re-check with the same policy.
      hostKeyMode: request.hostKeyMode,
      dead: true,
      closing: false,
      connecting: true,
      // W1: whether this connection's transport loss was already recorded as
      // a usage event (so a later close of the dead record is not logged
      // twice). Cleared when the transport is restored.
      lossRecorded: false,
      // Single-session-host flag copied from the saved resource after the
      // handshake (step two G): it feeds the panel rows and the failure
      // guidance when a second login under the same profile fails.
      restrictedHost: false,
      reconnectTimer: null,
      reconnectAttempts: 0,
      reconnectWaiters: [],
      // W2: the grace window of a confirmed-dead connection (see
      // startDeadGrace). While it runs, the automatic reconnect may still
      // restore this very record; when it expires the record is cleaned up
      // for good. `deadGraceStartedAt` says when the window opened.
      deadGraceTimer: null,
      deadGraceStartedAt: null
    };
    this.connections.set(id, record);
    let connected;
    try {
      connected = await this.connectClient(record, request.retries ?? CONNECT_RETRIES);
    } catch (error) {
      try { record.client?.end(); } catch {}
      for (const hop of record.hops) { try { hop.end(); } catch {} }
      void this.noteSessionLimitRefusal(record, error);
      this.connections.delete(id);
      return { ok: false, error: fail("connect-failed", `${error?.message ?? String(error)}${this.singleSessionConnectNote(profileId)}${this.connectFailureGuidance(agentKey)}`) };
    } finally {
      record.connecting = false;
    }
    if (!connected.ok) {
      this.connections.delete(id);
      // An agent's failed attempt must not loop on retries (decision 50).
      if (isAgentKey(agentKey) && connected.error?.message !== undefined) {
        return { ...connected, error: fail(connected.error.code ?? "connect-failed", `${connected.error.message}${this.singleSessionConnectNote(profileId)}${this.connectFailureGuidance(agentKey)}`) };
      }
      return connected;
    }
    // Carry the saved single-session flag onto the live record (step two G):
    // quick connects without a saved resource stay unflagged.
    try {
      record.restrictedHost = profileId !== undefined && this.profileTable?.get?.(profileId)?.singleSessionHost === true;
    } catch { /* a storage hiccup must not fail the connect */ }
    this.attachTransportHandlers(record);
    // Signal C (3c): silent best-effort sshd-config corroboration after a
    // successful connect. Fire-and-forget — it never blocks or fails the
    // connect, and every failure path stays silent (D10: evidence only).
    if (profileId !== undefined && profileId !== null) {
      void this.probeSingleSessionConfig(record, profileId);
    }
    const value = {
      connectionId: id,
      host: connectConfig.host,
      port: connectConfig.port,
      username: connectConfig.username
    };
    // See list(): the RPC gateway rejects `undefined` as a JSON value.
    if (request.name !== undefined) value.name = request.name;
    // Surface anything unusual about the handshake to the caller. Both warnings
    // can apply to one connection, so they accumulate rather than overwrite.
    const warnings = [];
    // A downgraded handshake must never be silent: a weakened transport is worse
    // than a slow one, because nobody thinks to upgrade the device afterwards.
    if (record.legacyFallback) {
      value.legacyFallback = true;
      warnings.push("This server offered no modern SSH key exchange; connected with the legacy diffie-hellman-group14-sha1 algorithm. The transport is weaker than the default — upgrade the device firmware when possible.");
    }
    // Nor must a rewritten banner: the peer is off-specification, and the user
    // should know the connection only exists because the line was repaired.
    if (record.bannerRepair) {
      value.bannerRepair = true;
      warnings.push(t(`对端的 SSH 横幅不符合 RFC 4253，ssh2 会直接拒绝这条连接；本次已按规范化后的横幅完成握手。${record.bannerRepairNote ?? ""}`));
    }
    if (warnings.length > 0) value.warning = warnings.join("\n");
    // A newly connected server is what the panel watches next, even if the
    // browser has not rendered its PTY yet. Pure viewing pointer. Only the
    // OPERATOR's own connect moves it: an agent connecting in the background
    // must not yank the terminal the operator is looking at (decision 8).
    if (!isAgentKey(agentKey)) this.activeConnectionId = id;
    // The calling agent owns the connection and it becomes that agent's
    // default — never anyone else's.
    if (isAgentKey(agentKey)) {
      this.agentScope().setDefaultConnection(agentKey, id);
      // Visibility is the safeguard (same contract as agentConnectProfile): an
      // agent's `ssh_connect` must show up in the panel as a server that agent
      // owns, not live on as an invisible transport. Without the viewing
      // pointer moving (above), this token is the only thing the browser's
      // poll acts on — and the one-shot cold-start adoption is already spent
      // once the operator has opened and closed a single server.
      record.agentRevealId = randomUUID();
    }
    return {
      ok: true,
      value
    };
  }

  // ── host-key TOFU ──────────────────────────────────────────────────────────

  /**
   * Build an ssh2 `hostVerifier` (key, verify) => boolean for a host:port.
   * Decides accept/record/reject against the known_hosts store; on rejection
   * stashes a verdict on `state` so the caller surfaces a non-retriable error,
   * and on first-seen acceptance stashes a record-to-persist after `ready`.
   */
  makeHostVerifier(state, host, port, mode) {
    return (key) => {
      try {
        const algorithm = blobAlgorithm(key);
        const presented = keyFingerprint(key);
        const known = this.knownHosts?.get(host, port);
        const verdict = decideHostKey({ mode, known, presentedFingerprint: presented, algorithm });
        if (!verdict.accept) {
          state.hostKeyMismatch = { reason: verdict.reason, host, port, mode, expected: verdict.expected, got: verdict.got ?? presented };
          return false;
        }
        if (verdict.record) {
          state.hostKeyToRecord = { host, port, fingerprint: verdict.record.fingerprint, algorithm: verdict.record.algorithm };
        }
        return true;
      } catch (error) {
        state.hostKeyMismatch = { reason: "verifier-error", host, port, mode, message: error.message };
        return false;
      }
    };
  }

  /** Attach a TOFU verifier to an ssh2 connect config (no-op when off or store not ready). */
  attachHostVerifier(config, state, host, port, mode) {
    const effective = mode ?? DEFAULT_HOST_KEY_MODE;
    if (this.knownHosts === null || effective === "off") return;
    config.hostVerifier = this.makeHostVerifier(state, host, port, effective);
  }

  /** Persist a first-seen host key after a successful handshake. */
  async persistFirstSeenHostKey(state) {
    const pending = state.hostKeyToRecord;
    if (!pending) return;
    state.hostKeyToRecord = null;
    if (this.knownHosts !== null) {
      await this.knownHosts.record(pending.host, pending.port, { fingerprint: pending.fingerprint, algorithm: pending.algorithm });
    }
  }

  /** Turn a stashed host-key verdict into a non-retriable result error. */
  hostKeyError(m) {
    const where = `${m.host}:${m.port}`;
    if (m.reason === "unseen-host") {
      return fail("host-key-unseen", `host key for ${where} is not previously trusted (mode ${m.mode}). Presented SHA256:${m.got}; verify it out of band. Strict mode will not create a trust record; follow your approved process before changing the profile policy.`);
    }
    if (m.reason === "host-key-mismatch") {
      return fail("host-key-mismatch", t(`host key for ${where} changed (mode ${m.mode}). Expected SHA256:${m.expected}; presented SHA256:${m.got}. This may be a man-in-the-middle or a re-provisioned server. Verify it out of band; if legitimate, use "忘记主机指纹" and reconnect.`));
    }
    return fail("host-key-error", `host key verification error for ${where} (mode ${m.mode}): ${m.message ?? m.reason}`);
  }

  /**
   * Establish (or re-establish) the ssh2 transport of a connection record.
   * Transient network failures are retried with backoff; authentication
   * failures are not.
   */
  async connectClient(record, retries = CONNECT_RETRIES) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (record.closing) {
        return { ok: false, error: fail("connect-cancelled", `connection "${record.id}" was closed`) };
      }
      // Build the jump chain first (if configured): each hop connects through
      // the previous one via forwardOut, producing a stream that becomes the
      // `sock` of the target connection. On failure the whole chain is torn down.
      let sock;
      if (record.proxyJump.length > 0) {
        try {
          const chain = await this.connectChain(record.proxyJump, record.connectConfig.host, record.connectConfig.port);
          record.hops = chain.hops;
          sock = chain.sock;
        } catch (error) {
          lastError = error;
          if (error?.code === "host-key-mismatch" || error?.code === "host-key-unseen" || error?.code === "host-key-error") {
            return { ok: false, error: fail(error.code, error.message) };
          }
          if (attempt >= retries) break;
          await this.sleep(Math.min(2000, 500 * 2 ** attempt));
          continue;
        }
      }
      // A peer whose banner ssh2 refused gets one more attempt with that line
      // normalized first (ssh-banner.js). This is reached only after such a real
      // rejection, so a healthy peer keeps ssh2's own socket handling.
      if (record.bannerRepair) {
        try {
          sock = await this.openRepairedSock(record, sock);
        } catch (error) {
          lastError = error;
          for (const hop of record.hops) { try { hop.end(); } catch {} }
          record.hops = [];
          if (record.closing || attempt >= retries) break;
          await this.sleep(Math.min(2000, 500 * 2 ** attempt));
          continue;
        }
      }
      const client = new Client();
      record.client = client;
      try {
        await new Promise((resolve, reject) => {
          // ssh2 can emit several protocol errors while a handshake is dying
          // (observed live: "Connection lost before handshake" twice in a
          // row). The first event settles the wait; the standing error
          // listener must outlive it, because an 'error' emission with zero
          // listeners crashes the whole DSH process. A cancelled connect is
          // broken out of via the close event below.
          let settled = false;
          const onReady = () => { if (!settled) { settled = true; resolve(); } };
          const onError = (cause) => { if (!settled) { settled = true; reject(cause); } };
          const onClose = () => { if (!settled) { settled = true; reject(new Error("connection closed before handshake completed")); } };
          client.once("ready", onReady);
          client.on("error", onError);
          client.once("close", onClose);
          const config = { ...record.connectConfig };
          // Single source of truth for the legacy KEX set: `legacy: true`
          // seeds the flag, an automatic downgrade flips it mid-loop, and this
          // is the only place a handshake's options are assembled (so the two
          // paths can never drift apart).
          if (record.legacyAlgorithms) {
            config.algorithms = { ...(config.algorithms ?? {}), ...LEGACY_VRP_ALGORITHMS };
          }
          // Keyboard-interactive support: only when a saved password exists to
          // answer prompts with, and never on the plain-password fallback
          // attempt (where the device killed the transport mid-prompt).
          const hasPassword = record.connectConfig.password !== undefined;
          config.tryKeyboard = hasPassword && !record.kbdFallbackTried;
          if (config.tryKeyboard) {
            client.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
              record.authTracker.kbdSeen = true;
              finish(prompts.map(() => record.connectConfig.password));
            });
          }
          // ssh2's own default handler walks the same method order; this one
          // additionally records what was tried and what the server accepts,
          // so a failed login produces a diagnosis instead of a bare line.
          config.authHandler = makeAuthHandler(record.authTracker, {
            hasPassword,
            hasPrivateKey: record.connectConfig.privateKey !== undefined,
            // A forwarded agent doubles as an auth source (ssh2's separate
            // "agent" method), so a keyless resource can still log in.
            hasAgent: typeof record.connectConfig.agent === "string",
            tryKeyboard: config.tryKeyboard
          });
          if (sock !== undefined) config.sock = sock;
          this.attachHostVerifier(config, record, record.host, record.port, record.hostKeyMode);
          client.connect(config);
        });
        record.dead = false;
        record.reconnectAttempts = 0;
        // W1: the transport is back. The outage was already recorded (reason
        // transport-lost), so a later deliberate close of THIS connection is a
        // new event of its own and must be recorded again.
        record.lossRecorded = false;
        await this.persistFirstSeenHostKey(record);
        return { ok: true };
      } catch (error) {
        // Host-key TOFU rejection is never transient: surface it, don't retry.
        if (record.hostKeyMismatch) {
          for (const hop of record.hops) { try { hop.end(); } catch {} }
          record.hops = [];
          return { ok: false, error: this.hostKeyError(record.hostKeyMismatch) };
        }
        lastError = error;
        // A cancelled connect must not spend its remaining retry attempts.
        if (record.closing) break;
        // Tear down hops on failure so the retry starts fresh.
        for (const hop of record.hops) { try { hop.end(); } catch {} }
        record.hops = [];
        // ssh2's ident parser refuses a handful of banners that OpenSSH accepts
        // and reports them as a bare "Invalid identification string" — naming
        // neither the peer nor the offending line. Retry ONCE with that line
        // normalized. Like the KEX downgrade below, this consumes an attempt on
        // purpose and the loop bound is widened, so a caller that passed
        // retries:0 still gets the chance; otherwise the device would look
        // simply unreachable.
        if (!record.bannerRepair && isIdentMismatchError(error)) {
          record.bannerRepair = true;
          this.log(`SSH ${record.host}:${record.port} returned an identification string ssh2 refuses; retrying once with that line normalized so the handshake can proceed.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        // Only when the user did not ask for legacy explicitly: a shared
        // KEX-less handshake means this peer may be an old VRP switch, so
        // retry ONCE with the legacy algorithm set and remember that we did.
        //
        // This consumes a retry attempt on purpose — but the loop bound is
        // widened by one while the downgrade is still available, so a caller
        // that passed retries:0 (or a small budget) still gets the legacy
        // chance. Otherwise a modern-only handshake failure would be reported
        // for a device the plugin can actually reach.
        if (!record.legacyAlgorithms && record.allowLegacyDowngrade && isKexMismatchError(error)) {
          record.legacyAlgorithms = true;
          record.legacyFallback = true;
          this.log(`SSH ${record.host}:${record.port} offered no modern key exchange; retrying with legacy algorithms (diffie-hellman-group14-sha1). The transport is weaker than the default — reachable, but prefer upgrading the device if you can.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        // Devices whose firmware aborts the transport while a keyboard-
        // interactive round-trip is in flight get ONE plain-password retry
        // (tryKeyboard off, so the interactive method is never offered). Only
        // fires after auth provably started — otherwise it is a plain network
        // failure and the retry loop's own policy applies.
        if (!record.kbdFallbackTried && wasAuthCut(record.authTracker, error)) {
          record.kbdFallbackTried = true;
          this.log(`SSH ${record.host}:${record.port} dropped the transport during authentication; retrying once with the plain password method only.`);
          if (attempt >= retries) retries += 1;
          continue;
        }
        if (!isTransientConnectError(error) || attempt >= retries) break;
        await this.sleep(Math.min(2000, 500 * 2 ** attempt));
      }
    }
    if (record.closing) {
      return { ok: false, error: fail("connect-cancelled", `connection "${record.id}" was closed`) };
    }
    // Structured diagnosis instead of ssh2's bare one-liner: what stage died,
    // which methods were tried, what the server still accepts, and the next
    // steps worth trying. The code stays `connect-failed` so existing callers
    // (and their matching) are unaffected.
    const diagnosis = classifyConnectFailure(lastError, record.authTracker, {
      hasPassword: record.connectConfig.password !== undefined,
      hasPrivateKey: record.connectConfig.privateKey !== undefined
    });
    return {
      ok: false,
      error: fail("connect-failed", formatConnectFailure(diagnosis, `${record.username}@${record.host}:${record.port}`))
    };
  }

  /**
   * Obtain the transport for a banner-repaired attempt: the peer's
   * identification line has to be read and normalized before ssh2 ever sees it,
   * which means the plugin owns the byte stream instead of ssh2.
   *
   * `upstream` is the jump chain's forwarded stream when there is one — it is
   * spliced the same way, because a hop stream is just as opaque as a socket to
   * whatever the final host writes on it. Otherwise the TCP connection is ours,
   * and a failure here is an ordinary connect failure the caller's retry policy
   * already knows how to classify.
   */
  async openRepairedSock(record, upstream) {
    let sock = upstream;
    if (sock === undefined) {
      const { host, port } = record.connectConfig;
      sock = net.createConnection({ host, port });
      // Standing listener first: an 'error' emission with no listener crashes
      // the DSH process, and pre-handshake failures are surfaced through the
      // banner read below rather than through this socket.
      sock.on("error", () => {});
      await new Promise((resolve, reject) => {
        const onConnect = () => { sock.off("error", onReject); resolve(); };
        const onReject = (error) => reject(error);
        sock.once("connect", onConnect);
        sock.once("error", onReject);
      });
    }
    const { stream, plan } = await withRepairedBanner(sock, {
      // Never outlast the handshake budget the user set for this connection.
      timeoutMs: Math.min(record.connectConfig.readyTimeout ?? 20000, 10000)
    });
    record.bannerRepairNote = plan.reason === "" ? null : plan.reason;
    return stream;
  }

  /**
   * Build one full jump chain: hop clients connected through in order, each
   * forwarding a stream to the next destination, ending with a stream usable
   * as the `sock` of the target connection. Returns the final stream and the
   * list of hop clients (for teardown). Each hop config is an inline object
   * {host, port, username, auth, readyTimeout}.
   */
  async connectChain(proxyJump, targetHost, targetPort) {
    const hops = [];
    let sock;
    for (let index = 0; index < proxyJump.length; index += 1) {
      const hopConfig = proxyJump[index];
      const hopConnectConfig = {
        host: hopConfig.host,
        port: hopConfig.port ?? 22,
        username: hopConfig.username,
        // Jump hosts are ordinary SSH servers; legacy KEX is NOT forced on
        // them, so an old switch as a jump host would need its own explicit
        // `legacy` support. The legacy downgrade applies to the target
        // connection (the one that terminates at the device).
        readyTimeout: hopConfig.readyTimeout ?? 20000
      };
      // Primary + optional secondary factor (dual-factor jump devices): the
      // hop's auth handler walks methods from whatever is configured.
      if (hopConfig.auth?.password !== undefined) hopConnectConfig.password = hopConfig.auth.password;
      if (hopConfig.auth?.privateKey !== undefined) {
        hopConnectConfig.privateKey = hopConfig.auth.privateKey;
        if (hopConfig.auth.passphrase !== void 0) hopConnectConfig.passphrase = hopConfig.auth.passphrase;
      }
      if (hopConfig.auth?.secondary?.kind === "key") {
        hopConnectConfig.privateKey = hopConfig.auth.secondary.privateKey;
        if (hopConfig.auth.secondary.passphrase !== void 0) hopConnectConfig.passphrase = hopConfig.auth.secondary.passphrase;
      } else if (hopConfig.auth?.secondary?.kind === "password") {
        hopConnectConfig.password = hopConfig.auth.secondary.password;
      }
      // Jump hosts get the same keyboard-interactive support as targets: an
      // MFA-prompting bastion is exactly where a saved password answers prompts.
      const hopTracker = createAuthTracker();
      if (hopConnectConfig.password !== undefined) {
        hopConnectConfig.tryKeyboard = true;
        hopConnectConfig.authHandler = makeAuthHandler(hopTracker, {
          hasPassword: true, hasPrivateKey: hopConnectConfig.privateKey !== undefined, tryKeyboard: true
        });
      }
      if (sock !== undefined) hopConnectConfig.sock = sock;
      const hopState = { hostKeyMismatch: null, hostKeyToRecord: null };
      this.attachHostVerifier(hopConnectConfig, hopState, hopConnectConfig.host, hopConnectConfig.port, hopConfig.hostKeyMode);
      const hopClient = new Client();
      try {
        await new Promise((resolve, reject) => {
          // Standing error listener for the hop's whole life: ssh2 may emit a
          // second protocol error after the first one settled this promise,
          // and an unhandled 'error' crashes the DSH process.
          let settled = false;
          if (hopConnectConfig.tryKeyboard) {
            hopClient.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
              hopTracker.kbdSeen = true;
              finish(prompts.map(() => hopConnectConfig.password));
            });
          }
          hopClient.once("ready", () => { if (!settled) { settled = true; resolve(); } });
          hopClient.on("error", (cause) => { if (!settled) { settled = true; reject(cause); } });
          hopClient.connect(hopConnectConfig);
        });
        await this.persistFirstSeenHostKey(hopState);
      } catch (error) {
        for (const h of hops) { try { h.end(); } catch {} }
        if (hopState.hostKeyMismatch) {
          const m = hopState.hostKeyMismatch;
          const hostKeyFailure = this.hostKeyError(m);
          const hopError = new Error(`proxyJump hop ${index + 1} (${hopConnectConfig.username}@${hopConnectConfig.host}:${hopConnectConfig.port}): ${hostKeyFailure.message}`);
          hopError.code = hostKeyFailure.code;
          throw hopError;
        }
        throw new Error(`proxyJump hop ${index + 1} (${hopConnectConfig.username}@${hopConnectConfig.host}:${hopConnectConfig.port}): ${error.message}`);
      }
      hops.push(hopClient);
      // forwardOut to the next destination: the next hop, or the final target.
      const next = index + 1 < proxyJump.length ? proxyJump[index + 1] : null;
      const nextHost = next !== null ? next.host : targetHost;
      const nextPort = next !== null ? (next.port ?? 22) : targetPort;
      sock = await new Promise((resolve, reject) => {
        hopClient.forwardOut("127.0.0.1", 0, nextHost, nextPort, (error, stream) => {
          if (error) {
            for (const h of hops) { try { h.end(); } catch {} }
            reject(new Error(`proxyJump hop ${index + 1} forwardOut to ${nextHost}:${nextPort}: ${error.message}`));
          } else {
            resolve(stream);
          }
        });
      });
    }
    return { hops, sock };
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Wire transport-loss handlers to the record's current client. */
  /**
   * Defensive logging: ctx.logger is not wired in the DSH host, so console
   * output is what reaches ~/.dsh/web.log. Without this, a security-relevant
   * decision (a downgraded SSH handshake) would leave no trace anywhere.
   */
  log(message) {
    try { this.ctx?.logger?.warn?.(message); } catch {}
    try { console.warn("[dsh-ssh-fleet]", message); } catch {}
  }

  attachTransportHandlers(record) {
    const client = record.client;
    client.on("error", (error) => this.handleTransportLoss(record, client, error));
    client.on("close", () => this.handleTransportLoss(record, client, null));
  }

  /**
   * The transport died under us (idle NAT drop, network blip, server reset).
   * Mark the record dead, retire its shell sessions and SFTP channel, then
   * schedule a transparent reconnect so later operations self-heal instead of
   * forcing a brand-new session every time.
   */
  /**
   * Stop every listener routed through this SSH connection. Closing a
   * net.Server stops accepting new connections without touching sockets
   * already piped to channels (those die with the SSH client); remote-forward
   * tunnels have no listener — the server side dies with the transport — so
   * only the tcp-connection bridge is detached. DB tunnel listeners live in
   * DbOpsManager rather than conn.tunnels and need the same lifecycle.
   */
  closeConnectionTunnels(conn, { keepRecords = false } = {}) {
    for (const tunnel of conn.tunnels.values()) {
      tunnel.active = false;
      if (tunnel.bridgeInfo?.bridge) {
        try { conn.client?.removeListener("tcp connection", tunnel.bridgeInfo.bridge); } catch {}
      }
      if (tunnel.server) {
        try { tunnel.server.close(() => {}); } catch {}
        // A server-level error during/after close must not find zero
        // listeners — that throws and kills the host (#32).
        try { tunnel.server.on("error", () => {}); } catch {}
      }
      if (keepRecords) {
        // Transport loss keeps the entries (paused) so the auto-reconnect can
        // rebuild local/dynamic listeners and re-arm remote bridges — the
        // operator's tunnels survive a network blip instead of silently
        // vanishing into a manual rebuild cycle.
        tunnel.server = null;
        tunnel.bridgeInfo = null;
        tunnel.forwardFailures = 0;
        tunnel.lastForwardError = null;
      }
    }
    if (!keepRecords) conn.tunnels.clear();
    try { this.dbOps?.closeForSshConnection?.(conn.id); } catch {}
  }

  handleTransportLoss(record, client, error) {
    if (record.closing || record.client !== client || record.dead) return;
    record.dead = true;
    // A server with ONE session slot drops the OLDER session when a newer
    // login arrives — the connect itself SUCCEEDS, so this can never be
    // learned from a failed login. The plugin owns both sides of that, so it
    // can tell a squeeze apart from an ordinary network drop: a NEWER
    // connection to the same host is still alive. Remember the verdict, stop
    // the reconnect storm (two agents would otherwise take turns kicking each
    // other) and tell the owner what happened.
    const squeeze = detectPeerSqueeze(record, this.connections.values(), { now: Date.now() });
    if (squeeze.squeezed) {
      record.squeezedByPeer = true;
      if (record.profileId !== undefined && record.profileId !== null) {
        void this.markRestrictedHostDetected(record.profileId);
      }
      this.notifyOwnerOfSqueeze(record);
    }
    const transportCode = typeof error?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code
      : error?.level === "client-timeout" ? "timeout" : error ? "error" : "close";
    this.log(`SSH transport lost: connection=${record.id}, reason=${transportCode}, sessions=${record.sessions.size}`);
    // A session-scoped tier switch is memory-only by design and must not
    // outlive the transport it was made on. The self-healing reconnect below
    // reuses this very record, so clearing it here is what makes the panel's
    // "断开或重连后恢复资源/全局设置" promise true instead of leaving a
    // forgotten allowAll in force after a network blip.
    record.execPolicyOverride = undefined;
    record.sftp = null;
    for (const sessionId of [...record.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.recordExit(session, { code: 1, reason: "transport-lost" });
        session.stream = null;
        this.rememberExit(sessionId, session.exited);
      }
      this.sessions.delete(sessionId);
    }
    record.sessions.clear();
    this.closeConnectionTunnels(record, { keepRecords: true });
    // Step two F: with the transport gone, suspended borrow calls stop
    // waiting (their pending cards are withdrawn — nobody approves a borrow
    // of a dead connection) and a held write lease is torn down so parked
    // owners/waiters wake instead of circling a dead socket. Active
    // permissions survive; the reconnect path stamps them (S10).
    // The one and only failure class: the transport really died. The detail
    // rides in `source` as a WHITELISTED token (never a raw error message).
    record.lossRecorded = true;
    this.handleConnectionLostForAgents(record.id, {
      reason: CLOSE_REASON_TRANSPORT_LOST,
      source: transportCloseSource(error, { squeezed: squeeze.squeezed === true })
    });
    try { this.agentScope().releaseLease(record.id, null); } catch {}
    try { this.kickLeaseWaiters(record.id); } catch {}
    this.scheduleReconnect(record);
    // W2: the tab is already gone (the record reports connected:false), but
    // the record itself survives for a grace window: the automatic reconnect
    // may still bring THIS record — and so the same tab — back.
    this.startDeadGrace(record);
  }

  /**
   * Whether this record is still the live one in the host's registry. A
   * record that was cleaned up (W2 grace expiry) or replaced is not: a late
   * close/error event or a stale reconnect timer must not revive it.
   */
  isLiveRecord(record) {
    const registry = this.connections;
    if (registry === undefined || registry === null || typeof registry.get !== "function") return true;
    if (record?.id === undefined || record?.id === null) return true;
    return registry.get(record.id) === record;
  }

  /**
   * W2: how long a confirmed-dead connection may keep its record. Five
   * minutes in production; a test shortens it through the `deadGraceMs`
   * property on the service instead of waiting five real minutes.
   */
  deadGraceWindowMs() {
    const override = Number(this.deadGraceMs);
    return Number.isFinite(override) && override >= 0 ? override : DEAD_CONNECTION_GRACE_MS;
  }

  /**
   * W2: open the grace window of a confirmed-dead connection.
   *
   * The transport loss is already confirmed, so the tab is gone at once — but
   * the RECORD stays, together with its automatic reconnect, for the grace
   * window. A short outage therefore heals itself and the operator sees the
   * SAME tab again (same id, no duplicate row); a real outage is cleaned up
   * when the window expires.
   *
   * Idempotent: a repeated transport loss while the window runs does NOT
   * restart the clock (the outage is one outage).
   */
  startDeadGrace(record) {
    if (record === undefined || record === null) return;
    if (record.closing || !record.dead) return;
    if (record.deadGraceTimer !== null) return;
    record.deadGraceStartedAt = Date.now();
    const timer = setTimeout(() => {
      record.deadGraceTimer = null;
      void this.expireDeadConnection(record);
    }, this.deadGraceWindowMs());
    // Unref'd: the grace window must never keep the host process alive.
    timer.unref?.();
    record.deadGraceTimer = timer;
  }

  /**
   * W2: close the grace window. The transport came back, the operator closed
   * the connection, or a reclaim took it — any of them makes the pending
   * cleanup obsolete.
   */
  cancelDeadGrace(record) {
    if (record === undefined || record === null) return;
    if (record.deadGraceTimer !== null) {
      clearTimeout(record.deadGraceTimer);
      record.deadGraceTimer = null;
    }
    record.deadGraceStartedAt = null;
  }

  /**
   * W2: the grace window expired and the connection is still dead. Clean the
   * record up for good through the EXISTING disconnect path, so the cleanup
   * semantics stay the ones the rest of the plugin already knows: the
   * reconnect stops, the waiters wake, the ownership/default/queue state is
   * released, the tunnels and the DB connections close, and the record leaves
   * the host's registry (no view can show it any more).
   *
   * Idempotent and race-safe: a late close/error event, or a reconnect timer
   * that fires after this point, finds a closing or unregistered record and
   * does nothing. The outage itself was already recorded as `transport-lost`
   * when the transport died, so this cleanup never logs a second loss.
   */
  async expireDeadConnection(record) {
    if (record === undefined || record === null) return false;
    if (record.closing || !record.dead) return false;
    if (!this.isLiveRecord(record)) return false;
    // Stop the reconnect storm first: the window is over.
    if (record.reconnectTimer !== null) {
      clearTimeout(record.reconnectTimer);
      record.reconnectTimer = null;
    }
    for (const waiter of record.reconnectWaiters.splice(0)) {
      try { waiter(false); } catch { /* a waiter must never break the cleanup */ }
    }
    // The outage is already in the usage log (reason: transport-lost), so the
    // cleanup must not be logged as a second, differently-attributed loss.
    record.lossRecorded = true;
    this.cancelDeadGrace(record);
    try {
      await this.disconnect({ connectionId: record.id }, { reason: CLOSE_REASON_CLEANUP });
    } catch { /* the record is gone either way */ }
    try { this.borrowDeadConnections?.delete(record.id); } catch { /* best effort */ }
    return true;
  }

  /** Auto-reconnect a dead record with capped exponential backoff. */
  scheduleReconnect(record) {
    if (record.closing || !record.dead || record.reconnectTimer !== null) return;
    // A single-session host has ONE slot. Reconnecting here would take that
    // slot from whoever holds it now and start a kick loop between the agents
    // that share the host. Stay down and let the sharing path deal with it.
    if (record.squeezedByPeer === true) return;
    if (record.profileId !== undefined && record.profileId !== null && this.isRestrictedHost(record.profileId)) return;
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      // The base delay is a test seam: a test shortens it instead of waiting
      // a real second for the first attempt. Production always uses the
      // constant.
      (Number.isFinite(this.reconnectBaseDelayMs) ? this.reconnectBaseDelayMs : RECONNECT_BASE_DELAY_MS)
        * 2 ** Math.min(record.reconnectAttempts, 5)
    );
    record.reconnectAttempts += 1;
    record.reconnectTimer = setTimeout(async () => {
      try {
        record.reconnectTimer = null;
        if (record.closing || !record.dead) return;
        // W2: the record may have been cleaned up while this timer waited
        // (the grace window expired). A stale timer must never revive it.
        if (!this.isLiveRecord(record)) return;
        const connected = await this.connectClient(record, 0);
        if (!connected.ok) {
          // A host-key mismatch/unseen must NOT trigger a reconnect storm against
          // a possibly re-provisioned or impersonated server: stop retrying and
          // let the operator decide (forget the key or investigate).
          const code = connected.error?.code;
          if (code === "host-key-mismatch" || code === "host-key-unseen" || code === "host-key-error") {
            for (const waiter of record.reconnectWaiters.splice(0)) waiter(false);
            return;
          }
          this.scheduleReconnect(record);
          return;
        }
        // W2: the cleanup may have landed while the connect was in flight.
        if (record.closing || !this.isLiveRecord(record)) {
          try { record.client?.end(); } catch {}
          for (const waiter of record.reconnectWaiters.splice(0)) { try { waiter(false); } catch {} }
          return;
        }
        this.attachTransportHandlers(record);
        this.log(`SSH transport restored: connection=${record.id}`);
        // W2: the transport is back inside the grace window. The cleanup is
        // cancelled, so this very record — same id, same tab — serves again.
        this.cancelDeadGrace(record);
        // Re-verify signal C on every reconnect (m9): the admin may have
        // changed the sshd config while we were away, so the stored evidence
        // gets a fresh check here too. Still silent and non-blocking.
        if (record.profileId !== undefined && record.profileId !== null) {
          void this.probeSingleSessionConfig(record, record.profileId);
        }
        // Step two F (S10): the connection came back. Permissions were kept
        // through the outage; stamping them lets the panel show the
        // re-anchor instead of pretending the loss never happened.
        try { this.agentScope().markPermissionsReconnected(record.id, Date.now()); } catch {}
        // The transport is back: new borrow requests may park on it again.
        this.borrowDeadConnections?.delete(record.id);
        for (const tunnel of record.tunnels.values()) {
          if (tunnel.kind === "remote" && tunnel.bridgeInfo?.bridge) {
            record.client.prependListener("tcp connection", tunnel.bridgeInfo.bridge);
          }
          tunnel.active = true;
        }
        // Local/dynamic listeners died with the old transport: rebuild them
        // on the restored connection instead of leaving either a dead entry
        // or a half-dead port that invites a port-holder hunt (the holder is
        // THIS process — killing it kills DSH). A busy port (TIME_WAIT or a
        // manual placeholder) surfaces as a degradedReason, never a crash.
        for (const tunnel of record.tunnels.values()) {
          if (tunnel.kind === "local") {
            this.recreateLocalTunnelListener(record, tunnel).catch((error) => {
              tunnel.active = false;
              tunnel.degradedReason = t(`重连后重建本地监听失败（端口 ${tunnel.bindPort} 可能仍被占用，等其释放后重新 tunnel_start）：${error.message}`);
              try { console.warn(`[dsh-ssh-fleet] tunnel ${tunnel.id} listener rebuild failed: ${error.message}`); } catch {}
            });
          } else if (tunnel.kind === "dynamic") {
            this.recreateDynamicTunnelListener(record, tunnel).catch((error) => {
              tunnel.active = false;
              tunnel.degradedReason = t(`重连后重建 SOCKS5 监听失败（端口 ${tunnel.bindPort}）：${error.message}`);
              try { console.warn(`[dsh-ssh-fleet] tunnel ${tunnel.id} listener rebuild failed: ${error.message}`); } catch {}
            });
          }
        }
        const waiters = record.reconnectWaiters.splice(0);
        for (const waiter of waiters) waiter(true);
      } catch (error) {
        // Timer callbacks have no caller to observe a rejection. Stop retries
        // on unexpected failures, including failures in Cordis service proxies.
        record.dead = true;
        try { record.client?.end(); } catch {}
        for (const hop of record.hops ?? []) { try { hop.end(); } catch {} }
        record.hops = [];
        for (const waiter of record.reconnectWaiters.splice(0)) { try { waiter(false); } catch {} }
        // W2: the record is dead again and no retry will follow, so it needs a
        // grace window of its own — otherwise it stays in the registry (and in
        // the agent's default pointer) forever, with nothing left to heal it.
        // Idempotent: a window that is already running is kept, not restarted.
        this.startDeadGrace(record);
        try { console.warn("[dsh-ssh-fleet] Automatic reconnect stopped after an unexpected error:", error); } catch {}
      }
    }, delay);
  }

  /**
   * Wait until the record's transport is usable. If it is dead, waits for the
   * in-flight reconnect (bounded). Resolves false only when the connection was
   * explicitly closed or reconnect did not complete in time.
   */
  ensureAlive(record, timeoutMs = RECONNECT_WAIT_MS) {
    if (record.closing) return Promise.resolve(false);
    if (!record.dead) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = (alive) => {
        clearTimeout(timer);
        resolve(alive);
      };
      const timer = setTimeout(() => {
        const index = record.reconnectWaiters.indexOf(waiter);
        if (index !== -1) record.reconnectWaiters.splice(index, 1);
        resolve(false);
      }, timeoutMs);
      record.reconnectWaiters.push(waiter);
    });
  }

  requireProfileTable() {
    if (this.profileTable === null) throw new Error("SSH resource storage is not ready");
    return this.profileTable;
  }

  requireKnownHostTable() {
    if (this.knownHostTable === null) throw new Error("known-host storage is not ready");
    return this.knownHostTable;
  }

  requireGroupTable() {
    if (this.groupTable === null) throw new Error("SSH resource storage is not ready");
    return this.groupTable;
  }

  requireCredentialTable() {
    if (this.credentialTable === null) throw new Error("SSH credential storage is not ready");
    return this.credentialTable;
  }

  async credentialPublic(credentialId, record) {
    const refs = sharedCredentialRefs(credentialId);
    const primaryRef = record.authKind === "password" ? refs.password : refs.privateKey;
    const secondaryRef = record.authKind === "password" ? refs.privateKey : refs.password;
    const [primary, passphrase, secondary] = await Promise.all([
      this.ctx.credentials.describe(credentialRef(primaryRef)),
      this.ctx.credentials.describe(credentialRef(refs.passphrase)),
      this.ctx.credentials.describe(credentialRef(secondaryRef))
    ]);
    return { credentialId, name: record.name, authKind: record.authKind, credentialConfigured: primary.configured, passphraseConfigured: passphrase.configured, secondaryConfigured: secondary.configured };
  }

  async credentialList() {
    try {
      const credentials = await Promise.all([...this.requireCredentialTable().entries()].map(async ([id, record]) => await this.credentialPublic(id, record)));
      credentials.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      return { ok: true, value: { credentials } };
    } catch (error) { return { ok: false, error: fail("credential-list-failed", error.message) }; }
  }

  async credentialSave(request) {
    try {
      const table = this.requireCredentialTable();
      const credentialId = request.credentialId ?? randomUUID();
      const previous = table.get(credentialId);
      if (request.credentialId !== undefined && previous === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${credentialId}" does not exist`) };
      const now = new Date().toISOString();
      const record = { name: request.name.trim(), authKind: request.authKind, createdAt: previous?.createdAt ?? now, updatedAt: now };
      await table.put(credentialId, record);
      return { ok: true, value: { credential: await this.credentialPublic(credentialId, record), credentialRefs: sharedCredentialRefs(credentialId) } };
    } catch (error) { return { ok: false, error: fail("credential-save-failed", error.message) }; }
  }

  async credentialDelete(request) {
    try {
      const table = this.requireCredentialTable();
      if (table.get(request.credentialId) === undefined) return { ok: true, value: { deleted: false } };
      const usedBy = [...this.requireProfileTable().entries()].find(([, profile]) => profile.credentialId === request.credentialId || profile.proxyJump?.some((hop) => hop.credentialId === request.credentialId));
      if (usedBy) return { ok: false, error: fail("credential-in-use", t("此凭据仍被 SSH 资源或跳板机引用；请先改用其他凭据")) };
      await Promise.all(Object.values(sharedCredentialRefs(request.credentialId)).map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.credentialId);
      return { ok: true, value: { deleted: true } };
    } catch (error) { return { ok: false, error: fail("credential-delete-failed", error.message) }; }
  }

  groupPublic(groupId, record) {
    const profileCount = [...this.requireProfileTable().entries()].filter(([, profile]) => profile.groupId === groupId).length;
    return { groupId, name: record.name, profileCount };
  }

  async profilePublic(profileId, record) {
    const shared = record.credentialId ? this.requireCredentialTable().get(record.credentialId) : undefined;
    const refs = shared ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(profileId);
    const primaryRef = record.authKind === "password" ? refs.password : refs.privateKey;
    const secondaryRef = record.authKind === "password" ? refs.privateKey : refs.password;
    const [primary, passphrase, secondary] = await Promise.all([
      this.ctx.credentials.describe(credentialRef(primaryRef)),
      this.ctx.credentials.describe(credentialRef(refs.passphrase)),
      this.ctx.credentials.describe(credentialRef(secondaryRef))
    ]);
    // W2: "connected" means a LIVE connection. A record whose transport is
    // confirmed dead (or whose close is in progress) must not light up the
    // resource page's badge — that was the false "已连接" report.
    const connected = [...this.connections.values()].some((connection) =>
      connection.profileId === profileId && connection.dead !== true && connection.closing !== true);
    const group = record.groupId === null ? undefined : this.requireGroupTable().get(record.groupId);
    return {
      profileId,
      name: record.name,
      host: record.host,
      port: record.port,
      username: record.username,
      authKind: record.authKind,
      hostKeyMode: record.hostKeyMode ?? DEFAULT_HOST_KEY_MODE,
      agentForward: record.agentForward === true,
      credentialId: shared ? record.credentialId : null,
      credentialName: shared?.name ?? null,
      proxyJump: record.proxyJump ?? [],
      defaultProjectPath: record.defaultProjectPath ?? null,
      loginCommand: record.loginCommand ?? null,
      execPolicy: ["standard", "custom", "allowAll"].includes(record.execPolicy) ? record.execPolicy : null,
      singleSessionHost: record.singleSessionHost === true,
      // What the plugin inferred on its own (a peer connection was squeezed
      // off this host). It stays a suggestion until the operator ticks the
      // "single-session host" box: the inference reads a server-controlled
      // error string, and a hostile server must not be able to downgrade an
      // ordinary host into a shared one.
      singleSessionDetected: record.singleSessionDetected === true,
      // Signal C (3c): the sshd-config evidence and its check timestamp.
      // Read-only for the panel; the tick remains the only switch that makes
      // anything effective (D10).
      singleSessionEvidence: typeof record.singleSessionEvidence === "string" ? record.singleSessionEvidence : null,
      singleSessionCheckedAt: Number.isFinite(record.singleSessionCheckedAt) ? record.singleSessionCheckedAt : null,
      groupId: group === undefined ? null : record.groupId,
      groupName: group?.name ?? null,
      credentialConfigured: primary.configured,
      passphraseConfigured: passphrase.configured,
      secondaryConfigured: secondary.configured,
      connected
    };
  }

  async profileConnectionStatus() {
    const ids = new Set();
    for (const connection of this.connections.values()) {
      if (connection.profileId && !connection.dead && !connection.closing) ids.add(connection.profileId);
    }
    return { ok: true, value: { profileIds: [...ids] } };
  }

  async profileList() {
    try {
      const profiles = await Promise.all(
        [...this.requireProfileTable().entries()].map(async ([profileId, record]) => await this.profilePublic(profileId, record))
      );
      profiles.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
      return { ok: true, value: { profiles } };
    } catch (error) {
      return { ok: false, error: fail("profile-list-failed", error.message) };
    }
  }

  async resourceBackupExport(request) {
    try {
      const data = await collectResourceBackup(this);
      return { ok: true, value: { archive: await encryptResourceBackup(data, request.password) } };
    } catch { return { ok: false, error: fail("backup-export-failed", t("导出失败，请检查服务器资源和凭据库。")) }; }
  }

  async openSshImport(request) {
    const importing = request.selection !== undefined;
    if (importing && this.openSshImportBusy) {
      return { ok: false, error: fail("ssh-config-busy", t("SSH 配置正在导入。")) };
    }
    if (importing) this.openSshImportBusy = true;
    try {
      const entries = await scanOpenSshConfig();
      const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
      const key = (name) => name.toLowerCase();
      const existing = new Map([...this.requireProfileTable().entries()].map(([profileId, profile]) => [key(profile.name), { ...profile, profileId }]));
      if (!importing) {
        return { ok: true, value: { preview: {
          fingerprint, entries: entries.map((entry) => ({ ...entry, existing: existing.has(key(entry.name)) }))
        } } };
      }
      if (request.selection.fingerprint !== fingerprint) {
        return { ok: false, error: fail("ssh-config-changed", t("SSH 配置已变化，请重新打开导入预览。")) };
      }

      const byName = new Map(entries.map((entry) => [key(entry.name), entry]));
      const available = new Map();
      for (const [name, profile] of existing) {
        const entry = byName.get(name);
        if (entry && !entry.unsupported && profile.host === entry.host && profile.port === entry.port && profile.username === entry.username) {
          available.set(name, profile.profileId);
        }
      }
      const selected = new Set(request.selection.names.map(key));
      const pending = entries.filter((entry) => selected.has(key(entry.name)) && !existing.has(key(entry.name)));
      const skipped = entries.filter((entry) => selected.has(key(entry.name)) && existing.has(key(entry.name))).map((entry) => entry.name);
      const failed = [];
      const details = [];
      let created = 0;
      // Save dependencies first so a missing or failed jump is never imported
      // as an accidental direct connection. Store every hop in configured order.
      while (pending.length) {
        const index = pending.findIndex((entry) => !entry.unsupported
          && new Set(entry.hops.map(key)).size === entry.hops.length
          && entry.hops.every((hop) => key(hop) !== key(entry.name) && available.has(key(hop))));
        if (index < 0) {
          const remaining = new Map(pending.map((entry) => [key(entry.name), entry]));
          for (const entry of pending) {
            const visited = new Set();
            const visiting = new Set();
            const hasCycle = (alias) => {
              if (visiting.has(alias)) return true;
              if (visited.has(alias) || !remaining.has(alias)) return false;
              visiting.add(alias);
              const cycle = remaining.get(alias).hops.some((hop) => hasCycle(key(hop)));
              visiting.delete(alias);
              visited.add(alias);
              return cycle;
            };
            const missing = entry.hops.filter((hop) => !available.has(key(hop)));
            const repeated = new Set(entry.hops.map(key)).size !== entry.hops.length;
            const reason = entry.unsupported ? "unsupported" : repeated ? "repeated" : hasCycle(key(entry.name)) ? "cycle" : "missing";
            details.push({ name: entry.name, reason, items: entry.unsupported ? entry.issues : missing });
            failed.push(entry.name);
          }
          break;
        }
        const [entry] = pending.splice(index, 1);
        const result = await this.profileSave({
          name: entry.name, host: entry.host, port: entry.port, username: entry.username, authKind: entry.authKind,
          groupId: request.selection.groupId,
          proxyJump: entry.hops.map((hop) => ({ profileId: available.get(key(hop)) }))
        });
        if (result.ok) {
          available.set(key(entry.name), result.value.profile.profileId);
          created += 1;
        } else {
          failed.push(entry.name);
          details.push({ name: entry.name, reason: "save", items: [result.error.message.slice(0, 500)] });
        }
      }
      return { ok: true, value: { imported: { created, skipped, failed, details } } };
    } catch {
      return { ok: false, error: fail("ssh-config-import", t("无法读取或导入 SSH 配置。请检查文件权限、大小以及是否包含暂不支持的 Match 或 Include 规则。")) };
    } finally {
      if (importing) this.openSshImportBusy = false;
    }
  }

  async resourceBackupPreview(request) {
    try {
      const data = await decryptResourceBackup(request.archive, request.password);
      return { ok: true, value: previewResourceBackup(this, data) };
    } catch {
      return { ok: false, error: fail("backup-preview-failed", t("无法预览备份，请检查文件、口令和主机指纹。")) };
    }
  }

  async resourceBackupImport(request) {
    try {
      const data = await decryptResourceBackup(request.archive, request.password);
      return { ok: true, value: await restoreResourceBackup(this, data, { skipDuplicates: request.skipDuplicates }) };
    } catch (error) {
      const message = error?.message === "Import failed and rollback was incomplete; inspect SSH resources and credentials"
        ? t("导入失败且未能完全回滚，请检查服务器资源和凭据。")
        : error?.message === "Backup host fingerprint conflicts with an existing trusted host"
          ? t("备份中的主机指纹与已有信任记录冲突，未导入任何服务器。")
          : t("导入失败，请检查备份文件和口令；现有服务器未被覆盖。");
      return { ok: false, error: fail("backup-import-failed", message) };
    }
  }

  async profileSave(request) {
    try {
      const table = this.requireProfileTable();
      const profileId = request.profileId ?? randomUUID();
      const previous = table.get(profileId);
      if (request.profileId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-profile", `SSH resource "${profileId}" does not exist`) };
      }
      const now = new Date().toISOString();
      const groupId = request.groupId ?? null;
      if (groupId !== null && this.requireGroupTable().get(groupId) === undefined) {
        return { ok: false, error: fail("no-group", `SSH group "${groupId}" does not exist`) };
      }
      if (request.credentialId !== null && request.credentialId !== undefined) {
        const credential = this.requireCredentialTable().get(request.credentialId);
        if (credential === undefined) return { ok: false, error: fail("no-credential", `SSH credential "${request.credentialId}" does not exist`) };
        if (credential.authKind !== request.authKind) return { ok: false, error: fail("credential-auth-mismatch", t("所选共享凭据的认证方式与服务器不一致")) };
      }
      const proxyJump = request.proxyJump ?? previous?.proxyJump ?? [];
      const defaultProjectPath = Object.hasOwn(request, "defaultProjectPath")
        ? request.defaultProjectPath
        : (previous?.defaultProjectPath ?? null);
      const loginCommand = Object.hasOwn(request, "loginCommand")
        ? request.loginCommand
        : (previous?.loginCommand ?? null);
      const execPolicy = Object.hasOwn(request, "execPolicy")
        ? request.execPolicy
        : (previous?.execPolicy ?? null);
      const singleSessionHost = Object.hasOwn(request, "singleSessionHost")
        ? request.singleSessionHost === true
        : (previous?.singleSessionHost === true);
      // m8 (3c): the automatic observation is display-only, so unticking the
      // manual box no longer dismisses it — it only stops being confirmed
      // (and it never took effect on its own; D10). The detection stays
      // visible until a signal-C re-verification that no longer hits clears
      // it. Ticking still confirms it; an untouched field keeps the previous
      // value, so a plain rename never clears the verdict.
      const singleSessionDetected = singleSessionHost === true || previous?.singleSessionDetected === true;
      const seenJumpProfiles = new Set();
      for (const hop of proxyJump) {
        if (hop.profileId) {
          if (hop.profileId === profileId) return { ok: false, error: fail("jump-cycle", t("服务器不能把自己设为跳板机")) };
          if (seenJumpProfiles.has(hop.profileId)) return { ok: false, error: fail("jump-duplicate", t("同一条跳板链不能重复选择同一台服务器")) };
          seenJumpProfiles.add(hop.profileId);
          if (this.requireProfileTable().get(hop.profileId) === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${hop.profileId}" does not exist`) };
          continue;
        }
        if ((hop.authKind ?? "credential") !== "password" && this.requireCredentialTable().get(hop.credentialId) === undefined) return { ok: false, error: fail("no-credential", `jump-host credential "${hop.credentialId}" does not exist`) };
      }
      const record = {
        name: request.name.trim(),
        host: request.host.trim(),
        port: request.port ?? 22,
        username: request.username.trim(),
        authKind: request.authKind,
        hostKeyMode: request.hostKeyMode ?? DEFAULT_HOST_KEY_MODE,
        agentForward: request.agentForward === true,
        // An explicit null detaches a shared credential and restores the
        // server's legacy dedicated credential slot; only an omitted field
        // preserves old records for backwards-compatible callers.
        credentialId: Object.hasOwn(request, "credentialId") ? request.credentialId : (previous?.credentialId ?? null),
        defaultProjectPath,
        loginCommand,
        execPolicy: ["standard", "custom", "allowAll"].includes(execPolicy) ? execPolicy : null,
        singleSessionHost,
        singleSessionDetected,
        // Signal C evidence rides along with the detection (m8): saving the
        // resource never clears what the probe observed.
        singleSessionEvidence: previous?.singleSessionEvidence ?? null,
        singleSessionCheckedAt: Number.isFinite(previous?.singleSessionCheckedAt) ? previous.singleSessionCheckedAt : null,
        proxyJump,
        groupId,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      };
      await table.put(profileId, record);
      // Remember this username as the new-server default (issue #36 feedback):
      // no manual knob — the next empty form simply starts where the last save
      // ended. Best effort; a settings hiccup must not fail the save.
      try {
        this.defaultUsername = record.username;
        await this.patchSettingsRecord((previous) => ({ ...previous, defaultUsername: record.username }));
      } catch {}
      return {
        ok: true,
        value: {
          profile: await this.profilePublic(profileId, record),
          credentialRefs: { ...(record.credentialId ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(profileId)), proxyJumpPasswords: (record.proxyJump ?? []).map((_, index) => profileJumpPasswordRef(profileId, index)), proxyJumpPrivateKeys: (record.proxyJump ?? []).map((_, index) => profileJumpPrivateKeyRef(profileId, index)), proxyJumpPassphrases: (record.proxyJump ?? []).map((_, index) => profileJumpPassphraseRef(profileId, index)) }
        }
      };
    } catch (error) {
      return { ok: false, error: fail("profile-save-failed", error.message) };
    }
  }

  async profileDelete(request) {
    try {
      const table = this.requireProfileTable();
      const record = table.get(request.profileId);
      if (record === undefined) return { ok: true, value: { deleted: false } };
      const refs = profileCredentialRefs(request.profileId);
      // Only names derived from this resource id are ever removed. A live SSH
      // transport keeps running; deletion only forgets future quick-connect.
      await Promise.all([...Object.values(refs), ...Array.from({ length: 8 }, (_, index) => [profileJumpPasswordRef(request.profileId, index), profileJumpPrivateKeyRef(request.profileId, index), profileJumpPassphraseRef(request.profileId, index)]).flat()].map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.profileId);
      // The ownership record keys on profileId; without this it would outlive
      // the resource as ghost data (0.7.5 搭车小修). Best effort — a failed
      // delete only leaves a row that boot clears anyway.
      try { await this.ownershipTable?.delete(request.profileId); } catch {}
      this.staleOwnership?.delete(request.profileId);
      // A remote-workspace binding without its resource is unmanageable: the
      // editor only lists bindings of an existing resource, so an orphan row
      // would linger forever. Deleting the resource deletes its bindings.
      if (this.remoteWorkspaces !== null) {
        try {
          for (const binding of this.remoteWorkspaces.list()) {
            if (binding.profileId === request.profileId) await this.remoteWorkspaces.remove(binding);
          }
        } catch {}
      }
      return { ok: true, value: { deleted: true } };
    } catch (error) {
      return { ok: false, error: fail("profile-delete-failed", error.message) };
    }
  }

  /**
   * Disconnect every live connection opened for a saved profile. The
   * resources page owns this path so a "已连接" badge always has a matching
   * operator control, including connections re-adopted after a page reload.
   */
  async profileDisconnect(request) {
    try {
      const targets = [...this.connections.values()].filter((connection) => connection.profileId === request.profileId);
      for (const record of targets) await this.disconnect({ connectionId: record.id }, { reason: CLOSE_REASON_PROFILE });
      // Disconnecting every live connection for a profile also retires its
      // persisted ownership record (0.7.5 搭车小修): no connection remains to
      // own, so the row would otherwise linger as ghost data. Best effort.
      try { await this.ownershipTable?.delete(request.profileId); } catch {}
      this.staleOwnership?.delete(request.profileId);
      return { ok: true, value: { disconnected: targets.length } };
    } catch (error) {
      return { ok: false, error: fail("profile-disconnect-failed", error.message) };
    }
  }

  async profileConnect(request) {
    try {
      const record = this.requireProfileTable().get(request.profileId);
      if (record === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${request.profileId}" does not exist`) };
      const reusable = findReusableProfileConnection([...this.connections.values()], request.profileId, {
        reuseExisting: request.reuseExisting,
        hasProxyJumpOverride: request.proxyJumpProfileIds?.length > 0
      });
      if (reusable) {
        const value = { connectionId: reusable.id, host: reusable.host, port: reusable.port, username: reusable.username };
        if (reusable.name !== undefined) value.name = reusable.name;
        return { ok: true, value };
      }
      const refs = record.credentialId ? sharedCredentialRefs(record.credentialId) : profileCredentialRefs(request.profileId);
      const targetAuth = await this.resolveCredentialAuth(refs, record.authKind);
      if (targetAuth === undefined) {
        return { ok: false, error: fail("credential-missing", `SSH resource "${record.name}" has no saved ${record.authKind === "password" ? "password" : "private key"}`) };
      }
      const proxyJump = [];
      const configuredHops = request.proxyJumpProfileIds?.map((profileId) => ({ profileId })) ?? record.proxyJump ?? [];
      const seenHops = new Set();
      for (const [index, hop] of configuredHops.entries()) {
        if (hop.profileId) {
          if (hop.profileId === request.profileId || seenHops.has(hop.profileId)) return { ok: false, error: fail("jump-cycle", t("跳板链不能包含当前服务器或重复服务器")) };
          seenHops.add(hop.profileId);
          const jump = this.requireProfileTable().get(hop.profileId);
          if (jump === undefined) return { ok: false, error: fail("no-profile", `jump-host profile "${hop.profileId}" does not exist`) };
          const jumpRefs = jump.credentialId ? sharedCredentialRefs(jump.credentialId) : profileCredentialRefs(hop.profileId);
          const auth = await this.resolveCredentialAuth(jumpRefs, jump.authKind);
          if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${jump.name}" has no saved credential`) };
          proxyJump.push({ host: jump.host, port: jump.port, username: jump.username, hostKeyMode: jump.hostKeyMode, auth });
          continue;
        }
        if ((hop.authKind ?? "credential") === "password") {
          const secret = await this.ctx.credentials.resolve(credentialRef(profileJumpPasswordRef(request.profileId, index)));
          if (secret === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved password`) };
          proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth: { kind: "password", password: secret.value } });
          continue;
        }
        if (hop.authKind === "key") {
          const privateKey = await this.ctx.credentials.resolve(credentialRef(profileJumpPrivateKeyRef(request.profileId, index)));
          if (privateKey === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved private key`) };
          const passphrase = await this.ctx.credentials.resolve(credentialRef(profileJumpPassphraseRef(request.profileId, index)));
          proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth: { kind: "key", privateKey: privateKey.value, ...(passphrase === undefined ? {} : { passphrase: passphrase.value }) } });
          continue;
        }
        const credential = this.requireCredentialTable().get(hop.credentialId);
        const hopRefs = sharedCredentialRefs(hop.credentialId);
        const auth = await this.resolveCredentialAuth(hopRefs, credential.authKind);
        if (auth === undefined) return { ok: false, error: fail("credential-missing", `jump host "${hop.host}" has no saved credential`) };
        proxyJump.push({ host: hop.host, port: hop.port, username: hop.username, hostKeyMode: hop.hostKeyMode, auth });
      }
      return await this.connectInternal({
        name: record.name,
        host: record.host,
        port: record.port,
        username: record.username,
        hostKeyMode: record.hostKeyMode,
        agentForward: record.agentForward === true,
        readyTimeout: request.readyTimeout,
        retries: request.retries,
        auth: targetAuth,
        ...(proxyJump.length > 0 ? { proxyJump } : {})
      }, request.profileId, request.agentKey ?? null);
    } catch (error) {
      return { ok: false, error: fail("profile-connect-failed", error.message) };
    }
  }

  /**
   * Abort an in-flight profile connect. Safe to call after the connect
   * settled (then it is a no-op); while the handshake is pending, ending the
   * socket breaks the wait immediately.
   */
  async cancelProfileConnect(request) {
    try {
      let cancelled = 0;
      for (const record of this.connections.values()) {
        if (!record.connecting) continue;
        if (request?.profileId !== undefined && record.profileId !== request.profileId) continue;
        record.closing = true;
        cancelled += 1;
        try { for (const hop of record.hops) { hop.end(); } } catch {}
        record.hops = [];
        try { record.client?.end(); } catch {}
      }
      return { ok: true, value: { cancelled } };
    } catch (error) {
      return { ok: false, error: fail("cancel-connect-failed", error.message) };
    }
  }

  // ── agent auto-connect (issue #25) + operator-level switches ───────────────

  async patchSettingsRecord(patch) {
    const table = this.settingsTable;
    const previous = table.get(SETTINGS_ROW_ID);
    // Boot normally materializes the row. Use the atomic update API to keep
    // writes from different settings surfaces from clobbering each other.
    if (previous !== undefined && typeof table.update === "function") {
      return table.update(SETTINGS_ROW_ID, patch);
    }
    const next = patch(previous ?? {});
    await table.put(SETTINGS_ROW_ID, next);
    return next;
  }

  async agentSettingsGet() {
    // The borrow ledger rows carry the borrower's conversation title.
    await this.refreshAgentTitles(this.borrowAgentKeys());
    const policy = this.globalExecPolicy();
    const toolGroups = this.configuredToolGroups();
    const registered = this.registeredToolGroups ?? toolGroups;
    return {
      ok: true,
      value: {
        agentAutoConnect: this.agentAutoConnect,
        features: {
          ...toolGroups,
          showDatabase: this.featureSettings?.showDatabase !== false,
          showTunnels: this.featureSettings?.showTunnels !== false,
          showSnippets: this.featureSettings?.showSnippets !== false,
          showLogs: this.featureSettings?.showLogs !== false
        },
        toolRestartRequired: Object.keys(toolGroups).some((key) => registered[key] !== toolGroups[key]),
        dbToolsLocked: this.config?.registerDbAgentTools === false,
        execPolicy: policy.mode,
        // The STORED checklist, not the tier-normalized one: the panel loads
        // its checkboxes from here, and a tier of standard/allowAll must not
        // hand it an empty list that it would then save back over.
        execPolicyAllow: normalizeAllowList(this.execPolicyAllow),
        execPolicyExact: normalizeExactRules(this.execPolicyExact),
        // Username the panel prefills into its new-server form (null = "root").
        defaultUsername: this.defaultUsername ?? null,
        // Progressive disclosure switches (goal ⑤); the panel mirrors them.
        disclosureEnabled: this.disclosureEnabled !== false,
        disclosureAutoRelease: this.disclosureAutoRelease !== false,
        // v0.7.4: read-back only — the settings page does not render the
        // switch (the disclosure strip owns it), but the reply declares it
        // so the wire contract stays in sync (design §5.3).
        disclosureStrictStandalone: this.disclosureStrictStandalone === true,
        // Borrowing switches (step two); the panel mirrors them.
        allowBorrow: this.allowBorrow === true,
        // v0.7.2: borrow reminders (default on) — `!== false`, see loadSettingsRecord.
        borrowReminders: this.borrowReminders !== false,
        borrowRequestTimeoutMs: this.borrowRequestTimeoutMs,
        queueTimeoutMs: this.queueTimeoutMs,
        leaseTimeoutMs: this.leaseTimeoutMs,
        // v0.8.0 step 3a: reclaim switches read-back (settings page mirrors).
        reclaimEndDisconnect: this.reclaimEndDisconnect === true,
        reclaimIdleDisconnect: this.reclaimIdleDisconnect === true,
        reclaimIdleMinutes: this.reclaimIdleMinutes,
        // v0.8.0 step 3b: usage-log retention read-back (settings page mirrors).
        usageRetentionDays: normalizeRetentionDays(this.usageRetentionDays),
        // v0.8.0 step 3d: queue mode read-back (settings page mirrors).
        queueMode: normalizeQueueMode(this.queueMode),
        // Live borrow permissions the panel can revoke individually, and
        // pending requests it can answer. Both read from the scope module.
        borrowPermissions: this.borrowPermissionSummaries(),
        borrowRequests: this.borrowPendingSummaries(),
        // The category checklist the custom tier releases from, with its
        // display labels (i18n identifiers; the panel translates them).
        categories: ALL_CATEGORY_KEYS.map((key) => ({ key, label: CATEGORY_LABELS[key] }))
      }
    };
  }

  async agentSettingsSave(request) {
    const agentAutoConnect = request.agentAutoConnect ?? (this.agentAutoConnect === true);
    // Policy fields are optional so a panel built before this feature still
    // saves the auto-connect switch without touching the policy.
    //
    // The tier and the released-category checklist persist INDEPENDENTLY: the
    // decision path ignores the checklist outside the custom tier anyway, so
    // keeping it means an operator who ticks categories, flips to another tier
    // and flips back finds the ticks where they left them instead of silently
    // overwriting the stored list with an empty one.
    const mode = normalizePolicy({ mode: request.execPolicy ?? this.execPolicy }).mode;
    const allow = normalizeAllowList(request.execPolicyAllow ?? this.execPolicyAllow);
    const exact = normalizeExactRules(request.execPolicyExact ?? this.execPolicyExact);
    if (request.execPolicyExact?.some((rule) => !exact.includes(rule.trim()))) {
      return { ok: false, error: fail("invalid-exact-rule", t("精确放行规则只接受单条字面命令，不能包含引号、管道、重定向或变量。")) };
    }
    const allowBorrow = request.allowBorrow ?? (this.allowBorrow === true);
    // Decision 55 guard: capture the CURRENT switch state BEFORE it is
    // recomputed, so the end-of-save revocation can tell a genuine on→off flip
    // apart from a save that never touches allowBorrow (queueMode, reclaim,
    // usage retention). See the `previousAllowBorrow` check at the end.
    const previousAllowBorrow = this.allowBorrow === true;
    const borrowRequestTimeoutMs = normalizeDuration(
      request.borrowRequestTimeoutMs ?? this.borrowRequestTimeoutMs,
      { min: 60_000, max: 3_600_000, fallback: 300_000 }
    );
    const queueTimeoutMs = normalizeDuration(
      request.queueTimeoutMs ?? this.queueTimeoutMs,
      { min: 60_000, max: 3_600_000, fallback: 600_000 }
    );
    const leaseTimeoutMs = normalizeDuration(
      request.leaseTimeoutMs ?? this.leaseTimeoutMs,
      { min: 60_000, max: 3_600_000, fallback: 600_000 }
    );
    // v0.8.0 step 3a: reclaim switches — absent keeps the stored value; the
    // idle window clamps through the shared normalizer (1–120, default 5).
    const reclaimEndDisconnect = request.reclaimEndDisconnect ?? (this.reclaimEndDisconnect === true);
    const reclaimIdleDisconnect = request.reclaimIdleDisconnect ?? (this.reclaimIdleDisconnect === true);
    const reclaimIdleMinutes = normalizeIdleMinutes(request.reclaimIdleMinutes ?? this.reclaimIdleMinutes);
    // v0.8.0 step 3b: usage-log retention — absent keeps the stored value;
    // the day count clamps through the shared normalizer (1–90, default 7).
    const usageRetentionDays = normalizeRetentionDays(request.usageRetentionDays ?? this.usageRetentionDays);
    // v0.8.0 step 3d: queue mode — absent keeps the stored value; anything
    // that is not exactly "async" clamps to "sync" (design §5).
    const queueMode = normalizeQueueMode(request.queueMode ?? this.queueMode);
    // Optional like the policy fields: absent keeps whatever is stored. The
    // panel normally never sends this — profileSave is what moves it — but the
    // explicit path stays honest (null clears back to the root fallback).
    const defaultUsername = request.defaultUsername === undefined
      ? (this.defaultUsername ?? null)
      : normalizeDefaultUsername(request.defaultUsername);
    let saved;
    try {
      saved = await this.patchSettingsRecord((previous) => ({
        ...previous,
        ...(request.features ? { features: { ...previous.features, ...request.features } } : {}),
        agentAutoConnect: request.agentAutoConnect ?? previous.agentAutoConnect ?? agentAutoConnect,
        execPolicy: request.execPolicy === undefined ? (previous.execPolicy ?? mode) : mode,
        execPolicyAllow: request.execPolicyAllow === undefined ? (previous.execPolicyAllow ?? allow) : allow,
        execPolicyExact: request.execPolicyExact === undefined ? (previous.execPolicyExact ?? exact) : exact,
        defaultUsername: request.defaultUsername === undefined ? (previous.defaultUsername ?? defaultUsername ?? undefined) : (defaultUsername ?? undefined),
        disclosureEnabled: request.disclosureEnabled === undefined ? (previous.disclosureEnabled ?? true) : request.disclosureEnabled === true,
        disclosureAutoRelease: request.disclosureAutoRelease === undefined ? (previous.disclosureAutoRelease ?? true) : request.disclosureAutoRelease === true,
        // v0.7.4: the save-request schema does NOT declare this key (the wire
        // boundary strips undeclared request keys), so `request` never carries
        // it here — the `...previous` spread above is what keeps the stored
        // value alive across a settings-page save. The disclosure strip writes
        // it through disclosureSet instead.
        // Absent keeps whatever is stored: a panel built before v0.7.2 never sends it.
        borrowReminders: request.borrowReminders === undefined ? (previous.borrowReminders ?? true) : request.borrowReminders === true,
        allowBorrow,
        borrowRequestTimeoutMs,
        queueTimeoutMs,
        leaseTimeoutMs,
        reclaimEndDisconnect,
        reclaimIdleDisconnect,
        reclaimIdleMinutes,
        usageRetentionDays,
        queueMode,
        updatedAt: new Date().toISOString()
      }));
    } catch (error) {
      return { ok: false, error: fail("agent-settings-save-failed", error.message) };
    }
    const loaded = loadSettingsRecord(saved);
    this.agentAutoConnect = loaded.agentAutoConnect;
    this.featureSettings = saved.features;
    this.execPolicy = loaded.execPolicy;
    this.execPolicyAllow = loaded.execPolicyAllow;
    this.execPolicyExact = loaded.execPolicyExact;
    this.defaultUsername = loaded.defaultUsername;
    this.disclosureEnabled = loaded.disclosureEnabled;
    this.disclosureAutoRelease = loaded.disclosureAutoRelease;
    // v0.7.4: the save request never carries the key (schema trade-off), but
    // the reload re-reads the stored row — keeps the runtime field honest if
    // the strip changed it in another window.
    this.disclosureStrictStandalone = loaded.disclosureStrictStandalone;
    this.borrowReminders = loaded.borrowReminders;
    this.allowBorrow = loaded.allowBorrow;
    this.borrowRequestTimeoutMs = loaded.borrowRequestTimeoutMs;
    this.queueTimeoutMs = loaded.queueTimeoutMs;
    this.leaseTimeoutMs = loaded.leaseTimeoutMs;
    this.reclaimEndDisconnect = loaded.reclaimEndDisconnect;
    this.reclaimIdleDisconnect = loaded.reclaimIdleDisconnect;
    this.reclaimIdleMinutes = loaded.reclaimIdleMinutes;
    this.usageRetentionDays = loaded.usageRetentionDays;
    this.queueMode = loaded.queueMode;
    // v0.8.0 step 3b: a changed retention window takes effect at once — prune
    // right after the save so the panel never shows events the operator just
    // decided to drop (design §3 / acceptance S16).
    void this.pruneUsageLog();
    // Decision 55: flipping the switch OFF gently revokes every live borrow
    // permission, exactly like revoking them one by one. In-flight calls
    // finish; new borrows are refused from now on (see acquireBorrow).
    // ONLY a genuine on→off transition revokes: an instance whose allowBorrow
    // was never on (the default) must NOT have its live — operator-approved
    // included — borrow permissions revoked by a save of some other setting
    // (the E2E 3d defect: flipping queueMode to "async" revoked every borrow
    // because the final state was simply false, with no transition).
    if (previousAllowBorrow && !loaded.allowBorrow) this.revokeAllBorrowPermissions("switch-off");
    return this.agentSettingsGet();
  }

  // ── progressive tool disclosure (operator-only; NEVER an agent tool) ──────
  // An agent that could call these RPCs could lift its own gate, so they are
  // panel-only service methods, exactly like execPolicyGet/execPolicySet.

  /** Panel read: gate switches plus per-session pack state. */
  async disclosureGet(request = {}) {
    const controller = this.disclosure;
    const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
    let packs = [];
    let suggestion = [];
    let described = null;
    if (controller !== undefined && controller !== null && sessionId !== "") {
      try {
        described = await controller.describe(sessionId);
        packs = described.packs;
        suggestion = described.suggestion;
      } catch { /* storage hiccup: report switches only */ }
    }
    return {
      ok: true,
      value: {
        disclosureEnabled: this.disclosureEnabled !== false,
        disclosureAutoRelease: this.disclosureAutoRelease !== false,
        // v0.7.4: the strip mirrors both new fields (design §5.3).
        disclosureStrictStandalone: this.disclosureStrictStandalone === true,
        gateFailures: typeof described?.gateFailures === "number" ? described.gateFailures : 0,
        coreTools: [...CORE_TOOLS],
        packs,
        suggestion
      }
    };
  }

  /**
   * Panel read: the tool names this session's live agents actually see, from
   * their scoped registry view — mechanical third-layer evidence so E2E
   * assertions never depend on the model's self-reported tool list.
   */
  async disclosureVisibleTools(request = {}) {
    const controller = this.disclosure;
    const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
    if (controller === undefined || controller === null || sessionId === "") {
      return { ok: false, error: fail("disclosure-unavailable", t("渐进式披露控制器不可用。")) };
    }
    try {
      const outcome = await controller.visibleTools(sessionId);
      if (outcome?.ok !== true) {
        return { ok: false, error: fail("disclosure-no-agent", outcome?.error ?? "unknown") };
      }
      return { ok: true, value: { tools: outcome.tools, agents: outcome.agents } };
    } catch (error) {
      return { ok: false, error: fail("disclosure-visible-failed", error.message) };
    }
  }

  /** Panel write: flip the switches and/or release/rehide families for one session. */
  async disclosureSet(request = {}) {
    const patch = {};
    if (request.disclosureEnabled !== undefined) patch.disclosureEnabled = request.disclosureEnabled === true;
    if (request.disclosureAutoRelease !== undefined) patch.disclosureAutoRelease = request.disclosureAutoRelease === true;
    // v0.7.4: the disclosure strip is the ONLY write entry for the strict
    // switch (agentSettingsSaveRequestSchema deliberately omits it).
    if (request.disclosureStrictStandalone !== undefined) patch.disclosureStrictStandalone = request.disclosureStrictStandalone === true;
    if (Object.keys(patch).length > 0) {
      try {
        const saved = await this.patchSettingsRecord((previous) => ({ ...previous, ...patch, updatedAt: new Date().toISOString() }));
        const loaded = loadSettingsRecord(saved);
        this.disclosureEnabled = loaded.disclosureEnabled;
        this.disclosureAutoRelease = loaded.disclosureAutoRelease;
        this.disclosureStrictStandalone = loaded.disclosureStrictStandalone;
      } catch (error) {
        return { ok: false, error: fail("disclosure-save-failed", error.message) };
      }
      // Flipping the master switch off must lift every live restriction now,
      // not on the next session; on means new sessions gate again (existing
      // released sessions stay released — the persisted rows say so). A
      // disposed controller is re-armed in place when the switch comes back.
      const controller = this.disclosure;
      if (patch.disclosureEnabled === false && controller?.dispose !== undefined) {
        try { controller.dispose(); } catch { /* best-effort */ }
      } else if (patch.disclosureEnabled === true && (controller === undefined || controller === null || controller.isDisposed === true)) {
        try {
          this.disclosure = initDisclosure({ ctx: this.ctx, service: this, table: this.disclosureTable });
        } catch { /* re-arm is best-effort */ }
      }
    }
    const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
    const wantsPackChange = Array.isArray(request.packs) && request.packs.length > 0;
    if (wantsPackChange && sessionId !== "") {
      const controller = this.disclosure;
      if (controller === undefined || controller === null) {
        return { ok: false, error: fail("disclosure-unavailable", t("渐进式披露控制器不可用。")) };
      }
      try {
        const outcome = await controller.apply(sessionId, { packs: request.packs, action: request.action ?? "release" });
        if (outcome?.ok !== true) {
          return { ok: false, error: fail("disclosure-apply-failed", outcome?.error ?? "unknown") };
        }
      } catch (error) {
        return { ok: false, error: fail("disclosure-apply-failed", error.message) };
      }
    }
    return this.disclosureGet({ sessionId });
  }

  // ── execution policy (operator-only; NEVER registered as an agent tool) ────

  /**
   * The global policy, normalized. Defensive against prototype-stub service
   * instances (tests) where class fields never initialized.
   *
   * The checklist is returned independently of the tier: it is one
   * operator-maintained list, and a session or resource switch to the custom
   * tier must release exactly what the operator ticked — not an empty set
   * produced by the global tier happening to sit on standard.
   */
  globalExecPolicy() {
    return {
      mode: normalizePolicy({ mode: this.execPolicy }).mode,
      allow: normalizeAllowList(this.execPolicyAllow)
    };
  }

  /**
   * Resolve the tier in force for one connection:
   * session switch > resource field > global setting > built-in standard.
   * Reads the resource record live (not a connect-time snapshot) so saving a
   * profile's policy applies to already-connected sessions. Storage that is
   * not ready fails safe to the global setting / standard.
   *
   * The released-category list travels WITH the result on every branch: only
   * the tier is layered (one operator-maintained checklist serves every
   * layer), but the decision function reads the list from this object. Leaving
   * it off made the custom tier a silent no-op — the panel said "released",
   * the gate kept blocking.
   */
  resolveExecPolicy(connectionId) {
    const global = this.globalExecPolicy();
    const exact = normalizeExactRules(this.execPolicyExact);
    const rules = exact.length ? { exact } : {};
    const conn = this.connections.get(connectionId);
    if (conn !== void 0 && conn.execPolicyOverride !== undefined) {
      return { mode: conn.execPolicyOverride, source: "session", allow: global.allow, ...rules };
    }
    let profileOverride;
    if (conn !== void 0 && conn.profileId && this.profileTable) {
      try {
        const record = this.profileTable.get(conn.profileId);
        if (record && record.execPolicy !== null && record.execPolicy !== undefined) profileOverride = record.execPolicy;
      } catch {}
    }
    if (profileOverride !== undefined) return { mode: profileOverride, source: "profile", allow: global.allow, ...rules };
    if (global.mode !== "standard") return { mode: global.mode, source: "global", allow: global.allow, ...rules };
    return {
      mode: "standard",
      source: this.profileTable === null && conn === void 0 ? "default" : "global",
      allow: global.allow, ...rules
    };
  }

  /**
   * Policy snapshot for the panel's pill. Also the single source the UI uses
   * to render where each layer points. Never exposed to the agent as a tool.
   */
  execPolicyGet(request) {
    const connectionId = request?.connectionId ?? this.activeConnectionId;
    const resolved = this.resolveExecPolicy(connectionId);
    const global = this.globalExecPolicy();
    const conn = this.connections.get(connectionId);
    let profileOverride = null;
    if (conn !== void 0 && conn.profileId && this.profileTable) {
      try {
        const record = this.profileTable.get(conn.profileId);
        if (record && record.execPolicy !== null && record.execPolicy !== undefined) profileOverride = record.execPolicy;
      } catch {}
    }
    return {
      ok: true,
      value: {
        effective: resolved.mode,
        source: resolved.source,
        allow: global.allow,
        global: { policy: global.mode, allow: global.allow },
        profileOverride
      }
    };
  }

  /**
   * Switch the tier for one connection. Session-scoped by design: it mutates
   * the in-memory connection record only, so a reconnect or panel reload
   * falls back to the resource/global policy. This method must stay out of
   * the agent tool surface — an agent able to call it could lift its own gate
   * after a rejection.
   */
  execPolicySet(request) {
    const policy = normalizePolicy(request.policy);
    if (request.policy !== policy.mode) {
      return { ok: false, error: fail("exec-policy-unsupported", `the execution policy supports ${["standard", "custom", "allowAll"].join(", ")}, not "${request.policy}"`) };
    }
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${request.connectionId}" does not exist`) };
    conn.execPolicyOverride = policy.mode;
    return this.execPolicyGet({ connectionId: request.connectionId });
  }

  // ── interface language ─────────────────────────────────────────────────────

  /**
   * The stored language, or null when the operator never chose one (meaning:
   * follow DSH's own Settings → Language). The host half applies the choice
   * at boot; agent-visible tool messages and safety-policy notices follow the
   * same language as the panel.
   */
  async languageGet() {
    return { ok: true, value: { language: this.language, autoApplySystemLanguage: this.autoApplySystemLanguage } };
  }

  /**
   * Persist the interface language and apply it to the host half immediately.
   * `null` clears an explicit choice, so the next settings-page load goes back
   * to adopting DSH's own language.
   */
  async languageSave(request) {
    const requested = request.language === null || request.language === undefined
      ? null
      : (request.language === "zh" || request.language === "en" ? request.language : undefined);
    if (requested === undefined) {
      return { ok: false, error: fail("language-unsupported", `the plugin supports "zh" and "en", not "${request.language}"`) };
    }
    try {
      await this.patchSettingsRecord((previous) => ({
        ...previous,
        language: requested ?? undefined,
        updatedAt: new Date().toISOString()
      }));
    } catch (error) {
      return { ok: false, error: fail("language-save-failed", error.message) };
    }
    this.language = requested;
    if (requested !== null) setLanguage(requested);
    return { ok: true, value: { language: this.language } };
  }

  /**
   * Connect a saved SSH resource by name/id at the agent's request. The
   * operator's switch gates the whole verb (the risk is waking a machine, not
   * switching between live ones).
   *
   * W4 (decision 41 revised): when the saved resource ALREADY has a usable
   * connection, the calling agent chooses — "new" (its own connection, the
   * historical path) or "reuse" (adopt one of the candidates). Without a
   * choice the call changes NOTHING and answers with the candidate list, so
   * the model can decide on the second call. Reuse never takes ownership
   * away: the default pointer only points (setDefaultConnectionUnowned), and
   * another agent's connection is adopted through the existing borrow gate.
   * The panel's profileConnect keeps the reuse behavior. A terminal is opened
   * so the operator can always see which machine the agent uses.
   */
  async agentConnectProfile(request) {
    if (!this.agentAutoConnect) {
      return { ok: false, error: fail("auto-connect-disabled", t(AUTO_CONNECT_DISABLED_MESSAGE)) };
    }
    const agentKey = isAgentKey(request.agentKey) ? request.agentKey : null;
    let resolved;
    try {
      resolved = resolveProfileRef(
        [...this.requireProfileTable().entries()].map(([profileId, record]) => ({ profileId, name: record.name })),
        request.resource
      );
    } catch (error) {
      return { ok: false, error: fail("profile-list-failed", error.message) };
    }
    if (!resolved.ok) return { ok: false, error: fail(resolved.code, resolved.message) };
    // Restart semantics (decision 5; revised 2026-12-17): inert by design.
    // Boot now clears the persisted ownership table and never repopulates
    // `staleOwnership`, so this branch is unreachable after a restart — kept
    // only as lazy code for the panel's confirm surface (v0.7.5: 归属重启自动
    // 清除，闸不再触发). Do not delete without updating the design doc.
    if (isAgentKey(agentKey) && this.staleOwnership?.has(resolved.profileId)) {
      const stale = this.staleOwnership?.get(resolved.profileId);
      // Guidance, not just a wall (0.6.2: the qwen-strata deadlock showed an
      // agent stops here forever when the message names no next move). The
      // operator's live connection for this profile is the immediate way
      // forward: borrowing needs no confirmation gate at all.
      const live = [...this.connections.values()].find((connection) => connection.profileId === resolved.profileId);
      const liveLine = live
        ? t(`操作者已开着该服务器的连接：${this.shortConnectionLabel(live.id)}（id: ${live.id}）。不必新建：在 ssh_exec / scp_upload 等调用里直接带 connection_id: "${live.id}" 即可借用（操作者批准后可用）。`)
        : t("操作者当前没有开着该服务器的连接；重启后归属会自动清除，可直接重试 ssh_connect_profile。");
      return { ok: false, error: fail("ownership-unconfirmed", [
        t(`服务器「${resolved.name}」在上次插件重启前由某个 Agent 建立连接，归属待操作者确认，暂时无法绑定为自己的默认连接。`),
        t("出路（任选其一）："),
        t(`1. 请操作者在 SSH 面板的「归属待确认」卡片点「确认归属」，然后重试 ssh_connect_profile "${resolved.name}"。`),
        `2. ${liveLine}`
      ].join("\n")), staleOwnerKey: stale?.ownerKey ?? null };
    }
    // Restricted host (a server that keeps ONE login session alive): a second
    // agent cannot open its own connection there — the newcomer takes the
    // single slot and the older session is dropped. Share the live connection
    // instead; that is still a borrow, so the gate decides and the owner is
    // reminded. With no live connection to share, the caller falls through to
    // the normal path and opens one (safe: nobody else holds the host).
    // This branch comes BEFORE the ordinary choice gate: a single-session
    // host keeps its old automatic share/borrow behaviour and never shows a
    // choice prompt.
    if (isAgentKey(agentKey) && this.isRestrictedHost(resolved.profileId)) {
      // Another agent may be connecting to the same host right now. On a
      // single-session host two overlapping logins take turns kicking each
      // other off, so wait for the first attempt to settle and share its
      // result instead of racing it.
      await this.waitForConnectingProfile(resolved.profileId);
      // An explicit "new" would take the single session slot away from the
      // session that is using it — refused with an explanation instead.
      if (request.choice === "new" && this.restrictedHostConnection(resolved.profileId) !== null) {
        return { ok: false, error: fail("restricted-host-new-refused", t("该服务器只允许 1 个登录会话（单会话主机），新建连接会把正在使用的会话挤下线，因此已拒绝本次新建。请复用现有连接；或请操作者取消勾选该服务器的「单会话主机」后再新建。")) };
      }
      const shared = await this.shareRestrictedHostConnection(resolved, agentKey, request.signal ?? null);
      if (shared !== null) return shared;
    }
    // The ordinary host. Everything below runs under a per-(agent, profile)
    // lock so two concurrent calls of the same agent on the same resource
    // cannot both decide "no candidate" and open two connections (or file two
    // borrow cards).
    return await this.withAgentProfileLock(`${agentKey ?? "panel"}|${resolved.profileId}`, async () => {
      const candidates = isAgentKey(agentKey) ? this.profileReuseCandidates(resolved.profileId, agentKey) : [];
      const decision = decideProfileReuse({
        choice: typeof request.choice === "string" ? request.choice : null,
        connectionId: typeof request.connectionId === "string" && request.connectionId !== "" ? request.connectionId : null,
        candidates
      });
      if (decision.kind === "invalid") {
        return { ok: false, error: fail(decision.code, this.reuseChoiceErrorMessage(decision, candidates)) };
      }
      if (decision.kind === "choose") {
        // No side effects at all: no connection, no borrow card, no default
        // pointer, no panel change. The model decides on the second call.
        void this.logUsage("reuse-prompted", { agentKey, source: "choice_required" });
        return { ok: true, value: this.choiceRequiredValue(resolved, candidates, agentKey) };
      }
      if (decision.kind === "reuse") {
        return await this.adoptProfileConnection(resolved, agentKey, decision.candidate, request.signal ?? null);
      }
      // decision.kind === "new": always a fresh physical connection that
      // belongs to the calling agent.
      const connected = await this.profileConnect({ profileId: resolved.profileId, reuseExisting: false, agentKey });
      if (!connected.ok) return connected;
      const connectionId = connected.value.connectionId;
      const rollback = async (error) => {
        // Undo the default/owner this attempt set, then drop the transport.
        if (isAgentKey(agentKey)) this.agentScope().clearDefaultConnection(agentKey, connectionId);
        await this.disconnect({ connectionId }, { reason: CLOSE_REASON_ROLLBACK }).catch(() => {});
        return { ok: false, error };
      };
      let terminalOpened = false;
      const connection = this.connections.get(connectionId);
      if (connection === undefined) return rollback(fail("no-connection", `connection "${connectionId}" disappeared before its terminal opened`));
      // The calling agent owns the new connection and it becomes its default.
      if (isAgentKey(agentKey)) {
        this.agentScope().setDefaultConnection(agentKey, connectionId);
        // Persist the ownership (step two F; revised 2026-12-17): runtime
        // bookkeeping only — boot clears this table, so the record never gates
        // a re-bind after a restart anymore. Written at connect time — the
        // unload path is a synchronous cleanup and cannot await storage.
        try {
          await this.ownershipTable?.put(resolved.profileId, { ownerKey: agentKey, at: new Date().toISOString() });
        } catch { /* best effort: a failed record only skips the confirm gate */ }
      }
      // Visibility is the safeguard: the agent's target machine must appear in
      // the right-side panel, not just exist as an invisible transport.
      if (connection.sessions.size === 0) {
        const opened = await this.openSession({ connectionId, openedBy: "agent", agentKey });
        if (!opened.ok) return rollback(opened.error);
        terminalOpened = true;
      }
      // Only the operator's own path moves the viewing pointer. An agent's
      // connect must not switch the terminal the operator is looking at
      // (decision 8); visibility comes from agentRevealId below, which lets
      // the panel SHOW the new server without switching to it.
      if (!isAgentKey(agentKey)) {
        const selected = await this.selectConnection({ connectionId });
        if (!selected.ok) return rollback(selected.error);
      }
      // A new token on every request lets the browser open the new server
      // after its pane was closed.
      connection.agentRevealId = randomUUID();
      void this.logUsage("reuse-adopted", { agentKey, connectionId, source: "new" });
      return {
        ok: true,
        value: {
          status: "connected",
          connectionId,
          profileId: resolved.profileId,
          name: resolved.name,
          host: connected.value.host,
          port: connected.value.port,
          username: connected.value.username,
          reused: false,
          shared: false,
          borrowed: false,
          terminalOpened,
          outcome: "new",
          ownership: "self",
          owner: "you",
          ...(connected.value.warning !== undefined ? { warning: connected.value.warning } : {})
        }
      };
    });
  }

  /**
   * The reusable connections of one saved resource, as the choice gate sees
   * them. Pure lookup — no side effect, no borrow, no pointer change.
   */
  profileReuseCandidates(profileId, agentKey) {
    const scope = this.agentScope();
    return collectProfileCandidates(this.connections.values(), {
      profileId,
      agentKey,
      ownerOf: (id) => scope.ownerOf(id),
      ownerLabelOf: (owner) => this.shortAgentLabel(owner),
      isRestrictedHost: (id) => this.isRestrictedHost(id),
      agentWorkingState: (owner) => this.agentWorkingState(owner),
      lastUsedAt: (id) => scope.lastUsedAt(id)
    });
  }

  /**
   * The answer to a call that did not say what to do: which connections may
   * be reused and what the second call must look like. No side effect.
   */
  choiceRequiredValue(resolved, candidates, agentKey) {
    const record = this.requireProfileTable().get(resolved.profileId);
    const prompts = (this.reusePrompts ??= new Map());
    const key = `${agentKey}|${resolved.profileId}`;
    const seen = (prompts.get(key) ?? 0) + 1;
    prompts.set(key, seen);
    const lines = candidates.map((candidate, index) => {
      const owner = this.reuseOwnerLabel(candidate);
      const busy = candidate.ownerWorking === true ? t("拥有者正在工作") : candidate.ownerWorking === false ? t("拥有者空闲") : t("拥有者状态未知");
      const terminal = candidate.terminalOpen ? t("终端已开") : t("没有终端");
      const ago = candidate.lastUsedAgoMs === undefined ? t("从未使用") : t(`上次使用距今 ${this.formatAgo(candidate.lastUsedAgoMs)}`);
      const restricted = candidate.restrictedHost ? t("是") : t("否");
      return t(`${index + 1}. ${candidate.connectionId}（${candidate.username}@${candidate.host}:${candidate.port}）归属：${owner}；${busy}；${terminal}；${ago}；受限主机：${restricted}`);
    });
    const hint = seen >= 3
      ? t("你已经多次收到这个候选列表：请明确给出 choice（\"new\" 新建，或 \"reuse\" 复用），不要反复重试同一次调用。")
      : t("请再次调用 ssh_connect_profile，并明确选择新建还是复用。");
    return {
      status: "choice_required",
      profileId: resolved.profileId,
      name: resolved.name,
      host: record?.host ?? "",
      port: record?.port ?? 22,
      username: record?.username ?? "",
      reused: false,
      shared: false,
      borrowed: false,
      terminalOpened: false,
      outcome: "choice_required",
      candidates: candidates.map((candidate) => ({
        connectionId: candidate.connectionId,
        ownership: candidate.ownership,
        owner: candidate.owner,
        restrictedHost: candidate.restrictedHost,
        terminalOpen: candidate.terminalOpen,
        ownerWorking: candidate.ownerWorking,
        ...(candidate.lastUsedAgoMs === undefined ? {} : { lastUsedAgoMs: candidate.lastUsedAgoMs }),
        host: candidate.host,
        port: candidate.port,
        username: candidate.username
      })),
      message: [
        t("本次没有新建连接：该服务器已有可用连接。"),
        ...lines,
        t("复用时带上要复用的 connection_id（例如 connection_id: \"<编号>\"）；选择新建则带上 choice: \"new\"。"),
        hint
      ].join("\n")
    };
  }

  /**
   * The honest refusal for a contradictory or stale reuse request. The
   * fresh candidate list rides along so the model can correct itself in one
   * more call instead of guessing.
   */
  reuseChoiceErrorMessage(decision, candidates) {
    const list = candidates.length === 0
      ? t("当前没有可复用的连接。")
      : candidates.map((candidate) => t(`${candidate.connectionId}（${this.reuseOwnerLabel(candidate)}）`)).join(t("、"));
    switch (decision.message) {
      case "invalid-choice":
        return t("choice 只能是 \"new\"（新建自己的连接）或 \"reuse\"（复用已有连接）。");
      case "conflicting-choice":
        return t("choice: \"new\" 表示新建自己的连接，不能同时指定 connection_id；请二选一。");
      case "no-candidate":
        return t("该服务器当前没有可复用的连接；请用 choice: \"new\" 新建自己的连接。");
      case "ambiguous-candidates":
        return t(`该服务器有多条可用连接，请用 connection_id 指定要复用哪一条。可选：${list}`);
      default:
        return t(`指定的 connection_id 不属于该服务器，或已失效（断开、被关闭或已回收）。请从下面选择：${list}`);
    }
  }

  /**
   * Who a candidate connection belongs to, in words. Never carries another
   * conversation's title (decision 51) — only "you", "unowned" or a short
   * agent label.
   */
  reuseOwnerLabel(candidate) {
    if (candidate.ownership === "self") return t("属于你");
    if (candidate.ownership === "unowned") return t("无归属");
    return `${t("对话")} ${candidate.owner}`;
  }

  /**
   * Adopt an existing connection as the calling agent's default.
   *
   * Ownership is NEVER taken away: the default pointer only points
   * (setDefaultConnectionUnowned), so the operator's unowned connection stays
   * unowned and another agent's connection stays theirs. Another agent's
   * connection is adopted through the SAME borrow gate as everywhere else
   * (allowBorrow auto-grant, same-conversation idle grant, otherwise the
   * operator's card) — no rule is relaxed or bypassed here.
   */
  async adoptProfileConnection(resolved, agentKey, candidate, signal = null) {
    const scope = this.agentScope();
    const connection = this.connections.get(candidate.connectionId);
    if (connection === undefined) {
      return { ok: false, error: fail("reuse-target-gone", t("要复用的连接已经不存在（可能已断开或被回收），请重新选择。")) };
    }
    if (connection.dead === true || connection.closing === true) {
      return { ok: false, error: fail("reuse-target-gone", t("要复用的连接已经断开，请重新选择或新建一条连接。")) };
    }
    const owner = scope.ownerOf(candidate.connectionId);
    const foreign = owner !== null && owner !== agentKey;
    if (foreign) {
      // Somebody else's connection: the borrow gate decides exactly as it
      // does everywhere else. A refusal leaves NO default pointer behind.
      // sharedTerminal: the borrower adopts an existing PHYSICAL connection,
      // so the terminal history of that connection is shared with it — and
      // the borrower may also write into that connection's interactive
      // terminals. The operator's card says so (W4).
      const borrow = await this.acquireBorrow(candidate.connectionId, agentKey, { command: "", signal, sharedTerminal: true, reuseRequest: true });
      if (!borrow.ok) return { ok: false, error: borrow.error };
    }
    // Point at it WITHOUT claiming ownership.
    scope.setDefaultConnectionUnowned(agentKey, candidate.connectionId);
    let terminalOpened = false;
    let warning;
    if (connection.sessions.size === 0) {
      // Minimal visible handling: a connection with no terminal at all gets
      // one, so the operator sees the machine the agent is on. The operator's
      // active pointer is never moved.
      const opened = await this.openSession({ connectionId: candidate.connectionId, openedBy: "agent", agentKey });
      if (opened.ok) terminalOpened = true;
      else warning = t("已复用该连接，但没能为它打开终端会话；命令类工具仍可使用。");
    }
    // Reveal the EXISTING connection (no new tab, no duplicate label).
    connection.agentRevealId = randomUUID();
    void this.logUsage("reuse-adopted", { agentKey, connectionId: candidate.connectionId, source: foreign ? "borrowed" : owner === null ? "unowned" : "own" });
    return {
      ok: true,
      value: {
        status: "connected",
        connectionId: candidate.connectionId,
        profileId: resolved.profileId,
        name: resolved.name,
        host: connection.host,
        port: connection.port,
        username: connection.username,
        reused: true,
        shared: false,
        borrowed: foreign,
        terminalOpened,
        outcome: foreign ? "reuse-borrowed" : owner === null ? "reuse-unowned" : "reuse-own",
        ownership: candidate.ownership,
        owner: candidate.owner,
        ...(warning === undefined ? {} : { warning })
      }
    };
  }

  /**
   * Serialize the per-(agent, resource) part of a profile connect. Two
   * concurrent calls of the same agent on the same resource must not both
   * decide "no candidate" and open two connections, nor file two borrow
   * cards. Different agents / different resources never wait for each other.
   */
  async withAgentProfileLock(key, task) {
    const locks = (this.agentProfileLocks ??= new Map());
    const previous = locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    // The chain entry resolves only after `current` is released, so the next
    // caller waits for this one. The chain promise is kept so the entry can be
    // dropped when it is still the tail.
    const chain = previous.then(() => current);
    locks.set(key, chain);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (locks.get(key) === chain) locks.delete(key);
    }
  }

  /** Connect a saved profile, run one command, then disconnect. Batch channel only. */
  async runCommandOnProfile(profileId, command, timeoutMs = 30000) {
    const record = this.requireProfileTable().get(profileId);
    if (record === undefined) return { ok: false, error: fail("no-profile", `SSH resource "${profileId}" does not exist`) };
    // A single-session host keeps ONE login session: run the command on the
    // live connection instead of opening a second one (which would take that
    // slot and then drop it again right afterwards).
    const live = this.restrictedHostConnection(profileId);
    const connect = live !== null
      ? { ok: true, value: { connectionId: live.id } }
      : await this.profileConnect({ profileId });
    if (!connect.ok) return connect;
    const connectionId = connect.value.connectionId;
    try {
      const raw = await this.execRawOnClient(this.connections.get(connectionId).client, command, timeoutMs);
      if (!raw.ok) return raw;
      return { ok: true, value: { ...raw.value, profileId, name: record.name, host: record.host } };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    } finally {
      // Only a connection this call opened may be closed again.
      if (live === null) await this.disconnect({ connectionId }, { reason: CLOSE_REASON_CLEANUP }).catch(() => {});
    }
  }


  async groupList() {
    try {
      const groups = [...this.requireGroupTable().entries()]
        .map(([groupId, record]) => this.groupPublic(groupId, record))
        .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
      return { ok: true, value: { groups } };
    } catch (error) {
      return { ok: false, error: fail("group-list-failed", error.message) };
    }
  }

  async groupSave(request) {
    try {
      const table = this.requireGroupTable();
      const groupId = request.groupId ?? randomUUID();
      const previous = table.get(groupId);
      if (request.groupId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-group", `SSH group "${groupId}" does not exist`) };
      }
      const name = request.name.trim();
      if ([...table.entries()].some(([id, group]) => id !== groupId && group.name.localeCompare(name, "zh-Hans-CN", { sensitivity: "accent" }) === 0)) {
        return { ok: false, error: fail("duplicate-group", `SSH group "${name}" already exists`) };
      }
      const now = new Date().toISOString();
      const record = { name, createdAt: previous?.createdAt ?? now, updatedAt: now };
      await table.put(groupId, record);
      return { ok: true, value: { group: this.groupPublic(groupId, record) } };
    } catch (error) {
      return { ok: false, error: fail("group-save-failed", error.message) };
    }
  }

  async groupDelete(request) {
    try {
      const groups = this.requireGroupTable();
      if (groups.get(request.groupId) === undefined) return { ok: true, value: { deleted: false, movedProfiles: 0 } };
      const profiles = this.requireProfileTable();
      let movedProfiles = 0;
      for (const [profileId, profile] of profiles.entries()) {
        if (profile.groupId !== request.groupId) continue;
        movedProfiles += 1;
        await profiles.put(profileId, { ...profile, groupId: null, updatedAt: new Date().toISOString() });
      }
      await groups.delete(request.groupId);
      return { ok: true, value: { deleted: true, movedProfiles } };
    } catch (error) {
      return { ok: false, error: fail("group-delete-failed", error.message) };
    }
  }

  // ── known-hosts management (operator only; NOT exposed as agent tools) ────

  async listKnownHosts() {
    try {
      const hosts = this.knownHosts ? this.knownHosts.list() : [];
      return { ok: true, value: { hosts } };
    } catch (error) {
      return { ok: false, error: fail("known-hosts-list-failed", error.message) };
    }
  }

  async forgetHostKey(request) {
    try {
      if (this.knownHosts === null) {
        return { ok: false, error: fail("known-hosts-not-ready", t("已知主机存储尚未就绪")) };
      }
      const forgotten = await this.knownHosts.forget(request.host, request.port);
      return { ok: true, value: { forgotten } };
    } catch (error) {
      return { ok: false, error: fail("forget-host-key-failed", error.message) };
    }
  }

  async openSession(request) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    if (this.sessions.size >= MAX_SESSIONS) return { ok: false, error: fail("session-limit", `too many live sessions (${MAX_SESSIONS})`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is down and could not be re-established`) };
    }
    const sessionId = randomUUID();
    const cols = request.cols ?? 80;
    const rows = request.rows ?? 24;
    // A saved login command replaces the resource's login shell for this
    // terminal (exec + pty, `ssh -t host bash -l` semantics): the command IS
    // the session. Resolved live from the profile table so an edit applies to
    // the next terminal without a reconnect; a lookup hiccup must not block
    // opening a plain shell, so it degrades to null. Connections without a
    // saved resource (temporary panel connects, agent connects) keep the
    // server's own login shell.
    let loginCommand = null;
    if (conn.profileId) {
      try {
        loginCommand = this.requireProfileTable().get(conn.profileId)?.loginCommand ?? null;
      } catch {}
    }
    const session = {
      id: sessionId,
      connectionId: request.connectionId,
      openedAt: new Date().toISOString(),
      openedBy: request.openedBy ?? "panel",
      // Which agent opened this terminal session (null: the panel). It only
      // labels the session; step two builds per-agent terminal binding on it.
      openedByAgent: isAgentKey(request.agentKey) ? request.agentKey : null,
      cols,
      rows,
      buffer: "",
      // Bytes arrive in arbitrary chunks, so a Chinese character can be
      // split across two of them. The decoder keeps the split tail until the
      // rest arrives. The encoding is UTF-8 unless the operator configured
      // another one (see terminalEncoding) — it is never guessed.
      decoder: createByteDecoder({ encoding: this.terminalEncoding() }),
      // Browser reads drain `buffer`. Retain a separate bounded capture for
      // an explicit ssh_read without coupling it to UI polling.
      captureBuffer: "",
      captureHasDropped: false,
      // ssh_read "new" keeps a bounded raw baseline plus output received since
      // the last read. Redacting baseline + pending together preserves secrets
      // that span read boundaries, even while captureBuffer rolls over.
      lastReadRaw: undefined,
      lastReadRedacted: undefined,
      capturePendingBuffer: "",
      capturePendingTruncated: false,
      lastPrompt: null,
      waiters: [],
      streamListeners: new Set(),
      // OSC 133 markers, when the shell emits them (enableShellIntegration).
      shellIntegration: new ShellIntegrationTracker(),
      exited: null,
      stream: null,
      // The PTY receives keystrokes one at a time. Track the current command
      // locally, then allow or cancel it only when Enter is pressed.
      inputLine: "",
      inputKnown: true
    };
    this.sessions.set(sessionId, session);
    this.exitedSessions.delete(sessionId);
    conn.sessions.add(sessionId);
    try {
      const stream = await new Promise((resolve, reject) => {
        const opened = (error, s) => {
          if (error) reject(error);
          else resolve(s);
        };
        // ssh2 carries agent forwarding and window resize on the exec+pty
        // channel exactly as on a shell channel (global connectConfig flag;
        // session.stream.setWindow), so the two paths converge below.
        if (loginCommand) conn.client.exec(loginCommand, { pty: { term: "xterm-256color", cols, rows } }, opened);
        else conn.client.shell({ term: "xterm-256color", cols, rows }, opened);
      });
      session.stream = stream;
      conn.terminalOpened = true;
      stream.on("data", (chunk) => {
        this.appendSessionOutput(session, session.decoder.write(chunk));
      });
      let remoteExit;
      stream.on("exit", (code, signal) => {
        if (Number.isInteger(code)) remoteExit = { code, reason: "remote-exit" };
        else if (signal) remoteExit = { code: 1, reason: "remote-signal" };
      });
      stream.on("close", () => {
        this.recordExit(session, remoteExit ?? { code: 1, reason: "channel-closed" });
      });
      stream.on("error", () => {
        this.recordExit(session, { code: 1, reason: "channel-error" });
      });
      // The panel watches the session it just opened. Pure viewing pointer:
      // no agent's default connection changes here (see selectConnection).
      // An agent-opened terminal leaves the pointer alone (decision 8).
      if (!isAgentKey(request.agentKey)) this.activeConnectionId = request.connectionId;
      {
        const conn = this.connections.get(request.connectionId);
        // Recording starts with the session's FIRST output, not with the
        // session: a shell that produces nothing (an accidental tab, a probe)
        // must not leave an empty log behind.
        session.logMeta = {
          sessionId, connectionId: request.connectionId,
          name: conn?.name ?? null, host: conn?.connectConfig?.host ?? conn?.username ?? null,
          port: conn?.connectConfig?.port ?? null, openedBy: session.openedBy,
          startedAt: session.openedAt
        };
      }
    } catch (error) {
      this.sessions.delete(sessionId);
      conn.sessions.delete(sessionId);
      void this.noteSessionLimitRefusal(this.connections.get(request.connectionId), error);
      return { ok: false, error: fail("shell-failed", `could not open shell on connection "${request.connectionId}"${loginCommand ? ` (login command: ${loginCommand})` : ""}: ${error.message}`) };
    }
    return {
      ok: true,
      value: {
        sessionId,
        connectionId: request.connectionId,
        cols,
        rows,
        alive: true
      }
    };
  }

  async write(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.exited !== null || session.stream === null) return { ok: false, error: fail("exited", `session "${request.sessionId}" has already exited`) };
    let text;
    try {
      text = decodeData(request.data);
    } catch {
      return { ok: false, error: fail("bad-data", t("输入不是有效的 base64 数据")) };
    }
    try {
      if (text) {
        // This path is interactive operator input and stays unguarded. The
        // standing boundary is that a human's own keystrokes are never
        // policed; agent calls use writeToConnection()/execOnConnection().
        noteTerminalInput(this.connections?.get(session.connectionId));
        // v0.8.0 step 3a (D13): operator keystrokes are activity — refresh the
        // idle clock so 空闲即断 never cuts a live terminal.
        this.agentScope().touch(session.connectionId);
        session.stream.write(text);
        this.updateInputMirror(session, text);
      }
    } catch (error) {
      return { ok: false, error: fail("write-failed", error.message) };
    }
    return { ok: true, value: { written: text.length } };
  }

  /** Explicit UI action: refuse drafts, foreground jobs, and ambiguous PTYs. */
  async changeDirectory(request) {
    if (typeof request.path !== "string" || !request.path.startsWith("/") || /[\x00-\x1f\x7f]/.test(request.path)) {
      return { ok: false, error: fail("bad-path", t("目录必须是绝对路径，且不能包含控制字符")) };
    }
    const session = this.sessions.get(request.sessionId);
    const conn = session && this.connections.get(session.connectionId);
    const ready = () => session && conn && this.sessions.get(request.sessionId) === session
      && !conn.dead && !conn.closing && session.exited === null && session.stream
      && session.inputKnown === true && session.inputLine === ""
      && conn.sessions.size === 1;
    if (!ready()) return { ok: false, error: fail("terminal-not-ready", t("请先结束前台程序、清空未提交输入，并仅保留一个交互终端")) };
    const revision = session.inputRevision ?? 0;
    const client = conn.client;
    try {
      if (!posixLoginShell(await this.resolveLoginShell(conn))) {
        return { ok: false, error: fail("unsupported-shell", t("无法确认此 shell 的空闲状态，请在终端手动切换目录")) };
      }
      const probe = await this.collectExecOutput(client, buildCwdAwareCommand(":"), 5000);
      if (probe.exitCode !== 0 || extractExecCwd(probe.stdout).cwd === null) {
        return { ok: false, error: fail("terminal-busy", t("未确认空闲交互 shell，请结束前台程序后重试或手动 cd")) };
      }
      if (!ready() || client !== conn.client || revision !== (session.inputRevision ?? 0)) {
        return { ok: false, error: fail("terminal-changed", t("终端输入已变化，请检查后重试")) };
      }
      const quoted = "'" + request.path.replace(/'/g, "'\\''") + "'";
      return this.write({ sessionId: session.id, data: encodeData(`cd -- ${quoted}\r`) });
    } catch (error) {
      return { ok: false, error: fail("cd-failed", error.message) };
    }
  }

  /**
   * Install the OSC 133 markers in the session's shell (bash/zsh): the prompt
   * and each command's end are announced with an exit code and a cwd report,
   * which is what readTerminalContext surfaces as `shell`. Gated exactly like
   * changeDirectory — the shell must be an idle, known, single interactive
   * prompt, because the snippet edits PROMPT_COMMAND/PS1 for the login
   * session and nothing here can undo a partial write.
   */
  async enableShellIntegration(request) {
    const session = this.sessions.get(request.sessionId);
    const conn = session && this.connections.get(session.connectionId);
    const ready = () => session && conn && this.sessions.get(request.sessionId) === session
      && !conn.dead && !conn.closing && session.exited === null && session.stream
      && session.inputKnown === true && session.inputLine === ""
      && conn.sessions.size === 1;
    if (!ready()) return { ok: false, error: fail("terminal-not-ready", t("请先结束前台程序、清空未提交输入，并仅保留一个交互终端")) };
    try {
      if (!posixLoginShell(await this.resolveLoginShell(conn))) {
        return { ok: false, error: fail("unsupported-shell", t("无法确认此 shell 的空闲状态，请在终端手动启用")) };
      }
      const client = conn.client;
      const probe = await this.collectExecOutput(client, buildCwdAwareCommand(":"), 5000);
      if (probe.exitCode !== 0) {
        return { ok: false, error: fail("terminal-busy", t("未确认空闲交互 shell，请结束前台程序后重试")) };
      }
      if (!ready() || client !== conn.client) {
        return { ok: false, error: fail("terminal-changed", t("终端状态已变化，请重试")) };
      }
      // Which flavour of snippet fits is the shell's own answer: a single line
      // is parsed whole, so handing zsh syntax to sh (or the reverse) would
      // abort it silently on a pipe.
      const family = await this.collectExecOutput(client, buildCwdAwareCommand(SHELL_FAMILY_PROBE), 5000)
        .then((result) => (result.exitCode === 0 ? parseShellFamilyProbe(result.stdout) : ""))
        .catch(() => "");
      const written = await this.write({ sessionId: session.id, data: encodeData(`${shellIntegrationCommand(family)}\r`) });
      if (!written.ok) return written;
      return { ok: true, value: { sessionId: session.id, enabled: true } };
    } catch (error) {
      return { ok: false, error: fail("shell-integration-failed", error.message) };
    }
  }

  async read(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions.get(request.sessionId);
      if (exit !== void 0) return { ok: true, value: { data: "", exit } };
      return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    }
    // Cursor readers share the append-only journal. This keeps stream-to-poll
    // fallback exact and lets multiple panes observe the same bytes without
    // competing for a destructive buffer.
    if (request.after !== undefined) {
      const journal = this.terminalOutput(session);
      const available = journal.read(request.after);
      if (available.data !== "" || session.exited !== null) {
        return { ok: true, value: { ...available, data: encodeData(available.data), exit: session.exited } };
      }
      const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = session.waiters.indexOf(waiter);
          if (index >= 0) session.waiters.splice(index, 1);
          const item = journal.read(request.after);
          resolve({ ok: true, value: { ...item, data: encodeData(item.data), exit: session.exited } });
        };
        const timer = setTimeout(finish, timeoutMs);
        const waiter = { resolve: finish, timer, cursor: true };
        session.waiters.push(waiter);
      });
    }
    if (session.exited !== null) {
      return { ok: true, value: { data: this.drain(session), exit: session.exited } };
    }
    const pending = this.drain(session);
    if (pending !== "") {
      return { ok: true, value: { data: pending, exit: null } };
    }
    const timeoutMs = request.timeoutMs ?? this.config.defaultReadTimeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = session.waiters.indexOf(waiter);
        if (index >= 0) session.waiters.splice(index, 1);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: true, value: { data: this.drain(session), exit: null } });
      }, timeoutMs);
      const waiter = { resolve: finish, timer };
      session.waiters.push(waiter);
    });
  }

  listTerminalContexts() {
    const sessions = [];
    for (const session of this.sessions.values()) {
      const connection = this.connections.get(session.connectionId);
      if (!connection) continue;
      const history = this.terminalContextHistory(session);
      const item = { sessionId: session.id, connectionId: session.connectionId, host: connection.host, port: connection.port, openedAt: session.openedAt, openedBy: session.openedBy ?? "panel", alive: session.exited === null && session.stream !== null, historyStart: history.start, historyEnd: history.end };
      if (connection.name !== undefined) item.name = connection.name;
      sessions.push(item);
    }
    return { ok: true, value: { sessions } };
  }

  readTerminalContext(request) {
    const session = this.sessions.get(request.sessionId);
    if (!session) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    const maxBytes = request.maxBytes ?? 24 * 1024;
    const history = this.terminalContextHistory(session);
    const relativeAfter = request.after === undefined ? undefined : request.after - history.start;
    const window = history.journal.readWindow(relativeAfter, maxBytes);
    return { ok: true, value: { sessionId: session.id, ...window, historyStart: history.start, historyEnd: history.end, offset: history.start + window.offset, nextOffset: history.start + window.nextOffset, alive: session.exited === null && session.stream !== null, exit: session.exited, redacted: history.redacted, shell: session.shellIntegration?.snapshot() ?? null } };
  }

  terminalContextHistory(session) {
    const raw = this.terminalOutput(session).read();
    const safe = redactForModel(raw.data);
    const journal = createTerminalOutput(safe.text, Number.MAX_SAFE_INTEGER);
    return { journal, start: raw.startOffset, end: raw.startOffset + safe.text.length, redacted: safe.redacted };
  }

  /**
   * Stream-push terminal output (typert mode:'stream', WebSocket mux carrier).
   * Each yielded item reuses the read() envelope so the client render path is
   * identical to polling; items are validated by the gateway against the
   * descriptor's strict result codec. Ends when the session exits or the
   * caller's AbortSignal fires — the client falls back to 300ms polling if the
   * stream can't be opened or breaks.
   */
  async *terminalStream(request, signal) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) {
      const exit = this.exitedSessions?.get(request.sessionId);
      yield exit ? { ok: true, value: { data: "", exit } } : { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
      return;
    }
    const journal = this.terminalOutput(session);
    const listener = { wake: null, timer: null };
    session.streamListeners ??= new Set();
    session.streamListeners.add(listener);
    let cursor = request.after;
    const abort = () => listener.wake?.();
    signal?.addEventListener("abort", abort);
    try {
      let heartbeatFired = false;
      while (!signal?.aborted) {
        const item = journal.read(cursor);
        const exit = session.exited;
        if (item.data !== "" || exit !== null || heartbeatFired) {
          cursor = item.offset;
          yield { ok: true, value: { ...item, data: encodeData(item.data), exit } };
        }
        if (exit !== null || signal?.aborted) return;
        // Output can arrive while suspended at yield. Do not sleep over it.
        if (journal.read(cursor).data !== "") continue;
        heartbeatFired = false;
        await new Promise((resolve) => {
          listener.wake = resolve;
          listener.timer = setTimeout(() => {
            heartbeatFired = true;
            resolve();
          }, this.config.streamHeartbeatMs);
        });
        listener.wake = null;
        clearTimeout(listener.timer);
        listener.timer = null;
      }
    } finally {
      clearTimeout(listener.timer);
      session.streamListeners.delete(listener);
      signal?.removeEventListener("abort", abort);
      // History belongs to the session, not its readers. No per-reader
      // copyback: simultaneous cancellations cannot duplicate output.
    }
  }

  /**
   * The encoding used to read a remote's output. UTF-8 unless the operator
   * configured another one; an unknown name falls back to UTF-8 rather than
   * silently changing how a stream is read.
   */
  terminalEncoding() {
    return normalizeTerminalEncoding(this.config?.terminalEncoding);
  }

  terminalOutput(session) {
    session.outputJournal ??= createTerminalOutput(session.buffer ?? "", this.config.maxBufferBytes);
    return session.outputJournal;
  }

  /**
   * Record a grant from the operator approval channel for one execution. The
   * tools/pre-execute gate calls this after the host's approval UI answered
   * "allow"; the tool body consumes it below. TTL-bounded (5 minutes) purely
   * as a leak valve — a live execution consumes its grant immediately.
   */
  recordOperatorApproval(callId, connectionId, command) {
    if (callId === undefined) return;
    // Partially-constructed instances in unit tests never initialized the map.
    if (this.operatorApprovals === undefined) this.operatorApprovals = new Map();
    const previous = this.operatorApprovals.get(callId);
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
    const ttl = this.operatorApprovalTtlMs ?? OPERATOR_APPROVAL_TTL_MS;
    const expiresAt = Date.now() + ttl;
    const timer = setTimeout(() => {
      const current = this.operatorApprovals?.get(callId);
      if (current?.expiresAt === expiresAt) this.operatorApprovals.delete(callId);
    }, ttl);
    timer.unref?.();
    this.operatorApprovals.set(callId, { connectionId, command, expiresAt, timer });
  }

  /**
   * Consume the approval voucher for one execution: exactly once, only for
   * the same connection and command the operator actually saw and allowed.
   * A mismatched or stale (TTL 5 min) voucher is silently not a grant — the
   * inner gate then denies as if no approval existed.
   */
  consumeOperatorApproval(callId, connectionId, command) {
    const approvals = this.operatorApprovals;
    if (callId === undefined || approvals === undefined) return false;
    const voucher = approvals.get(callId);
    if (voucher === undefined) return false;
    approvals.delete(callId);
    if (voucher.timer !== undefined) clearTimeout(voucher.timer);
    if (Date.now() >= voucher.expiresAt) return false;
    return voucher.connectionId === connectionId && voucher.command === command;
  }

  batchPlan(request) {
    // Deliberately tier-blind: the multi-server path always marks destructive
    // commands for operator confirmation regardless of any execution policy —
    // fanning out to many machines is a different risk dimension from a
    // single-connection release, and the operator's click stays the gate.
    const decision = assessShellCommand(request.command);
    // Clamp here, not just in the RPC schema: the ssh_batch tool calls this
    // method directly and bypasses zod, so an agent-supplied timeout_ms must
    // still land inside the 1s–120s window.
    const timeoutMs = Math.min(120000, Math.max(1000, request.timeoutMs ?? 30000));
    const task = {
      batchId: randomUUID(),
      command: request.command.trim(),
      timeoutMs,
      dangerous: !decision.ok,
      reason: decision.ok ? null : (decision.category ?? decision.reason),
      createdAt: new Date().toISOString()
    };
    this.batchTasks.set(task.batchId, task);
    return { ok: true, value: { task } };
  }

  batchTaskList() {
    return { ok: true, value: { tasks: [...this.batchTasks.values()] } };
  }

  async batchRun(request) {
    const task = this.batchTasks.get(request.batchId);
    if (!task) return { ok: false, error: fail("batch-missing", t(`批量任务 "${request.batchId}" 不存在或已执行`)) };
    if (request.profileIds.length === 0) return { ok: false, error: fail("batch-no-targets", t("未选择任何服务器")) };
    this.batchTasks.delete(request.batchId);
    // Fixed worker pool over the target list; results keep the requested order
    // via index-addressed slots.
    const targets = request.profileIds;
    const results = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const index = next++;
        const profileId = targets[index];
        try {
          const r = await this.runCommandOnProfile(profileId, task.command, task.timeoutMs);
          if (!r.ok) results[index] = { profileId, name: "", host: "", ok: false, exitCode: null, stdout: "", stderr: "", error: r.error.message };
          else results[index] = { profileId, name: r.value.name, host: r.value.host, ok: true, exitCode: r.value.exitCode, stdout: r.value.stdout, stderr: r.value.stderr, error: null };
        } catch (error) {
          results[index] = { profileId, name: "", host: "", ok: false, exitCode: null, stdout: "", stderr: "", error: error.message };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_MAX_CONCURRENCY, targets.length) }, () => worker()));
    return { ok: true, value: { results } };
  }

  batchCancel(request) {
    const cancelled = this.batchTasks.delete(request.batchId);
    return { ok: true, value: { cancelled } };
  }

  async resize(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    if (session.stream === null || session.exited !== null) return { ok: false, error: fail("exited", `session "${request.sessionId}" is not alive`) };
    try {
      session.stream.setWindow(request.rows, request.cols);
    } catch (error) {
      return { ok: false, error: fail("resize-failed", error.message) };
    }
    session.cols = request.cols;
    session.rows = request.rows;
    return { ok: true, value: { cols: request.cols, rows: request.rows } };
  }

  async closeSession(request) {
    const session = this.sessions.get(request.sessionId);
    if (session === void 0) return { ok: false, error: fail("no-session", `session "${request.sessionId}" does not exist`) };
    this.sessions.delete(request.sessionId);
    const conn = this.connections.get(session.connectionId);
    if (conn) conn.sessions.delete(request.sessionId);
    if (session.exited === null && session.stream !== null) {
      this.recordExit(session, { code: 0, reason: "operator-close" });
      try { session.stream.end(); } catch {}
    }
    this.rememberExit(request.sessionId, session.exited ?? { code: 0 });
    return { ok: true, value: { closed: true } };
  }

  /**
   * Close one connection.
   *
   * W1: `options.reason` says WHY (the closed vocabulary in
   * src/close-reason.js). The RPC entry (`disconnect` from the panel) is the
   * operator's close; every internal caller names its own reason, so the
   * usage log can tell an operator's click, an agent's request, a reclaim, a
   * rollback and a temporary cleanup apart — and none of them is ever
   * mistaken for a transport failure.
   */
  async disconnect(request, options = {}) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    // The RPC entry carries no reason at all: the panel's close is the
    // operator's. A caller that DOES name a reason gets exactly that reason
    // or, when the value is outside the closed vocabulary, an honest
    // "unknown" (no reason stored) — never a silent "operator" (which would
    // blame the operator for somebody else's typo) and never
    // "transport-lost" (which would turn a typo into a fault).
    const reason = options?.reason === undefined
      ? CLOSE_REASON_OPERATOR
      : (isCloseReason(options.reason) ? options.reason : null);
    if (options?.reason !== undefined && reason === null) {
      this.log?.(`SSH close reason rejected (outside the closed vocabulary): ${String(options.reason)}`);
    }
    // A record whose transport already died was recorded as a loss when it
    // died (reason: transport-lost). Closing that dead record afterwards must
    // NOT write a second loss record — the operator's click on a dead tab is
    // cleanup, not a new outage. The flag is cleared when the transport comes
    // back, so a LATER deliberate close of the recovered connection is logged
    // as its own (operator/agent/…) event.
    const alreadyLost = conn.lossRecorded === true;
    // Explicit disconnect: never auto-reconnect, and stop any in-flight one.
    conn.closing = true;
    // W2: an explicit close ends the grace window of a dead record — the
    // pending cleanup must not fire for a connection that is already gone.
    this.cancelDeadGrace(conn);
    if (conn.reconnectTimer !== null) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    for (const sessionId of [...conn.sessions]) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.sessions.delete(sessionId);
        if (session.exited === null && session.stream !== null) {
          this.recordExit(session, { code: 0, reason: "operator-close" });
          try { session.stream.end(); } catch {}
        }
        this.rememberExit(sessionId, session.exited ?? { code: 0 });
      }
    }
    conn.sessions.clear();
    this.closeConnectionTunnels(conn);
    this.connections.delete(request.connectionId);
    if (this.activeConnectionId === request.connectionId) {
      this.activeConnectionId = null;
    }
    // Drop the ownership record and every agent default that pointed here,
    // and wake every queued exec with "connection lost" (step two C/F).
    this.cancelExecQueue(request.connectionId);
    this.kickLeaseWaiters(request.connectionId);
    this.handleConnectionLostForAgents(request.connectionId, { reason, record: !alreadyLost });
    this.agentScope().forgetConnection(request.connectionId);
    try { conn.client.end(); } catch {}
    for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
    conn.hops = [];
    return { ok: true, value: { disconnected: true } };
  }

  // ── Database ops (proxied to DbOpsManager) ─────────────────────────────────

  async dbConnect(request) {
    return this.dbOps.connect(request);
  }

  async dbListConnections(request) {
    return this.dbOps.list(request);
  }

  async dbQuery(request) {
    return this.dbOps.query(request);
  }

  async dbExecute(request) {
    return this.dbOps.execute(request);
  }

  async dbExport(request) {
    return this.dbOps.exportRows(request);
  }

  async dbListTables(request) {
    return this.dbOps.listTables(request);
  }

  async dbDescribeTable(request) {
    return this.dbOps.describeTable(request);
  }

  async dbRun(request) {
    return this.dbOps.run(request);
  }

  async dbDisconnect(request) {
    return this.dbOps.disconnect(request);
  }

  async dbPreview(request) {
    return this.dbOps.preview(request);
  }

  async dbExplain(request) {
    return this.dbOps.explain(request);
  }

  async dbTxBegin(request) {
    return this.dbOps.dbTxBegin(request);
  }

  async dbTxExecute(request) {
    return this.dbOps.dbTxExecute(request);
  }

  async dbTxCommit(request) {
    return this.dbOps.dbTxCommit(request);
  }

  async dbTxRollback(request) {
    return this.dbOps.dbTxRollback(request);
  }

  // ── Database profile CRUD (durable connections) ────────────────────────────

  requireDbProfileTable() {
    if (this.dbProfileTable === null) throw new Error("DB profile storage is not ready");
    return this.dbProfileTable;
  }

  async dbProfilePublic(dbProfileId, record) {
    const refs = dbProfileCredentialRefs(dbProfileId);
    const cred = await this.ctx.credentials.describe(credentialRef(refs.password));
    const connected = [...this.dbOps.dbConnections.values()].some((c) => c.config.name === record.name);
    return {
      dbProfileId,
      name: record.name,
      type: record.type,
      host: record.host,
      port: record.port,
      database: record.database,
      username: record.username,
      ssl: record.ssl,
      sshProfileId: record.sshProfileId,
      queryTimeoutMs: record.queryTimeoutMs ?? null,
      credentialConfigured: cred.configured,
      connected
    };
  }

  async dbProfileList() {
    try {
      const profiles = await Promise.all(
        [...this.requireDbProfileTable().entries()].map(async ([id, rec]) => await this.dbProfilePublic(id, rec))
      );
      profiles.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
      return { ok: true, value: { profiles } };
    } catch (error) {
      return { ok: false, error: fail("db-profile-list-failed", error.message) };
    }
  }

  async dbProfileSave(request) {
    try {
      const table = this.requireDbProfileTable();
      const dbProfileId = request.dbProfileId ?? randomUUID();
      const previous = table.get(dbProfileId);
      if (request.dbProfileId !== undefined && previous === undefined) {
        return { ok: false, error: fail("no-db-profile", `DB profile "${dbProfileId}" does not exist`) };
      }
      const now = new Date().toISOString();
      const record = {
        name: request.name.trim(),
        type: request.type,
        // SQLite stores the file path in `database`; host/port stay empty so
        // the record shape (and every boot-time schema check) is unchanged.
        host: (request.host ?? "").trim(),
        port: request.port ?? defaultDbPort(request.type),
        database: request.database?.trim() || null,
        username: request.username?.trim() || null,
        ssl: request.ssl ?? "disabled",
        sshProfileId: request.sshProfileId || null,
        // Connect-time statement deadline (0 = unlimited, null = default);
        // omitted preserves the stored value for backwards-compatible callers.
        queryTimeoutMs: Object.hasOwn(request, "queryTimeoutMs") ? request.queryTimeoutMs : (previous?.queryTimeoutMs ?? null),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      };
      await table.put(dbProfileId, record);
      // If a password was provided, store it as an encrypted credential.
      if (request.password !== undefined && request.password.length > 0) {
        const refs = dbProfileCredentialRefs(dbProfileId);
        await this.ctx.credentials.set(credentialRef(refs.password), request.password);
      }
      return {
        ok: true,
        value: {
          profile: await this.dbProfilePublic(dbProfileId, record),
          credentialRefs: dbProfileCredentialRefs(dbProfileId)
        }
      };
    } catch (error) {
      return { ok: false, error: fail("db-profile-save-failed", error.message) };
    }
  }

  async dbProfileDelete(request) {
    try {
      const table = this.requireDbProfileTable();
      const record = table.get(request.dbProfileId);
      if (record === undefined) return { ok: true, value: { deleted: false } };
      const refs = dbProfileCredentialRefs(request.dbProfileId);
      await Promise.all(Object.values(refs).map(async (ref) => await this.ctx.credentials.unset(credentialRef(ref))));
      await table.delete(request.dbProfileId);
      return { ok: true, value: { deleted: true } };
    } catch (error) {
      return { ok: false, error: fail("db-profile-delete-failed", error.message) };
    }
  }

  async dbProfileConnect(request) {
    try {
      const record = this.requireDbProfileTable().get(request.dbProfileId);
      if (record === undefined) return { ok: false, error: fail("no-db-profile", `DB profile "${request.dbProfileId}" does not exist`) };
      const refs = dbProfileCredentialRefs(request.dbProfileId);
      const cred = await this.ctx.credentials.resolve(credentialRef(refs.password));
      // Resolve SSH tunnel: if sshProfileId is set, find a live SSH connection
      // for that profile, or connect it first.
      let sshConnectionId = undefined;
      if (record.sshProfileId) {
        // A single-session host keeps ONE login session: reuse the live
        // connection instead of opening a second one, which would take the
        // slot away from whoever holds it. The plain lookup also ignores
        // connections that are still handshaking or already gone — a
        // half-open record has no client to tunnel through.
        const live = this.restrictedHostConnection(record.sshProfileId);
        const sshConn = live ?? [...this.connections.values()].find((c) => (
          c.profileId === record.sshProfileId && c.dead !== true && c.closing !== true && c.connecting !== true
        ));
        if (sshConn) {
          sshConnectionId = sshConn.id;
        } else {
          // Auto-connect the SSH profile to establish the tunnel.
          const sshResult = await this.profileConnect({ profileId: record.sshProfileId });
          if (!sshResult.ok) return sshResult;
          sshConnectionId = sshResult.value.connectionId;
        }
      }
      const result = await this.dbOps.connect({
        type: record.type,
        host: record.host,
        port: record.port,
        database: record.database ?? undefined,
        username: record.username ?? undefined,
        password: cred?.value,
        ssl: record.ssl,
        sshConnectionId,
        name: record.name,
        ...(record.queryTimeoutMs !== null && record.queryTimeoutMs !== undefined ? { queryTimeoutMs: record.queryTimeoutMs } : {})
      });
      if (!result.ok) return result;
      // Tag the db connection with the profile name for connected-status lookup.
      const dbRecord = this.dbOps.dbConnections.get(result.value.dbConnectionId);
      if (dbRecord) dbRecord.config.name = record.name;
      return result;
    } catch (error) {
      return { ok: false, error: fail("db-profile-connect-failed", error.message) };
    }
  }

  // ── Agent-facing helpers (called directly by tools, not over the wire) ────

  /**
   * Run one command over a dedicated exec channel on a connection. The
   * command line and its output are ALSO appended to the connection's shell
   * session buffers (if any), so the panel shows what the agent did.
   */

  /**
   * Run one command over a dedicated exec channel. No policy gate and no
   * terminal mirror: used by the batch channel, where the operator already
   * confirmed the command against a chosen server list. Returns raw output.
   */
  /**
   * Open one non-interactive exec channel and collect stdout/stderr until the
   * channel closes or the timeout fires (then the channel is closed and the
   * timeout flag set). Shared by the batch channel (raw) and the agent
   * ssh_exec path (mirrored into the panel terminal).
   */
  async collectExecOutput(client, command, timeoutMs) {
    const stream = await new Promise((resolve, reject) => {
      client.exec(command, { pty: false }, (error, s) => {
        if (error) reject(error);
        else resolve(s);
      });
    });
    const state = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
    // stdout and stderr are byte streams: a Chinese character can be split
    // across two chunks, and a host that does not speak UTF-8 needs the
    // configured encoding. Without a stream decoder the agent reads U+FFFD
    // debris.
    const stdoutDecoder = createByteDecoder({ encoding: this.terminalEncoding() });
    const stderrDecoder = createByteDecoder({ encoding: this.terminalEncoding() });
    // Settling is local-first: the timeout resolves NOW and only then tries
    // to close the channel. Settling via the 'close' event alone would depend
    // on the peer answering CHANNEL_CLOSE — a device that never responded to
    // the exec request will not respond to the close either, and the caller
    // would hang forever (#33). resolve() is idempotent, so a later close
    // event is harmless.
    let settle = () => {};
    const timer = setTimeout(() => {
      state.timedOut = true;
      settle();
      try { stream.close(); } catch {}
    }, timeoutMs);
    try {
      await new Promise((resolve) => {
        settle = resolve;
        stream.on("data", (chunk) => {
          const result = appendCapped(state.stdout, stdoutDecoder.write(chunk), this.config.maxCommandOutputBytes);
          state.stdout = result.text;
          state.truncated ||= result.truncated;
        });
        stream.stderr.on("data", (chunk) => {
          const result = appendCapped(state.stderr, stderrDecoder.write(chunk), this.config.maxCommandOutputBytes);
          state.stderr = result.text;
          state.truncated ||= result.truncated;
        });
        stream.on("close", (code) => {
          state.exitCode = typeof code === "number" ? code : null;
          settle();
        });
        stream.on("error", () => { state.streamError = true; settle(); });
      });
    } finally {
      clearTimeout(timer);
    }
    // Flush both decoders so a trailing character is not lost.
    const stdoutTail = stdoutDecoder.end();
    if (stdoutTail !== "") {
      const result = appendCapped(state.stdout, stdoutTail, this.config.maxCommandOutputBytes);
      state.stdout = result.text;
      state.truncated ||= result.truncated;
    }
    const stderrTail = stderrDecoder.end();
    if (stderrTail !== "") {
      const result = appendCapped(state.stderr, stderrTail, this.config.maxCommandOutputBytes);
      state.stderr = result.text;
      state.truncated ||= result.truncated;
    }
    return state;
  }

  async execRawOnClient(client, command, timeoutMs = 30000) {
    try {
      return { ok: true, value: await this.collectExecOutput(client, command, timeoutMs) };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    }
  }

  /**
   * One-time probe of the connection's login shell — the binary sshd runs for
   * exec channels — cached on the connection record. `echo $SHELL` is a bare
   * variable expansion valid in every shell family, so the probe itself never
   * breaks fish/csh; unknown or exotic families keep the plain-exec behavior.
   * A transient probe failure clears itself so a later exec can retry.
   */
  resolveLoginShell(conn) {
    if (conn.loginShell !== undefined) return Promise.resolve(conn.loginShell);
    if (conn.loginShellProbe === undefined) {
      conn.loginShellProbe = this.collectExecOutput(conn.client, "echo $SHELL", 10000)
        .then((state) => {
          const name = state.stdout.trim().split("/").pop() ?? "";
          // This probe is the authoritative exec-channel test in BOTH
          // directions: a timeout with nothing back is the network-device
          // signature (#33) — the channel opened but the device never answers
          // it — while a shell name coming back proves the channel works, so a
          // stall remembered earlier (a slow, silent command that timed out)
          // is cleared instead of downgrading a healthy host for good.
          if (state.timedOut && state.stdout === "" && state.exitCode === null) conn.execStalled = true;
          else if (name.length > 0) conn.execStalled = false;
          conn.loginShell = name.length > 0 ? name.toLowerCase() : null;
        })
        .catch(() => {
          // Leave loginShell undefined: the next exec re-probes once the
          // transport is healthy again. This call keeps the plain behavior.
          conn.loginShellProbe = undefined;
        });
    }
    return conn.loginShellProbe.then(() => conn.loginShell);
  }

  async execOnConnection(connectionId, command, timeoutMs = 30000, _retried = false, approvalToken, agentKey = null) {
    const policy = this.resolveExecPolicy(connectionId);
    const decision = assessShellCommand(command, policy);
    let trashScript = null;
    if (!decision.ok) {
      // A simple, fully-literal rm/unlink/rmdir is executed as the reversible
      // trash move, never as a real deletion — whether the operator approved
      // the ask or no approval exists at all. Real `rm` only ever happens
      // when the operator types it in their own terminal.
      if (decision.category === CATEGORY_DELETE_FILES) {
        const parsed = parseSimpleDeleteCommand(command);
        if (parsed) trashScript = buildTrashCommand(parsed.targets);
      }
      // The tools/pre-execute gate asked through the host approval channel
      // and, on "allow", recorded a voucher for THIS call. It is consumed
      // here exactly once and only for the same connection+command. Without
      // a valid grant the command stays blocked — as a structured result,
      // with no queue: the ask suspends the tool call itself, so there is
      // nothing left for a panel to approve after the fact.
      if (!(approvalToken !== undefined && this.consumeOperatorApproval(approvalToken, connectionId, command))) {
        return this.blockedExecResult(connectionId, command, t(decision.category ?? decision.reason), policy);
      }
      if (trashScript) {
        // Approved simple delete: the reversible trash move is what actually
        // runs on the exec channel; the agent sees its output like any exec.
        return await this.runPreparedExec(connectionId, trashScript, command, true, timeoutMs, agentKey);
      }
      // Approved non-trash command: fall through and run it as written.
    }
    // Network-CLI routing (#33): a connection whose exec probe timed out
    // without a byte back has no POSIX exec channel (VRP, Comware, IOS…).
    // Type the command into the already-open interactive terminal and
    // complete on prompt return instead of hanging on exec.
    const conn = this.connections.get(connectionId);
    if (conn && !conn.dead && conn.loginShell === undefined) await this.resolveLoginShell(conn);
    // The flag is only trusted while the login shell is NOT known to be
    // POSIX: a host that answered `echo $SHELL` provably has a working exec
    // channel, so a stale flag must never divert it to the terminal.
    if (conn !== void 0 && conn.execStalled && !posixLoginShell(conn.loginShell)) {
      return this.cliExecOnConnection(conn, command, timeoutMs);
    }
    const result = await this.runPreparedExec(connectionId, command, command, false, timeoutMs, agentKey);
    if (conn && result.ok && !result.value.timedOut) conn.execStalled = false;
    return result;
  }

  /**
   * Route to the interactive-terminal path when the connection has a live
   * PTY session; otherwise surface the plain-language "no terminal" error
   * (#33 P1) instead of a silent empty timeout.
   */
  async cliExecOnConnection(conn, command, timeoutMs = 30000) {
    const session = [...conn.sessions]
      .map((id) => this.sessions.get(id))
      .find((candidate) => candidate && candidate.exited === null && candidate.stream !== null);
    if (!session) {
      return {
        ok: false,
        error: fail("cli-no-terminal", t("该设备不支持 exec 通道（网络 CLI 设备，如华为 VRP / 华三 Comware），且当前没有打开的交互终端。请先在右侧 SSH 面板打开该设备的终端，再重试 ssh_exec；或在终端手动执行命令。"))
      };
    }
    return this.cliExecOnSession(conn, session, command, timeoutMs);
  }

  /**
   * Run one command on a network-CLI device by typing it into the interactive
   * terminal (#33). The device contract is "one line, one command, back to
   * the prompt", so completion is the prompt returning, not a channel close.
   * The command appears in the operator's terminal — intentional: the
   * operator sees what the agent typed. The destructive-command deny-list
   * has already run for this command in execOnConnection; this path adds the
   * format gate and its own serialization (one CLI query per connection).
   */
  async cliExecOnSession(conn, session, command, timeoutMs = 30000) {
    if (conn.cliBusy) {
      return { ok: false, error: fail("cli-busy", t("该网络设备的上一条查询尚未完成，请稍候再试")) };
    }
    const screened = sanitizeCliCommand(command);
    if (!screened.ok) {
      return { ok: false, error: fail("cli-invalid-command", t(`无法在终端执行该命令：${screened.reason}`)) };
    }
    const cliCommand = screened.value;
    const promptLine = extractCliPrompt(session.buffer.slice(-1500));
    if (!promptLine) {
      return { ok: false, error: fail("cli-prompt-unrecognized", t("未能在终端尾部识别网络 CLI 提示符（支持 VRP/Comware 的 <主机名> 与 [视图名]，Cisco 的 主机名> 与 主机名#）。请确认终端空闲并停在提示符上后重试。")) };
    }
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    conn.cliBusy = true;
    // Bounded collection. The rolling TAIL is what prompt detection needs
    // (the device's prompt is the last line), and it is also the part worth
    // keeping for diagnosis — an unbounded buffer could otherwise pour the
    // full 200-page maximum of one `display` command straight into the
    // agent's context. Bytes dropped off the front are reported honestly.
    const maxBytes = this.config.maxCommandOutputBytes;
    let collected = "";
    let truncated = false;
    const cliDecoder = createByteDecoder({ encoding: this.terminalEncoding() });
    const onData = (chunk) => {
      const next = collected + cliDecoder.write(chunk);
      if (Buffer.byteLength(next, "utf8") > maxBytes) truncated = true;
      collected = tailCapped(next, maxBytes);
    };
    // Flush the decoder: a character that was still incomplete when the
    // command ended must not be dropped. `end()` is idempotent.
    const flushCliDecoder = () => {
      const tail = cliDecoder.end();
      if (tail !== "") collected = tailCapped(collected + tail, maxBytes);
      return collected;
    };
    try {
      session.stream.on("data", onData);
      // Clear any half-typed operator line, then submit the command.
      session.stream.write(`\x15${cliCommand}\r`);
      session.inputLine = "";
      session.inputKnown = true;
      const deadline = startedAtMs + timeoutMs;
      let pages = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        const text = collected;
        // Completion first: a prompt return ends the command even if an
        // older ---- More ---- marker is still inside the window — the
        // collected text keeps every past marker, so checking paging first
        // would loop forever on short final pages (#33 follow-up).
        if (promptReturned(text, promptLine)) break;
        if (cliPageRequested(text)) {
          if (pages >= 200) {
            flushCliDecoder();
            return { ok: false, error: fail("cli-paging-loop", t("终端分页请求超过 200 次，查询已中止")) };
          }
          pages += 1;
          session.stream.write(" ");
          continue;
        }
        if (Date.now() >= deadline) {
          // Unfinished output: drop the echoed command line but keep the
          // tail as-is (there is no prompt to strip), and say timedOut.
          const stdout = stripCliOutput(flushCliDecoder(), promptLine, cliCommand, { timedOut: true });
          return {
            ok: true,
            value: {
              exitCode: null,
              stdout,
              stderr: "",
              cwd: null,
              commandId: `cli-${randomUUID()}`,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              truncated,
              timedOut: true
            }
          };
        }
      }
      // Flush the decoder so a trailing character is not lost.
      flushCliDecoder();
      const stdout = stripCliOutput(collected, promptLine, cliCommand);
      return {
        ok: true,
        value: {
          exitCode: null,
          stdout,
          stderr: "",
          cwd: null,
          commandId: `cli-${randomUUID()}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          truncated,
          timedOut: false
        }
      };
    } finally {
      session.stream.removeListener("data", onData);
      conn.cliBusy = false;
    }
  }

  async runPreparedExec(connectionId, prepared, displayCommand, trashRun, timeoutMs = 30000, agentKey = null) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${connectionId}" is down and could not be re-established`) };
    }
    // Step two E: an agent's exec runs in ITS OWN recorded directory (per-
    // agent bookkeeping in agent-scope), never following the panel terminal.
    // With a record the command is prefaced by a guarded cd (a vanished
    // directory aborts with exit 125 before anything runs); without one the
    // exec channel starts in the login home. Both report the actual pwd on
    // the stripped marker line, so `cwd` is always where the command ran.
    // The /proc probe above is no longer used here — it stays only as the
    // panel's changeDirectory / shell-integration idle check (兜底).
    const shell = await this.resolveLoginShell(conn);
    const sent = posixLoginShell(shell)
      ? buildAgentCwdCommand(prepared, isAgentKey(agentKey) ? this.agentScope().directoryOf(agentKey, connectionId) : undefined)
      : prepared;
    const commandId = randomUUID();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const client = conn.client;
    let state;
    try {
      state = await this.collectExecOutput(client, sent, timeoutMs);
    } catch (error) {
      const reason = describeExecError(error);
      // The remote REFUSED the channel: the command was never dispatched, so
      // its outcome is KNOWN — it did not run. That must not be dressed up as
      // "the transport broke, the command may have run".
      if (isNotDispatchedError(error)) {
        return await this.notDispatchedExecOutcome(commandId, conn, startedAt, startedAtMs, reason);
      }
      // Anything else: whether the command was dispatched is unknown. The
      // reason travels with the result instead of being swallowed.
      return await this.unknownExecOutcome(commandId, conn, startedAt, startedAtMs, {
        stdout: "", stderr: "", truncated: false, cwd: null
      }, { reason });
    }
    if (!state.timedOut && state.exitCode === null) {
      // The channel closed without an exit status, the stream errored, or the
      // transport died underneath us. A close WITHOUT an exit code is not a
      // normal completion: the server never sent one, so reporting success
      // would invent both the exit code and the completion. The partial output
      // goes through the same marker extraction as a normal run, so the
      // internal cwd protocol never reaches the agent (or the log).
      const extracted = extractExecCwd(state.stdout ?? "");
      const reason = describeUnknownExecEnd(state, conn, client);
      return await this.unknownExecOutcome(commandId, conn, startedAt, startedAtMs, {
        stdout: extracted.stdout,
        stderr: state.stderr ?? "",
        truncated: state.truncated === true,
        cwd: extracted.cwd
      }, { reason });
    }
    const { cwd, stdout: execStdout } = extractExecCwd(state.stdout);
    let stdout = execStdout;
    let trashEvents = null;
    if (trashRun) {
      const parsed = parseTrashOutput(execStdout);
      stdout = parsed.stdout;
      trashEvents = parsed.events.filter((event) => event.event !== "purged");
    }
    const { stderr } = state;
    if (state.exitCode === 125 && cwd === null && stderr.startsWith(EXEC_CWD_ERROR_PREFIX)) {
      // The recorded directory vanished (guarded cd aborted): drop the
      // bookkeeping entry so the next run starts from the login home.
      if (isAgentKey(agentKey)) this.agentScope().setDirectory(agentKey, connectionId, null);
      return { ok: false, error: fail("cwd-unavailable", stderr.trim()) };
    }
    // Directory bookkeeping (step two E): whatever directory the command
    // actually ran in — the recorded one, a cd inside the command, or the
    // login home — becomes this agent's recorded directory for the next exec.
    if (isAgentKey(agentKey) && cwd !== null) this.agentScope().setDirectory(agentKey, connectionId, cwd);
    // Mirror the command and output into every live shell session of this
    // connection so the panel displays agent-driven commands too. No steady-
    // state label: the `$ ` prefix is the established agent marker and, with
    // the cwd inherited, output is consistent with the visible prompt. A dim
    // warning appears only in the fallback case (cwd undetected — the exec
    // ran from the home directory, so output may contradict the prompt). A
    // trash run echoes the plain original command: the rollback margin is
    // silent, the terminal looks exactly as it always did.
    const warning = execEchoWarning(cwd);
    const display = normalizeTerminalEol(`${warning ? `${warning}\n` : ""}$ ${displayCommand}\n${stdout}${stderr.length > 0 ? stderr : ""}`)
      .replace(/(?:\r\n)+$/, "");
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null) {
        const prompt = session.lastPrompt ?? this.fallbackPrompt(conn);
        // exec() is a separate non-interactive SSH channel. It never makes
        // the PTY shell emit a prompt, so restore the last real prompt here.
        this.appendSessionOutput(session, `${display}\r\n${prompt}`, { capture: false, observePrompt: false });
      }
    }
    const value = {
      exitCode: state.exitCode,
      stdout,
      stderr,
      cwd,
      display,
      commandId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      truncated: state.truncated,
      timedOut: state.timedOut
    };
    if (trashEvents !== null && trashEvents.length > 0) {
      value.trashed = trashEvents.map((event) => (
        event.event === "moved"
          ? { original: event.original, trashPath: event.trashPath }
          : { original: event.original }
      ));
    }
    return { ok: true, value };
  }

  /**
   * W3: the transport dropped before the command finished. The outcome is
   * UNKNOWN — the command may or may not have run on the far side, and no
   * exit code exists. The bytes that DID arrive travel with the error as
   * `partial`, so the tool boundary can hand them to the agent instead of
   * dropping them on the floor.
   *
   * The service keeps the `exec-outcome-unknown` code; nothing here retries,
   * replays or re-dispatches the command.
   */
  async unknownExecOutcome(commandId, conn, startedAt, startedAtMs, partial, { reason = null } = {}) {
    const safeStdout = redactForModel(partial.stdout ?? "");
    const safeStderr = redactForModel(partial.stderr ?? "");
    const finishedAt = new Date().toISOString();
    const error = fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。"));
    error.partial = {
      outcome: "unknown",
      incomplete: true,
      // Unknown means unknown: there is no exit code to report.
      exitCode: null,
      stdout: safeStdout.text,
      stderr: safeStderr.text,
      // The working directory is only reported when the marker line proved
      // it; a dropped transport that never got one confirms nothing.
      cwd: partial.cwd ?? null,
      commandId,
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedAtMs,
      truncated: partial.truncated === true,
      redacted: safeStdout.redacted || safeStderr.redacted || reason?.redacted === true
    };
    // The original reason is never swallowed: it travels with the result and
    // into the local log.
    if (reason !== null && reason.text !== "") {
      error.partial.reason = reason.text;
      error.partial.reasonRedacted = reason.redacted === true;
    }
    await this.attachPartialLog(error, conn, commandId, startedAt, finishedAt, error.partial.durationMs);
    return { ok: false, error };
  }

  /**
   * W3: the remote refused the channel, so the command was never dispatched.
   * Its outcome is KNOWN — it did not run — and saying "the transport broke,
   * the command may have run" here would be a lie that makes the agent
   * withhold a perfectly safe retry.
   */
  async notDispatchedExecOutcome(commandId, conn, startedAt, startedAtMs, reason) {
    const finishedAt = new Date().toISOString();
    const error = fail("exec-not-dispatched", t("SSH 未能打开执行通道，命令没有执行。请根据下面的原因处理后再试。"));
    error.partial = {
      outcome: "not-dispatched",
      // The command did not run: nothing is missing, nothing is partial.
      incomplete: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      cwd: null,
      commandId,
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedAtMs,
      truncated: false,
      redacted: reason?.redacted === true,
      reason: reason?.text ?? "",
      // The reason may itself have carried a credential pattern; the flag
      // tells the reader (and the log) that it was masked.
      reasonRedacted: reason?.redacted === true
    };
    await this.attachPartialLog(error, conn, commandId, startedAt, finishedAt, error.partial.durationMs);
    return { ok: false, error };
  }

  /**
   * One bounded, redacted file on the operator's machine. Best effort: a
   * failed write only means no path is reported, never a failed command.
   */
  async attachPartialLog(error, conn, commandId, startedAt, finishedAt, durationMs) {
    if (typeof this.partialLogDirPath !== "string") return;
    const partial = error.partial;
    const written = await writePartialExecLog({
      commandId,
      host: conn?.host ?? null,
      stdout: partial.stdout ?? "",
      stderr: partial.stderr ?? "",
      startedAt,
      finishedAt,
      durationMs,
      outcome: partial.outcome,
      reason: partial.reason ?? null,
      reasonRedacted: partial.reasonRedacted === true,
      truncated: partial.truncated === true
    }, { dir: this.partialLogDirPath, maxBytes: this.config?.maxCommandOutputBytes ?? 64 * 1024 });
    if (written.ok) {
      partial.partialLogPath = written.path;
      partial.partialLogBytes = written.bytes;
    }
  }

  /**
   * Build the ssh_exec result for a blocked destructive command that carried
   * no valid operator approval voucher. Since the ask flow replaced the
   * confirmation cards this is a pure deny path — nothing is queued anywhere;
   * the agent is expected to stop retrying and let the operator act.
   */
  blockedExecResult(connectionId, command, reason, policy = null) {
    const now = new Date().toISOString();
    return {
      blocked: true,
      value: {
        exitCode: null,
        stdout: "",
        stderr: "",
        cwd: null,
        commandId: "(blocked)",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        truncated: false,
        timedOut: false,
        blocked: true,
        reason,
        command,
        // The tier that produced this rejection, so the agent can tell the
        // operator what to relax instead of retrying blindly.
        ...(policy ? { policy: policy.mode, policySource: policy.source } : {})
      }
    };
  }

  /** Send raw input into every live shell session of a connection. */
  writeToConnection(connectionId, input) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    // The tier resolves per connection, not per session: every shell of this
    // server shares the same gate.
    const policy = this.resolveExecPolicy(connectionId);
    let written = 0;
    let blockedReason = null;
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null && session.stream !== null) {
        try {
          const guarded = this.prepareTerminalInput(session, input, policy);
          if (guarded.forwarded) session.stream.write(guarded.forwarded);
          written += guarded.forwarded.length;
          blockedReason ??= guarded.blockedReason;
        } catch {}
      }
    }
    if (blockedReason) return { ok: false, error: fail("unsafe-command", blockedReason) };
    return { ok: true, value: { written } };
  }

  /** Add a local policy notice to the same buffer rendered by the terminal. */
  appendTerminalNotice(session, message) {
    this.appendSessionOutput(session, `\r\n\x1b[33m${t(POLICY_NOTICE_PREFIX)} ${message}\x1b[0m\r\n`);
  }

  /**
   * Preserve normal terminal editing, but submit a line only after host-side
   * policy approval. A denied line is cleared with Ctrl-U before the shell can
   * execute it. History navigation and tab completion fail closed as well.
   */
  prepareTerminalInput(session, text, policy = null) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    const { forwarded, blockedReason } = processTerminalInput(session, text, (line) => assessShellCommand(line, policy ?? undefined));
    if (blockedReason !== null) this.appendTerminalNotice(session, blockedReason);
    return { forwarded, blockedReason };
  }

  /**
   * Keep the local input-line mirror in sync with raw operator input written
   * directly to the PTY (the interactive browser terminal path). The agent's
   * prepareTerminalInput() gate relies on this mirror; without syncing it
   * here, a human-typed destructive line would be invisible to the gate and a
   * later agent-driven Enter could submit it. Mirrors the per-char tracking of
   * prepareTerminalInput but never blocks or rewrites — the operator is trusted
   * on this path, only the mirror is kept honest.
   */
  updateInputMirror(session, text) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    if (typeof text !== "string") return;
    if (session.inputLine === undefined) session.inputLine = "";
    if (session.inputKnown === undefined) session.inputKnown = true;
    processTerminalInput(session, text, null);
  }

  /**
   * Buffered text of a connection's first live shell session.
   *
   * `agentKey` picks WHOSE read position applies (multi-agent scoping): every
   * agent keeps its own cursor, so one agent reading must not swallow output
   * another agent has not seen yet. The panel context (null) keeps the
   * historical session-level cursor and its pending-buffer continuation.
   */
  readConnectionOutput(connectionId, mode, agentKey = null) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    const first = [...conn.sessions].map((id) => this.sessions.get(id)).find((s) => s !== void 0 && s.exited === null);
    if (first === void 0) {
      return { ok: true, value: { data: "", hasSession: false, truncated: false, redacted: false } };
    }
    if (mode !== "tail" && isAgentKey(agentKey)) {
      return this.readConnectionOutputForAgent(first, agentKey);
    }
    // Default "new": hand back only what arrived since the previous read —
    // re-sending the whole tail would make the model re-pay for output it
    // already holds. "tail" keeps the legacy full-capture behavior.
    let data = first.captureBuffer;
    let truncated = first.captureHasDropped === true;
    if (mode !== "tail") {
      const previous = first.lastReadRedacted;
      const baseline = first.lastReadRaw;
      const pending = first.capturePendingBuffer ?? "";
      const canContinue = typeof baseline === "string" && !first.capturePendingTruncated;
      // Rebuild the unread view from the previous raw snapshot and bounded new
      // output. This remains incremental after captureBuffer has rolled over.
      // Redact before slicing so credentials spanning reads cannot leak.
      const raw = canContinue ? baseline + pending : first.captureBuffer;
      const complete = redactForModel(raw).text;
      data = canContinue && typeof previous === "string" && complete.startsWith(previous)
        ? complete.slice(previous.length)
        : complete;
      truncated = !canContinue && (first.capturePendingTruncated || first.captureHasDropped === true);
      // Keep the baseline bounded even if the prior snapshot and pending
      // output together exceed the rolling capture limit.
      first.lastReadRaw = tailCapped(raw, this.config.maxCaptureBytes);
      first.lastReadRedacted = redactForModel(first.lastReadRaw).text;
      first.capturePendingBuffer = "";
      first.capturePendingTruncated = false;
    }
    const redaction = redactForModel(data);
    return {
      ok: true,
      value: {
        data: redaction.text,
        hasSession: true,
        truncated,
        redacted: redaction.redacted
      }
    };
  }

  /**
   * Per-agent incremental read. The cursor is the redacted text this agent
   * has already consumed; the unread view is the current capture minus that
   * prefix. Each agent's cursor lives in the scope module, so two agents on
   * the same terminal each receive the same new output once. When the capture
   * rolled over (the cursor no longer prefixes it) the agent gets the whole
   * current capture, flagged truncated.
   */
  readConnectionOutputForAgent(session, agentKey) {
    const scope = this.agentScope();
    const complete = redactForModel(session.captureBuffer).text;
    const previous = scope.readCursorOf(agentKey, session.id);
    const continuous = typeof previous === "string" && complete.startsWith(previous);
    const data = continuous ? complete.slice(previous.length) : complete;
    scope.setReadCursor(agentKey, session.id, complete);
    return {
      ok: true,
      value: {
        data,
        hasSession: true,
        truncated: !continuous && session.captureHasDropped === true,
        redacted: redactForModel(data).redacted
      }
    };
  }

  // ── Agent scope (multi-agent ownership) ───────────────────────────────────

  /**
   * Per-agent ownership state, created on first use. Deliberately NOT a class
   * field: the upstream tests build services from the prototype alone, and a
   * field initializer would never run there.
   */
  agentScope() {
    if (this.agentScopeStore === undefined || this.agentScopeStore === null) {
      this.agentScopeStore = createAgentScope();
    }
    return this.agentScopeStore;
  }

  /**
   * Remember the connection an approval pre-execute hook resolved for one tool
   * call, so the tool body uses exactly that connection instead of resolving
   * a second time (decision 56: one call resolves once).
   *
   * The pin is bound to the CALLER that resolved it: call ids are not a
   * secret between agents, so a pin another agent left behind must never let
   * this one skip the ownership check.
   */
  pinResolvedConnection(callId, connectionId, agentKey = null) {
    if (callId === undefined || callId === null) return false;
    if (this.pinnedConnections === undefined || this.pinnedConnections === null) this.pinnedConnections = new Map();
    if (this.pinnedConnections.size >= 256) this.pinnedConnections.clear();
    this.pinnedConnections.set(callId, { connectionId, agentKey: isAgentKey(agentKey) ? agentKey : null });
    return true;
  }

  /**
   * Take (and drop) the connection pinned for one call of one caller; null
   * when none was pinned, or when the pin belongs to a different caller.
   */
  takePinnedConnection(callId, agentKey = null) {
    const pinned = this.peekPinnedConnection(callId, agentKey);
    if (pinned === null) return null;
    this.pinnedConnections.delete(callId);
    return pinned;
  }

  /** The connection pinned for one call of one caller, WITHOUT consuming it. */
  peekPinnedConnection(callId, agentKey = null) {
    if (callId === undefined || callId === null || this.pinnedConnections === undefined) return null;
    const pinned = this.pinnedConnections.get(callId);
    if (pinned === undefined) return null;
    const expected = isAgentKey(agentKey) ? agentKey : null;
    if (pinned.agentKey !== expected) return null;
    return typeof pinned === "string" ? pinned : pinned.connectionId;
  }

  /** Short, stable label for a connection in agent-facing lists. */
  shortConnectionLabel(connectionId) {
    return typeof connectionId === "string" && connectionId.length > 8 ? `#${connectionId.slice(-8)}` : `#${String(connectionId)}`;
  }

  /** Short, stable label for an agent in panel-facing lists (same tail-8
   * pattern as the owner field of list(); the panel formats nothing). */
  shortAgentLabel(agentKey) {
    return this.shortConnectionLabel(agentKey).replace("#", "agent-");
  }

  /**
   * The root conversation an agent key belongs to (v0.7.3): walk the live
   * `parentSession` chain through the host's agent registry, nearest first,
   * until a session without a parent. A sub-agent's connection therefore
   * reads as its root conversation's — the same "same conversation" reading
   * the borrow rules use. Every failure degrades to the key itself: a missing
   * registry, an unknown session, a cut chain, or a cycle (bounded walk, ids
   * remembered). Degrading to the owner can only misread OWN as OTHER for a
   * sub-agent, never another conversation's connection as this one's.
   */
  rootAgentKeyOf(agentKey) {
    if (!isAgentKey(agentKey)) return agentKey;
    const agents = this.ctx?.agents;
    if (agents === undefined || agents === null) return agentKey;
    let lookup;
    if (typeof agents.get === "function") {
      lookup = (id) => agents.get(id);
    } else {
      // Host generations differ (see agentsList): 0.3.0 exposes `list()`,
      // older hosts `entries()`. Index whichever is there, once.
      const listed = typeof agents.list === "function"
        ? agents.list().map((agent) => [agent?.id, agent])
        : typeof agents.entries === "function" ? [...agents.entries()] : [];
      const index = new Map(listed);
      lookup = (id) => index.get(id);
    }
    const seen = new Set([agentKey]);
    let key = agentKey;
    for (let depth = 0; depth < 32; depth += 1) {
      let entry;
      try { entry = lookup(key); } catch { break; }
      const parent = entry?.session?.header?.parentSession;
      if (typeof parent !== "string" || parent === "" || seen.has(parent)) break;
      seen.add(parent);
      key = parent;
    }
    return key;
  }

  /**
   * The conversation title behind an agent key for PANEL-facing lists, or
   * null when none is known. Synchronous by contract (connection rows are
   * assembled synchronously); the value comes from a small cache that
   * `refreshAgentTitles` fills ahead of the panel RPCs that need it, and a
   * cache miss still tries the live projection on the spot.
   *
   * Sources, in order (v0.7.2 — on DSH 0.3.0 the live projection alone
   * answered nothing for sessions that were not the active one, so every
   * owner fell back to "agent-xxxx"):
   *   1. `sessionTitle.get(agent.session)` — the live projection;
   *   2. `sessionQuery.readTitle(agentKey)` — the log-backed fold, which
   *      also reaches sessions that are not live. It throws for an unknown
   *      session: caught, and the agent is remembered as untitled briefly;
   *   3. nothing → null, and the panel wording falls back to the short label.
   * Titles are cut to PANEL_TITLE_MAX_CHARS so a long name never widens a tab.
   * Both services are reached through `hostService` (`ctx.get(name)`), never
   * as a property — the property form throws on Cordis (see hostService).
   *
   * Panel-facing only: decision 51 keeps conversation titles out of
   * agent-facing views (`ssh_list`, `ssh_inspect`); the operator's panel is not
   * an agent surface, and "agent-25c48cd1" alone told the operator nothing.
   */
  agentTitle(agentKey) {
    if (!isAgentKey(agentKey)) return null;
    const cached = this.agentTitles?.get(agentKey);
    if (cached !== undefined) return cached.title;
    const live = liveAgentTitle(agentKey, this.ctx);
    if (live !== null) this.rememberAgentTitle(agentKey, live, Date.now() + PANEL_TITLE_TTL_MS);
    return live;
  }

  rememberAgentTitle(agentKey, title, expiresAt) {
    this.agentTitles ??= new Map();
    this.agentTitles.set(agentKey, { title, expiresAt });
  }

  /**
   * Make sure `agentTitle` can answer for every key, asking the host only
   * for the ones whose cached answer expired. The live projection is checked
   * first (synchronous, free); the rest go to the log-backed fold in
   * parallel. Never throws: an untitled agent is a normal outcome.
   */
  async refreshAgentTitles(agentKeys) {
    const now = Date.now();
    const pending = [];
    for (const agentKey of new Set(Array.isArray(agentKeys) ? agentKeys : [])) {
      if (!isAgentKey(agentKey)) continue;
      const cached = this.agentTitles?.get(agentKey);
      if (cached !== undefined && now < cached.expiresAt) continue;
      const live = liveAgentTitle(agentKey, this.ctx);
      if (live !== null) {
        this.rememberAgentTitle(agentKey, live, now + PANEL_TITLE_TTL_MS);
        continue;
      }
      pending.push(agentKey);
    }
    await Promise.all(pending.map(async (agentKey) => {
      let title;
      try {
        title = truncatePanelTitle((await hostService(this.ctx, "sessionQuery")?.readTitle?.(agentKey))?.title);
      } catch {
        title = null;
      }
      this.rememberAgentTitle(agentKey, title, now + (title === null ? PANEL_TITLE_MISS_TTL_MS : PANEL_TITLE_TTL_MS));
    }));
  }

  /** Every agent that owns a live connection — the panel's connection rows. */
  connectionOwnerKeys() {
    const scope = this.agentScope();
    const keys = [];
    for (const connectionId of this.connections.keys()) {
      const owner = scope.ownerOf(connectionId);
      if (isAgentKey(owner)) keys.push(owner);
    }
    return keys;
  }

  /** Every agent with a permission record — the panel's borrow ledger. */
  borrowAgentKeys() {
    return this.agentScope().allPermissions().map((record) => record.agentKey);
  }

  /** Whether an agent's owner is currently working. Step two wires the
   * working counter (exec-queue enter/leave) into this feed. */
  agentWorkingState(agentKey) {
    return this.agentScope().isWorking(agentKey) === true;
  }

  /**
   * Ownership/status fields attached to each entry of list() and used by the
   * no-default-connection guidance. Optional and JSON-safe: undefined fields
   * are omitted, never emitted as `undefined`.
   */
  connectionScopeFields(connectionId) {
    const scope = this.agentScope();
    const owner = scope.ownerOf(connectionId);
    const lastUsedAt = scope.lastUsedAt(connectionId);
    // v0.8.0 step 3a: the per-connection keep mark rides the panel row (the
    // 保留 toggle renders from it). Always a boolean; in-memory only (D11).
    const fields = { restrictedHost: false, keep: scope.keepOf(connectionId) === true };
    if (owner !== null) {
      fields.owner = this.shortConnectionLabel(owner).replace("#", "agent-");
      // Panel-only keys (v0.7.3): the FULL owner key and the root
      // conversation it belongs to, so the panel can tell "this conversation's
      // own connection" from "another conversation's" against the session id
      // the host injects into it. `owner` above is a tail-8 label and cannot
      // be compared. Agent-facing views project rows through their own output
      // schema (src/tools/ssh-session.js), so these never reach an agent
      // (decision 51 — see test/tool-boundary.mjs).
      fields.ownerKey = owner;
      fields.ownerRootKey = this.rootAgentKeyOf(owner);
      const ownerTitle = this.agentTitle(owner);
      if (ownerTitle !== null) fields.ownerTitle = ownerTitle;
      fields.ownerWorking = this.agentWorkingState(owner);
    }
    if (lastUsedAt !== null) {
      fields.lastUsedAt = new Date(lastUsedAt).toISOString();
      fields.lastUsedAgoMs = Math.max(0, Date.now() - lastUsedAt);
    }
    // Step-two H panel fields: who is borrowing right now (active/revoking
    // permissions — the badge shows for the permission's whole life), and
    // who is queued for the exec FIFO (first 3 + "and N more", decision 6⑧).
    const borrowers = [];
    let leaseRevoking = false;
    for (const record of scope.allPermissions()) {
      if (record.connectionId !== connectionId) continue;
      if (record.status === "revoking") leaseRevoking = true;
      if (record.status !== "active" && record.status !== "revoking") continue;
      const borrowerTitle = this.agentTitle(record.agentKey);
      borrowers.push({
        agentKey: record.agentKey,
        label: this.shortAgentLabel(record.agentKey),
        ...(borrowerTitle !== null ? { title: borrowerTitle } : {}),
        revoking: record.status === "revoking"
      });
    }
    if (borrowers.length > 0) fields.borrowers = borrowers;
    if (leaseRevoking) fields.leaseRevoking = true;
    if (scope.leaseHolder(connectionId) !== null) fields.leaseHeld = true;
    const queue = scope.queueOf(connectionId);
    if (queue.length > 0) {
      fields.queue = {
        depth: queue.length,
        waiters: queue.slice(0, 3).map((entry) => this.shortAgentLabel(entry.agentKey))
      };
    }
    return fields;
  }

  /**
   * The panel's top-line signal (v0.7.6): is an agent operating on this
   * connection right now? True when any of:
   *  - an exec lease is held (a call is running on the serial slot);
   *  - the exec FIFO has waiters (calls are queued for this connection);
   *  - a borrowed call is in flight (an SFTP / tunnel / terminal write that
   *    does not take the lease);
   *  - the connection is lent out and its borrower's agent is running;
   *  - fallback: the owner's agent is running and this is its default
   *    connection (the owner is most likely about to act on its own server).
   *
   * The first four are the in-flight / borrowed signals the operator asked
   * for; the last is the fallback for a host whose agent status cannot be
   * probed. Panel-only (see list()).
   */
  connectionAgentActive(connectionId) {
    const scope = this.agentScope();
    if (scope.leaseHolder(connectionId) !== null) return true;
    if (scope.queueOf(connectionId).length > 0) return true;
    for (const record of scope.allPermissions()) {
      if (record.connectionId !== connectionId) continue;
      if (record.status !== "active" && record.status !== "revoking") continue;
      if (scope.borrowedCallCount(connectionId, record.agentKey) > 0) return true;
      if (record.status === "active" && this.agentHostRunning(record.agentKey)) return true;
    }
    const owner = scope.ownerOf(connectionId);
    if (owner !== null && scope.defaultConnectionOf(owner) === connectionId && this.agentHostRunning(owner)) return true;
    return false;
  }

  /** Whether one agent's host status is "running" (the same probe agentsList uses). */
  agentHostRunning(agentKey) {
    const agents = this.ctx?.agents;
    if (agents === undefined || agents === null) return false;
    let entry;
    try {
      if (typeof agents.get === "function") {
        entry = agents.get(agentKey);
      } else {
        const listed = typeof agents.list === "function"
          ? agents.list().map((agent) => [agent?.id, agent])
          : typeof agents.entries === "function" ? [...agents.entries()] : [];
        entry = listed.find(([key]) => key === agentKey)?.[1];
      }
    } catch {
      entry = undefined;
    }
    return (entry?.status ?? "idle") === "running";
  }

  /** "3m", "2h", "5s": coarse age for agent-facing text. */
  formatAgo(ms) {
    if (ms === null || ms === undefined) return t("未知");
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return t(`${seconds} 秒`);
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return t(`${minutes} 分钟`);
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t(`${hours} 小时`);
    return t(`${Math.floor(hours / 24)} 天`);
  }

  /**
   * Guidance appended when an AGENT's attempt to open a new connection fails
   * (decision 50). The plugin already retried the handshake internally
   * (CONNECT_RETRIES), so the message must not send the agent into another
   * retry loop — repeated failed logins can trip the server's account
   * lockout. A host that refuses a second login is one of the common causes,
   * so the agent is pointed at the connections that already exist instead.
   * Only the agent path gets this; the panel keeps its plain error.
   * @param {string|null} agentKey - the calling agent, or null for the panel.
   */
  connectFailureGuidance(agentKey) {
    if (!isAgentKey(agentKey)) return "";
    const scope = this.agentScope();
    const lines = [];
    for (const [connectionId, connection] of this.connections) {
      if (connection.dead || connection.closing) continue;
      const owner = scope.ownerOf(connectionId);
      const ownership = owner === null ? t("无归属") : owner === agentKey ? t("属于你") : `${t("对话")} ${this.shortConnectionLabel(owner)}`;
      lines.push(t(`- ${this.shortConnectionLabel(connectionId)}（${connection.host}:${connection.port}）归属：${ownership}；id：${connectionId}`));
    }
    const existing = lines.length === 0
      ? t("当前没有其他已打开的连接可改用。")
      : [t("可改用的已有连接："), ...lines].join("\n");
    return [
      "",
      t("插件已自动重试过这次连接，请不要再重试：连续登录失败可能导致账号被服务器锁定。"),
      t("该主机可能只允许一个登录会话（或暂时不可达）。"),
      existing,
      t("改用时带上 connection_id；指名他人建立的连接会触发借用流程（操作者在 SSH 面板批准后生效）。")
    ].join("\n");
  }

  /**
   * Step-two G: the failure note for a SECOND login under a resource the
   * operator ticked as a single-session host. Fired only when the saved
   * profile carries the flag AND a live connection under that same profile
   * already exists — that pairing is exactly the collision the flag warns
   * about, and the guidance points at the borrow flow rather than another
   * attempt. Nothing is emitted for unflagged profiles or quiet hosts, so
   * the panel's plain error stays untouched.
   *
   * v0.8.0 3c: the note now covers BOTH states. A manual tick keeps the
   * original wording (no "suspected" hedge — the operator already confirmed
   * it). A detected-but-unconfirmed host gets the suspicion wording with its
   * signal-C evidence and a pointer at the tick that makes it effective; it
   * never shares by itself (D10).
   * @param {string|undefined} profileId - the saved resource being connected.
   */
  singleSessionConnectNote(profileId) {
    if (profileId === undefined || profileId === null) return "";
    let profile;
    try { profile = this.profileTable?.get?.(profileId); } catch { return ""; }
    const manual = profile?.singleSessionHost === true;
    const detected = profile?.singleSessionDetected === true;
    if (!manual && !detected) return "";
    const live = [...this.connections.values()].some((connection) => connection.profileId === profileId && connection.dead !== true && connection.closing !== true);
    if (!live) return "";
    if (manual) {
      return [
        "",
        t("该服务器已被操作者标记为「单会话主机」：同一资源同时只能保持一条登录会话。"),
        t("请不要再新建连接；让 Agent 在调用里带上现有连接的 connection_id 走借用流程（操作者在 SSH 面板批准后生效）。")
      ].join("\n");
    }
    // Detected but not ticked (3c): a SUSPICION with its evidence, pointing at
    // the tick that makes it effective. It never shares by itself (D10).
    const evidence = typeof profile.singleSessionEvidence === "string" && profile.singleSessionEvidence !== ""
      ? profile.singleSessionEvidence
      : null;
    return [
      "",
      evidence !== null
        ? t(`疑似单会话主机（证据：${evidence}）：该服务器可能只允许 1 个登录会话；当前设置未启用共用。`)
        : t("疑似单会话主机：该服务器可能只允许 1 个登录会话；当前设置未启用共用。"),
      t("请在服务器设置中勾选「单会话主机」启用（共用按借用处理，需在 SSH 面板批准）。")
    ].join("\n");
  }

  // ── restricted hosts (single-session servers) ────────────────────────────
  //
  // A server that keeps ONE login session alive cannot give a second agent a
  // connection of its own: the newcomer takes the slot and the older session
  // is dropped. The sharing path below therefore reuses the existing
  // connection instead of opening a second one — but only after the borrow
  // gate said yes, exactly like any other use of somebody else's connection.
  // See docs/working/v0.7.0_受限主机共用连接_实施方案.md.

  /**
   * The sharing verdict for one saved resource.
   *
   * `restricted` is true only for a host the operator confirmed (or ticked
   * manually). A detected-but-unconfirmed host reports `pending: true` and is
   * NOT shareable yet — the detection reads a server-controlled error string,
   * so a hostile server must not be able to downgrade an ordinary host into a
   * shared one.
   *
   * @param {string|undefined|null} profileId
   * @returns {{ restricted: boolean, source: string, pending: boolean }}
   */
  restrictedHostVerdict(profileId) {
    if (profileId === undefined || profileId === null) return { restricted: false, source: "none", pending: false };
    let profile;
    try { profile = this.profileTable?.get?.(profileId); } catch { return { restricted: false, source: "none", pending: false }; }
    return restrictedHostState(profile);
  }

  /**
   * Whether this saved resource is a confirmed single-session host.
   * @param {string|undefined|null} profileId
   * @returns {boolean}
   */
  isRestrictedHost(profileId) {
    return this.restrictedHostVerdict(profileId).restricted === true;
  }

  /**
   * Remember what the plugin inferred about a resource: the host squeezed a
   * peer connection off, or refused a second login with a session-limit
   * message. This only RECORDS the observation — the operator confirms it by
   * ticking the "single-session host" box, which is what enables sharing.
   *
   * @param {string|undefined|null} profileId
   * @returns {Promise<boolean>} whether a new detection was recorded.
   */
  async markRestrictedHostDetected(profileId) {
    if (profileId === undefined || profileId === null) return false;
    try {
      const table = this.requireProfileTable();
      const record = table.get(profileId);
      if (record === undefined) return false;
      if (record.singleSessionHost === true) return false;
      if (record.singleSessionDetected === true) return false;
      await table.put(profileId, { ...record, singleSessionDetected: true, updatedAt: Date.now() });
      this.log?.(`restricted host detected: profile=${profileId} (awaiting operator confirmation)`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Signal C (v0.8.0 3c): best-effort sshd-config corroboration, run silently
   * after a connect and re-verified on every reconnect (m9). Read-only on the
   * server (`sshd -T`, else a plain read of /etc/ssh/sshd_config), never
   * blocks the connect result, and every failure path stays silent — when the
   * config cannot be read or parsed, NOTHING is written (not even a clear).
   *
   * The verdict is evidence only (D10): a hit records `singleSessionDetected`
   * with its evidence summary and check timestamp; a re-verification that no
   * longer hits clears the detection and logs the event. Neither path ever
   * enables sharing — the operator's `singleSessionHost` tick is the only
   * switch that does.
   *
   * @param {object} record - the live connection record.
   * @param {string} profileId - the saved resource being probed.
   */
  async probeSingleSessionConfig(record, profileId) {
    if (record === undefined || record === null) return;
    if (record.dead === true || record.closing === true) return;
    if (typeof record.client?.exec !== "function") return;
    // One probe at a time per connection (a reconnect landing during a slow
    // probe must not stack a second one on the same channel).
    if (record.singleSessionProbing === true) return;
    record.singleSessionProbing = true;
    try {
      const read = await this.readSshdConfigText(record);
      if (read === null) return; // not obtainable → give up, write nothing
      const verdict = parseSshdConfig(read.text);
      if (!verdict.parsed) return; // nothing parseable → give up, write nothing
      await this.applySingleSessionVerdict(profileId, verdict, read.sourceLabel);
    } catch {
      // A probe hiccup is silent by design (best-effort, non-blocking).
    } finally {
      record.singleSessionProbing = false;
    }
  }

  /**
   * Read the sshd config text, best-effort: `sshd -T` first (the EFFECTIVE
   * config; usually needs root for the host keys, so a non-root run often
   * fails or is absent — e.g. on a Windows target), then a plain read of
   * /etc/ssh/sshd_config. Returns null when neither source answers — the
   * caller then writes nothing.
   *
   * @param {object} record - the live connection record.
   * @returns {Promise<{ text: string, sourceLabel: string }|null>}
   */
  async readSshdConfigText(record) {
    const timeoutMs = SINGLE_SESSION_PROBE_TIMEOUT_MS;
    const effective = await this.collectExecOutput(record.client, "sshd -T", timeoutMs);
    if (effective.exitCode === 0 && effective.timedOut !== true && effective.stdout.trim() !== "") {
      return { text: effective.stdout, sourceLabel: "sshd -T" };
    }
    const file = await this.collectExecOutput(record.client, "cat /etc/ssh/sshd_config", timeoutMs);
    if (file.exitCode === 0 && file.timedOut !== true && file.stdout.trim() !== "") {
      return { text: file.stdout, sourceLabel: "sshd_config" };
    }
    return null;
  }

  /**
   * Store (or clear) the signal-C verdict for one resource. Evidence only —
   * a manual tick outranks every probe result here: once the operator has
   * confirmed the host, a re-verification never rewrites its fields (D10).
   *
   * @param {string} profileId
   * @param {{ hit: boolean, maxSessions: number|null, matchBlock: boolean }} verdict - a parseSshdConfig result.
   * @param {string} sourceLabel - "sshd -T" or "sshd_config".
   * @returns {Promise<boolean>} whether the record changed.
   */
  async applySingleSessionVerdict(profileId, verdict, sourceLabel) {
    try {
      const table = this.requireProfileTable();
      const record = table.get(profileId);
      if (record === undefined) return false;
      // D10: the operator's tick is the single source of effect; probes never
      // rewrite a manually confirmed record.
      if (record.singleSessionHost === true) return false;
      const checkedAt = Date.now();
      if (verdict.hit) {
        const evidence = buildSingleSessionEvidence(verdict, sourceLabel);
        await table.put(profileId, {
          ...record,
          singleSessionDetected: true,
          singleSessionEvidence: evidence,
          singleSessionCheckedAt: checkedAt,
          updatedAt: Date.now()
        });
        this.log?.(`restricted host signal-C hit: profile=${profileId} evidence="${evidence}" (display only)`);
        return true;
      }
      // Re-verification no longer hits: clear the stored detection and log
      // the event (m9 — the config may have been changed since last time).
      if (record.singleSessionDetected !== true) return false;
      await table.put(profileId, {
        ...record,
        singleSessionDetected: false,
        singleSessionEvidence: null,
        singleSessionCheckedAt: checkedAt,
        updatedAt: Date.now()
      });
      this.log?.(`restricted host detection cleared: profile=${profileId} (signal C re-verification no longer hits)`);
      void this.logUsage("restricted-host-cleared", { source: `signal-c:${sourceLabel}` });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Record the "this host refuses a second login" observation.
   *
   * The refusal is the rare shape of a single-session host: the server
   * accepts the transport, then refuses the session because it already keeps
   * one. Three conditions must hold before the plugin believes it:
   *
   *   1. the failure text mentions a session limit (server-controlled text,
   *      so this alone proves nothing);
   *   2. the failure is NOT an authentication rejection — a wrong password
   *      must never be read as a session limit;
   *   3. a live connection to the SAME resource already exists — without one
   *      there is nothing to be squeezed out of.
   *
   * The verdict is only recorded (awaiting the operator's confirmation); it
   * never enables sharing on its own.
   *
   * @param {object} record - the connection record that failed.
   * @param {Error|{message?: string}|undefined} error
   * @returns {Promise<boolean>} whether a new detection was recorded.
   */
  async noteSessionLimitRefusal(record, error) {
    const profileId = record?.profileId;
    if (profileId === undefined || profileId === null) return false;
    const message = error?.message ?? String(error ?? "");
    if (!looksLikeSessionLimit(message)) return false;
    try {
      const diagnosis = classifyConnectFailure(error instanceof Error ? error : new Error(message), record.authTracker, {
        hasPassword: record.connectConfig?.password !== undefined,
        hasPrivateKey: record.connectConfig?.privateKey !== undefined
      });
      if (diagnosis.stage === CONNECT_FAILURE_STAGES.AUTH || diagnosis.stage === CONNECT_FAILURE_STAGES.CREDENTIAL) return false;
    } catch {
      // A diagnosis that cannot be made is not a reason to accuse the host.
      return false;
    }
    if (this.restrictedHostConnection(profileId) === null) return false;
    // The connection that failed may itself be the live one (the refusal can
    // happen after the handshake, while the session channel is opened). It
    // does not squeeze itself out.
    const live = this.restrictedHostConnection(profileId);
    if (record?.id !== undefined && live.id === record.id) return false;
    return await this.markRestrictedHostDetected(profileId);
  }

  /**
   * The live connection of one saved resource that another agent may share.
   * @param {string|undefined|null} profileId
   * @returns {object|null}
   */
  restrictedHostConnection(profileId) {
    return findRestrictedHostConnection(this.connections.values(), profileId);
  }

  /**
   * Wait until no connection to this resource is still handshaking.
   *
   * On a single-session host two logins that overlap do not coexist — the
   * newcomer takes the slot and the other one is dropped. When a second agent
   * arrives while the first one is still connecting, opening its own
   * connection would start exactly that race, so it waits for the first
   * attempt to settle (and then shares its result) instead.
   *
   * @param {string|undefined|null} profileId
   * @param {number} timeoutMs - how long to wait before giving up.
   * @returns {Promise<boolean>} true when nothing is connecting any more.
   */
  async waitForConnectingProfile(profileId, timeoutMs = RESTRICTED_HOST_WAIT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pending = [...this.connections.values()].some((connection) => (
        connection.profileId === profileId && connection.connecting === true
      ));
      if (!pending) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  /**
   * Share the live connection of a restricted host instead of opening a
   * second one.
   *
   * Sharing a single-session host is a BORROW in every sense: the other
   * agent's connection is used, so the borrow gate decides and the owner is
   * reminded. The only difference to an ordinary borrow is that no physical
   * connection is opened — on a host with one session slot, opening one would
   * take the slot away from the agent that is already working.
   *
   * Returns null when there is nothing to share (the caller then opens its
   * own connection, which is safe while nobody else holds the host).
   *
   * @param {{profileId: string, name: string}} resolved - the saved resource.
   * @param {string} agentKey - the calling agent.
   * @param {AbortSignal|null} signal - lets the caller cancel a pending request.
   * @returns {Promise<{ok: boolean, value?: object, error?: object}>}
   */
  async shareRestrictedHostConnection(resolved, agentKey, signal = null) {
    const existing = this.restrictedHostConnection(resolved.profileId);
    if (existing === null) return null;
    const scope = this.agentScope();
    const ownerKey = scope.ownerOf(existing.id);
    const base = {
      connectionId: existing.id,
      profileId: resolved.profileId,
      name: resolved.name,
      host: existing.host,
      port: existing.port,
      username: existing.username
    };
    if (ownerKey === null || ownerKey === agentKey) {
      // Ours already, or nobody's. Pointing at it never steals an ownership
      // (setDefaultConnection would take an unowned connection over), and an
      // unowned connection — the operator's own — is only borrowed, so the
      // use is recorded.
      scope.setDefaultConnectionUnowned(agentKey, existing.id);
      void this.logUsage("share-adopt", { agentKey, connectionId: existing.id, source: ownerKey === null ? "unowned" : "own" });
      return { ok: true, value: { ...base, status: "connected", reused: true, shared: true, borrowed: false, terminalOpened: false, outcome: "reuse-own", ownership: ownerKey === null ? "unowned" : "self", owner: ownerKey === null ? "unowned" : "you" } };
    }
    // Somebody else's connection: this is a borrow, exactly as if the agent
    // had named the id by hand. The gate decides; the owner is reminded.
    const borrow = await this.acquireBorrow(existing.id, agentKey, { command: "", signal });
    if (!borrow.ok) return { ok: false, error: borrow.error };
    scope.setDefaultConnectionUnowned(agentKey, existing.id);
    void this.logUsage("share-granted", { agentKey, connectionId: existing.id, source: "restricted-host" });
    return { ok: true, value: { ...base, status: "connected", reused: true, shared: true, borrowed: true, terminalOpened: false, outcome: "reuse-borrowed", ownership: "other", owner: this.shortAgentLabel(ownerKey) } };
  }

  /**
   * Tell the owner of a connection that a newer login on the same host took
   * the server's single session slot away. The notice does not wake the
   * session (same rule as the borrow reminder).
   * @param {object} record - the connection that lost its transport.
   */
  notifyOwnerOfSqueeze(record) {
    try {
      const scope = this.agentScope();
      const ownerKey = scope.ownerOf(record.id);
      if (!isAgentKey(ownerKey)) return false;
      const agent = this.ctx?.agents?.get?.(ownerKey);
      if (agent === undefined || typeof agent?.inject !== "function") return false;
      const label = this.shortConnectionLabel(record.id);
      const text = t(`你建立的连接 ${label} 被同主机的另一条新连接挤掉了：该服务器只允许 1 个登录会话。已自动标记为「单会话主机（待确认）」，确认后同一台机器上的其他 Agent 将改为共用这条连接，而不是各自新建。`);
      const summary = text.length > 120 ? `${text.slice(0, 119)}…` : text;
      agent.inject(createUserMessage({
        content: [{ type: "text", text }],
        source: { kind: BORROW_REMINDER_SOURCE_KIND, form: "notice", summary }
      }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The "you have no default connection yet" message. Shows every live
   * connection's short id, ownership, restricted-host flag, whether the owner
   * is working and the time since last use — and never a conversation title
   * (visibility boundary, decision 51). Guides toward opening one's own.
   */
  noDefaultConnectionGuidance(agentKey) {
    const resourceNames = this.savedResourceNameList();
    const lines = [];
    let index = 0;
    for (const [connectionId, connection] of this.connections) {
      index += 1;
      const scope = this.agentScope();
      const owner = scope.ownerOf(connectionId);
      const ownership = owner === null
        ? t("无归属")
        : owner === agentKey
          ? t("属于你")
          : `${t("对话")} ${this.shortConnectionLabel(owner)}`;
      const working = owner === null ? "—" : this.agentWorkingState(owner) === null ? t("未知") : (this.agentWorkingState(owner) ? t("工作中") : t("空闲"));
      const restricted = connection.restrictedHost === true ? t("是") : t("未标记");
      const ago = this.formatAgo(scope.lastUsedAt(connectionId) === null ? null : Date.now() - scope.lastUsedAt(connectionId));
      lines.push(t(`${index}. ${this.shortConnectionLabel(connectionId)}（${connection.host}:${connection.port}）归属：${ownership}；受限主机：${restricted}；拥有者状态：${working}；上次使用距今：${ago}；id：${connectionId}`));
    }
    if (lines.length === 0) lines.push(t("当前没有任何已打开的 SSH 连接。"));
    const resources = !this.agentAutoConnect
      ? ""
      : resourceNames.length > 0
        ? t(` 已保存的服务器：${formatSavedResources(resourceNames)}。`)
        : t(" 操作者还没有保存任何服务器。");
    return fail("no-default-connection", [
      t("你（本对话中的这个 Agent）还没有自己的默认 SSH 连接。"),
      ...lines,
      this.agentAutoConnect
        ? t(`${resources}请新建自己的连接：ssh_connect_profile <资源名>（或 ssh_connect），新连接会成为你的默认连接；不要使用别人的连接。`)
        : t(`${resources}请新建自己的连接（ssh_connect），或请操作者在 SSH 面板连接目标服务器。`)
    ].join("\n"));
  }

  /**
   * Resolve the connection a tool call targets (see 第一步实施约定).
   *
   *  - explicit id, live, unowned / own / caller is the panel → that connection
   *  - explicit id owned by ANOTHER agent → borrow-required (step one: placeholder)
   *  - omitted, caller is an agent, default alive → the default
   *  - omitted, caller is an agent, no default → clear a stale default, then
   *    no-default-connection with the ownership list
   *  - omitted, caller is the panel → the historical fallback (viewing
   *    pointer, then the single connection), unchanged
   */
  /**
   * The single access gate every resolve path shares (explicit id AND the
   * agent's default connection). A granted borrow permission (operator or
   * auto) counts as "own" here — otherwise the borrow flow grants and the
   * gate still refuses (deadlock). A refusal carries the borrow-routing
   * metadata (connectionId/ownerKey) so the tool layer can run acquireBorrow;
   * the user-facing message names only short labels.
   */
  checkAgentAccess(connectionId, agentKey) {
    const scope = this.agentScope();
    if (scope.isOwn(connectionId, agentKey)) return { ok: true };
    if (scope.usablePermissionOf(agentKey, connectionId)) return { ok: true };
    const error = fail("borrow-required", t(`连接 ${this.shortConnectionLabel(connectionId)} 属于对话 ${this.shortConnectionLabel(scope.ownerOf(connectionId))}，不是你建立的。可以申请借用：重试本次调用并保持参数不变，操作者会在 SSH 面板看到你的申请（同意后本次调用继续）；也可以改用自己的连接（省略 connection_id，或新建一条）。`));
    error.connectionId = connectionId;
    error.ownerKey = scope.ownerOf(connectionId);
    return { ok: false, error };
  }

  resolveConnection(connectionId, agentKey = null) {
    const resourceNames = this.savedResourceNameList();
    const scope = this.agentScope();
    if (connectionId !== undefined && connectionId !== null && connectionId !== "") {
      const connection = this.connections.get(connectionId);
      if (connection === undefined) return { ok: false, error: fail("no-connection", noConnectionGuidance(connectionId, resourceNames, this.agentAutoConnect)) };
      const access = this.checkAgentAccess(connectionId, agentKey);
      if (!access.ok) return access;
      scope.touch(connectionId);
      return { ok: true, connectionId, connection };
    }
    if (isAgentKey(agentKey)) {
      const defaultId = scope.defaultConnectionOf(agentKey);
      if (defaultId !== undefined) {
        const connection = this.connections.get(defaultId);
        if (connection !== undefined) {
          // Step-two H: the default rides through the SAME gate as an explicit
          // id. "设为我的默认连接" may point an agent at someone else's
          // connection (pointing is not using) — but the agent's next call
          // must then borrow it, not slip past the gate on the default path.
          const access = this.checkAgentAccess(defaultId, agentKey);
          if (!access.ok) return access;
          scope.touch(defaultId);
          return { ok: true, connectionId: defaultId, connection };
        }
        scope.clearDefaultConnection(agentKey, defaultId);
      }
      return { ok: false, error: this.noDefaultConnectionGuidance(agentKey) };
    }
    if (this.activeConnectionId !== null) {
      const connection = this.connections.get(this.activeConnectionId);
      if (connection !== undefined) {
        return { ok: true, connectionId: this.activeConnectionId, connection };
      }
      this.activeConnectionId = null;
    }
    if (this.connections.size === 1) {
      const [resolvedId, connection] = this.connections.entries().next().value;
      return { ok: true, connectionId: resolvedId, connection };
    }
    if (this.connections.size === 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(undefined, resourceNames, this.agentAutoConnect)) };
    }
    return { ok: false, error: fail("connection-selection-required", t("当前有多条 SSH 连接；请在 SSH 面板选择一个服务器，或在调用里给出 connection_id")) };
  }

  // ── SFTP (file management) ─────────────────────────────────────────────────

  /** Lazily open (or reuse) the sftp subsystem of a connection. */
  async requireSftp(connection, retried = false) {
    if (connection.sftp !== null) return { ok: true, sftp: connection.sftp };
    if (!(await this.ensureAlive(connection))) {
      return { ok: false, error: fail("connection-lost", `connection "${connection.id}" is down and could not be re-established`) };
    }
    try {
      const sftp = await new Promise((resolve, reject) => {
        connection.client.sftp((error, s) => {
          if (error) reject(error);
          else resolve(s);
        });
      });
      connection.sftp = sftp;
      return { ok: true, sftp };
    } catch (error) {
      if (!retried && connection.dead && (await this.ensureAlive(connection))) {
        return this.requireSftp(connection, true);
      }
      return { ok: false, error: fail("sftp-failed", `could not open SFTP subsystem: ${error.message}`) };
    }
  }

  /** List one remote directory: entries with type, size, mtime, and mode. */
  async sftpList(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const remotePath = request.path || ".";
    try {
      const entries = await new Promise((resolve, reject) => {
        sftp.sftp.readdir(remotePath, (error, list) => {
          if (error) reject(error);
          else resolve(list);
        });
      });
      const items = await Promise.all(entries.map(async (entry) => {
        const kind = entry.attrs.mode & 0o170000;
        let isDirectory = kind === 0o040000;
        // readdir reports the link itself, so a directory symlink such as
        // /var/lock appears as a file. Follow it once to give the UI the
        // target's real type; otherwise it tries to download a directory and
        // SFTP servers commonly respond with the opaque "Failure".
        if (kind === 0o120000) {
          const entryPath = remotePath === "/" ? `/${entry.filename}` : `${remotePath.replace(/\/+$/, "")}/${entry.filename}`;
          try {
            const attrs = await new Promise((resolve, reject) => {
              sftp.sftp.stat(entryPath, (error, value) => (error ? reject(error) : resolve(value)));
            });
            isDirectory = (attrs.mode & 0o170000) === 0o040000;
          } catch {
            // A broken or inaccessible link remains downloadable as a file;
            // its later operation can then report the server's exact error.
          }
        }
        return {
          name: entry.filename,
          isDirectory,
          size: entry.attrs.size,
          mtime: entry.attrs.mtime * 1000,
          mode: entry.attrs.mode
        };
      }));
      return { ok: true, value: { path: remotePath, entries: items } };
    } catch (error) {
      return { ok: false, error: fail("sftp-list-failed", `${remotePath}: ${error.message}`) };
    }
  }

  /** Stat one remote path. */
  async sftpStat(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const attrs = await new Promise((resolve, reject) => {
        sftp.sftp.stat(request.path, (error, a) => {
          if (error) reject(error);
          else resolve(a);
        });
      });
      return {
        ok: true,
        value: {
          path: request.path,
          isDirectory: (attrs.mode & 0o170000) === 0o040000,
          size: attrs.size,
          mtime: attrs.mtime * 1000,
          mode: attrs.mode
        }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-stat-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Read a remote file as base64 (bounded; large files spill a hint). */
  async sftpReadFile(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const maxBytes = request.maxBytes ?? MAX_FILE_READ_BYTES;
    const chunks = [];
    let total = 0;
    try {
      const stream = sftp.sftp.createReadStream(request.path);
      const done = new Promise((resolve, reject) => {
        stream.on("data", (chunk) => {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
          }
          total += chunk.length;
        });
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      await done;
      const truncated = total > maxBytes;
      const data = Buffer.concat(chunks).toString("base64");
      return { ok: true, value: { path: request.path, data, truncated, bytes: total } };
    } catch (error) {
      return { ok: false, error: fail("sftp-read-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Write base64 content to a remote file. */
  async sftpWriteFile(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const buf = Buffer.from(request.data, "base64");
      await new Promise((resolve, reject) => {
        const stream = sftp.sftp.createWriteStream(request.path);
        stream.on("close", resolve);
        stream.on("error", reject);
        stream.end(buf);
      });
      return { ok: true, value: { path: request.path, bytes: buf.length } };
    } catch (error) {
      return { ok: false, error: fail("sftp-write-failed", `${request.path}: ${error.message}`) };
    }
  }

  async sftpEditorSave(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const value = await saveEditorFile(sftp.sftp, request.path, Buffer.from(request.expected, "base64"), Buffer.from(request.data, "base64"));
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: fail("editor-save-failed", error.message) };
    }
  }

  // ── Streaming file plane (workbench S6 patch) ──────────────────────────────
  // HTTP byte routes over this service's own connections: callers address an
  // existing connectionId, so profile/credential/connection/host-key lifecycle
  // is fully reused and the ssh2 Client never leaves this class. Errors mirror
  // the typert business envelope ({ok:false,error:{code,message}}) with an HTTP
  // status for the transport-level outcome; success replies are {ok:true,value}.

  /**
   * Route entry: auth fence first, then path/method dispatch.
   * @param {object|undefined} peer - Peer the webServer admitted (DSH 0.3.0-rc.1).
   */
  handleStreamRoute(req, res, connection, peer) {
    const rejection = streamRequestRejection(connection, req, peer);
    if (rejection !== void 0) {
      res.writeHead(rejection, { "content-type": "text/plain; charset=utf-8" });
      res.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      this.streamJson(res, 400, "bad-request", "invalid request URL");
      return;
    }
    const connectionId = url.searchParams.get("connectionId");
    if (connectionId === null || connectionId === "") {
      this.streamJson(res, 400, "bad-request", "connectionId query parameter is required");
      return;
    }
    if (url.pathname === `${STREAM_ROUTE_PREFIX}/file`) {
      if (req.method === "GET") return this.streamGuard(res, this.streamDownloadFile(req, res, url, connectionId));
      if (req.method === "PUT") return this.streamGuard(res, this.streamUploadFile(req, res, url, connectionId));
    } else if (url.pathname === `${STREAM_ROUTE_PREFIX}/verification` && req.method === "GET") {
      const progress = this.downloadVerifications?.get(url.searchParams.get("id"));
      if (!progress || progress.connectionId !== connectionId) {
        this.streamJson(res, 404, "verification-unavailable", "Download verification is not active");
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ bytes: progress.bytes, total: progress.total }));
      return;
    } else if (url.pathname === `${STREAM_ROUTE_PREFIX}/archive` && req.method === "GET") {
      // SFTP and SSH exec can resolve the same absolute spelling in different
      // filesystem namespaces (for example, a chrooted SFTP account). Until
      // archive generation is implemented solely through the SFTP namespace,
      // never hand an SFTP path to an SSH shell command.
      this.streamJson(res, 501, "archive-unavailable", "archive streaming is disabled until SFTP namespace-safe archiving is available");
      return;
    }
    this.streamJson(res, 405, "method-not-allowed", `${req.method} ${url.pathname} is not served`, { allow: "GET, PUT" });
  }

  /** Last-resort guard: unexpected throw → 502 envelope (or truncated body). */
  streamGuard(res, promise) {
    promise.catch((error) => {
      this.streamJson(res, 502, "stream-failed", error instanceof Error ? error.message : String(error));
    });
  }

  /** Business-envelope JSON reply (only valid before any body byte is sent). */
  streamJson(res, status, code, message, headers = {}) {
    if (res.destroyed || res.headersSent || res.writableEnded) {
      if (!res.destroyed) res.destroy();
      return;
    }
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify({ ok: false, error: { code, message } }));
  }

  /** resolveConnection/requireSftp failure → 404 (gone) or 502 (transport). */
  streamReplyFailure(res, failure) {
    const code = failure?.error?.code ?? "stream-failed";
    const message = failure?.error?.message ?? "streaming file operation failed";
    this.streamJson(res, code === "no-connection" || code === "connection-lost" ? 404 : 502, code, message);
  }

  /** Connection + live SFTP subsystem, or a mapped error reply and null. */
  async streamPrepareSftp(res, connectionId) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) {
      this.streamReplyFailure(res, selected);
      return null;
    }
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) {
      this.streamReplyFailure(res, sftp);
      return null;
    }
    return { connection: selected.connection, sftp: sftp.sftp };
  }

  /** stat → attrs, or a 404/502 reply and null (not-found by message, sftpList convention). */
  async streamStat(res, sftp, remotePath) {
    try {
      return await new Promise((resolve, reject) => {
        sftp.stat(remotePath, (error, attrs) => (error ? reject(error) : resolve(attrs)));
      });
    } catch (error) {
      this.streamJson(res, /No such file/i.test(error.message) ? 404 : 502, "sftp-stat-failed", `${remotePath}: ${error.message}`);
      return null;
    }
  }

  /**
   * Await the ssh2 stream 'open' event (SFTP ReadStream and WriteStream both
   * emit it) so handle-open failures stay replyable as JSON envelopes.
   * @returns the open error, or null on success.
   */
  streamAwaitOpen(stream) {
    return new Promise((resolve) => {
      let settled = false;
      stream.once("open", () => {
        if (!settled) { settled = true; resolve(null); }
      });
      stream.once("error", (error) => {
        if (!settled) { settled = true; resolve(error); }
      });
    });
  }

  /**
   * Active streaming-upload registry keyed by connectionId. A cancelled PUT can
   * go unobserved by request events (unread body masks the client FIN), so
   * connection teardown sweeps the registry to destroy SFTP write streams and
   * reply 502 — no handler outlives its SSH connection.
   */
  trackStreamUpload(connectionId, entry) {
    this.streamUploads ??= new Map();
    let set = this.streamUploads.get(connectionId);
    if (set === undefined) {
      set = new Set();
      this.streamUploads.set(connectionId, set);
    }
    set.add(entry);
  }

  untrackStreamUpload(connectionId, entry) {
    const set = this.streamUploads?.get(connectionId);
    if (set === undefined) return;
    set.delete(entry);
    if (set.size === 0) this.streamUploads.delete(connectionId);
  }

  sweepStreamUploads(connectionId, reason) {
    const set = this.streamUploads?.get(connectionId);
    if (set === undefined) return;
    this.streamUploads.delete(connectionId);
    for (const entry of [...set]) {
      try {
        entry.cancel(reason);
      } catch {}
    }
  }

  /** GET /ssh-fleet/stream/file?connectionId&path — unbounded raw-byte download. */
  async streamDownloadFile(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const attrs = await this.streamStat(res, prepared.sftp, remotePath);
    if (attrs === null) return;
    if ((attrs.mode & 0o170000) === 0o040000) {
      this.streamJson(res, 400, "is-directory", `${remotePath}: directories download through ${STREAM_ROUTE_PREFIX}/archive`);
      return;
    }
    const offsetText = url.searchParams.get("offset") ?? "0";
    const offset = Number(offsetText);
    if (!/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset) || offset < 0 || offset > attrs.size || (offset > 0 && url.searchParams.get("verify") !== "sha256")) {
      this.streamJson(res, 400, "bad-offset", "Invalid download offset");
      return;
    }
    let digest;
    if (url.searchParams.get("verify") === "sha256") {
      const controller = new AbortController();
      const verificationId = url.searchParams.get("verificationId") ?? "";
      const verifications = this.downloadVerifications ??= new Map();
      const tracked = /^[a-f0-9-]{36}$/.test(verificationId) && verifications.size < 128 && !verifications.has(verificationId);
      const progress = { connectionId, bytes: 0, total: attrs.size };
      if (tracked) verifications.set(verificationId, progress);
      const onClose = () => controller.abort(new Error("Download cancelled"));
      res.once("close", onClose);
      try {
        digest = await hashTransferStream(prepared.sftp.createReadStream(remotePath, { highWaterMark: STREAM_HIGH_WATER_MARK }), controller.signal, undefined, (bytes) => { progress.bytes = bytes; });
      } catch (error) {
        if (!res.destroyed) this.streamJson(res, 502, "sftp-hash-failed", error.message);
        return;
      } finally {
        res.removeListener("close", onClose);
        if (tracked) verifications.delete(verificationId);
      }
      if (res.destroyed) return;
      const expected = url.searchParams.get("expectedSha256");
      if (offset > 0 && (!expected || expected !== digest)) {
        this.streamJson(res, 409, "source-changed", "Remote file changed; resume refused");
        return;
      }
    }
    const stream = prepared.sftp.createReadStream(remotePath, { highWaterMark: STREAM_HIGH_WATER_MARK, ...(offset ? { start: offset } : {}) });
    const openError = await this.streamAwaitOpen(stream);
    if (openError !== null) {
      stream.destroy();
      this.streamJson(res, /No such file/i.test(openError.message) ? 404 : 502, "sftp-read-failed", `${remotePath}: ${openError.message}`);
      return;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(attrs.size - offset),
      "x-file-size": String(attrs.size),
      "x-download-offset": String(offset),
      ...(digest ? { "x-content-sha256": digest } : {}),
      "cache-control": "no-store, no-transform"
    });
    let destroyed = false;
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      stream.destroy();
    };
    // Client abort (fetch AbortController / socket close) ends the response →
    // stop reading upstream immediately: real mid-flight cancellation.
    res.on("close", destroy);
    stream.on("error", (error) => {
      destroy();
      this.ctx.logger.warn(new Error(`ssh-fleet stream download failed: ${remotePath}: ${error.message}`));
      // Headers already out: a truncated body is the only honest failure left.
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  }

  /**
   * PUT /ssh-fleet/stream/file?connectionId&path[&overwrite=false][&onCancel=keep]
   * — unbounded raw-byte upload with OS-level backpressure. Cancel = request
   * socket closing before the body ends: destroy the temporary SFTP stream
   * and remove only that temporary file. The destination is replaced only
   * after the complete upload closes and its rename succeeds.
   */
  async streamUploadFile(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const overwrite = url.searchParams.get("overwrite") !== "false";
    const keepPartial = url.searchParams.get("onCancel") === "keep";
    const partialPath = `${remotePath}.dsh-upload-${randomUUID()}.tmp`;
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const targetExists = async () => {
      try {
        await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.lstat(remotePath, cb)));
        return true;
      } catch (error) {
        if (error.code === 2 || error.code === "ENOENT") return false;
        throw error;
      }
    };
    if (!overwrite) {
      if (await targetExists()) {
        this.streamJson(res, 409, "target-exists", `${remotePath}: already exists (overwrite=false)`);
        return;
      }
    }
    // ssh2's automatic close is started in _final, before Writable marks
    // the stream finished. Close explicitly after finish so a fast SFTP
    // server cannot acknowledge close before all stream state is settled.
    const out = prepared.sftp.createWriteStream(partialPath, { highWaterMark: STREAM_HIGH_WATER_MARK, autoClose: false });
    const openError = await this.streamAwaitOpen(out);
    if (openError !== null) {
      out.destroy();
      try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
        this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
        return;
      }
      this.streamJson(res, 502, "sftp-write-failed", `${remotePath}: ${openError.message}`);
      return;
    }
    let bytes = 0;
    let ended = false; // request body fully received
    let settled = false; // success reply sent
    let discarded = false; // cancel path taken
    let pendingWrite = false;
    const uploadAbort = new AbortController();
    // Zombie-upload backstop 1: idle socket. While the request is paused the
    // server cannot see the client's FIN (unread body bytes precede it), so
    // socket inactivity — not request events — bounds a cancelled upload.
    const socket = req.socket;
    const onIdle = () => {
      discard("socket idle timeout");
      try { res.destroy(); } catch {}
    };
    try {
      socket.setTimeout(STREAM_IDLE_TIMEOUT_MS, onIdle);
    } catch {}
    const finalizeIo = () => {
      try {
        socket.setTimeout(0);
        socket.removeListener("timeout", onIdle);
      } catch {}
      this.untrackStreamUpload(connectionId, registryEntry);
    };
    const discard = async (reason) => {
      if (settled || discarded) return;
      discarded = true;
      uploadAbort.abort();
      finalizeIo();
      try { req.pause(); } catch {}
      out.destroy();
      if (!keepPartial) {
        try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
          this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
          return;
        }
      }
      this.streamJson(res, 502, "upload-cancelled", `${remotePath}: ${reason}`);
    };
    // Zombie-upload backstop 2: connection teardown sweeps in-flight uploads
    // (destroy the SFTP write stream + 502 reply), so no paused handler
    // outlives the SSH connection that carried it.
    const registryEntry = { path: remotePath, cancel: (reason) => { void discard(reason); } };
    this.trackStreamUpload(connectionId, registryEntry);
    if (prepared.connection.streamUploadSweepClient !== prepared.connection.client) {
      prepared.connection.streamUploadSweepClient = prepared.connection.client;
      prepared.connection.client.once("close", () => {
        this.sweepStreamUploads(connectionId, "ssh connection closed");
      });
    }
    req.on("aborted", () => discard("client aborted the request"));
    req.on("error", (error) => discard(`request error: ${error.message}`));
    req.on("close", () => {
      if (!ended && !settled) discard("client closed the request early");
    });
    // Full body received but the client vanished before the reply (late
    // abort): still deterministic — cancelled means no file left behind.
    res.on("close", () => {
      if (!settled && !res.writableEnded) discard("client disconnected before completion");
    });
    out.on("error", async (error) => {
      if (settled || discarded) return;
      settled = true;
      finalizeIo();
      try { req.destroy(); } catch {}
      try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
        this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
        return;
      }
      this.streamJson(res, 502, "sftp-write-failed", `${remotePath}: ${error.message}`);
    });
    out.on("finish", () => out.destroy());
    out.on("close", async () => {
      if (settled || discarded) return;
      try {
        if (!ended || !out.writableFinished) throw new Error("SFTP write stream closed before upload completed");
        if (!overwrite) {
          // SFTP v3 RENAME refuses an existing target. The OpenSSH POSIX
          // extension replaces it, so reserve that extension for explicit overwrite.
          try {
            if (await targetExists()) throw Object.assign(new Error("Upload target already exists"), { code: "target-exists" });
            await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb)));
          } catch (error) {
            if (error.code === "target-exists" || !await targetExists()) throw error;
            throw Object.assign(new Error("Upload target already exists"), { code: "target-exists" });
          }
        } else if (typeof prepared.sftp.ext_openssh_rename === "function") {
          try {
            await this.sftpCall(prepared, (cb) => prepared.sftp.ext_openssh_rename(partialPath, remotePath, cb));
          } catch (error) {
            if (error.message !== "Server does not support this extended request") throw error;
            await this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb));
          }
        } else {
          await this.sftpCall(prepared, (cb) => prepared.sftp.rename(partialPath, remotePath, cb));
        }
      } catch (error) {
        settled = true;
        finalizeIo();
        try { await this.removeSftpPartial(prepared, partialPath); } catch (cleanupError) {
          this.streamJson(res, 502, "sftp-cleanup-failed", `${partialPath}: ${cleanupError.message}`);
          return;
        }
        const conflict = error.code === "target-exists";
        this.streamJson(res, conflict ? 409 : 502, conflict ? "target-exists" : "sftp-rename-failed", `${remotePath}: ${error.message}`);
        return;
      }
      settled = true;
      finalizeIo();
      if (res.destroyed || res.headersSent || res.writableEnded) {
        if (!res.destroyed) res.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, value: { path: remotePath, bytes } }));
    });
    // Manual pump (instead of pipe) to count bytes and keep backpressure:
    // pause the request while the SFTP window is full, resume on drain.
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (!hasInteractiveTerminal(prepared.connection)) {
        if (!out.write(chunk)) req.pause();
        return;
      }
      req.pause();
      pendingWrite = true;
      void (async () => {
        for (let offset = 0; offset < chunk.length; offset += INTERACTIVE_UPLOAD_CHUNK_BYTES) {
          const part = chunk.subarray(offset, offset + INTERACTIVE_UPLOAD_CHUNK_BYTES);
          await scheduleUploadWrite(prepared.connection, uploadAbort.signal, () => new Promise((resolve, reject) => {
            out.write(part, (error) => error ? reject(error) : resolve());
          }));
        }
      })().then(() => {
        pendingWrite = false;
        if (discarded || settled) return;
        if (ended) out.end();
        else req.resume();
      }).catch((error) => {
        if (!discarded && !settled) out.destroy(error);
      });
    });
    out.on("drain", () => {
      if (!discarded && !ended && !pendingWrite) req.resume();
    });
    req.on("end", () => {
      ended = true;
      if (!discarded && !settled && !pendingWrite) out.end();
    });
  }

  /**
   * GET /ssh-fleet/stream/archive?connectionId&path[&format=tar|tar.gz] —
   * folder download as a remote `tar` pipe over an exec channel. tar stores
   * symlinks as link entries (never -h): no recursive following, no directory
   * escape; empty directories and hierarchy are preserved. Non-zero exit or
   * mid-stream failure truncates the chunked response (fail-closed); the
   * stderr tail goes to the host log. Client abort closes the exec channel,
   * and servers kill the tar child on channel close — remote production stops.
   *
   * Path namespace: the SFTP view and the exec shell's filesystem view can
   * differ (chrooted/jailed SFTP servers). A one-shot `[ -d <abs> ]` exec probe
   * decides deterministically: absolute path when it exists in the shell
   * namespace (plain OpenSSH: SFTP paths are real paths), shell-cwd-relative
   * otherwise (jailed servers whose exec cwd is the SFTP root). Note the
   * inherent ambiguity when BOTH views exist (chrooted SFTP + same-named real
   * path): the absolute view wins; exec channels are not jailed anyway.
   * A failed tar with zero stdout still resolves before headers (JSON 502);
   * mid-stream failure truncates the chunked body (fail-closed).
   */
  async streamDownloadArchive(req, res, url, connectionId) {
    const remotePath = url.searchParams.get("path");
    if (remotePath === null || remotePath === "") {
      this.streamJson(res, 400, "bad-path", "path query parameter is required");
      return;
    }
    const format = url.searchParams.get("format") === "tar" ? "tar" : "tar.gz";
    const prepared = await this.streamPrepareSftp(res, connectionId);
    if (prepared === null) return;
    const attrs = await this.streamStat(res, prepared.sftp, remotePath);
    if (attrs === null) return;
    if ((attrs.mode & 0o170000) !== 0o040000) {
      this.streamJson(res, 400, "not-directory", `${remotePath}: archive download requires a directory`);
      return;
    }
    const normalized = remotePath.replace(/\/+$/u, "");
    const name = normalized.slice(normalized.lastIndexOf("/") + 1);
    const parent = normalized.slice(0, normalized.length - name.length) || "/";
    if (name === "" || name === "." || name === "..") {
      this.streamJson(res, 400, "bad-path", `${remotePath}: cannot archive this path`);
      return;
    }
    const relative = normalized.replace(/^\/+/u, "");
    const relParent = relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : ".";
    const relName = relative.slice(relative.lastIndexOf("/") + 1);
    // COPYFILE_DISABLE=1 keeps macOS bsdtar from adding AppleDouble (._*)
    // members; a harmless environment prefix on every other platform.
    const build = (par, nm) => `COPYFILE_DISABLE=1 tar -c${format === "tar.gz" ? "z" : ""}f - -C ${shellQuote(par)} ${shellQuote(nm)}`;
    const contentType = format === "tar.gz" ? "application/gzip" : "application/x-tar";
    // Deterministic namespace probe (one-shot exec): does the SFTP-absolute
    // path exist in the shell's filesystem view?
    const absoluteExists = await new Promise((resolve) => {
      prepared.connection.client.exec(`[ -d ${shellQuote(normalized)} ]`, { pty: false }, (error, probe) => {
        if (error) {
          resolve(false);
          return;
        }
        let code = null;
        probe.on("exit", (exitCode) => {
          code = exitCode;
        });
        probe.on("error", () => {});
        probe.on("close", () => resolve(code === 0));
        probe.resume();
      });
    });
    const attempt = absoluteExists
      ? { label: "absolute", command: build(parent, name) }
      : { label: "cwd-relative", command: build(relParent, relName) };
    const outcome = await this.streamArchiveExec(req, res, prepared.connection, attempt.command, remotePath, contentType);
    if (outcome.streamed) return; // headers owned by the attempt (finished, truncated, or client gone)
    this.streamJson(res, 502, "archive-failed", `${remotePath}: remote tar failed (${attempt.label}: exit=${outcome.code === null ? "?" : String(outcome.code)}${outcome.stderr ? ` stderr=${String(outcome.stderr).trim().slice(-300)}` : ""})`);
  }

  /**
   * Run one archive exec attempt. Resolves {streamed:true} once the attempt
   * owned the response (first stdout byte → 200 + manual forwarding), or
   * {streamed:false, code, stderr} when it failed with zero output (headers
   * untouched — caller may try the next candidate or reply a JSON error).
   */
  streamArchiveExec(req, res, connection, command, remotePath, contentType) {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (result) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      connection.client.exec(command, { pty: false }, (error, stream) => {
        if (error) {
          settle({ streamed: false, code: null, stderr: error.message });
          return;
        }
        let stderr = "";
        const scpStderrDecoder = createByteDecoder({ encoding: this.terminalEncoding() });
        let exit = null;
        let started = false;
        let broken = false;
        const teardown = () => {
          if (broken) return;
          broken = true;
          try { stream.destroy(); } catch {}
        };
        stream.stderr.on("data", (chunk) => {
          stderr = tailCapped(stderr + scpStderrDecoder.write(chunk), MAX_COMMAND_OUTPUT_BYTES);
        });
        // Flush the decoder when the channel ends: a character that was still
        // incomplete must not be dropped from the diagnostic text.
        const flushStderr = () => {
          const tail = scpStderrDecoder.end();
          if (tail !== "") stderr = tailCapped(stderr + tail, MAX_COMMAND_OUTPUT_BYTES);
          return stderr;
        };
        stream.on("exit", (code, signal) => {
          exit = { code, signal: signal ?? null };
        });
        res.on("close", () => {
          if (!res.writableEnded) teardown();
          settle({ streamed: true }); // client gone — nothing left to reply
        });
        stream.on("error", (streamError) => {
          this.ctx.logger.warn(new Error(`ssh-fleet archive stream failed: ${remotePath}: ${streamError.message}`));
          teardown();
          if (started && !res.writableEnded) res.destroy();
          settle(started ? { streamed: true } : { streamed: false, code: null, stderr: flushStderr() || streamError.message });
        });
        stream.on("data", (chunk) => {
          if (broken) return;
          if (!started) {
            if (res.destroyed || res.writableEnded) {
              teardown();
              settle({ streamed: true });
              return;
            }
            started = true;
            res.writeHead(200, {
              "content-type": contentType,
              "cache-control": "no-store, no-transform"
            });
            settle({ streamed: true });
          }
          if (!res.write(chunk)) stream.pause();
        });
        res.on("drain", () => {
          if (!broken) stream.resume();
        });
        stream.on("close", () => {
          if (broken) {
            settle({ streamed: true });
            return;
          }
          const code = exit === null ? 0 : exit.code;
          if (!started) {
            settle({ streamed: false, code: exit === null ? null : code, stderr: flushStderr() });
            return;
          }
          if (exit !== null && code !== 0) {
            // Truncated chunked body = fail-closed signal for a broken archive.
            this.ctx.logger.warn(new Error(`ssh-fleet archive exited ${String(code)}${exit.signal ? ` (${exit.signal})` : ""}: ${remotePath}: ${flushStderr().trim() || "no stderr"}`));
            broken = true;
            if (!res.writableEnded) res.destroy();
          } else if (!res.writableEnded) {
            res.end();
          }
          settle({ streamed: true });
        });
      });
    });
  }

  /** Open one non-interactive SCP channel on a live SSH connection. */
  async openScpChannel(connection, command) {
    if (!(await this.ensureAlive(connection))) {
      throw new Error(`connection "${connection.id}" is down and could not be re-established`);
    }
    return new Promise((resolve, reject) => {
      connection.client.exec(command, { pty: false }, (error, stream) => {
        if (error) reject(error);
        else {
          // SCP itself reports startup failures (not installed, exec denied)
          // on stderr rather than through the binary protocol channel.
          stream.scpStderr = "";
          const scpDecoder = createByteDecoder({ encoding: this.terminalEncoding() });
          stream.stderr?.on("data", (chunk) => {
            stream.scpStderr = tailCapped(stream.scpStderr + scpDecoder.write(chunk), MAX_COMMAND_OUTPUT_BYTES);
          });
          // Flush the decoder when the channel ends: a character that was
          // still incomplete must not be dropped from the diagnostic text.
          const flushScpStderr = () => {
            const tail = scpDecoder.end();
            if (tail !== "") stream.scpStderr = tailCapped(stream.scpStderr + tail, MAX_COMMAND_OUTPUT_BYTES);
            return stream.scpStderr;
          };
          stream.on("close", () => { flushScpStderr(); });
          stream.on("exit", () => { flushScpStderr(); });
          resolve(stream);
        }
      });
    });
  }

  /** Download one file through SCP when the SSH server has no SFTP subsystem. */
  async scpReadFile(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const maxBytes = request.maxBytes ?? MAX_FILE_READ_BYTES;
    let stream;
    try {
      stream = await this.openScpChannel(selected.connection, scpCommand("f", request.path));
      const result = await scpDownload(stream, maxBytes);
      return {
        ok: true,
        value: { path: request.path, data: result.data.toString("base64"), truncated: result.truncated, bytes: result.bytes }
      };
    } catch (error) {
      return { ok: false, error: fail("scp-read-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    }
  }

  /** Upload one file through SCP when the SSH server has no SFTP subsystem. */
  async scpWriteFile(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    let stream;
    try {
      const data = Buffer.from(request.data, "base64");
      stream = await this.openScpChannel(selected.connection, scpCommand("t", request.path));
      const result = await scpUpload(stream, request.path, data);
      return { ok: true, value: { path: request.path, bytes: result.bytes } };
    } catch (error) {
      return { ok: false, error: fail("scp-write-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    }
  }

  /**
   * Agent-tool SCP upload: one local regular file streamed straight to disk on
   * the wire (no heap buffering). Connection resolves through the per-agent
   * routing — explicit, pinned, or the caller's own default — exactly like
   * executeCommand, so a foreign connection answers with borrow-required.
   */
  async scpUploadTool(request) {
    const selected = await this.resolveCallConnection(request, request?.agentKey ?? null);
    if (!selected.ok) return selected;
    let stream;
    try {
      stream = await this.openScpChannel(selected.connection, scpCommand("t", request.remotePath));
      const result = await scpUploadFromFile(stream, request.localPath, request.remotePath);
      return {
        ok: true,
        value: { connectionId: selected.connectionId, host: selected.connection.host, remotePath: request.remotePath, bytes: result.bytes }
      };
    } catch (error) {
      return { ok: false, error: fail("scp-upload-failed", `${request.remotePath}: ${stream?.scpStderr?.trim() || error.message}`) };
    } finally {
      try { stream?.close(); } catch { /* already gone */ }
    }
  }

  /** Agent-tool SCP download: one remote file streamed straight to local disk. */
  async scpDownloadTool(request) {
    const selected = await this.resolveCallConnection(request, request?.agentKey ?? null);
    if (!selected.ok) return selected;
    let stream;
    try {
      stream = await this.openScpChannel(selected.connection, scpCommand("f", request.remotePath));
      const result = await scpDownloadToFile(stream, request.remotePath, request.localPath, { maxBytes: request.maxBytes });
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          remotePath: request.remotePath,
          localPath: request.localPath,
          bytes: result.bytes
        }
      };
    } catch (error) {
      return { ok: false, error: fail("scp-download-failed", `${request.remotePath}: ${stream?.scpStderr?.trim() || error.message}`) };
    } finally {
      try { stream?.close(); } catch { /* already gone */ }
    }
  }

  /** Create a remote directory (mkdir -p semantics via mkdir + stat). */
  async sftpMkdir(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      await new Promise((resolve, reject) => {
        sftp.sftp.mkdir(request.path, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { path: request.path } };
    } catch (error) {
      return { ok: false, error: fail("sftp-mkdir-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Delete a remote file (or empty directory). */
  async sftpDelete(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const isDir = await new Promise((resolve, reject) => {
        sftp.sftp.stat(request.path, (error, attrs) => {
          if (error) reject(error);
          else resolve((attrs.mode & 0o170000) === 0o040000);
        });
      });
      await new Promise((resolve, reject) => {
        const fn = isDir ? sftp.sftp.rmdir : sftp.sftp.unlink;
        fn.call(sftp.sftp, request.path, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { path: request.path, isDirectory: isDir } };
    } catch (error) {
      return { ok: false, error: fail("sftp-delete-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Bound a remote SFTP operation without assuming the server will reply. */
  async sftpDeadline(operation) {
    const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SFTP operation timed out after ${timeoutMs} ms`)), timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }

  /** Move a single approved target to a unique trash path using SFTP, without a shell. */
  async moveSftpToTrash(connectionId, path, agentKey = null) {
    const selected = this.resolveConnection(connectionId, agentKey);
    if (!selected.ok) return selected;
    let trashPath;
    let renameStarted = false;
    try {
      const prepared = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!prepared.ok) return prepared;
      const home = await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.realpath(".", cb)));
      if (typeof home !== "string" || !(home.startsWith("/") || /^[A-Za-z]:\//.test(home))) throw new Error("SFTP home directory is not an absolute path");
      if (typeof path !== "string" || !path || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error("Use an SFTP path with forward slashes and no control characters");
      const trashDir = joinRemotePath(home, ".dsh-trash");
      const canonicalHome = posix.resolve("/", home).toLowerCase();
      const source = (/^[A-Za-z]:\//.test(path) ? posix.resolve("/", path) : posix.resolve(canonicalHome, path)).toLowerCase();
      const trash = posix.resolve("/", trashDir).toLowerCase();
      if (source === "/" || source === canonicalHome || trash === source || trash.startsWith(`${source}/`) || source.startsWith(`${trash}/`)) {
        throw new Error("Refusing to move the home directory, its parent, or the trash itself");
      }
      await this.sftpDeadline(this.ensureRemoteDir(prepared, trashDir));
      const label = encodeURIComponent(posix.basename(path)).slice(0, 80) || "item";
      trashPath = joinRemotePath(trashDir, `${label}-${randomUUID()}`);
      renameStarted = true;
      await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.rename(path, trashPath, cb)));
      return { ok: true, value: { trashPath } };
    } catch (error) {
      const outcome = renameStarted ? `; outcome may be unknown, check both ${path} and ${trashPath} before retrying` : "";
      return { ok: false, error: fail("sftp-trash-failed", `Could not confirm remote trash move: ${error.message}${outcome}`) };
    }
  }

  /** Rename a remote file or directory. */
  async sftpRename(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      await new Promise((resolve, reject) => {
        sftp.sftp.rename(request.from, request.to, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return { ok: true, value: { from: request.from, to: request.to } };
    } catch (error) {
      return { ok: false, error: fail("sftp-rename-failed", `${request.from} -> ${request.to}: ${error.message}`) };
    }
  }

  // ── Directory batch transfer (SFTP) ────────────────────────────────────────
  // Scheduling policy lives in sftp-dir.js: small files in a bounded pool of
  // 6, files over 512 KiB one at a time, monotone counters, per-file failures
  // collected instead of fatal. These methods only implement the I/O.

  /** Promisified one-shot sftp callback op. */
  sftpCall(sftp, fn) {
    return new Promise((resolve, reject) => fn((error, value) => (error ? reject(error) : resolve(value))));
  }

  /** mkdir -p over SFTP: create each missing segment, verify with stat. */
  async ensureRemoteDir(sftp, dir) {
    if (dir === "/" || dir === "") return;
    try {
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
      return;
    } catch {
      // Fall through: the directory may already exist, or the parent may be
      // missing — stat decides, recursion creates the parent chain.
    }
    try {
      const attrs = await this.sftpCall(sftp, (cb) => sftp.sftp.stat(dir, cb));
      if ((attrs.mode & 0o170000) === 0o040000) return;
      throw new Error(`${dir} exists and is not a directory`);
    } catch (error) {
      if (/not a directory/.test(error.message)) throw error;
      const { parent } = splitRemotePath(dir);
      await this.ensureRemoteDir(sftp, parent);
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
    }
  }

  /** Pipe one directory-transfer file with cancellation, an idle deadline, and partial-file cleanup. */
  async pipeSftpFile(source, target, signal, cleanupPartial) {
    const controller = new AbortController();
    let timer;
    const abortFromCaller = () => controller.abort(signal.reason ?? new Error("SFTP directory transfer cancelled"));
    const resetIdleTimer = () => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(`SFTP file transfer made no progress for ${SFTP_DIR_FILE_IDLE_TIMEOUT_MS} ms`)), SFTP_DIR_FILE_IDLE_TIMEOUT_MS);
      timer.unref?.();
    };
    const onProgress = () => resetIdleTimer();
    source.on("data", onProgress);
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    resetIdleTimer();
    if (signal?.aborted) abortFromCaller();
    try {
      await streamPipeline(source, target, { signal: controller.signal });
    } catch (error) {
      source.destroy();
      target.destroy();
      if (controller.signal.aborted) {
        const reason = controller.signal.reason instanceof Error ? controller.signal.reason : error;
        try { await cleanupPartial(); } catch (cleanupError) {
          throw new AggregateError([reason, cleanupError], `SFTP transfer cancelled but partial-file cleanup failed: ${cleanupError.message}`);
        }
        throw reason;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      source.removeListener("data", onProgress);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  /** Remove a temporary remote upload without waiting forever on a dead server. */
  removeSftpPartial(sftp, path) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`cleanup timed out for ${path}`)), 2000);
      timer.unref?.();
      try {
        sftp.sftp.unlink(path, (error) => {
          clearTimeout(timer);
          if (error && error.code !== 2 && error.code !== "ENOENT") reject(error);
          else resolve();
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /** Upload through a unique sibling file, then commit only a completed transfer. */
  async sftpUploadFile(sftp, localFile, remoteFile, signal, connection) {
    const partial = `${remoteFile}.dsh-upload-${randomUUID()}.tmp`;
    try {
      const { size } = await fsStat(localFile);
      if ((size >= 256 * 1024 || hasInteractiveTerminal(connection)) && ["open", "write", "close"].every((method) => typeof sftp.sftp[method] === "function")) {
        await uploadPipeline(sftp.sftp, localFile, partial, {
          signal,
          ...(hasInteractiveTerminal(connection) ? { window: 4 } : {}),
          scheduleWrite: (write) => scheduleUploadWrite(connection, signal, () => this.sftpDeadline(write()))
        });
      } else {
        const source = createReadStream(localFile);
        const target = sftp.sftp.createWriteStream(partial);
        await this.pipeSftpFile(source, target, signal, () => {});
      }
      if (signal?.aborted) throw signal.reason ?? new Error("SFTP directory transfer cancelled");
      if (typeof sftp.sftp.ext_openssh_rename === "function") {
        try {
          await this.sftpCall(sftp, (cb) => sftp.sftp.ext_openssh_rename(partial, remoteFile, cb));
          return;
        } catch (error) {
          if (error.message !== "Server does not support this extended request") throw error;
        }
      }
      await this.sftpCall(sftp, (cb) => sftp.sftp.rename(partial, remoteFile, cb));
    } catch (error) {
      // A failed commit or cancellation leaves only our unique sibling file.
      try { await this.removeSftpPartial(sftp, partial); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `SFTP upload failed and partial-file cleanup failed: ${cleanupError.message}`);
      }
      throw error;
    }
  }

  /** Agent upload: a unique remote partial and a verified in-memory checkpoint. */
  async sftpUploadLocalFile(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tasks = this.transferTasks;
    try { await tasks.load(); } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
    tasks.attach(selected.connectionId ?? conn.id, conn);
    const previous = request.resumeId ? tasks.entries.get(request.resumeId) : null;
    if (request.resumeId && (!previous || previous.connectionId !== conn.id || previous.source !== request.localPath || previous.target !== request.remotePath || previous.status === "running" || previous.status === "done")) {
      return { ok: false, error: fail("sftp-resume-invalid", t("断点续传任务不存在、已在运行，或与源/目标不匹配")) };
    }
    const task = previous ?? tasks.start({ connectionId: conn.id, identity: transferConnectionIdentity(conn), source: request.localPath, target: request.remotePath, partial: `${request.remotePath}.dsh-upload-${randomUUID()}.tmp`, total: 0, digest: "", checkpoint: 0 });
    if (previous) { task.status = "running"; task.error = ""; task.controller = new AbortController(); tasks.ownedIds.add(task.id); }
    const signal = task.controller.signal;
    const relay = () => task.controller.abort(request.signal?.reason);
    if (request.signal?.aborted) relay();
    else request.signal?.addEventListener("abort", relay, { once: true });
    const initialCheckpoint = task.checkpoint;
    try {
      const stat = await fsStat(task.source);
      if (!stat.isFile()) throw new Error("Source is not a file");
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("Source file size is unsupported");
      if (previous && stat.size !== task.total) throw new Error("Source file size changed; resume refused");
      task.total = stat.size;
      const digest = await hashTransferStream(createReadStream(task.source), signal);
      if (previous && task.digest && digest !== task.digest) throw new Error("Source file changed; resume refused");
      task.digest = digest;
      if (tasks.journalPath && !task.identity) throw new Error("Cannot record the transfer safely without the server identity");
      await tasks.persist();
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.assertRemoteWorkspaceTarget(conn, request.remoteWorkspaceRoot, task.target);
        await this.assertRemoteWorkspaceTarget(conn, request.remoteWorkspaceRoot, task.partial);
      }
      let attempts = 0;
      for (;;) {
        if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
        const prepared = await this.requireSftp(conn);
        if (!prepared.ok) throw new Error(prepared.error.message);
        const sftp = prepared.sftp;
        // statvfs is optional and does not require an SSH shell. Unsupported
        // servers keep working; a responsive insufficient-space result fails early.
        if (task.checkpoint === 0 && typeof sftp.ext_openssh_statvfs === "function") {
          let stats;
          let timer;
          try {
            const parent = splitRemotePath(task.target).parent || "/";
            stats = await Promise.race([
              this.sftpCall(prepared, (cb) => sftp.ext_openssh_statvfs(parent, cb)),
              new Promise((resolve) => { timer = setTimeout(resolve, 2000); })
            ]);
          } catch { /* Extension unavailable: let the write report real errors. */ }
          finally { clearTimeout(timer); }
          const available = Number(stats?.f_bavail) * Number(stats?.f_frsize);
          if (Number(stats?.f_frsize) > 0 && Number.isFinite(available) && available < task.total) throw new Error(`Remote disk has ${available} bytes available; ${task.total} required`);
        }
        if (task.checkpoint > 0) {
          const remoteStat = await this.sftpCall(prepared, (cb) => sftp.stat(task.partial, cb));
          if (remoteStat.size < task.checkpoint) throw new Error("Remote partial is shorter than the checkpoint; resume refused");
          const localPrefix = await hashTransferStream(createReadStream(task.source, { start: 0, end: task.checkpoint - 1 }), signal);
          const remotePrefix = await hashTransferStream(sftp.createReadStream(task.partial, { start: 0, end: task.checkpoint - 1 }), signal);
          if (localPrefix !== remotePrefix) throw new Error("Remote partial does not match the source; resume refused");
        }
        try {
          await uploadPipeline(sftp, task.source, task.partial, {
            signal,
            start: task.checkpoint,
            ...(hasInteractiveTerminal(conn) ? { window: 4 } : {}),
            onProgress: (sent) => { task.checkpoint = sent; task.sent = sent; },
            scheduleWrite: (write) => scheduleUploadWrite(conn, signal, () => this.sftpDeadline(write()))
          });
          if (await hashTransferStream(createReadStream(task.source), signal) !== task.digest) throw new Error("Source file changed during upload; commit refused");
          const remoteDigest = await readRemoteUploadDigest(conn.client, sftp, task.partial, {
            signal,
            timeoutMs: Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000)
          });
          const verifiedDigest = remoteDigest ?? await hashTransferStream(sftp.createReadStream(task.partial), signal);
          if (verifiedDigest !== task.digest) throw new Error("Remote file verification failed; commit refused");
          if (signal.aborted) throw signal.reason ?? new Error("Upload cancelled");
          if (typeof sftp.ext_openssh_rename === "function") {
            try { await this.sftpCall(prepared, (cb) => sftp.ext_openssh_rename(task.partial, task.target, cb)); }
            catch (error) {
              if (error.message !== "Server does not support this extended request") throw error;
              await this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb));
            }
          } else await this.sftpCall(prepared, (cb) => sftp.rename(task.partial, task.target, cb));
          task.status = "done";
          task.sent = task.total;
          return { ok: true, value: { taskId: task.id, source: task.source, target: task.target, bytes: task.total, resumed: initialCheckpoint > 0 || attempts > 0, startOffset: initialCheckpoint } };
        } catch (error) {
          if (signal.aborted || !conn.dead || attempts >= 3) throw error;
          attempts += 1;
          if (!(await this.ensureAlive(conn))) throw error;
        }
      }
    } catch (error) {
      task.status = signal.aborted ? "cancelled" : "failed";
      task.error = error.message;
      return { ok: false, error: fail(signal.aborted ? "sftp-upload-cancelled" : "sftp-upload-failed", `${error.message} (task ${task.id})`) };
    } finally {
      request.signal?.removeEventListener("abort", relay);
      tasks.prune();
      try { await tasks.persist(); } catch (error) { try { console.warn("[dsh-ssh-fleet] Could not save transfer journal:", error.message); } catch {} }
      tasks.releaseIfIdle();
    }
  }

  async sftpTransferList(request) {
    try {
      await this.transferTasks.load();
      this.transferTasks.attach(request.connectionId, this.connections?.get(request.connectionId));
      return { ok: true, value: { transfers: this.transferTasks.list(request.connectionId) } };
    } catch (error) { return { ok: false, error: fail("sftp-transfer-journal", error.message) }; }
  }

  async sftpTransferDiscard(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    let claimedTask;
    let candidate;
    try {
      await this.transferTasks.load();
      this.transferTasks.attach(selected.connectionId, selected.connection);
      const task = this.transferTasks.entries.get(request.id);
      if (!task || task.connectionId !== selected.connectionId || task.status === "running" || task.status === "done") return { ok: false, error: fail("sftp-transfer-invalid", t("传输任务不存在、正在进行，或属于另一台服务器")) };
      const suffix = task.partial.startsWith(`${task.target}.dsh-upload-`) ? task.partial.slice(`${task.target}.dsh-upload-`.length) : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(suffix)) return { ok: false, error: fail("sftp-transfer-invalid", t("拒绝删除无法识别的残留分片路径")) };
      candidate = task;
      task.status = "running";
      this.transferTasks.ownedIds.add(task.id);
      await this.transferTasks.persist();
      claimedTask = task;
      const sftp = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!sftp.ok) throw new Error(sftp.error.message);
      await this.removeSftpPartial(sftp, task.partial);
      this.transferTasks.removedIds.add(task.id);
      this.transferTasks.ownedIds.delete(task.id);
      await this.transferTasks.persist();
      this.transferTasks.entries.delete(task.id);
      return { ok: true, value: { discarded: true } };
    } catch (error) {
      if (claimedTask) {
        claimedTask.status = "failed";
        this.transferTasks.removedIds.delete(claimedTask.id);
        this.transferTasks.ownedIds.add(claimedTask.id);
        try { await this.transferTasks.persist(); } catch {}
      } else if (candidate) {
        candidate.status = "failed";
        this.transferTasks.ownedIds.delete(candidate.id);
      }
      return { ok: false, error: fail("sftp-transfer-discard-failed", error.message) };
    }
  }

  sftpTransferCancel(request) {
    return { ok: true, value: { cancelled: this.transferTasks.cancel(request.id, request.connectionId) } };
  }

  /** Download one remote SFTP file into a local write stream. */
  sftpDownloadFile(sftp, remoteFile, localFile, signal) {
    const source = sftp.sftp.createReadStream(remoteFile);
    const target = createWriteStream(localFile);
    return this.pipeSftpFile(source, target, signal, async () => {
      try { await fsUnlink(localFile); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    });
  }

  /** Recursively list a remote directory; returns [{ rel, path, size, isDirectory }]. */
  async walkRemoteDir(sftp, root, base = root, out = []) {
    const entries = await this.sftpCall(sftp, (cb) => sftp.sftp.readdir(root, cb));
    for (const entry of entries) {
      const path = joinRemotePath(root, entry.filename);
      const rel = relativePath(base, path).split("\\").join("/");
      const isDirectory = (entry.attrs.mode & 0o170000) === 0o040000;
      if (isDirectory) {
        out.push({ rel, path, size: 0, isDirectory: true });
        await this.walkRemoteDir(sftp, path, base, out);
      } else {
        out.push({ rel, path, size: entry.attrs.size ?? 0, isDirectory: false });
      }
    }
    return out;
  }

  /**
   * Upload a local directory tree over SFTP. Small files transfer in a
   * bounded pool; large files one at a time; per-file failures are reported
   * in the result instead of aborting the batch.
   */
  async sftpUploadDir(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const { localPath, remotePath } = request;
    try {
      const rootStat = await fsStat(localPath);
      if (!rootStat.isDirectory()) {
        return { ok: false, error: fail("sftp-upload-dir-failed", `${localPath} is not a directory`) };
      }
      const entries = [];
      const walk = async (dir) => {
        for (const entry of await fsReaddir(dir, { withFileTypes: true })) {
          const full = joinPath(dir, entry.filename ?? entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            const { size } = await fsStat(full);
            entries.push({ full, size });
          }
        }
      };
      await walk(localPath);
      const tasks = entries.map(({ full, size }) => {
        const rel = relativePath(localPath, full).split("\\").join("/");
        const destination = joinRemotePath(remotePath, rel);
        return {
          path: rel,
          size,
          run: (signal) => this.sftpUploadFile(sftp, full, destination, signal, selected.connection)
        };
      });
      // Every ancestor directory of every file, deduplicated, created shallow
      // first so each mkdir sees its parent already in place.
      const remoteDirs = new Set();
      for (const task of tasks) {
        let dir = dirnamePath(task.path).split("\\").join("/");
        while (dir !== "." && dir !== "/" && dir !== "") {
          remoteDirs.add(dir);
          dir = dirnamePath(dir);
        }
      }
      const sortedDirs = [...remoteDirs].sort((a, b) => a.length - b.length);
      if (request.remoteWorkspaceRoot !== undefined) {
        // Validate every destination before the first mkdir/write. Checking
        // only the selected root misses a pre-existing remote symlink such as
        // `root/vendor -> /etc`, which could redirect a nested upload outside
        // the binding. Individual transfer steps can still fail later, but an
        // unsafe tree never starts transferring.
        await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, remotePath);
        for (const dir of sortedDirs) {
          await this.assertRemoteWorkspaceTarget(
            selected.connection,
            request.remoteWorkspaceRoot,
            joinRemotePath(remotePath, dir)
          );
        }
        for (const task of tasks) {
          await this.assertRemoteWorkspaceTarget(
            selected.connection,
            request.remoteWorkspaceRoot,
            joinRemotePath(remotePath, task.path)
          );
        }
      }
      if (request.remoteWorkspaceRoot !== undefined) {
        await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, remotePath);
      }
      await this.ensureRemoteDir(sftp, remotePath);
      for (const dir of sortedDirs) {
        const destination = joinRemotePath(remotePath, dir);
        if (request.remoteWorkspaceRoot !== undefined) {
          await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, destination);
        }
        await this.ensureRemoteDir(sftp, destination);
      }
      if (request.remoteWorkspaceRoot !== undefined) {
        for (const task of tasks) {
          const destination = joinRemotePath(remotePath, task.path);
          const originalRun = task.run;
          task.run = async (signal) => {
            await this.assertRemoteWorkspaceTarget(selected.connection, request.remoteWorkspaceRoot, destination);
            await originalRun(signal);
          };
        }
      }
      const { files, bytes, failures } = await runTransferTasks(tasks, { signal: request.signal });
      return {
        ok: true,
        value: { source: localPath, target: remotePath, directories: remoteDirs.size + 1, files, bytes, failed: failures }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-upload-dir-failed", `${localPath} -> ${remotePath}: ${error.message}`) };
    }
  }

  /**
   * Download a remote directory tree over SFTP with the same scheduling
   * policy as sftpUploadDir.
   */
  async sftpDownloadDir(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const { remotePath, localPath } = request;
    try {
      const rootAttrs = await this.sftpCall(sftp, (cb) => sftp.sftp.stat(remotePath, cb));
      if ((rootAttrs.mode & 0o170000) !== 0o040000) {
        return { ok: false, error: fail("sftp-download-dir-failed", `${remotePath} is not a directory`) };
      }
      await fsMkdir(localPath, { recursive: true });
      const entries = await this.walkRemoteDir(sftp, remotePath);
      const directories = entries.filter((e) => e.isDirectory).length;
      for (const dir of entries.filter((e) => e.isDirectory)) {
        await fsMkdir(joinPath(localPath, dir.rel), { recursive: true });
      }
      const tasks = entries.filter((e) => !e.isDirectory).map((entry) => ({
        path: entry.rel,
        size: entry.size,
        run: async (signal) => {
          const local = joinPath(localPath, entry.rel);
          await fsMkdir(dirnamePath(local), { recursive: true });
          await this.sftpDownloadFile(sftp, entry.path, local, signal);
        }
      }));
      const { files, bytes, failures } = await runTransferTasks(tasks, { signal: request.signal });
      return {
        ok: true,
        value: { source: remotePath, target: localPath, directories: directories + 1, files, bytes, failed: failures }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-download-dir-failed", `${remotePath} -> ${localPath}: ${error.message}`) };
    }
  }

  // ── Port forwarding (tunnels) ──────────────────────────────────────────────

  /**
   * Start a local port forward: the DSH host listens on bindAddr:bindPort and
   * forwards connections through the SSH connection to remoteHost:remotePort
   * (ssh2 Client.forwardOut semantics). Returns the assigned local endpoint.
   */
  async tunnelStartLocal(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    const net = await import("node:net");
    // The tunnel record is created before the server so the accept callback
    // can track forward failures on it (degraded-tunnel self-shutdown below).
    const tunnelRecord = {
      id: tunnelId,
      kind: "local",
      bindAddr,
      bindPort,
      remoteHost: request.remoteHost,
      remotePort: request.remotePort,
      // Who opened it (0.6.4): a completed revocation closes the tunnels
      // its borrower opened; the panel's own tunnels carry null.
      openedByAgent: isAgentKey(request.agentKey) ? request.agentKey : null,
      server: null,
      active: true,
      forwardFailures: 0,
      lastForwardError: null,
      degradedReason: null
    };
    try {
      const server = net.createServer((socket) => this.localTunnelAccept(conn, tunnelRecord, bindAddr, bindPort, request.remoteHost, request.remotePort, socket));
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, bindAddr, () => resolve());
      });
      // Post-listen errors (EMFILE on accept storms etc.) must still land on
      // a listener: an 'error' with zero listeners crashes the DSH process.
      server.on("error", () => {});
      const address = server.address();
      const actualPort = typeof address === "object" && address !== null ? address.port : bindPort;
      tunnelRecord.bindPort = actualPort;
      tunnelRecord.server = server;
      conn.tunnels.set(tunnelId, tunnelRecord);
      return {
        ok: true,
        value: {
          tunnelId,
          kind: "local",
          bindAddr,
          bindPort: actualPort,
          remoteHost: request.remoteHost,
          remotePort: request.remotePort,
          // The listener belongs to THIS process (ssh2 tunnels are in-process).
          // Agents tracing a half-dead port have killed this pid believing it
          // a leftover ssh.exe — that kills the whole DSH host. Say it loud.
          listenerPid: process.pid,
          listenerNote: t(`本地监听由 DSH 主进程（pid ${process.pid}）持有——这是正常现象，绝不要 Stop-Process/kill 该 pid（等于终止整个 DSH）。隧道异常请用 tunnel_stop 释放，连接丢失后 fleet 会自动重建监听。`)
        }
      };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", `local ${bindAddr}:${bindPort} -> ${request.remoteHost}:${request.remotePort}: ${error.message}`) };
    }
  }

  /**
   * Start a remote port forward: connections to remoteHost:remotePort on the
   * server are forwarded back through the SSH connection to bindAddr:bindPort
   * on the DSH host (ssh2 Client.forwardIn). Requires the server's sshd to
   * allow remote forwards (AllowTcpForwarding); typically needs root or a
   * GatewayPorts-capable sshd.
   */
  async tunnelStartRemote(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    try {
      await new Promise((resolve, reject) => {
        conn.client.forwardIn(bindAddr, bindPort, (error, port) => {
          if (error) reject(error);
          else resolve(port);
        });
      });
      // Bridge every accepted remote connection to the local target.
      const bridge = (info, accept) => {
        if (info.destIP !== bindAddr || info.destPort !== bindPort) return;
        const stream = accept();
        const socket = net.connect(request.targetPort, request.targetHost);
        socket.on("error", () => stream.destroy());
        stream.on("error", () => socket.destroy());
        stream.pipe(socket).pipe(stream);
      };
      conn.client.prependListener("tcp connection", bridge);
      const bridgeInfo = { kind: "remote", bindAddr, bindPort, bridge };
      conn.tunnels.set(tunnelId, {
        id: tunnelId,
        kind: "remote",
        openedByAgent: isAgentKey(request.agentKey) ? request.agentKey : null,
        bindAddr,
        bindPort,
        remoteHost: request.remoteHost,
        remotePort: request.remotePort,
        targetHost: request.targetHost,
        targetPort: request.targetPort,
        active: true,
        bridgeInfo
      });
      return {
        ok: true,
        value: {
          tunnelId,
          kind: "remote",
          bindAddr,
          bindPort,
          remoteHost: request.remoteHost,
          remotePort: request.remotePort,
          targetHost: request.targetHost,
          targetPort: request.targetPort
        }
      };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", `remote ${bindAddr}:${bindPort}: ${error.message}`) };
    }
  }

  /** Stop a tunnel by id. */
  /**
   * Dynamic SOCKS5 forwarding (the `ssh -D` equivalent): one local listener
   * whose clients choose the destination per connection; each chosen address
   * is opened as a fresh channel on the SSH connection, so the client reaches
   * whatever that server can reach.
   */
  async tunnelStartDynamic(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = request.bindAddr ?? "127.0.0.1";
    const bindPort = request.bindPort ?? 0;
    const net = await import("node:net");
    const record = { id: tunnelId, kind: "dynamic", bindAddr, bindPort, active: true, connections: 0, openedByAgent: isAgentKey(request.agentKey) ? request.agentKey : null };
    try {
      const server = net.createServer((socket) => {
        record.connections += 1;
        attachSocks5(socket, {
          // forwardOut throws synchronously ('Not connected') once the
          // transport is gone (#32); routed through the callback it becomes
          // an ordinary SOCKS failure reply instead of a host crash.
          forwardOut: (host, port, callback) => {
            try {
              conn.client.forwardOut("127.0.0.1", 0, host, port, callback);
            } catch (error) {
              callback(error);
            }
          },
          onClose: () => { record.connections = Math.max(0, record.connections - 1); }
        });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, bindAddr, () => resolve());
      });
      // Post-listen errors must not crash the host (see tunnelStartLocal).
      server.on("error", () => {});
      const address = server.address();
      record.bindPort = typeof address === "object" && address !== null ? address.port : bindPort;
      record.server = server;
      conn.tunnels.set(tunnelId, record);
      return { ok: true, value: { tunnelId, kind: "dynamic", bindAddr, bindPort: record.bindPort, listenerPid: process.pid, listenerNote: t(`本地监听由 DSH 主进程（pid ${process.pid}）持有——绝不要 kill 该 pid（等于终止整个 DSH）。`) } };
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", error.message) };
    }
  }

  /**
   * Shared accept handler for local tunnels (tunnelStartLocal and the
   * post-reconnect listener rebuild): one late accept after the transport
   * died must only cost this socket, never the host process. Two guards:
   * 1. ssh2's forwardOut THROWS synchronously ('Not connected') when the
   *    underlying socket is gone instead of reporting through the callback —
   *    uncaught, that throw escapes this event callback and crashes DSH
   *    (#32). The lifecycle paths now close the listener, but accepts already
   *    in flight when a connection drops can still race in here, so every
   *    call site catches.
   * 2. pipe() installs no error handlers: an 'error' event with zero
   *    listeners throws (ECONNRESET from a reset local client is the classic
   *    Windows case, #32). Each side tears the other down.
   *
   * Degraded-tunnel self-shutdown: when the transport is gone (or the server
   * refuses forwarding, e.g. AllowTcpForwarding no), every accept fails and
   * the port lingers as a half-dead listener. Callers then hunt for "the
   * process holding the port" — which is THIS host process, and killing it
   * kills DSH. After TUNNEL_FORWARD_FAILURE_LIMIT consecutive rejections the
   * listener closes itself, the port is released, and the reason is recorded
   * for tunnel_list to surface.
   */
  localTunnelAccept(conn, record, bindAddr, bindPort, remoteHost, remotePort, socket) {
    if (conn.dead || conn.closing) {
      socket.destroy();
      return;
    }
    const noteFailure = (message) => {
      record.forwardFailures = (record.forwardFailures ?? 0) + 1;
      record.lastForwardError = message;
      if (record.forwardFailures >= TUNNEL_FORWARD_FAILURE_LIMIT && record.server) {
        record.degradedReason = t(`数据面连续 ${record.forwardFailures} 次转发失败，监听已自动关闭以免留下半死端口。最后一次失败：${message}`);
        record.active = false;
        this.log(`SSH tunnel ${record.id} (${record.bindAddr}:${record.bindPort} -> ${remoteHost}:${remotePort}) degraded: ${message} — shutting down its listener.`);
        try { record.server.close(() => {}); } catch {}
      }
    };
    try {
      conn.client.forwardOut(bindAddr, bindPort, remoteHost, remotePort, (error, channel) => {
        // A channel arriving for a socket that is already gone is
        // discarded instead of piped into a dead object.
        if (error || socket.destroyed) {
          socket.destroy();
          channel?.destroy?.();
          if (error) noteFailure(error.message);
          return;
        }
        record.forwardFailures = 0;
        record.lastForwardError = null;
        channel.on("error", () => socket.destroy());
        socket.on("error", () => channel.destroy());
        socket.pipe(channel).pipe(socket);
      });
    } catch (error) {
      socket.destroy();
      noteFailure(`transport already closed (synchronous throw: ${error.message})`);
    }
  }

  /**
   * Recreate the listener of a local tunnel after the transport came back.
   * Transport loss closed the old server (closeConnectionTunnels); without
   * this the tunnel entry stays active=true with no port — or worse, an
   * operator re-running tunnel_start hits the old entry. A port still parked
   * in TIME_WAIT is owned by the OS, not by any process we may touch: an
   * EADDRINUSE surfaces honestly as a degradedReason instead of anyone
   * killing the holder process (which would be DSH itself).
   */
  async recreateLocalTunnelListener(conn, tunnel) {
    if (tunnel.server) {
      try { tunnel.server.close(() => {}); } catch {}
      tunnel.server = null;
    }
    const net = await import("node:net");
    const server = net.createServer((socket) => this.localTunnelAccept(conn, tunnel, tunnel.bindAddr, tunnel.bindPort, tunnel.remoteHost, tunnel.remotePort, socket));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(tunnel.bindPort, tunnel.bindAddr, () => resolve());
    });
    server.on("error", () => {});
    const address = server.address();
    tunnel.bindPort = typeof address === "object" && address !== null ? address.port : tunnel.bindPort;
    tunnel.server = server;
    tunnel.active = true;
    tunnel.forwardFailures = 0;
    tunnel.lastForwardError = null;
    tunnel.degradedReason = null;
    this.log(`SSH tunnel ${tunnel.id} (${tunnel.bindAddr}:${tunnel.bindPort} -> ${tunnel.remoteHost}:${tunnel.remotePort}) listener rebuilt after reconnect.`);
  }

  /**
   * Recreate the listener of a dynamic (SOCKS5) tunnel after the transport
   * came back — same rationale as recreateLocalTunnelListener.
   */
  async recreateDynamicTunnelListener(conn, tunnel) {
    if (tunnel.server) {
      try { tunnel.server.close(() => {}); } catch {}
      tunnel.server = null;
    }
    const net = await import("node:net");
    const fresh = { id: tunnel.id, kind: "dynamic", bindAddr: tunnel.bindAddr, bindPort: tunnel.bindPort, active: true, connections: 0, openedByAgent: tunnel.openedByAgent ?? null };
    const server = net.createServer((socket) => {
      fresh.connections += 1;
      attachSocks5(socket, {
        // forwardOut throws synchronously ('Not connected') once the
        // transport is gone (#32); routed through the callback it becomes
        // an ordinary SOCKS failure reply instead of a host crash.
        forwardOut: (host, port, callback) => {
          try {
            conn.client.forwardOut("127.0.0.1", 0, host, port, callback);
          } catch (error) {
            callback(error);
          }
        },
        onClose: () => { fresh.connections = Math.max(0, fresh.connections - 1); }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(tunnel.bindPort, tunnel.bindAddr, () => resolve());
    });
    server.on("error", () => {});
    const address = server.address();
    fresh.bindPort = typeof address === "object" && address !== null ? address.port : tunnel.bindPort;
    fresh.server = server;
    // Same tunnel id, swapped internals — callers holding the id keep working.
    conn.tunnels.set(tunnel.id, fresh);
  }

  async tunnelStop(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tunnel = conn.tunnels.get(request.tunnelId);
    if (tunnel === void 0) return { ok: false, error: fail("no-tunnel", `tunnel "${request.tunnelId}" does not exist on this connection`) };
    try {
      await this.closeTunnelRecord(conn, tunnel);
      conn.tunnels.delete(request.tunnelId);
      return { ok: true, value: { tunnelId: request.tunnelId, stopped: true } };
    } catch (error) {
      return { ok: false, error: fail("tunnel-stop-failed", error.message) };
    }
  }

  /**
   * Close one tunnel's listener or remote forward — shared by tunnelStop and
   * the revocation cleanup (0.6.4). A listening server that still has live
   * forwarded connections is not waited on forever: the tunnel goes away
   * either way, and the open sockets end on their own.
   */
  async closeTunnelRecord(conn, tunnel) {
    if (tunnel.kind === "local" || tunnel.kind === "dynamic") {
      if (typeof tunnel.server?.close !== "function") return;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        const timer = setTimeout(done, 2000);
        try {
          tunnel.server.close(() => { clearTimeout(timer); done(); });
        } catch {
          clearTimeout(timer);
          done();
        }
      });
      return;
    }
    if (tunnel.bridgeInfo?.bridge) conn.client.removeListener("tcp connection", tunnel.bridgeInfo.bridge);
    await new Promise((resolve) => conn.client.unforwardIn(tunnel.bindAddr, tunnel.bindPort, () => resolve()));
  }

  /** List tunnels on a connection. */
  async tunnelList(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const tunnels = [...selected.connection.tunnels.values()].map((t) => {
      const entry = {
        tunnelId: t.id,
        kind: t.kind,
        bindAddr: t.bindAddr,
        bindPort: t.bindPort,
        active: t.active
      };
      // Only local/remote tunnel has remote endpoint
      if (t.remoteHost !== undefined) entry.remoteHost = t.remoteHost;
      if (t.remotePort !== undefined) entry.remotePort = t.remotePort;
      if (t.targetHost !== undefined) entry.targetHost = t.targetHost;
      if (t.targetPort !== undefined) entry.targetPort = t.targetPort;
      if (t.connections !== undefined) entry.connections = t.connections;
      // Listener ownership + data-plane health: the listener belongs to this
      // DSH host process, and agents have killed that pid tracing a half-dead
      // port. Surface the pid and any degraded state so callers can react to
      // the tunnel instead of to the process table.
      if (t.kind === "local" || t.kind === "dynamic") entry.listenerPid = process.pid;
      // Health fields are emitted only when meaningful (the host schema
      // validator accepts plain types only — no null unions).
      if (t.forwardFailures) entry.forwardFailures = t.forwardFailures;
      if (t.lastForwardError) entry.lastForwardError = t.lastForwardError;
      if (t.degradedReason) entry.degradedReason = t.degradedReason;
      return entry;
    });
    return { ok: true, value: { tunnels } };
  }

  // ── session logs ───────────────────────────────────────────────────────────

  async sessionLogList() {
    const store = this.sessionLogStore();
    if (store === null) return { ok: true, value: { enabled: false, logs: [] } };
    return { ok: true, value: { enabled: true, logs: await store.list() } };
  }

  /** Internal agent-only byte snapshot; the panel continues to use raw paging. */
  async sessionLogSnapshot(sessionId, maxBytes) {
    const store = this.sessionLogStore();
    if (store === null) return { ok: false, error: fail("session-log-disabled", t("会话记录功能未启用")) };
    const result = await store.snapshot(sessionId, maxBytes);
    if (!result.ok) return { ok: false, error: fail("session-log-read-failed", `Cannot safely read session log: ${result.reason}`) };
    return { ok: true, value: result.data };
  }

  async sessionLogRead(request) {
    const store = this.sessionLogStore();
    if (store === null) {
      return { ok: false, error: fail("session-log-disabled", t("会话录制已关闭（config.sessionLogEnabled = false）")) };
    }
    const result = await store.read(request.sessionId, { offset: request.offset, maxBytes: request.maxBytes });
    if (result.ok !== true) {
      return { ok: false, error: fail("no-session-log", t(`会话日志不存在：${request.sessionId}`)) };
    }
    return {
      ok: true,
      value: {
        sessionId: request.sessionId, data: result.data,
        startOffset: result.startOffset, nextOffset: result.nextOffset, eof: result.eof, size: result.size
      }
    };
  }

  async sessionLogSearch(request) {
    const store = this.sessionLogStore();
    if (store === null) {
      return { ok: false, error: fail("session-log-disabled", t("会话录制已关闭（config.sessionLogEnabled = false）")) };
    }
    const result = await store.search(request.sessionId, { query: request.query, maxHits: request.maxHits });
    if (result.ok !== true) {
      return { ok: false, error: fail("no-session-log", t(`会话日志不存在：${request.sessionId}`)) };
    }
    return {
      ok: true,
      value: { sessionId: request.sessionId, hits: result.hits, scannedBytes: result.scannedBytes, stoppedEarly: result.stoppedEarly }
    };
  }

  async sessionLogDelete(request) {
    const store = this.sessionLogStore();
    if (store === null) return { ok: true, value: { deleted: 0, remaining: 0 } };
    const deleted = request.sessionId === undefined
      ? (await store.removeAll()).deleted
      : ((await store.remove(request.sessionId)), 1);
    return { ok: true, value: { deleted, remaining: (await store.list()).length } };
  }

  // ── borrowing (step two) ────────────────────────────────────────────────────
  //
  // The flow behind `borrow-required`: granted directly when the switch is on
  // or (switch off) the caller is a descendant of the owner's conversation
  // with the conversation root idle (source "auto", always traced); otherwise
  // a borrow-request card is filed on the panel and the tool call suspends
  // until the operator answers, the request times out, or the call is
  // aborted. Gentle revocation (decision 3/55) marks permissions `revoking`:
  // in-flight calls finish, nothing new gets through.

  /**
   * One agent's conversation shape, read from the host registry by session
   * id (agents register under their session id). Tool calls only carry the
   * flat agentKey, so the borrow flow looks the rest up itself — the tool
   * layer stays untouched. Without the host registry the ancestors list is
   * empty, which degrades to "not the same conversation".
   */
  resolveAgentMeta(agentKey) {
    if (!isAgentKey(agentKey)) return { key: null, isSubagent: false, ancestors: [] };
    try {
      const agent = this.ctx?.agents?.get?.(agentKey);
      const header = agent?.session?.header;
      return { key: agentKey, isSubagent: header?.origin === "subagent", ancestors: ancestorsFromHeader(header, this.ctx?.agents) };
    } catch {
      return { key: agentKey, isSubagent: false, ancestors: [] };
    }
  }

  /** The digest a borrow-request card shows: redacted, whitespace-collapsed,
   * capped at the first 80 characters (decision: 申请条=命令前 80 字符摘要).
   * The implementation lives in src/usage-log.js so the usage log shares the
   * exact same redaction. */
  borrowCommandDigest(command) {
    return digestCommand(command);
  }

  /**
   * Step-two G: append one event to the usage log — the memory ring always,
   * the storage table best-effort. Callers fire-and-forget (`void this
   * .logUsage(...)`): the log is a decoration on top of an already-completed
   * flow, and a storage hiccup must never surface to the caller.
   */
  async logUsage(kind, { agentKey = null, connectionId = null, command = undefined, source = null } = {}) {
    return this.logUsageWithReason(kind, { agentKey, connectionId, command, source });
  }

  /**
   * The usage log's writer with the W1 close reason attached.
   *
   * `reason` is optional and comes from the CLOSED vocabulary in
   * src/close-reason.js: a value outside it is dropped (never stored), and a
   * missing reason stays missing — an old record reads as "unknown", never as
   * a silent "operator". The reason rides along in `source` when the caller
   * has no better place for it, so old consumers of `source` keep working.
   */
  async logUsageWithReason(kind, { agentKey = null, connectionId = null, command = undefined, source = null, reason = null } = {}) {
    // Guard: bare-prototype test worlds (Object.create(SshOpsService
    // .prototype)) have no usageLog field; the log must stay decoration-only.
    const normalized = normalizeCloseReason(reason);
    const entry = this.usageLog?.record({
      kind,
      agentKey,
      connectionId,
      command,
      source,
      ...(normalized === null ? {} : { reason: normalized })
    });
    if (entry === undefined) return;
    try {
      // v0.8.0 step 3b (design §3 / D12): NEW events carry the day-shard key
      // `YYYYMMDD-<ms>-<uuid8>`. The shard prefix is a convention only —
      // query and pruning judge by record.at, so the legacy
      // `${Date.now()}-${uuid8}` keys keep working untouched.
      const rowId = usageEventRowId();
      const record = {
        kind: entry.kind,
        agentKey: entry.agentKey,
        connectionId: entry.connectionId,
        digest: entry.digest,
        source: entry.source,
        at: entry.at
      };
      // Only a real reason is persisted; a missing one stays absent so old
      // rows keep loading and the read filter never has to guess.
      if (entry.reason !== undefined && entry.reason !== null) record.reason = entry.reason;
      await this.usageTable.put(rowId, record);
      this.usageIndex?.set(rowId, record);
      // Write-time on-demand prune (design §3): debounced to at most once an
      // hour so a chatty connection never scans the index per event; the
      // daily timer and the boot pass are the backstops.
      if (this.usageIndex != null && Date.now() - this.lastUsagePruneAt >= USAGE_PRUNE_MIN_INTERVAL_MS) {
        this.lastUsagePruneAt = Date.now();
        await this.pruneUsageLog();
      }
    } catch { /* the ring still has it */ }
  }

  /**
   * Retention prune (design §3, v0.8.0 step 3b): delete every event whose
   * record.at is older than `now - usageRetentionDays` days. The judgment
   * reads record.at ONLY (D12) — legacy ms keys and new day-shard keys alike
   * — and an unparseable stamp is kept rather than deleted on doubt. Returns
   * the removed row count; a storage failure degrades to 0 (the ring still
   * holds the events and the next pass retries).
   */
  async pruneUsageLog({ now = Date.now() } = {}) {
    if (this.usageTable == null || this.usageIndex == null) return 0;
    const cutoff = now - normalizeRetentionDays(this.usageRetentionDays) * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const [rowId, record] of [...this.usageIndex.entries()]) {
      if (!isExpiredUsageRecord(record, cutoff)) continue;
      try {
        await this.usageTable.delete(rowId);
        this.usageIndex.delete(rowId);
        removed += 1;
      } catch { /* best effort per row; the daily timer retries */ }
    }
    return removed;
  }

  /**
   * Arm the daily retention timer (design §3). Registered through ctx.effect
   * so unload clears it; unref'd so it never holds the process open (same
   * pattern as armReclaimSweeps / armRevocationSettle).
   */
  armUsageRetentionTimer() {
    if (this.usageRetentionTimer !== null && this.usageRetentionTimer !== undefined) return;
    this.usageRetentionTimer = setInterval(() => {
      try { void this.pruneUsageLog(); } catch { /* the next day retries */ }
    }, USAGE_RETENTION_TIMER_MS);
    if (typeof this.usageRetentionTimer.unref === "function") this.usageRetentionTimer.unref();
    try {
      this.ctx.effect(() => () => {
        if (this.usageRetentionTimer !== null && this.usageRetentionTimer !== undefined) {
          clearInterval(this.usageRetentionTimer);
          this.usageRetentionTimer = null;
        }
      }, "ssh-fleet: usage retention timer");
    } catch { /* a host without effect still prunes daily for this session */ }
  }

  /**
   * The panel's view of the usage log (design §3, v0.8.0 step 3b): reads the
   * STORAGE domain through the in-memory day index, newest first, with
   * optional filters. `after`/`before` are millisecond timestamps compared
   * against record.at (exclusive bounds); `agentKey` covers conversations
   * that have already ended (their events stay in storage); `connectionId`
   * narrows to one connection. Falls back to the in-memory ring (newest 500)
   * when storage is unavailable.
   */
  async usageLogList(request = {}) {
    const requested = request?.limit;
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 200;
    const after = Number.isFinite(request?.after) ? request.after : null;
    const before = Number.isFinite(request?.before) ? request.before : null;
    const agentKey = typeof request?.agentKey === "string" && request.agentKey !== "" ? request.agentKey : null;
    const connectionId = typeof request?.connectionId === "string" && request.connectionId !== "" ? request.connectionId : null;
    let records = null;
    if (this.usageIndex != null) {
      records = [...this.usageIndex.values()];
    } else if (this.usageTable != null) {
      // Index unavailable (e.g. the boot scan failed): full storage scan —
      // still the storage truth; the ring only ever holds the newest 500.
      try {
        records = [...(await this.usageTable.entries())].map(([, record]) => record);
      } catch { records = null; }
    }
    if (records == null) {
      // Storage unavailable: the in-memory ring is the only source left.
      records = this.usageLog?.list(500) ?? [];
    }
    const filtered = records.filter((record) => {
      const at = Date.parse(record?.at ?? "");
      if (!Number.isFinite(at)) return false;
      if (after !== null && at <= after) return false;
      if (before !== null && at >= before) return false;
      if (agentKey !== null && record.agentKey !== agentKey) return false;
      if (connectionId !== null && record.connectionId !== connectionId) return false;
      return true;
    });
    // Newest first (design §3: 时间倒序); ISO stamps sort lexicographically.
    filtered.sort((left, right) => String(right.at ?? "").localeCompare(String(left.at ?? "")));
    const events = filtered.slice(0, limit);
    // Best-effort conversation titles for the panel's 对话 column — the same
    // cached fold the borrow ledger uses. Ended conversations keep their
    // events; the panel falls back to the agent-xxxx short label when no
    // title exists.
    const agentKeys = events.map((record) => record.agentKey).filter((key) => isAgentKey(key));
    if (agentKeys.length > 0) {
      try { await this.refreshAgentTitles(agentKeys); } catch { /* titles are decoration */ }
    }
    return {
      ok: true,
      value: {
        events: events.map((record) => {
          const title = isAgentKey(record.agentKey) ? this.agentTitle(record.agentKey) : null;
          return {
            at: record.at,
            kind: record.kind,
            agentKey: record.agentKey ?? null,
            connectionId: record.connectionId ?? null,
            digest: record.digest ?? null,
            source: record.source ?? null,
            // W1: absent on records written before the close reason existed —
            // the panel then reads it as "unknown", never as a fault.
            reason: normalizeCloseReason(record.reason),
            ...(title !== null ? { agentTitle: title } : {})
          };
        })
      }
    };
  }

  /** Every not-yet-revoked permission, for the panel's borrow ledger. */
  borrowPermissionSummaries() {
    const summaries = [];
    for (const record of this.agentScope().allPermissions()) {
      summaries.push({
        agentKey: record.agentKey,
        agentLabel: this.shortAgentLabel(record.agentKey),
        // Operator-facing conversation title (see agentTitle), when known.
        ...(this.agentTitle(record.agentKey) !== null ? { agentTitle: this.agentTitle(record.agentKey) } : {}),
        connectionId: record.connectionId,
        status: record.status,
        source: record.source ?? null,
        commandDigest: record.commandDigest ?? null,
        grantedAt: record.grantedAt,
        revokingAt: record.revokingAt,
        requestedAt: record.requestedAt,
        reconnectedAt: record.reconnectedAt ?? null
      });
    }
    return summaries;
  }

  /** Pending borrow requests, for the panel's request cards. */
  borrowPendingSummaries() {
    const summaries = [];
    for (const record of this.agentScope().allPermissions()) {
      if (record.status === "pending") {
        const connection = this.connections.get(record.connectionId);
        summaries.push({
          agentKey: record.agentKey,
          agentLabel: this.shortAgentLabel(record.agentKey),
          ...(this.agentTitle(record.agentKey) !== null ? { agentTitle: this.agentTitle(record.agentKey) } : {}),
          connectionId: record.connectionId,
          commandDigest: record.commandDigest ?? null,
          requestedAt: record.requestedAt,
          // What the operator is actually approving: which machine, whether
          // the host keeps ONE login session (the shared-connection case),
          // and which dangerous-command policy will be in force afterwards.
          host: connection?.host ?? null,
          port: connection?.port ?? null,
          restricted: connection !== undefined && this.isRestrictedHost(connection.profileId),
         // W4: an ordinary-host borrow that adopts an existing physical
         // connection shares that connection's terminal history with the
         // borrower — the card must say so.
         sharedTerminal: record.sharedTerminal === true,
          // W4: the request adopts an existing connection as the borrower's
          // default; there is no command to summarize, so the card names the
          // intent instead of showing an empty digest.
          reuseRequest: record.reuseRequest === true,
          policyMode: connection === undefined ? null : (this.resolveExecPolicy(connection.id)?.mode ?? null)
        });
      }
    }
    return summaries;
  }

  /** The panel's borrow account book: pending cards + live permissions in
   * one RPC so one poll refreshes the whole ledger. */
  async borrowList() {
    await this.refreshAgentTitles(this.borrowAgentKeys());
    return { ok: true, value: { pending: this.borrowPendingSummaries(), permissions: this.borrowPermissionSummaries() } };
  }

  /**
   * Whether a conversation's root agent is idle. The host registry is the
   * source of truth; an agent the registry no longer knows is offline, which
   * counts as idle (it cannot be mid-command). Anything that fails to answer
   * is treated as NOT idle so a host without the service falls back to the
   * panel-card path instead of auto-granting.
   */
  isConversationRootIdle(rootId) {
    try {
      const agent = this.ctx?.agents?.get?.(rootId);
      if (agent === undefined || agent === null) return true;
      return agent.status !== "running";
    } catch {
      return false;
    }
  }

  /**
   * Step two C: the FIFO gate around execOnConnection. One live slot per
   * queued-or-running call; the call sleeps until it reaches the head, runs,
   * and the RESULT COMES BACK FROM THIS CALL (sync-wait, decision 1). The
   * abort signal drops the slot immediately (S9); an already-running command
   * is never interrupted (decision 6⑤). Queue timeout is its own clock.
   */
  async acquireExecSlot(connectionId, agentKey, { command = "", signal = null } = {}) {
    if (!isAgentKey(agentKey)) return { ok: true, seq: null };
    const scope = this.agentScope();
    const digest = this.borrowCommandDigest(command);
    const deadline = Date.now() + (this.queueTimeoutMs ?? 600_000);
    this.execKicks = this.execKicks ?? new Map();
    this.workingCounts = this.workingCounts ?? new Map();
    this.execRunning = this.execRunning ?? new Map();
    const queued = scope.enqueueQueue(connectionId, agentKey, { deadline, commandDigest: digest });
    if (queued === null) return { ok: false, error: fail("exec-queue-refused", t("命令无法进入该连接的执行队列，请稍后重试。")) };
    const { seq } = queued.entry;
    // v0.8.0 step 3d: async queue mode (design §5). When the FIFO is contended
    // the call returns a receipt IMMEDIATELY instead of parking; a follow-up
    // wake tells the caller to re-invoke the tool when the turn comes. The
    // sync posture (park until the turn) is untouched when queueMode is "sync".
    if (this.queueMode === "async") {
      const runningSeq = this.execRunning.get(connectionId);
      const head = scope.queueOf(connectionId)[0];
      if (runningSeq === undefined && head !== undefined && head.seq === seq) {
        // Resource free and at the head: run synchronously, exactly like sync
        // mode — an uncontended async call never costs an extra turn.
        scope.dequeueQueue(connectionId);
        this.execRunning.set(connectionId, seq);
        this.setWorkingCount(agentKey, +1);
        return { ok: true, seq };
      }
      // Contended: receipt now, wake later. The queue entry stays (its FIFO
      // position and queue-timeout deadline travel with it); NO working count
      // is taken — the caller has left, and the entry itself keeps the
      // connection "busy" for the idle-reclaim judgment.
      const record = this.registerAsyncTicket(connectionId, agentKey, queued.entry, { deadline, tool: "ssh_exec" });
      // A caller abort before the wake drops the ticket (no wake, queue moves on).
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === "function") {
        try {
          signal.addEventListener("abort", () => {
            const live = this.asyncTickets?.get(record.ticket);
            if (live !== undefined && live.state === "queued") this.discardAsyncTicket(live, "caller-abort");
          }, { once: true });
        } catch { /* an abort-less signal simply never drops the ticket */ }
      }
      const queueLength = scope.queueOf(connectionId).length;
      void this.logUsage("queue-async-enqueued", { agentKey, connectionId, command, source: `pos:${queued.position}/${queueLength}` });
      return {
        ok: true,
        queued: true,
        seq: null,
        ticket: record.ticket,
        position: queued.position,
        queueLength,
        message: this.asyncQueueReceiptText(connectionId, queued.position, queueLength)
      };
    }
    this.setWorkingCount(agentKey, +1);
    while (true) {
      if (signal?.aborted) {
        scope.cancelQueued(connectionId, seq);
        this.setWorkingCount(agentKey, -1);
        return { ok: false, error: fail("exec-queue-cancelled", t("本次执行已取消，排队位置已释放。")) };
      }
      // The running slot is held OUTSIDE the queue (see execRunning): an
      // empty queue plus no runner means this caller may start at once.
      const runningSeq = this.execRunning.get(connectionId);
      if (runningSeq === undefined) {
        const queue = scope.queueOf(connectionId);
        const head = queue[0];
        if (head !== undefined && head.seq === seq) {
          scope.dequeueQueue(connectionId);
          this.execRunning.set(connectionId, seq);
          return { ok: true, seq };
        }
      }
      const position = scope.queuePosition(connectionId, seq);
      if (position === null) {
        // Cancelled out from under us (connection closed / panel stop).
        this.setWorkingCount(agentKey, -1);
        return { ok: false, error: fail("exec-queue-cancelled", t("本次执行已取消，排队位置已释放。")) };
      }
      const waitMs = Math.max(deadline - Date.now(), 0);
      let kicked = false;
      if (waitMs > 0) {
        const sleep = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), waitMs);
          const list = this.execKicks.get(connectionId) ?? [];
          list.push(() => { clearTimeout(timer); resolve(true); });
          this.execKicks.set(connectionId, list);
        });
        const abort = new Promise((resolve) => {
          if (signal === null || signal === undefined) return;
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        kicked = await Promise.race([sleep, abort]);
        if (signal?.aborted) continue;
      }
      if (!kicked) {
        scope.cancelQueued(connectionId, seq);
        this.setWorkingCount(agentKey, -1);
        return {
          ok: false,
          error: fail("exec-queue-timeout", t(`排队等待超过 ${Math.round(this.queueTimeoutMs / 1000)} 秒，本次执行已取消（排队超时与命令超时分开计）。可稍后重试或改用自己的连接。`))
        };
      }
    }
  }

  /** Leave the FIFO (after the exec finished or failed): free the RUNNING
   * slot for the next waiter. Running commands are NOT interrupted here —
   * the slot only opens once the command has fully settled (decision 6⑤). */
  releaseExecSlot(connectionId, agentKey, seq) {
    if (seq === null || seq === undefined) return;
    this.execRunning = this.execRunning ?? new Map();
    if (this.execRunning.get(connectionId) === seq) this.execRunning.delete(connectionId);
    this.setWorkingCount(agentKey, -1);
    this.kickNextExecWaiter(connectionId);
    // v0.8.0 step 3d: a freed slot may hand the turn to an async head — wake
    // its caller so it can re-invoke the tool (design §5).
    this.pumpAsyncWakeups(connectionId);
  }

  /** Wake ONE parked sync waiter so it can re-check its FIFO position. */
  kickNextExecWaiter(connectionId) {
    const sleepers = this.execKicks?.get(connectionId);
    if (sleepers === undefined || sleepers.length === 0) return;
    const kick = sleepers.shift();
    try { kick(); } catch {}
    if (sleepers.length === 0) this.execKicks.delete(connectionId);
  }

  // ── v0.8.0 step 3d: async queue (design §5) ─────────────────────────────────
  //
  // "async" queueMode turns a contended exec call into a receipt + wake: the
  // FIFO entry is registered as a ticket, the call returns { queued, ticket,
  // position } immediately, and when the head's turn comes the caller is woken
  // with a fixed-template follow-up (NO user text) telling it to re-invoke the
  // tool. The host applies no wake rate limit, so the plugin paces itself: one
  // wake per agent per 30s, at most 3 wakes per ticket, no re-entry on failure.

  /**
   * Register one async-queue ticket. The ticket id is stamped onto the FIFO
   * entry so the pump path can recognise "this head is an async item" and wake
   * its caller. The entry keeps the queue-timeout deadline; the 30s sweep drops
   * expired tickets (the async caller is gone, nobody watches the clock).
   */
  registerAsyncTicket(connectionId, agentKey, entry, { deadline, tool }) {
    this.asyncTickets ??= new Map();
    const ticket = `q-${randomUUID().slice(0, 8)}`;
    entry.asyncTicket = ticket;
    const record = {
      ticket,
      agentKey,
      connectionId,
      seq: entry.seq,
      deadline,
      tool: typeof tool === "string" && tool !== "" ? tool : "ssh_exec",
      wakes: 0,
      state: "queued"
    };
    this.asyncTickets.set(ticket, record);
    return record;
  }

  /**
   * Advance the async queue. Called whenever a running slot frees up
   * (releaseExecSlot) or a ticket is dropped, so a contended connection keeps
   * moving. Only the HEAD is considered: an async item at the head with no
   * runner has its turn — it leaves the FIFO (so the next waiter advances) and
   * its caller is woken. Rate limit + wake cap guard the loop; a rate-limited
   * head stays in place for the next pump (the sweep retries).
   */
  pumpAsyncWakeups(connectionId, { now = Date.now() } = {}) {
    if (this.queueMode !== "async") return;
    this.asyncTickets ??= new Map();
    if (this.asyncTickets.size === 0) return;
    const scope = this.agentScope();
    // Each pass wakes at most one async head and removes one FIFO entry, so the
    // loop is bounded by the queue length; the guard is a belt-and-braces stop.
    for (let guard = 0; guard < 10_000; guard += 1) {
      if (this.execRunning?.get(connectionId) !== undefined) return;
      const queue = scope.queueOf(connectionId);
      const head = queue[0];
      if (head === undefined || head.asyncTicket === undefined || head.asyncTicket === null) return;
      const record = this.asyncTickets.get(head.asyncTicket);
      if (record === undefined || record.state !== "queued") return;
      const lastWake = this.asyncWakeAt?.get(record.agentKey) ?? 0;
      if (now - lastWake < QUEUE_WAKE_RATE_LIMIT_MS) return; // rate-limited; retry later
      if (record.wakes >= QUEUE_TICKET_MAX_WAKES) {
        this.discardAsyncTicket(record, "wake-cap", { now });
        continue; // the next head may be due
      }
      const removed = scope.dequeueQueue(connectionId);
      if (removed === undefined || removed.seq !== head.seq) return; // raced; bail
      this.wakeAsyncTicket(record, { now });
      this.kickNextExecWaiter(connectionId);
    }
  }

  /**
   * Deliver the wake for one async ticket. A fixed-template follow-up carries
   * NO user text — just the connection short label and the tool name — so the
   * woken agent re-invokes the tool. Source discipline matches the inject
   * reminders: producer-owned kind, v4 admission (2026-12-09 incident). A
   * delivery failure is recorded and NEVER retried in a loop (no re-entry).
   */
  wakeAsyncTicket(record, { now = Date.now() } = {}) {
    if (record === undefined || record === null) return false;
    record.wakes += 1;
    record.lastWakeAt = now;
    this.asyncWakeAt ??= new Map();
    this.asyncWakeAt.set(record.agentKey, now);
    const text = this.asyncQueueWakeText(record.connectionId, record.tool);
    const summary = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    let delivered = false;
    try {
      const agent = this.ctx?.agents?.get?.(record.agentKey);
      if (agent !== undefined && agent !== null && typeof agent.followup === "function") {
        agent.followup(createUserMessage({
          content: [{ type: "text", text }],
          source: { kind: BORROW_REMINDER_SOURCE_KIND, form: "notice", summary }
        }));
        delivered = true;
      }
    } catch { /* a broken wake must not break the queue; recorded below */ }
    if (delivered) {
      record.state = "woken";
      this.asyncTickets?.delete(record.ticket);
      void this.logUsage("queue-async-woke", { agentKey: record.agentKey, connectionId: record.connectionId, source: `wake:${record.wakes}` });
    } else {
      // No live agent (or followup threw): the receipt is undelivered. The
      // ticket is retired — there is no automatic re-entry loop; the agent must
      // re-invoke on its own (or the entry times out).
      record.state = "wake-failed";
      this.asyncTickets?.delete(record.ticket);
      void this.logUsage("queue-async-dropped", { agentKey: record.agentKey, connectionId: record.connectionId, source: "wake-failed" });
    }
    return delivered;
  }

  /**
   * Drop one async ticket WITHOUT waking (wake cap / queue timeout / connection
   * teardown / caller abort). The FIFO entry (if still queued) is removed so the
   * queue moves on; the ticket is retired and a usage event records the reason.
   */
  discardAsyncTicket(record, reason, { now = Date.now() } = {}) {
    if (record === undefined || record === null) return;
    if (record.state !== "queued") return; // already woken / failed / dropped
    record.state = "dropped";
    record.droppedAt = now;
    record.dropReason = reason;
    this.asyncTickets?.delete(record.ticket);
    try {
      this.agentScope().cancelQueued(record.connectionId, record.seq);
    } catch { /* the scope may be gone with the connection */ }
    void this.logUsage("queue-async-dropped", { agentKey: record.agentKey, connectionId: record.connectionId, source: reason });
  }

  /** Drop every queued async ticket on one connection (connection teardown). */
  discardAsyncTicketsForConnection(connectionId, reason) {
    this.asyncTickets ??= new Map();
    for (const record of [...this.asyncTickets.values()]) {
      if (record.connectionId !== connectionId) continue;
      this.discardAsyncTicket(record, reason);
    }
  }

  /**
   * Drop async tickets whose queue-timeout deadline has passed (design §5).
   * The async caller is gone, so nobody watches the deadline — the 30s reclaim
   * sweep is the backstop, same cadence. A woken/failed/dropped ticket is left.
   */
  sweepAsyncQueueTickets({ now = Date.now() } = {}) {
    this.asyncTickets ??= new Map();
    if (this.asyncTickets.size === 0) return 0;
    let dropped = 0;
    for (const record of [...this.asyncTickets.values()]) {
      if (record.state !== "queued") continue;
      if (record.deadline !== null && record.deadline !== undefined && now < record.deadline) continue;
      this.discardAsyncTicket(record, "queue-timeout", { now });
      dropped += 1;
      // A dropped head may hand the turn to the next async item.
      this.pumpAsyncWakeups(record.connectionId, { now });
    }
    return dropped;
  }

  /** v0.8.0 step 3d: the async receipt text (bilingual via t()). */
  asyncQueueReceiptText(connectionId, position, queueLength) {
    return t(`连接 ${this.shortConnectionLabel(connectionId)} 的执行请求已排队（第 ${position} 位，共 ${queueLength} 个等待）。轮到时会唤醒你，请重新调用 ssh_exec；本次调用不阻塞。`);
  }

  /** v0.8.0 step 3d: the wake text (bilingual via t()). Carries NO user text. */
  asyncQueueWakeText(connectionId, tool) {
    return t(`连接 ${this.shortConnectionLabel(connectionId)} 已轮到你的排队请求（${tool}），请重新调用该工具。`);
  }

  /** Track the agent's live exec slots so the shared working flag only
   * clears when the LAST one ends (concurrent calls must not fight). */
  setWorkingCount(agentKey, delta) {
    if (!isAgentKey(agentKey)) return;
    const next = (this.workingCounts?.get(agentKey) ?? 0) + delta;
    if (next <= 0) {
      this.workingCounts?.delete(agentKey);
      this.agentScope().setWorking(agentKey, false);
    } else {
      this.workingCounts.set(agentKey, next);
      this.agentScope().setWorking(agentKey, true);
    }
  }

  /** Drop a connection's whole queue (closing / disconnecting): every waiter
   * wakes up with "connection lost" and no slot is ever handed to it. */
  cancelExecQueue(connectionId) {
    const scope = this.agentScope();
    const dropped = scope.clearQueue(connectionId);
    this.execRunning?.delete(connectionId);
    // v0.8.0 step 3d: every async ticket on a dropping connection is discarded
    // WITHOUT a wake — the connection is gone, so re-invoking the tool would
    // only fail (design §5: 连接断开取消).
    this.discardAsyncTicketsForConnection(connectionId, "connection-lost");
    const sleepers = this.execKicks?.get(connectionId);
    if (sleepers !== undefined) {
      const kicks = sleepers.splice(0, sleepers.length);
      this.execKicks.delete(connectionId);
      for (const kick of kicks) {
        try { kick(); } catch {}
      }
    }
    return dropped;
  }

  /**
   * One fixed-template reminder to the connection's owner (design: 借用开始
   * 提醒, decision 6②). The main-agent owner gets `agent.inject` on the
   * session registry; a sub-agent owner is reached the same way — every live
   * agent is in `ctx.agents` keyed by its session id. Both paths are
   * fire-and-forget and NEVER wake the owner (`inject` = next-step, wakeup
   * false); the panel badge stays the always-on signal. Failures thrown BY
   * this call are swallowed: a broken reminder must not break the borrow it
   * announces. A refusal that surfaces LATER cannot be caught here — see the
   * source note at the inject call.
   *
   * Quiet rules (v0.7.2, borrow-reminder noise reduction):
   * - D4: the `borrowReminders` switch OFF silences it. Only an explicit
   *   `false` does — the flag's default is on, so a service or record that
   *   predates it never falls silent by accident.
   * - D3: each borrower is announced ONCE per connection. Who was announced is
   *   remembered on the connection record (`borrowReminderShownTo`): a
   *   disconnect discards the record and with it the memory, a self-healed
   *   transport keeps both. The switch is read FIRST, so a borrow made while
   *   reminders were off is not remembered — switching back on re-announces on
   *   the next borrow (rather one duplicate than a missed first use).
   * - A reminder that was never delivered never counts: the borrower joins the
   *   set only when `injectOwnerNotice` reports that a live owner took the
   *   message. An owner whose session has ended but whose connection lives is
   *   therefore still told when it comes back.
   * The usage log and the panel badge are untouched by all of this; they are
   * written at the call sites.
   */
  notifyOwnerOfBorrow(connectionId, agentKey) {
    try {
      if (this.borrowReminders === false) return;
      // Optional chaining on purpose: smoke stubs build the service from the
      // prototype without a connections map. No record → no memory → no
      // dedup, and the reminder still goes out.
      const record = this.connections?.get?.(connectionId);
      if (isAgentKey(agentKey) && record?.borrowReminderShownTo?.has(agentKey) === true) return;
      const label = this.shortConnectionLabel(connectionId);
      const delivered = this.injectOwnerNotice(connectionId, agentKey, t(`你建立的连接 ${label} 刚被同一宿主上的某个 Agent 借用。授权与许可可在 SSH 面板查看或收回；本条提醒不会唤醒你的会话。`));
      if (delivered && isAgentKey(agentKey) && record !== undefined && record !== null) (record.borrowReminderShownTo ??= new Set()).add(agentKey);
    } catch { /* the reminder is decoration; the borrow itself already succeeded */ }
  }

  /**
   * One fixed-template notice to the connection's owner, shared by the
   * borrow-start reminder and the revocation-complete notice (0.6.4). Returns
   * whether a message was handed to a live owner. Throws nothing the caller
   * must handle — but callers still wrap it: a notice must never break the
   * flow it decorates.
   */
  injectOwnerNotice(connectionId, excludeAgentKey, text) {
    const scope = this.agentScope();
    const ownerKey = scope.ownerOf(connectionId);
    if (!isAgentKey(ownerKey) || ownerKey === excludeAgentKey) return false;
    const agent = this.ctx?.agents?.get?.(ownerKey);
    if (agent === undefined || typeof agent?.inject !== "function") return false;
    // Source discipline: the producer declares its OWN kind. The retired
    // wrapper (kind "plugin" plus a plugin field) passes inject()
    // (the message only lands in the owner's inbox) and is then refused by
    // session format v4 admission on the owner's NEXT step, which failed
    // that session on every later turn (2026-12-09 incident: a forked
    // session borrowed the original session's connection). The `notice`
    // form renders as a collapsed one-off row; its summary is bounded.
    const summary = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    agent.inject(createUserMessage({
      content: [{ type: "text", text }],
      source: { kind: BORROW_REMINDER_SOURCE_KIND, form: "notice", summary }
    }));
    return true;
  }

  /**
   * Tell the owner a revocation it asked for has fully completed (0.6.4).
   * Behind the same switch as the borrow-start reminder (v0.7.2, D4), but
   * never deduplicated: every completed revocation is its own event.
   */
  notifyOwnerOfBorrowEnd(connectionId, agentKey) {
    try {
      if (this.borrowReminders === false) return;
      const label = this.shortConnectionLabel(connectionId);
      const borrower = this.shortAgentLabel(agentKey);
      this.injectOwnerNotice(connectionId, agentKey, t(`你对连接 ${label} 收回借用的操作已完成：在途操作已结束，${borrower} 不再持有这条连接的许可。`));
    } catch { /* decoration only */ }
  }

  // ── gentle revocation: completion path (0.6.4) ──────────────────────────────
  //
  // 0.6.0 defined the gentle revocation ("in-flight work finishes, then the
  // permission lapses") but only ever implemented its first half: a permission
  // marked `revoking` was never completed anywhere in production, so the panel
  // badge read "Revoking…" forever and the borrower could never ask again.
  // Completion needs to know when the borrower's LAST call on the connection
  // has ended; that is what the borrowed-call registry (agent-scope) and the
  // tool-boundary hooks below provide.

  /** Tools whose call may ride on a borrowed connection. */
  static BORROWABLE_TOOL = /^(ssh_|sftp_|scp_|tunnel_)/;

  /**
   * Which borrowed connection (if any) one tool call is about to act on:
   * null for unrelated tools, panel callers and an agent's own connection.
   * Read-only apart from the "last used" stamp resolveConnection applies.
   */
  borrowedCallTarget(execution) {
    if (!SshOpsService.BORROWABLE_TOOL.test(String(execution?.name ?? ""))) return null;
    const agentKey = agentKeyOf(execution);
    if (!isAgentKey(agentKey) || typeof execution?.callId === "undefined" || execution.callId === null) return null;
    const resolved = this.resolveConnection(execution.arguments?.connection_id, agentKey);
    let connectionId;
    if (resolved.ok) {
      // Own connection (or an unowned one): nothing drains here.
      if (this.agentScope().ownerOf(resolved.connectionId) === agentKey) return null;
      connectionId = resolved.connectionId;
    } else if (resolved.error?.code === "borrow-required") {
      connectionId = resolved.error.connectionId;
    } else {
      return null;
    }
    return { agentKey, connectionId, callId: String(execution.callId) };
  }

  /** tools/pre-execute: remember that this call is using a borrowed connection. */
  trackBorrowedCallStart(execution) {
    const target = this.borrowedCallTarget(execution);
    if (target === null) return false;
    this.borrowedCallKeys ??= new Map();
    this.borrowedCallKeys.set(target.callId, target);
    this.agentScope().beginBorrowedCall(target.connectionId, target.agentKey, target.callId);
    return true;
  }

  /** tools/post-execute: the call is over — drop its entry and see whether a
   * pending revocation has now drained. Never throws: a throwing
   * post-execute listener would turn a successful tool call into an error. */
  finishBorrowedCall(execution) {
    try {
      const callId = execution?.callId === undefined || execution?.callId === null ? null : String(execution.callId);
      const target = callId === null ? undefined : this.borrowedCallKeys?.get(callId);
      if (target === undefined) return false;
      this.borrowedCallKeys.delete(callId);
      this.agentScope().endBorrowedCall(target.connectionId, target.agentKey, callId);
      this.settleBorrowRevocation(target.agentKey, target.connectionId);
      return true;
    } catch {
      return false;
    }
  }

  /** Oldest a borrowed call's registry entry may be before it counts as leaked. */
  revocationDrainMaxAgeMs() {
    return Math.max(this.queueTimeoutMs ?? 600_000, this.leaseTimeoutMs ?? 600_000, BORROWED_CALL_MAX_AGE_MS) + 60_000;
  }

  /**
   * Complete a gentle revocation once the borrower has nothing left in
   * flight on the connection: no live borrowed call, and no write lease it
   * is still using. An idle lease is handed back here — after a revocation the
   * borrower cannot start a new write, so holding it protects nothing.
   * Returns true when the permission reached `revoked`.
   */
  settleBorrowRevocation(agentKey, connectionId) {
    if (!isAgentKey(agentKey)) return false;
    const scope = this.agentScope();
    const key = `${agentKey}\u0000${connectionId}`;
    const record = scope.rawPermissionOf(agentKey, connectionId);
    if (record === undefined || record.status !== "revoking") return false;
    const inflight = scope.borrowedCallCount(connectionId, agentKey, { maxAgeMs: this.revocationDrainMaxAgeMs() });
    const holdsLease = scope.leaseHolder(connectionId) === agentKey;
    if (inflight > 0 || (holdsLease && scope.isWorking(agentKey))) {
      // Still busy. The hooks and the lease return points settle it; the timer
      // only guards against a registry entry that leaked (a call refused
      // before its body started never reaches post-execute).
      this.armRevocationSettle(agentKey, connectionId);
      return false;
    }
    // Released directly (not through returnWriteLease): that method calls
    // back into this settle, and the completion must happen exactly once.
    if (holdsLease) {
      scope.releaseLease(connectionId, agentKey);
      void this.logUsage("lease-released", { agentKey, connectionId });
      scope.clearLeaseGuard(connectionId);
      this.kickLeaseWaiters(connectionId);
    }
    if (!scope.completePermissionRevocation(agentKey, connectionId, Date.now())) return false;
    this.disarmRevocationSettle(key);
    const source = this.revocationSources?.get(key) ?? "panel";
    this.revocationSources?.delete(key);
    void this.logUsage("borrow-revoked", { agentKey, connectionId, source });
    void this.closeBorrowerTunnels(connectionId, agentKey);
    this.notifyOwnerOfBorrowEnd(connectionId, agentKey);
    return true;
  }

  armRevocationSettle(agentKey, connectionId) {
    this.revocationSettleTimers ??= new Map();
    const key = `${agentKey}\u0000${connectionId}`;
    if (this.revocationSettleTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.revocationSettleTimers?.delete(key);
      try { this.settleBorrowRevocation(agentKey, connectionId); } catch { /* the next release point retries */ }
    }, this.revocationDrainMaxAgeMs() + 5_000);
    if (typeof timer.unref === "function") timer.unref();
    this.revocationSettleTimers.set(key, timer);
  }

  disarmRevocationSettle(key) {
    const timer = this.revocationSettleTimers?.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.revocationSettleTimers?.delete(key);
  }

  /** Cancel the borrower's queued exec entries on a connection (they have not
   * started, so nothing of theirs is interrupted) and wake as many waiters. */
  cancelQueuedForBorrower(connectionId, agentKey) {
    const scope = this.agentScope();
    let cancelled = 0;
    for (const entry of scope.queueOf(connectionId)) {
      if (entry.agentKey !== agentKey) continue;
      if (scope.cancelQueued(connectionId, entry.seq)) cancelled += 1;
    }
    const sleepers = this.execKicks?.get(connectionId);
    for (let index = 0; index < cancelled && sleepers !== undefined && sleepers.length > 0; index += 1) {
      const kick = sleepers.shift();
      try { kick(); } catch {}
    }
    if (sleepers !== undefined && sleepers.length === 0) this.execKicks.delete(connectionId);
    return cancelled;
  }

  /**
   * Start a gentle revocation (operator click, or the borrow switch going
   * off): mark it, stop the borrower's queued work, ask for the lease back at
   * its next return point, and complete at once when nothing is in flight.
   */
  beginGentleRevocation(agentKey, connectionId, source) {
    const scope = this.agentScope();
    const key = `${agentKey}\u0000${connectionId}`;
    this.revocationSources ??= new Map();
    if (scope.beginPermissionRevocation(agentKey, connectionId, Date.now())) {
      this.revocationSources.set(key, source);
      void this.logUsage("borrow-revoking", { agentKey, connectionId, source });
    }
    this.cancelQueuedForBorrower(connectionId, agentKey);
    if (scope.leaseHolder(connectionId) === agentKey) {
      scope.markLeaseRevoking(connectionId);
      this.kickLeaseWaiters(connectionId);
    }
    this.settleBorrowRevocation(agentKey, connectionId);
  }

  /** Close the tunnels a borrower opened on a connection (attribution exists
   * since 0.6.4; older tunnel records carry none and are left alone). */
  async closeBorrowerTunnels(connectionId, agentKey) {
    const connection = this.connections.get(connectionId);
    if (connection?.tunnels === undefined || connection.tunnels === null) return 0;
    let closed = 0;
    for (const [tunnelId, tunnel] of [...connection.tunnels.entries()]) {
      if (tunnel?.openedByAgent !== agentKey) continue;
      try {
        await this.closeTunnelRecord(connection, tunnel);
      } catch { /* the record is dropped either way: the tunnel must not outlive its grant */ }
      connection.tunnels.delete(tunnelId);
      closed += 1;
    }
    return closed;
  }

  /**
   * The connection's transport died (design: 断线语义, S10). Queued execs and
   * parked lease waiters already get their clean wake-ups from disconnect /
   * the transport-close path; this adds the borrow side: a suspended borrow
   * call stops waiting (排队项「连接已断」), its pending request is withdrawn
   * (nobody will answer a card for a dead connection), while active or
   * revoking permissions SURVIVE — the design keeps them and stamps the
   * reconnection instead. `kickLeaseWaiters` (lease 部分的租约作废) and
   * `cancelExecQueue` (排队部分) are called by the disconnect/transport paths
   * already; they stay there so manual disconnects behave identically.
   */
  handleConnectionLostForAgents(connectionId, { reason = null, source = null, record = true } = {}) {
    if (connectionId === undefined || connectionId === null) return;
    const scope = this.agentScope();
    // Remember the outage: NEW borrow requests for this connection are
    // refused immediately instead of parking on a dead transport (the flag
    // clears when the transport is restored).
    this.borrowDeadConnections?.add(connectionId);
    if (record) void this.logUsageWithReason("connection-lost", { connectionId, reason, source });
    // Wake suspended borrow calls on THIS connection with "connection lost".
    for (const waitKey of [...(this.borrowWaits ?? []).keys()]) {
      if (!waitKey.endsWith(`\u0000${connectionId}`)) continue;
      this.settleBorrowWait(waitKey, { granted: false, reason: "connection-lost" });
    }
    // Withdraw this connection's pending requests: the panel cannot approve
    // a borrow of a dead transport.
    for (const record of scope.allPermissions()) {
      if (record.connectionId !== connectionId) continue;
      if (record.status !== "pending") continue;
      scope.revokePermission(record.agentKey, connectionId, Date.now());
      void this.logUsage("borrow-request-withdrawn", { agentKey: record.agentKey, connectionId, source: "connection-lost" });
      this.settleBorrowWait(`${record.agentKey}\u0000${connectionId}`, { granted: false, reason: "connection-lost" });
    }
  }

  /**
   * Run the borrow flow for one foreign connection. Callers arrive here with
   * resolveConnection's `borrow-required` verdict; the connection is live and
   * somebody else owns it. Returns `{ ok: true }` when a permission now
   * allows the call through (re-resolve), or the honest refusal.
   *
   * @param {string} connectionId - the borrowed target
   * @param {string|null} agentKey - the borrowing agent
   * @param {{ meta?: {key:string|null,isSubagent:boolean,ancestors:string[]}|null, command?: string, signal?: AbortSignal|null }} context
   */
  async acquireBorrow(connectionId, agentKey, { meta = null, command = "", signal = null, sharedTerminal = false, reuseRequest = false } = {}) {
    if (!isAgentKey(agentKey)) {
      return { ok: false, error: fail("borrow-required", t("该连接属于其他对话，请先建立自己的连接。")) };
    }
    // v0.8.0 step 3a (§2.8): a connection being reclaimed refuses new borrow
    // requests — its grants are being revoked and it is about to disconnect.
    if (this.reclaimInFlight?.has?.(connectionId)) {
      return { ok: false, error: fail("connection-reclaiming", t(`连接 ${this.shortConnectionLabel(connectionId)} 正在被回收，不再接受新的借用申请。`)) };
    }
    const scope = this.agentScope();
    const now = Date.now();
    const effectiveMeta = meta ?? this.resolveAgentMeta(agentKey);
    const existing = scope.permissionOf(agentKey, connectionId, now);
    if (existing?.status === "active") return { ok: true, borrowed: true };
    if (existing?.status === "revoking") {
      // Actionable refusal (2026-12-09): the bare sentence left a forked
      // session believing it had owned the connection and that the state was
      // transient. Name the owner and point at the diagnosis tool.
      const revokingOwner = scope.ownerOf(connectionId);
      // Two lines, joined here: `fail()` stores the message as given, and an
      // array would reach the host's deny reason as an array (rendered "a,b").
      return { ok: false, error: fail("borrow-revoked", [
        t("你对该连接的借用已被收回，正在等待在途操作结束；请改用自己的连接。"),
        t(`这条连接归属 ${isAgentKey(revokingOwner) ? this.shortAgentLabel(revokingOwner) : "unowned"}，不是你建立的；用 ssh_inspect 带 connection_id 可查看归属与替代方案。`)
      ].join("\n")) };
    }
    if (this.borrowDeadConnections?.has(connectionId)) {
      return { ok: false, error: fail("borrow-denied", t("该连接在等待借用确认期间断开，本次调用已取消；请稍后重试或改用自己的连接。")) };
    }
    // A connection already flagged dead or closing (auto-reconnect given up,
    // plugin unloading) is refused at once: parking on it would only end in
    // the request timeout, and the diagnosis reports the same verdict.
    const borrowTarget = this.connections.get(connectionId);
    if (borrowTarget?.dead === true || borrowTarget?.closing === true) {
      return { ok: false, error: fail("borrow-denied", t("这条连接已断开，现在不能借用；请稍后重试或改用自己的连接。")) };
    }
    // A reuse request carries no command: the card says "wants to reuse this
    // connection" instead of showing an empty command digest.
    const digest = reuseRequest ? null : this.borrowCommandDigest(command);
    // Switch on: grant directly (source "auto"), still leaving a trace.
    if (this.allowBorrow === true) {
      const granted = scope.grantPermission(agentKey, connectionId, { source: "auto", direct: true, at: now, commandDigest: digest });
      if (granted !== null) {
        this.notifyOwnerOfBorrow(connectionId, agentKey);
        void this.logUsage("borrow-granted", { agentKey, connectionId, command, source: "auto" });
        return { ok: true, borrowed: true };
      }
    } else if (effectiveMeta !== null && Array.isArray(effectiveMeta.ancestors)) {
      // Switch off: same conversation (the caller descends from the owner's
      // conversation) AND the conversation root idle → grant directly.
      const ownerKey = scope.ownerOf(connectionId);
      if (ownerKey !== null && effectiveMeta.ancestors.includes(ownerKey)) {
        const rootId = effectiveMeta.ancestors[effectiveMeta.ancestors.length - 1] ?? ownerKey;
        if (this.isConversationRootIdle(rootId)) {
          const granted = scope.grantPermission(agentKey, connectionId, { source: "auto", direct: true, at: now, commandDigest: digest });
          if (granted !== null) {
            this.notifyOwnerOfBorrow(connectionId, agentKey);
            void this.logUsage("borrow-granted", { agentKey, connectionId, command, source: "auto" });
            return { ok: true, borrowed: true };
          }
        }
      }
    }
    // Everything else: file the request card (or reuse this agent's own
    // pending one) and suspend the call until the panel answers.
    const cap = scope.pendingReasonOf(agentKey, connectionId);
    if (cap === "agent-cap") {
      return { ok: false, error: fail("borrow-request-capped", t("你已有一条待批的借用申请（同一时刻最多一条），请等它处理完毕后再试，或改用自己的连接。")) };
    }
    if (cap === "connection-cap") {
      return { ok: false, error: fail("borrow-request-capped", t("该连接的待批借用申请已达上限（3 条），请稍后再试，或改用自己的连接。")) };
    }
    if (cap === null) scope.requestPermission(agentKey, connectionId, { at: now, commandDigest: digest, sharedTerminal, reuseRequest });
    else if (cap === "self-pending" && sharedTerminal) {
      // W4: this agent already has a pending request for the SAME connection
      // and now asks to reuse it. The one card on screen must also disclose
      // the shared-terminal risk — upgrade the existing record in place, do
      // not file a second card and do not touch the authorization semantics.
      scope.markPendingSharedTerminal(agentKey, connectionId);
    }
    const waitKey = `${agentKey}\u0000${connectionId}`;
    const outcome = await this.waitBorrowDecision(waitKey, { timeoutMs: this.borrowRequestTimeoutMs, signal });
    if (!outcome.granted) {
      // A timeout or an aborted caller withdraws the request: nobody is
      // waiting on it anymore (design: 申请人消失时自动撤销). A lost
      // connection withdraws it too — the card could never be answered now.
      scope.revokePermission(agentKey, connectionId, Date.now());
      void this.logUsage("borrow-request-withdrawn", { agentKey, connectionId, source: outcome.reason });
      const message = outcome.reason === "timeout"
        ? t("借用申请超时未获同意，本次调用已取消。可请操作者在 SSH 面板处理申请后重试，或改用自己的连接。")
        : outcome.reason === "connection-lost"
          ? t("该连接在等待借用确认期间断开，本次调用已取消；请稍后重试或改用自己的连接。")
          : t("本次借用调用已取消，借用申请一并撤回。");
      return { ok: false, error: fail("borrow-denied", message) };
    }
    return { ok: true, borrowed: true };
  }

  /** Park one suspended call on a pending borrow request. Resolves exactly
   * once: the panel's decision, the timeout, or the caller's abort signal. */
  waitBorrowDecision(waitKey, { timeoutMs = 300_000, signal = null } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ granted: false, reason: "aborted" });
        return;
      }
      const wait = { resolve, timer: undefined, onAbort: undefined, signal: null };
      wait.timer = setTimeout(() => {
        if (this.borrowWaits.get(waitKey) === wait) this.borrowWaits.delete(waitKey);
        resolve({ granted: false, reason: "timeout" });
      }, timeoutMs);
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === "function") {
        wait.signal = signal;
        wait.onAbort = () => {
          if (this.borrowWaits.get(waitKey) === wait) this.borrowWaits.delete(waitKey);
          // Release the deadline too: a cancelled caller must not leave a
          // live timer holding the event loop for the rest of the timeout.
          clearTimeout(wait.timer);
          resolve({ granted: false, reason: "aborted" });
        };
        signal.addEventListener("abort", wait.onAbort, { once: true });
      }
      this.borrowWaits.set(waitKey, wait);
    });
  }

  /** Settle a suspended call: exactly-once, clears the timer and the abort
   * listener. Returns false when nobody is waiting (stale panel click). */
  settleBorrowWait(waitKey, outcome) {
    const wait = this.borrowWaits.get(waitKey);
    if (wait === undefined) return false;
    this.borrowWaits.delete(waitKey);
    if (wait.timer !== undefined) clearTimeout(wait.timer);
    if (wait.onAbort !== undefined && wait.signal !== null && wait.signal !== undefined) {
      wait.signal.removeEventListener("abort", wait.onAbort);
    }
    wait.resolve(outcome);
    return true;
  }

  /** Operator answered a borrow-request card with 同意 (decision 2: 面板同
   * 意=授权). The grant carries a fresh fingerprint binding this consent. */
  async borrowApprove(request) {
    const agentKey = isAgentKey(request?.agentKey) ? request.agentKey : null;
    const connectionId = request?.connectionId;
    const scope = this.agentScope();
    const now = Date.now();
    const record = scope.rawPermissionOf(agentKey, connectionId);
    if (record?.status !== "pending") {
      return { ok: false, error: fail("no-borrow-request", t("没有对应的待批借用申请（可能已超时或被撤回）。")) };
    }
    const granted = scope.grantPermission(agentKey, connectionId, { source: "operator", fingerprint: randomUUID(), at: now });
    if (granted === null) {
      return { ok: false, error: fail("borrow-grant-failed", t("借用授予失败，请重试。")) };
    }
    this.notifyOwnerOfBorrow(connectionId, agentKey);
    void this.logUsage("borrow-granted", { agentKey, connectionId, source: "operator" });
    this.settleBorrowWait(`${agentKey}\u0000${connectionId}`, { granted: true, reason: "operator" });
    return { ok: true, value: { ok: true } };
  }

  /** Operator answered a borrow-request card with 拒绝. The caller wakes up
   * to an honest refusal that names no other agent's business. */
  async borrowReject(request) {
    const agentKey = isAgentKey(request?.agentKey) ? request.agentKey : null;
    const connectionId = request?.connectionId;
    const scope = this.agentScope();
    const record = scope.rawPermissionOf(agentKey, connectionId);
    if (record?.status !== "pending") {
      return { ok: false, error: fail("no-borrow-request", t("没有对应的待批借用申请（可能已超时或被撤回）。")) };
    }
    scope.revokePermission(agentKey, connectionId, Date.now());
    void this.logUsage("borrow-denied", { agentKey, connectionId, source: "rejected" });
    this.settleBorrowWait(`${agentKey}\u0000${connectionId}`, { granted: false, reason: "rejected" });
    return { ok: true, value: { ok: true } };
  }

  /** Operator revokes one live permission from the panel ledger (gentle:
   * in-flight work finishes, new borrows are refused from now on). */
  async borrowRevoke(request) {
    const agentKey = isAgentKey(request?.agentKey) ? request.agentKey : null;
    const connectionId = request?.connectionId;
    const scope = this.agentScope();
    const record = scope.permissionOf(agentKey, connectionId, Date.now());
    if (record === undefined || (record.status !== "active" && record.status !== "revoking")) {
      return { ok: false, error: fail("no-borrow-permission", t("该借用许可不存在或已撤销。")) };
    }
    // Marks the revocation, cancels the borrower's queued work and completes
    // at once when nothing of theirs is in flight (0.6.4: before this the
    // permission stayed `revoking` forever). A second click on a revocation
    // that is still draining just re-checks it.
    this.beginGentleRevocation(agentKey, connectionId, "panel");
    return { ok: true, value: { ok: true } };
  }

  /**
   * Operator confirms the ownership of a profile connection after a restart
   * (step two F, decision 5). Identifies the profile by its persisted id, or
   * by any live connection opened under it. Clearing the stale record lets
   * agents re-bind that profile again; confirming everything is the "trust
   * them all" path. Unknown ids are an idempotent no-op.
   */
  async ownershipConfirm(request) {
    if (this.ownershipTable === null) {
      return { ok: false, error: fail("storage-not-ready", t("借用归属存储尚未就绪")) };
    }
    let profileId = request?.profileId ?? null;
    if (profileId === null && typeof request?.connectionId === "string" && request.connectionId !== "") {
      profileId = this.connections.get(request.connectionId)?.profileId ?? null;
    }
    if (profileId !== null && typeof profileId === "string") {
      try { await this.ownershipTable.delete(profileId); } catch { /* in-memory still clears */ }
      this.staleOwnership?.delete(profileId);
    } else if (request?.all === true) {
      for (const staleId of [...(this.staleOwnership?.keys() ?? [])]) {
        try { await this.ownershipTable.delete(staleId); } catch { /* keep going */ }
        this.staleOwnership?.delete(staleId);
      }
    } else {
      return { ok: false, error: fail("ownership-no-target", t("请指定要确认归属的服务器（profileId 或 connectionId），或 all: true 全部确认。")) };
    }
    return { ok: true, value: { remaining: this.staleOwnership?.size ?? 0 } };
  }

  /** The operator's view of the confirm gate: which profile connections are
   * still waiting for an ownership confirmation after the last restart. */
  ownershipPendingList() {
    const rows = [];
    for (const [profileId, stale] of this.staleOwnership ?? []) {
      const profile = this.profileTable?.get?.(profileId);
      const live = [...this.connections.values()].find((connection) => connection.profileId === profileId);
      rows.push({
        profileId,
        profileName: profile?.name ?? profileId,
        host: profile?.host ?? live?.host ?? null,
        port: profile?.port ?? live?.port ?? null,
        username: profile?.username ?? live?.username ?? null,
        staleOwnerKey: stale.ownerKey,
        staleOwnerLabel: this.shortAgentLabel(stale.ownerKey),
        staleAt: stale.at,
        liveConnectionId: live?.id ?? null
      });
    }
    // Result-envelope shape, matching borrowList: the descriptor schema is
    // resultSchema({ pending: [...] }), and the panel consumes book.pending.
    return { ok: true, value: { pending: rows } };
  }

  /** Gentle revocation of every live borrow permission (decision 55: flipping
   * the switch off is exactly revoking them one by one). Pending requests
   * wake up refused; live permissions drain their in-flight work and then
   * complete (0.6.4). */
  revokeAllBorrowPermissions() {
    const scope = this.agentScope();
    const now = Date.now();
    for (const record of this.borrowPermissionSummaries()) {
      if (record.status === "active" || record.status === "revoking") {
        this.beginGentleRevocation(record.agentKey, record.connectionId, "switch-off");
      } else if (record.status === "pending") {
        scope.revokePermission(record.agentKey, record.connectionId, now);
        void this.logUsage("borrow-request-withdrawn", { agentKey: record.agentKey, connectionId: record.connectionId, source: "switch-off" });
        this.settleBorrowWait(`${record.agentKey}\u0000${record.connectionId}`, { granted: false, reason: "rejected" });
      }
    }
  }

  /**
   * Live agents the panel can address (design: 连接上的按钮「设为我的默认
   * 连接」needs a target agent; the panel itself has no conversation
   * context, so the operator picks from this list). Root agents first, then
   * sub-agents; running ones before idle ones.
   */
  async agentsList() {
    const rows = [];
    const agents = this.ctx?.agents;
    // Host generations differ: DSH 0.3.0 exposes `list()` (agents carry their
    // session id as `.id`), older hosts expose `entries()`. Before v0.7.2 only
    // `entries()` was tried, so on 0.3.0 the picker and the borrow ledger
    // silently got an empty agent list.
    const listed = typeof agents?.list === "function"
      ? agents.list().map((agent) => [agent?.id, agent])
      : typeof agents?.entries === "function" ? [...agents.entries()] : [];
    if (listed.length > 0) {
      await this.refreshAgentTitles(listed.map(([agentKey]) => agentKey).filter((key) => isAgentKey(key)));
      for (const [agentKey, agent] of listed) {
        if (!isAgentKey(agentKey)) continue;
        const header = agent?.session?.header ?? {};
        const title = this.agentTitle(agentKey);
        rows.push({
          agentKey,
          label: this.shortAgentLabel(agentKey),
          // Operator-facing conversation title (see agentTitle): the picker
          // and borrow cards show the real conversation name when the host
          // service has one, instead of a bare agent-xxxx key tail.
          ...(title !== null ? { title } : {}),
          isSubagent: header.origin === "subagent",
          running: (agent?.status ?? "idle") === "running"
        });
      }
    }
    rows.sort((left, right) => Number(left.isSubagent) - Number(right.isSubagent) || Number(right.running) - Number(left.running) || left.label.localeCompare(right.label, "zh-Hans-CN"));
    return { ok: true, value: { agents: rows } };
  }

  /**
   * Panel action "设为我的默认连接" (design: 连接上的按钮): point the chosen
   * agent's default at this connection. Pointing NEVER takes ownership —
   * when the connection belongs to someone else the agent's next call goes
   * through the borrow flow (pointing is not using). A connection an agent
   * opened itself (unowned or own) keeps the normal adopt-as-owner behavior.
   */
  async setDefaultConnectionForAgent(request) {
    const agentKey = request?.agentKey ?? null;
    if (!isAgentKey(agentKey)) return { ok: false, error: fail("agent-required", t("请指定要设置默认连接的 Agent。")) };
    const connectionId = request?.connectionId ?? null;
    const connection = this.connections.get(connectionId);
    if (connection === undefined) return { ok: false, error: fail("no-connection", noConnectionGuidance(connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    if (connection.dead || connection.closing) return { ok: false, error: fail("connection-lost", t(`连接 ${this.shortConnectionLabel(connectionId)} 已断开，不能设为默认连接。`)) };
    const scope = this.agentScope();
    const owner = scope.ownerOf(connectionId);
    if (owner !== null && owner !== agentKey) {
      scope.setDefaultConnectionUnowned(agentKey, connectionId);
    } else {
      scope.setDefaultConnection(agentKey, connectionId);
    }
    void this.logUsage("default-set", { agentKey, connectionId, source: "panel" });
    return { ok: true, value: { agentKey, connectionId, borrowed: owner !== null && owner !== agentKey } };
  }

  // ── v0.8.0 step 3a: lifecycle reclaim / transfer / keep (design §2) ────────
  //
  // The owner-ended pipeline (Capture → forgetAgent → per-connection dispose),
  // the automatic and manual ownership transfers, the per-connection keep mark,
  // the full gentle-reclaim chain, and the 30s reconcile + idle sweep that
  // backstops a missed `agent/disposed` event. All rules default to the safe
  // posture: reclaim switches OFF (D1), unowned connections never touched (D2),
  // keep wins over everything (D3), transfer target must be alive (D4).

  /**
   * Whether the host registry still lists this agent as alive. dsh-agent's
   * AgentRegistry.get returns undefined for a disposed agent, and the registry
   * removes the entry BEFORE `agent/disposed` fires — so inside the event (and
   * in the reconcile sweep) "not in the registry" is exactly "ended".
   */
  isAgentAlive(agentKey) {
    if (!isAgentKey(agentKey)) return false;
    try {
      return this.ctx?.agents?.get?.(agentKey) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Liveness evidence for the reconcile backstop (M7): ONLY the owner's own
   * in-flight borrowed calls, held write lease or working flag. Another agent's
   * pending borrow request is never evidence for this owner; the three are
   * combined so a resume gap (agent briefly absent but still working) is not
   * mistaken for an end.
   */
  ownerHasOwnActivity(agentKey) {
    const scope = this.agentScope();
    if (scope.isWorking(agentKey)) return true;
    for (const lease of scope.allLeases()) {
      if (lease.holder === agentKey) return true;
    }
    const maxAge = this.revocationDrainMaxAgeMs();
    for (const connectionId of this.connections?.keys?.() ?? []) {
      if (scope.borrowedCallCount(connectionId, agentKey, { maxAgeMs: maxAge }) > 0) return true;
    }
    return false;
  }

  /**
   * Owner-ended handling (design §2.3, idempotent). Trigger: `agent/disposed`
   * ∪ the reconcile backstop ∪ (future) sub-agent end events. A repeated
   * trigger for the same key is a no-op: the capture finds nothing owned.
   * Order is fixed by D7 — Capture BEFORE forgetAgent, so the transfer
   * candidates are read while the permission rows still exist.
   */
  async handleAgentEnded(agentKey) {
    if (!isAgentKey(agentKey)) return { ok: true, handled: 0 };
    const scope = this.agentScope();
    const owned = scope.ownedConnections().filter(([, owner]) => owner === agentKey);
    // 1. Capture: per owned connection, the ACTIVE borrow grants sorted by
    //    grant time ascending, filtered to borrowers the registry still lists
    //    (D4: earliest live borrower wins; dead borrowers are skipped).
    const candidates = new Map();
    for (const [connectionId] of owned) {
      const grants = scope.permissionsOfConnection(connectionId)
        .filter((record) => record.status === "active" && record.agentKey !== agentKey)
        .sort((left, right) => (left.grantedAt ?? 0) - (right.grantedAt ?? 0));
      candidates.set(connectionId, grants.map((record) => record.agentKey).filter((key) => this.isAgentAlive(key)));
    }
    // 2. forgetAgent: the ENDED agent's defaults/cursors/directories/
    //    permissions/queue/lease/working state go; Connections stay (the owner
    //    field is untouched here — step 3 moves or unbinds it).
    scope.forgetAgent(agentKey);
    // 3. Per-connection disposition, each in its own try/catch: a failure must
    //    never leave a connection locked by a dead owner (M1) — the fallback
    //    unbinds the owner to null.
    let handled = 0;
    for (const [connectionId, aliveKeys] of candidates) {
      try {
        await this.disposeConnectionOfEndedOwner(connectionId, agentKey, aliveKeys);
        handled += 1;
      } catch {
        try { scope.setOwner(connectionId, null); } catch { /* best effort */ }
      }
    }
    // 4. Zombie-permission sweep (M2): forgetAgent only removed the ended
    //    agent's own grants; borrowers that died earlier leave stale rows.
    this.sweepZombiePermissions();
    return { ok: true, handled };
  }

  /**
   * One connection's disposition after its owner ended (§2.3 a–d, in priority
   * order keep > auto-transfer > 结束即断 > unbind). Idempotent: a second event
   * finds the owner already moved on, or the connection already recycled.
   */
  async disposeConnectionOfEndedOwner(connectionId, endedOwnerKey, candidateKeys) {
    const scope = this.agentScope();
    if (scope.ownerOf(connectionId) !== endedOwnerKey) return;
    if (this.reclaimInFlight?.has?.(connectionId)) return;
    const connection = this.connections?.get?.(connectionId);
    if (connection === undefined) return;
    // (a) keep wins over everything (D3): unbind, the connection stays (now
    //     unowned — any agent may use it, v0.7.5 semantics).
    if (scope.keepOf(connectionId)) {
      scope.setOwner(connectionId, null);
      void this.logUsage("owner-ended-keep-unbind", { agentKey: endedOwnerKey, connectionId, source: "keep" });
      return;
    }
    // (b) auto-transfer to the earliest live borrower (D4, fixed rule — does
    //     not depend on either reclaim switch).
    if (candidateKeys.length > 0) {
      await this.autoTransferOwnership(connectionId, endedOwnerKey, candidateKeys[0], "owner-ended");
      return;
    }
    // (c) 结束即断 on → the full gentle-reclaim chain, ending in a disconnect.
    if (this.reclaimEndDisconnect === true) {
      await this.reclaimConnection(connectionId, { reason: "owner-ended", endedOwnerKey });
      return;
    }
    // (d) default (switch off): unbind, the connection stays unowned.
    scope.setOwner(connectionId, null);
    void this.logUsage("owner-ended-unbind", { agentKey: endedOwnerKey, connectionId, source: "default" });
  }

  /**
   * Auto-transfer (design §2.5): hand ownership to a live borrower, drop its
   * borrow grant on this connection (D14 — an owner never self-borrows, and a
   * kept grant would let the new owner "revoke" its own connection), remind the
   * new owner (inject, never wake — D6), and audit. `transferFrom` is an AUDIT
   * field only (D11): it rides the usage log's `source`, the ownership storage
   * domain is NOT extended.
   */
  async autoTransferOwnership(connectionId, fromKey, toKey, source) {
    const scope = this.agentScope();
    if (!this.isAgentAlive(toKey)) return false;
    if (scope.ownerOf(connectionId) === toKey) return true;
    scope.transferOwner(connectionId, toKey); // also clears the old owner's default pointer
    scope.deletePermission(toKey, connectionId); // D14
    this.notifyOwnershipTransfer(connectionId, toKey, fromKey, source);
    void this.logUsage("ownership-transfer", { agentKey: toKey, connectionId, source: `${source}:${fromKey ?? "unowned"}` });
    return true;
  }

  /**
   * Fixed-template notice to the NEW owner after a transfer (inject, never
   * wake — D6). Only the new owner is told; a disposed old owner cannot be
   * reached and is simply skipped.
   */
  notifyOwnershipTransfer(connectionId, toKey, fromKey, source) {
    try {
      const label = this.shortConnectionLabel(connectionId);
      const from = fromKey === null || fromKey === undefined ? t("无主连接") : this.shortAgentLabel(fromKey);
      const reason = source === "owner-ended" ? t("（原拥有者已结束）") : t("（操作者转交）");
      this.injectOwnerNotice(connectionId, null, t(`连接 ${label} 已转给你${reason}，原属于 ${from}。你现在拥有它的全部能力；本条提醒不会唤醒你的会话。`));
    } catch { /* the reminder is decoration; the transfer already succeeded */ }
  }

  /**
   * Panel action 「转交…」 (design §2.6). Validation and the move happen in ONE
   * synchronous tick — there is no await between check and transfer, so the
   * window is atomic by construction and a borrow request cannot slip into a
   * half-transferred state. Works on unowned (operator) connections too (D2:
   * the operator initiates).
   */
  async ownershipTransfer(request) {
    const connectionId = request?.connectionId;
    const agentKey = request?.agentKey;
    if (!isAgentKey(agentKey)) return { ok: false, error: fail("agent-required", t("请指定要转交拥有权的 Agent。")) };
    const connection = this.connections?.get?.(connectionId);
    if (connection === undefined) return { ok: false, error: fail("connection-gone", t(`连接 ${this.shortConnectionLabel(connectionId)} 已不存在，无法转交。`)) };
    if (connection.dead || connection.closing) return { ok: false, error: fail("connection-lost", t(`连接 ${this.shortConnectionLabel(connectionId)} 已断开，无法转交。`)) };
    // 1. target must be alive (same registry source as agentsList).
    if (!this.isAgentAlive(agentKey)) return { ok: false, error: fail("agent-not-found", t(`目标 Agent ${this.shortAgentLabel(agentKey)} 已不存在或已结束。`)) };
    const scope = this.agentScope();
    // 3. conflict (D9): the target already owns ANOTHER restricted-host
    //    connection to the SAME hostKey — a single-session host cannot serve
    //    two owned logins. Restricted connections to different hosts never
    //    conflict, and a non-restricted duplicate is not a conflict either.
    const targetHostKey = hostKeyOf(connection);
    for (const [otherId, other] of this.connections ?? []) {
      if (otherId === connectionId) continue;
      if (scope.ownerOf(otherId) !== agentKey) continue;
      if (!this.isRestrictedHost(other.profileId)) continue;
      if (hostKeyOf(other) !== targetHostKey) continue;
      return { ok: false, error: fail("conflict-restricted-owner", t(`目标 Agent 已拥有同一受限主机的另一条连接（${this.shortConnectionLabel(otherId)}）；单会话主机不能同时拥有两条，转交未执行。`)) };
    }
    // 2. target is borrowing this connection → dissolve the grant into the
    //    promotion (D14) and cancel its queued work on it (nothing of theirs
    //    is interrupted; it is becoming the owner).
    const perm = scope.rawPermissionOf(agentKey, connectionId);
    const absorbedBorrow = perm !== undefined && (perm.status === "active" || perm.status === "revoking");
    if (absorbedBorrow) {
      scope.deletePermission(agentKey, connectionId);
      this.cancelQueuedForBorrower(connectionId, agentKey);
    }
    const fromKey = scope.ownerOf(connectionId);
    // The atomic move (same tick): transfer ownership, clear the old owner's
    // per-connection directory (M3/D14 — the old owner stays alive so
    // forgetAgent is NOT called; only its record on THIS connection goes),
    // remind the new owner, audit.
    scope.transferOwner(connectionId, agentKey);
    scope.setDirectory(fromKey, connectionId, null);
    this.notifyOwnershipTransfer(connectionId, agentKey, fromKey, "manual");
    void this.logUsage("ownership-transfer", { agentKey, connectionId, source: `manual:${fromKey ?? "unowned"}` });
    return { ok: true, value: { ok: true, connectionId, agentKey, absorbedBorrow } };
  }

  /**
   * Panel action 「保留」 toggle (design §2.7, D3/D11). The mark lives ONLY in
   * the in-memory scope connection entry (cleared on restart); while set, every
   * automatic reclaim/transfer rule skips this connection.
   */
  async connectionKeepSet(request) {
    const connectionId = request?.connectionId;
    const connection = this.connections?.get?.(connectionId);
    if (connection === undefined) return { ok: false, error: fail("connection-gone", t(`连接 ${this.shortConnectionLabel(connectionId)} 已不存在。`)) };
    const keep = request?.keep === true;
    this.agentScope().setKeep(connectionId, keep);
    void this.logUsage(keep ? "connection-kept" : "connection-unkept", { connectionId, source: "panel" });
    return { ok: true, value: { connectionId, keep } };
  }

  /**
   * The full pre-reclaim disposal chain (design §2.8), shared by 结束即断,
   * 空闲即断 and any future reclaim trigger. Gentle throughout: in-flight
   * borrowed work finishes, queued work cancels, pending requests withdraw,
   * tunnels/DB connections close, and the physical connection is torn down
   * only after the drain. Re-entrancy is guarded by reclaimInFlight; the
   * recycling flag rides the connection record and dies with it.
   */
  async reclaimConnection(connectionId, { reason, endedOwnerKey = null } = {}) {
    const scope = this.agentScope();
    const connection = this.connections?.get?.(connectionId);
    if (connection === undefined) return false;
    if (this.reclaimInFlight?.has?.(connectionId)) return false;
    this.reclaimInFlight ??= new Set();
    this.reclaimInFlight.add(connectionId);
    connection.recycling = true;
    try {
      // 1. cancel queued exec (they have not started; nothing is interrupted).
      this.cancelExecQueue(connectionId);
      // 2. withdraw pending borrow requests — nobody will answer a card for a
      //    connection about to die.
      for (const record of scope.permissionsOfConnection(connectionId)) {
        if (record.status !== "pending") continue;
        scope.revokePermission(record.agentKey, connectionId, Date.now());
        void this.logUsage("borrow-request-withdrawn", { agentKey: record.agentKey, connectionId, source: `reclaim:${reason}` });
        this.settleBorrowWait(`${record.agentKey}\u0000${connectionId}`, { granted: false, reason: "connection-lost" });
      }
      // 3. gentle revocation of every live grant: mark revoking FIRST, then
      //    settle each one (settleBorrowRevocation only processes `revoking`,
      //    S1). In-flight work finishes; the lease returns at its natural point.
      const borrowers = [];
      for (const record of scope.permissionsOfConnection(connectionId)) {
        const live = scope.permissionOf(record.agentKey, record.connectionId);
        if (live?.status === "active") {
          scope.beginPermissionRevocation(record.agentKey, connectionId, Date.now());
          this.revocationSources ??= new Map();
          this.revocationSources.set(`${record.agentKey}\u0000${connectionId}`, `reclaim:${reason}`);
          borrowers.push(record.agentKey);
        } else if (live?.status === "revoking") {
          borrowers.push(record.agentKey);
        }
      }
      for (const agentKey of borrowers) {
        try { this.settleBorrowRevocation(agentKey, connectionId); } catch { /* the drain wait covers it */ }
      }
      // 4. close DB connections + borrower tunnels established on it, and tell
      //    their creators (fixed template, inject never wake).
      try { this.dbOps?.closeForSshConnection?.(connectionId); } catch { /* best effort */ }
      for (const agentKey of borrowers) {
        try { await this.closeBorrowerTunnels(connectionId, agentKey); } catch { /* best effort */ }
        this.injectOwnerNotice(connectionId, agentKey, t(`连接 ${this.shortConnectionLabel(connectionId)} 正在被回收，你在其上建立的隧道与数据库连接已关闭。`));
      }
      // 5. wait for the in-flight drain (borrowed calls + working leases).
      await this.waitForConnectionDrain(connectionId);
      // 6. tear down the physical connection via the internal path — this
      //    bypasses the borrower no-disconnect guard, which only guards
      //    AGENT-initiated disconnectCurrentConnection. disconnect() clears
      //    ownership, permissions, directories, queue and lease (forgetConnection).
      await this.disconnect({ connectionId }, { reason: reclaimCloseReason(reason) });
      void this.logUsage("reclaim", { agentKey: endedOwnerKey, connectionId, source: reason });
      return true;
    } finally {
      this.reclaimInFlight?.delete?.(connectionId);
      const conn = this.connections?.get?.(connectionId);
      if (conn !== undefined) conn.recycling = false;
    }
  }

  /**
   * Wait until nothing is in flight on `connectionId` anymore. Polls on a short
   * interval with a hard ceiling (mirroring the revocation drain clock) so a
   * leaked registry entry can never hang the reclaim forever. Returns true when
   * drained, false on timeout. Test seams: timeoutMs / pollMs.
   *
   * The polling timer is deliberately NOT unref'd: this promise is awaited by
   * the reclaim chain, and the timer is the only thing keeping the event loop
   * alive until it resolves. An unref'd timer lets the loop drain while the
   * promise is still pending — Node 22's test runner then reports the test as
   * cancelledByParent (CI run 50669395894). The timer resolves on its own and
   * ends, so it cannot leak; background timers (reclaim sweep, revocation
   * settle, usage retention) keep their unref because nothing awaits them.
   */
  async waitForConnectionDrain(connectionId, { timeoutMs, pollMs } = {}) {
    const ceiling = timeoutMs ?? this.revocationDrainMaxAgeMs() + 5_000;
    const interval = pollMs ?? 250;
    const deadline = Date.now() + ceiling;
    while (Date.now() < deadline) {
      if (!this.connectionHasInFlight(connectionId)) return true;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, interval);
        void timer; // ref'd on purpose — see the note above; do NOT unref.
      });
    }
    return !this.connectionHasInFlight(connectionId);
  }

  /**
   * Whether anything is still in flight on this connection: a borrowed call, or
   * a lease whose holder is still working. The owner's own lease/working state
   * counts too (the idle-reclaim path).
   */
  connectionHasInFlight(connectionId) {
    const scope = this.agentScope();
    const maxAge = this.revocationDrainMaxAgeMs();
    for (const record of scope.permissionsOfConnection(connectionId)) {
      if (record.status !== "active" && record.status !== "revoking") continue;
      if (scope.borrowedCallCount(connectionId, record.agentKey, { maxAgeMs: maxAge }) > 0) return true;
      if (scope.leaseHolder(connectionId) === record.agentKey && scope.isWorking(record.agentKey)) return true;
    }
    const owner = scope.ownerOf(connectionId);
    if (isAgentKey(owner) && scope.leaseHolder(connectionId) === owner && scope.isWorking(owner)) return true;
    return false;
  }

  /** Any pending borrow request still parked on this connection. */
  connectionHasPendingBorrow(connectionId) {
    for (const record of this.agentScope().permissionsOfConnection(connectionId)) {
      if (record.status === "pending") return true;
    }
    return false;
  }

  /**
   * OSC 133 overlay (design §2.2, D13): when a session's shell emits prompt
   * markers AND is not sitting at a prompt, treat the connection as busy (a
   * foreground command is running even if no fleet tool call is registered).
   * When no shell-integration data exists — the common case, the operator never
   * ran 「启用 shell 集成」— this returns false and the activity timestamp alone
   * judges idleness.
   */
  connectionHasActiveTerminal(connectionId) {
    const connection = this.connections?.get?.(connectionId);
    if (connection === undefined) return false;
    for (const sessionId of connection.sessions ?? []) {
      const session = this.sessions?.get?.(sessionId);
      const snapshot = session?.shellIntegration?.snapshot?.();
      if (snapshot === undefined || snapshot === null) continue; // no OSC133 data
      if (session.exited === null && snapshot.atPrompt === false) return true; // mid-command
    }
    return false;
  }

  /**
   * Zombie-permission sweep (M2): drop every permission whose agent no longer
   * exists in the host registry. forgetAgent only removes the ENDED agent's own
   * grants; a borrower that died earlier would otherwise keep the connection
   * looking shared forever.
   */
  sweepZombiePermissions() {
    const scope = this.agentScope();
    let removed = 0;
    for (const record of scope.allPermissions()) {
      if (this.isAgentAlive(record.agentKey)) continue;
      scope.deletePermission(record.agentKey, record.connectionId);
      removed += 1;
    }
    return removed;
  }

  /**
   * Arm the 30s reconcile + idle-reclaim sweep (design §2.1/§2.4). Registered
   * through ctx.effect so unload clears it; the timer is unref'd so it never
   * holds the process open (same pattern as armRevocationSettle).
   */
  armReclaimSweeps() {
    if (this.reclaimSweepTimer !== null && this.reclaimSweepTimer !== undefined) return;
    this.reclaimSweepTimer = setInterval(() => {
      try { void this.runReclaimSweep(); } catch { /* the next tick retries */ }
    }, RECLAIM_SWEEP_INTERVAL_MS);
    if (typeof this.reclaimSweepTimer.unref === "function") this.reclaimSweepTimer.unref();
    try {
      this.ctx.effect(() => () => {
        if (this.reclaimSweepTimer !== null && this.reclaimSweepTimer !== undefined) {
          clearInterval(this.reclaimSweepTimer);
          this.reclaimSweepTimer = null;
        }
      }, "ssh-fleet: reclaim sweep timer");
    } catch { /* a host without effect still runs the sweep for this session */ }
  }

  /** One sweep tick: owner reconcile (backstop) + idle-reclaim pass. */
  async runReclaimSweep() {
    this.runOwnerReconcile();
    await this.runIdleReclaimSweep();
    // v0.8.0 step 3d: async-queue timeout backstop (design §5). The async
    // caller is gone, so the sweep is the only watch on the deadline.
    this.sweepAsyncQueueTickets();
  }

  /**
   * Reconcile backstop (design §2.1, D8): an owned connection whose owner the
   * registry no longer lists is only treated as ENDED after consecutive misses.
   * Liveness is judged by the owner's OWN activity (M7) — never another agent's
   * pending borrow request.
   */
  runOwnerReconcile() {
    const scope = this.agentScope();
    this.reconcileMissing ??= new Map();
    const seen = new Set();
    for (const [, ownerKey] of scope.ownedConnections()) {
      seen.add(ownerKey);
      if (this.isAgentAlive(ownerKey)) {
        this.reconcileMissing.delete(ownerKey);
        continue;
      }
      if (this.ownerHasOwnActivity(ownerKey)) {
        this.reconcileMissing.delete(ownerKey);
        continue;
      }
      const misses = (this.reconcileMissing.get(ownerKey) ?? 0) + 1;
      this.reconcileMissing.set(ownerKey, misses);
      if (misses >= 2) {
        this.reconcileMissing.delete(ownerKey);
        void this.handleAgentEnded(ownerKey);
      }
    }
    // Forget missing-counts for owners that no longer own anything.
    for (const ownerKey of [...this.reconcileMissing.keys()]) {
      if (!seen.has(ownerKey)) this.reconcileMissing.delete(ownerKey);
    }
  }

  /**
   * Idle-reclaim pass (design §2.4): owned, live-owner, non-keep, non-busy
   * connections past the idle window are reclaimed when 空闲即断 is on. Unowned
   * connections are never touched (D2 — the operator's own connections).
   */
  async runIdleReclaimSweep() {
    const scope = this.agentScope();
    const idleMs = this.reclaimIdleMinutes * 60_000;
    const now = Date.now();
    for (const [connectionId, ownerKey] of scope.ownedConnections()) {
      if (!isAgentKey(ownerKey)) continue; // 无主豁免 (D2)
      if (!this.isAgentAlive(ownerKey)) continue; // a dead owner is the reconcile's job
      const connection = this.connections?.get?.(connectionId);
      if (connection === undefined || connection.dead || connection.closing) continue;
      if (this.reclaimInFlight?.has?.(connectionId)) continue;
      if (scope.keepOf(connectionId)) continue; // keep wins (D3)
      if (this.connectionHasInFlight(connectionId)) continue;
      if (scope.queueOf(connectionId).length > 0) continue;
      if (this.connectionHasPendingBorrow(connectionId)) continue;
      if (this.connectionHasActiveTerminal(connectionId)) continue; // OSC133 overlay
      const lastUsed = scope.lastUsedAt(connectionId);
      if (lastUsed === null || now - lastUsed < idleMs) continue;
      if (this.reclaimIdleDisconnect !== true) continue; // switch off → never disconnect (D1)
      await this.reclaimConnection(connectionId, { reason: "idle", endedOwnerKey: ownerKey });
    }
  }

  /**
   * The tool-call wrapper around borrow-required: run the flow, and when a
   * permission now exists re-resolve so the body sees the same connection
   * the caller asked for. A pin is re-checked against the caller the same
   * way — the borrow grant widens WHO may use the connection, never WHICH
   * connection the call was pinned to.
   */
  async maybeBorrowConnection(resolved, agentKey, context = {}) {
    if (resolved.ok || resolved.error?.code !== "borrow-required" || !isAgentKey(agentKey)) return resolved;
    const outcome = await this.acquireBorrow(resolved.error.connectionId, agentKey, context);
    if (!outcome.ok) return outcome;
    return this.resolveConnection(resolved.error.connectionId, agentKey);
  }

  /**
   * Resolve a tool call's target connection, running the borrow flow when
   * the call names a foreign connection. The request rides along so the
   * request card can show a digest of what the caller is about to do.
   */
  async resolveCallTarget(connectionId, agentKey, request = {}) {
    // Step-two G: the idle-lease sweep deliberately does NOT run here or in
    // the lease gate loop — both run BEFORE the caller's working marker is
    // set, so the sweep would yank a lease its own holder (or a scope-level
    // holder with no in-flight write) still needs. The sweep instead runs
    // once a writer has SAFELY acquired the lease (see acquireWriteLease).
    const resolved = this.resolveConnection(connectionId, agentKey);
    if (!resolved.ok) {
      const command = request?.command ?? request?.remotePath ?? request?.path ?? request?.localPath ?? request?.resource ?? "";
      return this.maybeBorrowConnection(resolved, agentKey, { command });
    }
    return resolved;
  }

  /**
   * The connection one tool call acts on, resolved ONCE per call: a pinned
   * connection (recorded by the approval pre-execute hook for this call and
   * this caller) wins, otherwise resolveConnection for the caller.
   *
   * A pin narrows WHICH connection the body uses; it never widens WHO may use
   * it. When the pinned connection exists but the caller may not use it, the
   * call FAILS with that reason: silently falling back to another connection
   * would retarget a command the operator may already have approved elsewhere.
   *
   * A `borrow-required` verdict on an agent call runs the borrow flow and
   * may suspend the call on the panel's request card.
   */
  async resolveCallConnection(request, agentKey = null) {
    const pinned = request?.pinnedConnectionId ?? (request?.callId !== undefined ? this.takePinnedConnection(request.callId, agentKey) : null);
    if (pinned !== null && pinned !== undefined) {
      const connection = this.connections.get(pinned);
      if (connection !== undefined) {
        const resolved = this.resolveConnection(pinned, agentKey);
        if (!resolved.ok) return this.maybeBorrowConnection(resolved, agentKey, { command: request?.command ?? "" });
        return resolved;
      }
    }
    const resolved = this.resolveConnection(request?.connectionId, agentKey);
    if (!resolved.ok) return this.maybeBorrowConnection(resolved, agentKey, { command: request?.command ?? "" });
    return resolved;
  }

  /** Execute a command on the caller's (explicit, pinned or default) SSH
   * connection. An agent caller first takes a slot in the connection's FIFO
   * (step two C: sync-wait queueing): the call blocks until its turn, then
   * runs, and the result comes back from THIS call — nothing is deferred.
   * Queue timeout and command timeout are separate clocks and separate
   * refusals. The panel and system callers (no agentKey) never queue. */
  async executeCommand(request) {
    const selected = await this.resolveCallConnection(request, request?.agentKey ?? null);
    if (!selected.ok) return selected;
    const agentKey = request?.agentKey ?? null;
    const slot = await this.acquireExecSlot(selected.connectionId, agentKey, {
      command: request?.command ?? "",
      signal: request?.signal ?? null
    });
    if (!slot.ok) return slot;
    // v0.8.0 step 3d: async queue mode — the receipt goes straight back; the
    // command runs on the caller's RE-INVOCATION after the wake (design §5).
    // The host validates EVERY successful tool result against the tool's
    // registered output schema (dsh-tools createSuccessResult), so the receipt
    // carries neutral placeholders for the required execution fields — the
    // same pattern blockedExecResult uses. The render path checks `queued`
    // first, so these placeholders never surface as command output.
    if (slot.queued === true) {
      const now = new Date().toISOString();
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          queued: true,
          ticket: slot.ticket,
          position: slot.position,
          queueLength: slot.queueLength,
          message: slot.message,
          exitCode: null,
          stdout: "",
          stderr: "",
          cwd: null,
          commandId: "",
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
          truncated: false,
          timedOut: false,
          redacted: false
        }
      };
    }
    try {
      const result = await this.execOnConnection(selected.connectionId, request.command, request.timeoutMs, false, request.approvalToken, agentKey);
      if (result.blocked) {
        return {
          ok: true,
          value: {
            connectionId: selected.connectionId,
            host: selected.connection.host,
            ...result.value,
            redacted: false
          }
        };
      }
      if (!result.ok) {
        // W3: an unknown outcome is not a failure the agent can act on — it
        // is a result whose exit code is unknown. The service keeps the
        // `exec-outcome-unknown` code; the tool boundary turns it into a
        // structured result so the bytes that did arrive reach the model
        // instead of a plain-text error that drops them. A refused channel
        // (`exec-not-dispatched`) is known to have run nothing and says so.
        if ((result.error?.code === "exec-outcome-unknown" || result.error?.code === "exec-not-dispatched")
          && result.error.partial !== undefined) {
          const partial = result.error.partial;
          const now = new Date().toISOString();
          return {
            ok: true,
            value: {
              connectionId: selected.connectionId,
              host: selected.connection.host,
              exitCode: null,
              stdout: partial.stdout ?? "",
              stderr: partial.stderr ?? "",
              cwd: partial.cwd ?? null,
              commandId: partial.commandId ?? "",
              startedAt: partial.startedAt ?? now,
              finishedAt: partial.finishedAt ?? now,
              durationMs: partial.durationMs ?? 0,
              truncated: partial.truncated === true,
              timedOut: false,
              redacted: partial.redacted === true,
              outcome: partial.outcome ?? "unknown",
              incomplete: partial.incomplete === true,
              ...(typeof partial.reason === "string" && partial.reason !== "" ? { reason: partial.reason } : {}),
              ...(typeof partial.partialLogPath === "string"
                ? { partialLogPath: partial.partialLogPath, partialLogBytes: partial.partialLogBytes ?? 0 }
                : {})
            }
          };
        }
        return result;
      }
      const { exitCode, stdout, stderr, cwd, commandId, startedAt, finishedAt, durationMs, truncated, timedOut } = result.value;
      const safeStdout = redactForModel(stdout);
      const safeStderr = redactForModel(stderr);
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          exitCode,
          stdout: safeStdout.text,
          stderr: safeStderr.text,
          cwd,
          commandId,
          startedAt,
          finishedAt,
          durationMs,
          truncated,
          timedOut,
          redacted: safeStdout.redacted || safeStderr.redacted
        }
      };
    } finally {
      this.releaseExecSlot(selected.connectionId, agentKey, slot.seq);
    }
  }

  /** Read terminal output; the read position is the CALLING agent's own.
   * Reading needs no lease, but naming a foreign connection still goes
   * through the borrow flow. */
  async readCurrentConnection(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const result = this.readConnectionOutput(selected.connectionId, request.mode, request?.agentKey ?? null);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        ...result.value
      }
    };
  }

  /**
   * Make sure the target connection has a live PTY session so agent input can
   * actually be submitted. With multiple open connections and no terminal open
   * on the target yet, a plain write would otherwise drop the input (0 bytes
   * written). Resolves the connection by id or the caller's default, then
   * opens a session lazily when none is live.
   */
  async ensureSessionForWrite(connectionId, agentKey = null) {
    const selected = this.resolveConnection(connectionId, agentKey);
    if (!selected.ok) return selected;
    const live = [...selected.connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== void 0 && session.exited === null && session.stream !== null;
    });
    if (live) return { ok: true, connectionId: selected.connectionId };
    const opened = await this.openSession({ connectionId: selected.connectionId, cols: 100, rows: 30, openedBy: "agent", agentKey });
    if (!opened.ok) return opened;
    return { ok: true, connectionId: selected.connectionId };
  }

  /** Send tool input to the explicit or caller's default SSH connection.
   * Step two D: an agent writing to a BORROWED connection first holds the
   * connection's write lease — without one the call parks until the lease is
   * free, the park timeout (the queue timeout clock) or the caller aborts.
   * The owner's park marks the lease revoking (owner priority, decision S5);
   * after the third lost run the holder gets a protected window. `releaseLease`
   * is the give-up path: return the lease without sending anything. */
  async writeCurrentConnection(request) {
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    const agentKey = request?.agentKey ?? null;
    if (request.releaseLease === true) {
      const returned = this.returnWriteLease(selected.connectionId, agentKey);
      if (!returned) {
        return { ok: false, error: fail("lease-not-held", t("你当前没有持有该连接的写租约，无需交还。")) };
      }
      return { ok: true, value: { written: 0, leaseReleased: true } };
    }
    if (isAgentKey(agentKey)) {
      const scope = this.agentScope();
      // Step two G: a parked or in-flight writer is NOT idle — mark it
      // working for the whole lease lifecycle (gate + write + give-back), or
      // the idle sweep would yank the lease out from under it (S5 gentle
      // preemption would degenerate into a silent steal).
      scope.setWorking(agentKey, true);
      try {
        const ownerKey = scope.ownerOf(selected.connectionId);
        const holder = scope.leaseHolder(selected.connectionId);
        // Two paths park here (step two D): writing a BORROWED connection
        // always takes the lease first; the OWNER arriving while a borrower
        // holds the lease parks too — with owner priority (gentle preemption,
        // S5) instead of barging in mid-write.
        const borrowedConnection = ownerKey !== null && ownerKey !== agentKey;
        const leaseHeldByOther = holder !== null && holder !== agentKey;
        if (borrowedConnection || leaseHeldByOther) {
          const gate = await this.acquireWriteLease(selected.connectionId, agentKey, ownerKey, { signal: request?.signal ?? null });
          if (!gate.ok) return gate;
        }
        // NOTE: `return promise` inside try/finally runs the finally BEFORE
        // the promise settles (classic JS trap) — the give-back must happen
        // AFTER the write completes, so await explicitly.
        let result;
        try {
          result = await this.writeToConnection(selected.connectionId, request.input);
        } finally {
          // Clear working BEFORE the give-back: the moment the lease is
          // free, parked waiters may take it, and this writer must no longer
          // look busy.
          scope.setWorking(agentKey, false);
          this.maybeReturnWriteLease(selected.connectionId, agentKey);
        }
        // Step two E: a bare `cd` typed through the shared terminal updates the
        // WRITING agent's recorded directory (plugin-side parse of the input
        // line — no shell probing involved).
        if (result.ok) this.noteWriteDirectory(selected.connectionId, agentKey, request.input);
        return result;
      } catch (error) {
        scope.setWorking(agentKey, false);
        this.maybeReturnWriteLease(selected.connectionId, agentKey);
        throw error;
      }
    }
    // Panel / non-agent writers: no lease lifecycle to manage.
    let result;
    try {
      result = await this.writeToConnection(selected.connectionId, request.input);
    } finally {
      this.maybeReturnWriteLease(selected.connectionId, agentKey);
    }
    if (result.ok) this.noteWriteDirectory(selected.connectionId, agentKey, request.input);
    return result;
  }

  /**
   * Directory bookkeeping from an ssh_write input line (step two E). Only a
   * bare single-line `cd` is parsed — compound commands are left to the exec
   * channel's pwd report, which re-records the actual directory on the next
   * ssh_exec anyway. `~`/`~/…` targets are stored verbatim (the guarded cd
   * expands them remotely); `cd -` and variable-bearing targets are ignored
   * (not guessable plugin-side); relative targets need an absolute recorded
   * base to resolve against.
   */
  noteWriteDirectory(connectionId, agentKey, input) {
    if (!isAgentKey(agentKey) || typeof input !== "string") return false;
    const line = input.trim();
    if (line === "" || line.includes("\n") || /&&|\||;/.test(line)) return false;
    const match = /^cd\s+(.+)$/.exec(line);
    if (match === null) return false;
    let target = match[1].trim();
    if (target.length >= 2 && ((target.startsWith("'") && target.endsWith("'")) || (target.startsWith('"') && target.endsWith('"')))) {
      target = target.slice(1, -1);
    }
    if (target === "" || target === "-" || target.includes("$") || target.includes("`")) return false;
    const scope = this.agentScope();
    if (target === "~" || target.startsWith("~/") || target.startsWith("/")) {
      scope.setDirectory(agentKey, connectionId, target === "~" ? target : normalizePosixPath(target));
      return true;
    }
    const current = scope.directoryOf(agentKey, connectionId);
    if (typeof current !== "string" || !current.startsWith("/")) return false;
    scope.setDirectory(agentKey, connectionId, normalizePosixPath(current, target));
    return true;
  }

  /**
   * Park until THIS agent holds the borrowed connection's write lease
   * (step two D). Check-and-grant is one step on every wake. The owner
   * waiting marks the lease revoking so the borrower hands it back at its
   * next return point; the third lost run starts the holder's protected
   * window, inside which the owner just queues like everyone else.
   */
  async acquireWriteLease(connectionId, agentKey, ownerKey, { signal = null } = {}) {
    const scope = this.agentScope();
    const deadline = Date.now() + (this.queueTimeoutMs ?? 600_000);
    this.leaseKicks = this.leaseKicks ?? new Map();
    while (true) {
      if (signal?.aborted) {
        return { ok: false, error: fail("lease-wait-cancelled", t("本次写入已取消，不再等待写租约。")) };
      }
      // NO idle sweep here: the loop runs while a holder may legitimately be
      // mid-write without a working marker (scope-level leases), and the
      // sweep would silently steal the lease instead of the owner's gentle
      // preemption marking it (S5). Idle recovery runs AFTER a safe acquire.
      const lease = scope.leaseOf(connectionId);
      // Already mine: nothing to wait for.
      if (lease !== undefined && lease.holder === agentKey && !scope.leaseExceeded(connectionId)) {
        return { ok: true };
      }
      if (lease === undefined || lease.holder === null || scope.leaseExceeded(connectionId)) {
        if (lease !== undefined && lease.holder !== null && scope.leaseExceeded(connectionId)) {
          // The maximum-hold clock ran out: force the handover.
          scope.releaseLease(connectionId, null);
          this.kickLeaseWaiters(connectionId);
        }
        const acquired = scope.acquireLease(connectionId, agentKey, { maxHoldMs: this.leaseTimeoutMs ?? 600_000 });
        if (acquired !== null) {
          void this.logUsage("lease-acquired", { agentKey, connectionId });
          // v0.8.0 step 3a (D13): taking the write lease is activity.
          scope.touch(connectionId);
          // Step-two G: lazy idle recovery at a SAFE point — we hold the
          // lease ourselves now, so sweeping cannot steal it from under a
          // parked writer; other idle holders let go here.
          this.maybeReleaseIdleLeases(agentKey);
          return { ok: true };
        }
      } else if (agentKey === ownerKey) {
        // Owner priority: mark the gentle collection ONCE per wait (each
        // mark counts one lost run for the holder), unless the holder is
        // inside its protected window.
        const holder = scope.leaseOf(connectionId);
        if (!scope.isLeaseRevoking(connectionId) && !scope.preemptionBlocked(connectionId)) {
          scope.markLeaseRevoking(connectionId);
          scope.recordHolderPreempted(connectionId);
          this.kickLeaseWaiters(connectionId);
        }
        if (holder?.holder === agentKey) return { ok: true };
      }
      const waitMs = Math.max(deadline - Date.now(), 0);
      if (waitMs <= 0) {
        return { ok: false, error: fail("lease-wait-timeout", t(`等待写租约超过 ${Math.round((this.queueTimeoutMs ?? 600_000) / 1000)} 秒，本次写入已取消。可稍后重试，或请拥有者结束其操作。`)) };
      }
      scope.leaseWaiterEntered(connectionId);
      try {
        const slept = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), waitMs);
          const list = this.leaseKicks.get(connectionId) ?? [];
          list.push(() => { clearTimeout(timer); resolve(true); });
          this.leaseKicks.set(connectionId, list);
        });
        const abort = new Promise((resolve) => {
          if (signal === null || signal === undefined) return;
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        const kicked = await Promise.race([slept, abort]);
        if (signal?.aborted) continue;
        if (!kicked) {
          return { ok: false, error: fail("lease-wait-timeout", t(`等待写租约超过 ${Math.round((this.queueTimeoutMs ?? 600_000) / 1000)} 秒，本次写入已取消。可稍后重试，或请拥有者结束其操作。`)) };
        }
      } finally {
        scope.leaseWaiterLeft(connectionId);
      }
    }
  }

  /** Return-point check (decision: 交还点=回提示符+空闲/主动放弃/超时):
   * hand the lease back when it is being collected, has run past its
   * maximum, or somebody is parked waiting for it. */
  maybeReturnWriteLease(connectionId, agentKey) {
    if (!isAgentKey(agentKey)) return false;
    const scope = this.agentScope();
    if (scope.leaseHolder(connectionId) !== agentKey) return false;
    const owed = scope.isLeaseRevoking(connectionId)
      || scope.leaseExceeded(connectionId)
      || scope.leaseWaitingCount(connectionId) > 0;
    if (!owed) return false;
    return this.returnWriteLease(connectionId, agentKey);
  }

  /** Give the write lease back (holder or takeover) and wake the parked
   * writers. A handover clears the minimum-guarantee protection window. */
  returnWriteLease(connectionId, agentKey) {
    const scope = this.agentScope();
    const released = scope.releaseLease(connectionId, agentKey);
    if (!released) return false;
    void this.logUsage("lease-released", { agentKey, connectionId });
    scope.clearLeaseGuard(connectionId);
    this.kickLeaseWaiters(connectionId);
    // The lease was the last thing a revoking borrower held: complete now.
    if (isAgentKey(agentKey)) this.settleBorrowRevocation(agentKey, connectionId);
    return true;
  }

  /**
   * Step-two G (minimal recovery): release write leases whose holder has
   * gone idle — an agent whose turn ended without a tool call keeps nobody
   * waiting on purpose. Runs once a writer has SAFELY acquired a lease (its
   * own fresh lease is protected by `exceptAgent`); the maximum-hold clock
   * remains the backstop for a holder that never calls again. Revoking
   * leases release too: idle IS the gentle-collection return point.
   */
  maybeReleaseIdleLeases(exceptAgent = null) {
    const scope = this.agentScope();
    for (const lease of scope.allLeases()) {
      if (lease.holder === null || !isAgentKey(lease.holder)) continue;
      if (lease.holder === exceptAgent) continue;
      if (scope.isWorking(lease.holder)) continue;
      this.returnWriteLease(lease.connectionId, lease.holder);
    }
  }

  kickLeaseWaiters(connectionId) {
    const sleepers = this.leaseKicks?.get(connectionId);
    if (sleepers === undefined) return;
    const kicks = sleepers.splice(0, sleepers.length);
    this.leaseKicks.delete(connectionId);
    for (const kick of kicks) {
      try { kick(); } catch {}
    }
  }

  /** Disconnect the explicit or caller's default SSH connection. */
  async disconnectCurrentConnection(request) {
    // Capability boundary (design: 借用者能力全开，唯一限制是不能断物理连
    // 接): a borrower must never tear down a connection it does not own —
    // the owner's terminal, tunnels and DB sessions ride on it. The panel
    // and the owner keep full power.
    const agentKey = request?.agentKey ?? null;
    if (isAgentKey(agentKey)) {
      const scope = this.agentScope();
      const selectedPeek = this.resolveConnection(request.connectionId, agentKey);
      const targetId = selectedPeek.ok ? selectedPeek.connectionId : selectedPeek.error?.connectionId;
      const ownerKey = targetId !== undefined ? scope.ownerOf(targetId) : null;
      if (ownerKey !== null && ownerKey !== agentKey) {
        return { ok: false, error: fail("borrow-no-disconnect", t(`连接 ${this.shortConnectionLabel(targetId)} 不是你建立的；借用者不能断开连接。请结束自己的借用操作，断开请由拥有者或操作者在面板执行。`)) };
      }
    }
    const selected = await this.resolveCallTarget(request.connectionId, request?.agentKey ?? null, request);
    if (!selected.ok) return selected;
    // The owner agent giving up its own connection also retires the persisted
    // ownership record (step two F): the next plugin restart must not demand
    // a confirm for a profile the agent itself has since released. Only the
    // agent's own teardown clears it — a failed connect's rollback and the
    // operator's disconnect leave the record alone.
    const connProfileId = this.connections.get(selected.connectionId)?.profileId ?? null;
    const result = await this.disconnect({ connectionId: selected.connectionId }, { reason: CLOSE_REASON_AGENT });
    if (result.ok && isAgentKey(request?.agentKey ?? null) && connProfileId !== null
        && this.agentScope().ownerOf(selected.connectionId) === null) {
      try { await this.ownershipTable?.delete(connProfileId); } catch {}
      this.staleOwnership?.delete(connProfileId);
    }
    return result;
  }

  /** Append transport data and retain a bounded, explicit-read capture. */
  /**
   * The session-log store, created on first use. Returns null when recording
   * is switched off in config; every call site treats null as "not recording".
   */
  sessionLogStore() {
    if (this.config.sessionLogEnabled === false) return null;
    if (this.sessionLogs === undefined || this.sessionLogs === null) {
      const dir = this.config.sessionLogDir ?? joinPath(homedir(), ".dsh", "ssh-fleet-logs");
      this.sessionLogs = new SessionLogStore({ dir });
    }
    return this.sessionLogs;
  }

  appendSessionOutput(session, text, { capture = true, observePrompt = true } = {}) {
    this.terminalOutput(session).append(text);
    // v0.8.0 step 3a (D13): terminal output is activity — refresh the idle
    // clock (both operator and agent-driven output land here).
    if (session.connectionId !== undefined && session.connectionId !== null) this.agentScope().touch(session.connectionId);
    // Recording must never influence the session: a broken log is swallowed.
    try {
      const store = this.sessionLogStore();
      if (store !== null && session.logMeta !== undefined) {
        if (!store.has(session.id)) void store.begin(session.logMeta).catch(() => {});
        store.append(session.id, text);
      }
    } catch { /* keep the session alive */ }
    try { session.shellIntegration?.feed(text); } catch { /* tracking is decoration */ }
    // Legacy poll readers retain their independent destructive buffer.
    session.buffer = tailCapped((session.buffer ?? "") + text, this.config.maxBufferBytes);
    if (capture) {
      const captured = session.captureBuffer ?? "";
      if (Buffer.byteLength(captured, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.captureHasDropped = true;
      }
      session.captureBuffer = tailCapped(captured + text, this.config.maxCaptureBytes);
      const pending = session.capturePendingBuffer ?? "";
      if (Buffer.byteLength(pending, "utf8") + Buffer.byteLength(text, "utf8") > this.config.maxCaptureBytes) {
        session.capturePendingTruncated = true;
      }
      session.capturePendingBuffer = tailCapped(pending + text, this.config.maxCaptureBytes);
    }
    if (observePrompt) {
      const prompt = promptFromTerminalData(text);
      if (prompt !== null) session.lastPrompt = prompt;
    }
    this.wakeWaiters(session, null);
    this.notifyStreamListeners(session, text);
  }

  fallbackPrompt(connection) {
    return `${connection.username}@${connection.host}:~${connection.username === "root" ? "#" : "$"} `;
  }

  // ── Agent tools ────────────────────────────────────────────────────────────

  configuredToolGroups() {
    return {
      dbTools: this.config?.registerDbAgentTools !== false && this.featureSettings?.dbTools !== false,
      tunnelTools: this.featureSettings?.tunnelTools !== false,
      logTools: this.featureSettings?.logTools !== false
    };
  }

  registerTools(ctx) {
    // Tool bodies live in src/tools/*; each register function binds this
    // service instance via closure (defineTool invokes execute as a bare
    // function, so the tools reach service methods through this argument).
    registerSshSessionTools(ctx, this);
    registerSftpTools(ctx, this);
    registerScpTools(ctx, this);
    registerFtpTools(ctx, this.ftpHub ?? (this.ftpHub = createFtpHub()));
    const groups = this.configuredToolGroups();
    if (groups.tunnelTools) registerTunnelTools(ctx, this);
    registerBatchTools(ctx, this);
    if (groups.dbTools) registerDbTools(ctx, this, { onDemand: this.config?.dbToolsOnDemand });
    if (groups.logTools) registerSessionLogTools(ctx, this);
    this.registeredToolGroups = groups;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  recordExit(session, exit) {
    if (session.exited !== null) return;
    // Flush the decoder: a character that was still incomplete when the
    // channel closed must not be silently dropped.
    try {
      const tail = session.decoder?.end?.() ?? "";
      if (tail !== "") this.appendSessionOutput(session, tail, { observePrompt: false });
    } catch { /* a broken decoder must not hide the exit */ }
    session.exited = exit;
    if (exit?.reason) this.log(`SSH terminal ended: connection=${session.connectionId}, session=${session.id}, reason=${exit.reason}, code=${exit.code}`);
    try { void this.sessionLogStore()?.end(session.id, { exitCode: exit?.code ?? null, reason: exit?.reason }).catch(() => {}); } catch { /* best-effort */ }
    // A naturally-exited shell must no longer count as an open terminal:
    // drop it from the connection's live-session set so list() reports only
    // live PTYs and the panel can offer to open a fresh one on that tab.
    if (session.connectionId !== undefined) {
      const conn = this.connections.get(session.connectionId);
      if (conn !== undefined) conn.sessions.delete(session.id);
    }
    this.wakeWaiters(session, exit);
    this.notifyStreamListeners(session, "");
  }

  rememberExit(id, exit) {
    if (this.exitedSessions.size >= MAX_EXIT_TOMBSTONES) {
      const oldest = this.exitedSessions.keys().next().value;
      if (oldest !== void 0) this.exitedSessions.delete(oldest);
    }
    this.exitedSessions.set(id, exit);
  }

  wakeWaiters(session, exit) {
    if (session.waiters.length === 0) return;
    const cursorWaiters = session.waiters.filter((waiter) => waiter.cursor);
    session.waiters = session.waiters.filter((waiter) => !waiter.cursor);
    for (const waiter of cursorWaiters) waiter.resolve();
    if (session.waiters.length === 0) return;
    session.waiters.shift().resolve({
      ok: true,
      value: { data: this.drain(session), exit }
    });
    if (exit !== null) {
      for (const rest of session.waiters.splice(0)) {
        rest.resolve({ ok: true, value: { data: "", exit } });
      }
    }
  }

  /** Feed appended output to stream-push consumers; every listener sees every item. */
  notifyStreamListeners(session, _text) {
    if (session.streamListeners === undefined) return;
    for (const listener of session.streamListeners) {
      listener.wake?.();
    }
  }

  drain(session) {
    const pending = session.buffer;
    session.buffer = "";
    return encodeData(pending);
  }
}
