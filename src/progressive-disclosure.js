/**
 * Progressive tool disclosure (goal ⑤): keep the core SSH tools (the set in
 * CORE_TOOLS — six since 0.6.4 added ssh_inspect) always
 * visible and gate the advanced families ("remote ops", "file transfer",
 * "database")
 * behind explicit release paths, so a session's first prompt stays lean
 * without hiding the tools an operator actually needs (skillmcp-gate
 * progressive-disclosure design v0.2, adapted to fleet-internal enforcement).
 *
 * Why per-pack restrict + saved disposers: dsh-tools `restrict()` appends one
 * independent compiled restriction per call and returns the exact disposer
 * that lifts it, so release = call the disposer. No key/rebase machinery is
 * needed at this scale (the gate plugin needs it because it re-derives one
 * merged deny set from operator edits; fleet's packs are fixed).
 *
 * Release paths (all host-internal, never an agent tool — an agent that could
 * release its own gate would be self-escalation):
 *   1. first user message rule match + auto-release switch,
 *   2. user chat mention ("帮我加载文件传输工具" / naming a gated tool), // i18n-ignore
 *   3. loading the bundled `fleet-ops` skill,
 *   4. the panel RPCs (disclosureGet / disclosureSet).
 *
 * Timing facts this module relies on (dsh source, 0.2.2-rc.5):
 *   - `agent/created` is announced for EVERY agent entry point (fresh,
 *     resume, clear, compaction), so one listener covers all sessions;
 *   - the first user message lands through `session.append` →
 *     `agent/inbox/spliced` BEFORE the turn resolves tools, so a synchronous
 *     `session/event` listener can release packs the very first turn needs;
 *   - `restrict()` throws on names outside the agent's visible set, so every
 *     pack deny list is intersected with `agent.ctx.tools.schemas(agent)`.
 *
 * DSH 0.3.0-rc.1 keeps every fact above except the last read: the schema view
 * `schemas(agent)` is gone, and the agent's root registry lists its entries
 * through `getAll(agent)` instead (an unregistered name in a `deny` list is
 * accepted there, so the intersection stays a precision aid rather than a
 * crash guard). `visibleNames` reads either.
 */
import { z } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";

/** Tools that stay visible in every session; they anchor the rule matcher and the system-prompt hint. */
export const CORE_TOOLS = Object.freeze([
  "ssh_exec",
  "ssh_connect",
  "ssh_connect_profile",
  "ssh_read",
  "ssh_list",
  "ssh_inspect"
]);

/**
 * The gated families. Tool names must match the registrations in src/tools/*
 * exactly; the enforcement path intersects them with the agent's visible set
 * before calling restrict, so a family that an operator switched off
 * (configuredToolGroups) or that this build does not register simply
 * contributes no names.
 *
 * Family = what the operator releases as one permission, not a protocol:
 * everything that moves files (SFTP, SCP and FTP alike) sits in the
 * `ftp` pack, shown as "文件传输" / "File transfer" (0.7.3). The pack id
 * stays `ftp` because released families are persisted per session by id
 * (`ssh_fleet_disclosure`); a session that had released the old remote-ops
 * family therefore keeps terminal/tunnel/log tools released and has to
 * release file transfer once more — see the CHANGELOG.
 */
export const DISCLOSURE_PACKS = Object.freeze([
  {
    id: "remote-ops",
    zhLabel: "远程运维", // i18n-ignore
    enLabel: "Remote ops",
    tools: Object.freeze([
      "ssh_write",
      "ssh_disconnect",
      "ssh_shell_integration",
      "ssh_terminal_sessions",
      "ssh_terminal_context",
      "tunnel_start",
      "tunnel_list",
      "tunnel_stop",
      "ssh_batch",
      "ssh_session_log_list",
      "ssh_session_log_search",
      "ssh_session_log_read"
    ]),
    keywords: Object.freeze([
      "服务器", "部署", "上线", "生产环境", "vps", "跳板", "systemd", "journalctl", // i18n-ignore
      "nginx", "docker", "运维", "隧道", "远程主机", // i18n-ignore
      "server", "deploy", "production", "ops" // i18n-ignore
    ])
  },
  {
    id: "db",
    zhLabel: "数据库", // i18n-ignore
    enLabel: "Database",
    tools: Object.freeze([
      "db_connect",
      "db_list_connections",
      "db_query",
      "db_execute",
      "db_list_tables",
      "db_describe_table",
      "db_preview",
      "db_explain",
      "db_export",
      "db_tx_begin",
      "db_tx_execute",
      "db_tx_commit",
      "db_tx_rollback",
      "db_run",
      "db_disconnect"
    ]),
    keywords: Object.freeze([
      "数据库", "mysql", "postgres", "postgresql", "sqlite", "redis", "mongodb", // i18n-ignore
      "mongo", "clickhouse", "sql", "表结构", "慢查询", "建表", "database" // i18n-ignore
    ])
  },
  {
    id: "ftp",
    zhLabel: "文件传输", // i18n-ignore
    enLabel: "File transfer",
    tools: Object.freeze([
      "sftp_list",
      "sftp_read",
      "sftp_write",
      "sftp_mkdir",
      "sftp_delete",
      "sftp_rename",
      "sftp_upload_file",
      "sftp_upload_dir",
      "sftp_download_dir",
      "scp_upload",
      "scp_download",
      "ftp_connect",
      "ftp_list",
      "ftp_upload",
      "ftp_download",
      "ftp_delete",
      "ftp_mkdir",
      "ftp_disconnect"
    ]),
    keywords: Object.freeze([
      "ftp", "ftps", "文件服务器", "匿名ftp", // i18n-ignore
      "sftp", "scp", "上传到", "下载到", "把文件传", "从服务器下载", "文件传输", "传文件", // i18n-ignore
      "upload", "download", "file transfer" // i18n-ignore
    ])
  }
]);

const PACK_IDS = DISCLOSURE_PACKS.map((pack) => pack.id);

/** Session-id wire form ("session-<uuid>") → storage row key (bare uuid). */
export function normalizeDisclosureSessionId(id) {
  return typeof id === "string" ? id.replace(/^session-/, "") : "";
}

const disclosureSessionRecordSchema = z.object({
  released: z.array(z.string()).optional(),
  updatedAt: z.string().optional()
});

/** One row per session: which families the operator/paths released for it. */
export const disclosureDomainSpec = defineDomain({
  name: "ssh_fleet_disclosure",
  version: 1,
  tables: {
    sessions: domainTable(disclosureSessionRecordSchema)
  }
});

function textOfMessage(message) {
  if (message === null || message === undefined) return "";
  if (typeof message === "string") return message;
  const content = message.content ?? message.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

function isUserMessage(message) {
  // Only the human's own words may release a family (design D6); developer
  // inserts, tool results and agent echoes must never widen the gate.
  return message?.source?.kind === "user" || message?.type === "user/message";
}

/** Negation guard: "不要加载远程运维工具" must not release. Window ±12 chars. */ // i18n-ignore
const NEGATION_RE = /(不要|无需|不用|不需要|别|暂不|莫|先不|don't|do not|no need)/i; // i18n-ignore

function negatedNear(text, index) {
  const from = Math.max(0, index - 12);
  const to = Math.min(text.length, index + 12);
  return NEGATION_RE.test(text.slice(from, to));
}

const hasWord = (text, word) => new RegExp(`(^|[^\\p{L}\\p{N}_])${word}([^\\p{L}\\p{N}_]|$)`, "iu").test(text);

/**
 * Rule matcher for the first user message. Deliberately synchronous and
 * keyword-based: the spliced-event window is synchronous, and an LLM call
 * there would miss the first turn (design D2).
 */
export function suggestPacksForText(text) {
  const hits = [];
  if (typeof text !== "string" || text.trim() === "") return hits;
  const lower = text.toLowerCase();
  for (const pack of DISCLOSURE_PACKS) {
    const matched = pack.keywords.some((keyword) => {
      const ascii = /^[\x20-\x7e]+$/.test(keyword);
      return ascii ? hasWord(lower, keyword.toLowerCase()) : text.includes(keyword);
    });
    if (matched) hits.push(pack.id);
  }
  return hits;
}

/**
 * Explicit chat mention: an instruction verb near a family label, or a bare
 * gated tool name. Both carry the negation guard.
 */
export function mentionedPacksForText(text) {
  const hits = [];
  if (typeof text !== "string" || text.trim() === "") return hits;
  const lower = text.toLowerCase();
  for (const pack of DISCLOSURE_PACKS) {
    let wanted = false;
    const labelHit = pack.zhLabel !== undefined && (
      (text.includes(pack.zhLabel) && !negatedNear(text, text.indexOf(pack.zhLabel)))
      || (lower.includes(pack.enLabel.toLowerCase()) && !negatedNear(lower, lower.indexOf(pack.enLabel.toLowerCase())))
    );
    if (labelHit) wanted = true;
    if (!wanted) {
      for (const tool of pack.tools) {
        const at = lower.indexOf(tool);
        if (at !== -1 && !negatedNear(lower, at)) {
          wanted = true;
          break;
        }
      }
    }
    // Instruction verbs keep bare keyword mentions ("数据库") from releasing on // i18n-ignore
    // their own: only an explicit ask ("加载数据库工具") counts here. // i18n-ignore
    if (wanted && !/(加载|放行|启用|开启|打开|装上|unlock|enable|release)/i.test(text)) { // i18n-ignore
      const toolNamed = pack.tools.some((tool) => lower.includes(tool));
      if (!toolNamed) wanted = false;
    }
    if (wanted) hits.push(pack.id);
  }
  return hits;
}

export function packById(id) {
  return DISCLOSURE_PACKS.find((pack) => pack.id === id) ?? null;
}

const SKILL_NAME = "fleet-ops";

const SKILL_CONTENT = [
  "# fleet-ops — Fleet 高级工具族解锁", // i18n-ignore
  "",
  "加载本技能会解锁 dsh-ssh-fleet 的三个按需工具族（本会话立即生效；按权限划分，不按协议）：", // i18n-ignore
  "",
  "- **文件传输**（SFTP / SCP / FTP 全部传文件工具）：sftp_list / sftp_read / sftp_write /", // i18n-ignore
  "  sftp_mkdir / sftp_delete / sftp_rename / sftp_upload_file / sftp_upload_dir /",
  "  sftp_download_dir / scp_upload / scp_download / ftp_connect / ftp_list /",
  "  ftp_upload / ftp_download / ftp_delete / ftp_mkdir / ftp_disconnect",
  "- **远程运维**：ssh_write / ssh_disconnect / ssh_shell_integration /", // i18n-ignore
  "  ssh_terminal_sessions / ssh_terminal_context / ssh_session_log_* /",
  "  ssh_batch / tunnel_*",
  "- **数据库**：db_connect / db_list_connections / db_query / db_execute /", // i18n-ignore
  "  db_list_tables / db_describe_table / db_preview / db_explain / db_export /",
  "  db_tx_* / db_run / db_disconnect",
  "",
  "核心 SSH 工具（ssh_exec / ssh_connect / ssh_connect_profile / ssh_read /", // i18n-ignore
  "ssh_list / ssh_inspect）不受本技能影响，始终可用。", // i18n-ignore
  "",
  "## 何时加载", // i18n-ignore
  "",
  "任务需要执行远端命令之外的写操作、文件传输（SFTP/SCP/FTP）、隧道、终端", // i18n-ignore
  "观察、审计日志或数据库访问时加载本技能；纯只读探测用核心工具集即可，", // i18n-ignore
  "不必加载。" // i18n-ignore
].join("\n");

/**
 * Build the disclosure controller. Called once from [Service.init] AFTER
 * registerTools(), so pack lists can be filtered against what this build
 * actually registered (an operator may have switched tunnel/db families off).
 */
export function initDisclosure({ ctx, service, table }) {
  const stateBySession = new Map();
  // Per-agent gates: restrictions bind to a concrete agent scope, and a
  // resumed session gets a fresh agent that must be gated on its own. The
  // WeakMap lets dead agents be collected; the Set keeps their gates
  // reachable so the controller can still lift them on dispose.
  const agentGates = new WeakMap();
  const liveGates = new Set();
  // sessionId → pack ids the first-message rule suggested but did not
  // auto-release (auto-release switch off): the panel surfaces them.
  const suggestionsBySession = new Map();
  const sectionsDone = new WeakSet();
  let disposed = false;
  // v0.7.4: restriction-mount failures, counted PER SESSION KEY (a WeakMap
  // cannot be iterated, so the count lives in its own Map). Surfaced through
  // describe() so a fail-open restriction is visible to the operator instead
  // of silent.
  const gateFailures = new Map();

  const enabled = () => service?.disclosureEnabled !== false;
  const autoRelease = () => service?.disclosureAutoRelease !== false;
  const strictStandalone = () => service?.disclosureStrictStandalone === true;

  const noteGateFailure = (sessionKey) => {
    gateFailures.set(sessionKey, (gateFailures.get(sessionKey) ?? 0) + 1);
  };

  /**
   * v0.7.4 guard vocabulary — the three fixed-English refusal reasons. They
   * are model-facing text (same register as the FLEET_ON_DEMAND prompt
   * section), so they NEVER go through t() and never enter the i18n
   * dictionary. Hard constraints (design §5.1.1): no "Error" prefix (the
   * host adds one), no "security policy" / "do not retry" wording, and no
   * `fleet-ops` self-unlock hint — in every scenario the guard speaks, that
   * hint is either useless (a broken restriction) or has no subject (a
   * standalone call). Family names render lowercase in quotes, matching the
   * FLEET_ON_DEMAND section.
   */
  const GUARD_REASON_CHAT_ONLY = "This tool belongs to an on-demand family and can only be called from a conversation (chat-only tool calls).";
  const guardReasonUnavailable = (pack) => `The "${pack.enLabel.toLowerCase()}" tool family is not enabled for this conversation, and its availability check did not complete. Contact the operator in the Fleet panel.`;
  const GUARD_REASON_LOADING = "Tool family availability for this conversation is still loading; try again shortly.";

  /**
   * v0.7.4: tool name → owning pack, built once from DISCLOSURE_PACKS and
   * filtered against what THIS build registered (service.registeredToolGroups):
   * a family the operator switched off contributes no names, so its tools can
   * never produce a misleading refusal reason. Core tools and unregistered
   * names map to null — the guard never speaks for them.
   */
  const packByTool = new Map();
  {
    const registered = typeof service?.registeredToolGroups === "object" && service.registeredToolGroups !== null ? service.registeredToolGroups : {};
    for (const pack of DISCLOSURE_PACKS) {
      if (pack.id === "db" && registered.dbTools === false) continue;
      for (const name of pack.tools) packByTool.set(name, pack);
    }
  }
  const toolPackOf = (name) => (typeof name === "string" ? packByTool.get(name) ?? null : null);

  /** Best-effort audit through the service's usage log; never throws. */
  const recordGuardEvent = (kind, agentKey, command) => {
    try {
      void service?.usageLog?.record({ kind, agentKey: agentKey ?? null, connectionId: null, source: "guard", command });
    } catch { /* the log is a decoration */ }
  };

  /**
   * v0.7.4 execution-layer guard decision (design §6.1). Synchronous and
   * NEVER throws: any internal failure warns and returns undefined, leaving
   * the first door (the per-agent restriction) to decide alone. Returns a
   * refusal reason string when the call must be denied, undefined otherwise.
   * The decision order is fixed:
   *   disposed → master switch → pack filter → standalone → host visibility
   *   → gate present (session release state is the source of truth)
   *   → gate absent (memory first, persisted read as fallback).
   */
  const guardDecision = (execution) => {
    try {
      if (disposed) return undefined;
      if (!enabled()) return undefined;
      const name = execution?.name;
      const pack = toolPackOf(name);
      if (pack === null) return undefined;
      const agent = execution?.agent ?? null;
      if (agent === null || agent === undefined) {
        // No Agent: the host resolves an unscoped view and reaches the tool
        // body. Default posture is allow + audit; the operator's strict
        // switch ("chat-only tool calls") refuses on-demand families only —
        // core tools are never restricted by it (B4-c).
        if (!strictStandalone()) {
          recordGuardEvent("standalone", null, name);
          return undefined;
        }
        recordGuardEvent("standalone-denied", null, name);
        return GUARD_REASON_CHAT_ONLY;
      }
      // The host already refuses this call for this agent (restricted or
      // unregistered): stay silent so the model sees the neutral UNKNOWN_TOOL
      // exactly as before (B1-a). `get` missing or throwing degrades to
      // "not refused here" — the state checks below still apply.
      if (typeof ctx?.tools?.get === "function") {
        try {
          if (ctx.tools.get(name, agent) === undefined) return undefined;
        } catch { /* registry unavailable: fall through to the state check */ }
      }
      const sessionKey = normalizeDisclosureSessionId(agent.id);
      if (sessionKey === "") return undefined;
      if (agentGates.has(agent)) {
        // Gate present: the SESSION RELEASE STATE is the decision source,
        // not the disposer set (a missing disposer means released OR mount
        // failure — only the state tells them apart).
        const state = stateFor(sessionKey);
        if (state.released.has(pack.id)) return undefined;
        // Self-heal: re-mount whatever is still missing. NEVER enforceForAgent
        // here — it returns early for an agent that already has a gate. The
        // heal itself counts the failure when restrict throws again (B6), so
        // no separate count is needed on this path.
        restrictMissingForAgent(agent, sessionKey);
        return guardReasonUnavailable(pack);
      }
      // Gate absent (plugin-reload window): memory first, persisted read as
      // fallback. A read failure counts as "not released" (fail-closed).
      let released = stateFor(sessionKey).released.has(pack.id);
      if (!released) {
        try {
          const record = table.get(sessionKey);
          released = Array.isArray(record?.released) && record.released.includes(pack.id);
        } catch { /* read failure: treated as not released */ }
      }
      if (released) {
        restrictMissingForAgent(agent, sessionKey);
        return undefined;
      }
      // Not released anywhere: refuse with the loading reason and trigger a
      // full enforce so the next call finds a gate. The enforce's own mount
      // failures are counted there (B6).
      void enforceForAgent(agent).catch(() => {});
      return GUARD_REASON_LOADING;
    } catch {
      // never-throw: an internal error must not take the call down with it.
      // The count has no session key to attach to here, so it goes through
      // the service log only (describe() stays per-session).
      try { console.warn("[dsh-ssh-fleet] disclosure: guard decision threw; leaving the call to the first door"); } catch { /* best-effort */ }
      return undefined;
    }
  };

  const releasedFromStore = async (sessionKey) => {
    try {
      const record = table.get(sessionKey);
      const released = Array.isArray(record?.released) ? record.released.filter((id) => PACK_IDS.includes(id)) : [];
      return new Set(released);
    } catch {
      return new Set();
    }
  };

  const persistReleased = async (sessionKey, released) => {
    try {
      const previous = table.get(sessionKey);
      const merged = new Set([...(Array.isArray(previous?.released) ? previous.released : []), ...released]);
      await table.put(sessionKey, {
        ...previous,
        released: [...merged],
        updatedAt: new Date().toISOString()
      });
    } catch { /* persistence is best-effort; in-memory state stays authoritative */ }
  };

  const stateFor = (sessionKey) => {
    let state = stateBySession.get(sessionKey);
    if (state === undefined) {
      state = { scanned: false, released: new Set() };
      stateBySession.set(sessionKey, state);
    }
    return state;
  };

  const visibleNames = (agent) => {
    try {
      const tools = agent?.ctx?.tools;
      // DSH 0.2.x answers `schemas(agent)`; 0.3.0-rc.1 replaced the schema
      // view with the root registry's entries, `getAll(scope)`. Both list
      // every tool the agent can call.
      const listed = typeof tools?.schemas === "function"
        ? tools.schemas(agent)
        : typeof tools?.getAll === "function" ? tools.getAll(agent) : null;
      if (!Array.isArray(listed)) return null;
      return new Set(listed.map((entry) => entry?.name).filter((name) => typeof name === "string"));
    } catch {
      return null;
    }
  };

  const restrictForAgent = (agent, names, sessionKey) => {
    const tools = agent?.ctx?.tools;
    if (tools === undefined || typeof tools.restrict !== "function") {
      console.warn("[dsh-ssh-fleet] disclosure: agent.ctx.tools missing or restrict unavailable"); // i18n-ignore
      if (typeof sessionKey === "string" && sessionKey !== "") noteGateFailure(sessionKey);
      return null;
    }
    try {
      const disposer = tools.restrict({ deny: names });
            return typeof disposer === "function" ? disposer : null;
    } catch (error) {
        // v0.7.4 (B6): a failed mount is no longer silent — count it per
        // session key and warn, so describe() can surface the fail-open.
        console.warn(`[dsh-ssh-fleet] disclosure: restrict threw for session ${sessionKey || "?"}: ${error instanceof Error ? error.message : String(error)}`); // i18n-ignore
        if (typeof sessionKey === "string" && sessionKey !== "") noteGateFailure(sessionKey);
        return null;
    }
  };

  /** Deny list for one pack against one agent's visible registry. */
  const packDenyNames = (agent, pack) => {
    // Unregistered groups (operator-off tunnel/db) contribute no names.
    const registered = typeof service?.registeredToolGroups === "object" && service.registeredToolGroups !== null ? service.registeredToolGroups : {};
    if (pack.id === "db" && registered.dbTools === false) return [];
    const visible = visibleNames(agent);
    return pack.tools.filter((name) => visible === null ? true : visible.has(name));
  };

  /** (Re-)restrict every pack that is neither released nor already gated. */
  const restrictMissingForAgent = (agent, sessionKey) => {
    const state = stateFor(sessionKey);
    let gate = agentGates.get(agent);
    if (gate === undefined) {
      gate = { disposers: new Map() };
      agentGates.set(agent, gate);
      liveGates.add(gate);
    }
    for (const pack of DISCLOSURE_PACKS) {
      if (state.released.has(pack.id) || gate.disposers.has(pack.id)) continue;
      const names = packDenyNames(agent, pack);
      if (names.length === 0) continue;
      const disposer = restrictForAgent(agent, names, sessionKey);
      if (disposer !== null) gate.disposers.set(pack.id, disposer);
    }
  };

  /** Apply the gate to one agent; idempotent per agent instance. */
  const enforceForAgent = async (agent) => {
    if (!enabled() || agent === null || agent === undefined) return;
    const sessionKey = normalizeDisclosureSessionId(agent?.id);
    if (sessionKey === "") return;
    if (agentGates.has(agent)) {
            return;
    }
    const state = stateFor(sessionKey);
    const gate = { disposers: new Map() };
    agentGates.set(agent, gate);
    liveGates.add(gate);
    // Restrict synchronously, BEFORE the awaited persistence read: the
    // creation dispatch may not await async listeners, and the first prompt
    // assembly must already see the families hidden. Everything not yet known
    // to be released is denied now; persisted releases are reconciled right
    // after and lift their restrictions.
    for (const pack of DISCLOSURE_PACKS) {
      if (state.released.has(pack.id)) continue;
      const names = packDenyNames(agent, pack);
      if (names.length === 0) continue;
      const disposer = restrictForAgent(agent, names, sessionKey);
      if (disposer !== null) gate.disposers.set(pack.id, disposer);
    }
    const persisted = await releasedFromStore(sessionKey);
    for (const id of persisted) await releaseForAgent(agent, [id], { persist: false });
    mountHintSection(agent);
  };

  /** The static "how to unlock" hint; mounted once per agent. */
  const mountHintSection = (agent) => {
    if (sectionsDone.has(agent)) return;
    sectionsDone.add(agent);
    const agentCtx = agent?.ctx;
    if (agentCtx === null || agentCtx === undefined || typeof agentCtx.inject !== "function") return;
    try {
      agentCtx.inject(["systemPrompt"], (scoped) => {
        const sp = scoped?.systemPrompt;
        if (sp === undefined || sp === null || typeof sp.section !== "function") return;
        const base = typeof sp.getSectionOrder === "function" ? sp.getSectionOrder("MCP_SERVERS") : undefined;
        const order = typeof base === "number" ? base + 1 : 900;
        const text = [
          "### On-demand Fleet tool families",
          "",
          "This session may keep dsh-ssh-fleet's advanced tool families hidden to keep the prompt lean: \"file transfer\" (sftp_*, scp_*, ftp_*), \"remote ops\" (terminal, tunnel, batch and session-log tools) and \"database\" (db_*). Core SSH tools (ssh_exec, ssh_connect, ssh_connect_profile, ssh_read, ssh_list, ssh_inspect) are always available. If a needed tool seems missing, load the `fleet-ops` skill to unlock every family, or tell the operator to enable them in the Fleet panel."
        ].join("\n");
        try { sp.section({ name: "FLEET_ON_DEMAND", order, interpolate: false, text }); } catch { /* hint is best-effort */ }
      });
    } catch { /* hint is best-effort */ }
  };

  const releaseForAgent = async (agent, packIds, { persist = true } = {}) => {
    const sessionKey = normalizeDisclosureSessionId(agent?.id);
    if (sessionKey === "") return [];
    const state = stateFor(sessionKey);
    const gate = agentGates.get(agent);
    const releasedNow = [];
    for (const id of packIds) {
      if (!PACK_IDS.includes(id) || state.released.has(id)) continue;
      const disposer = gate?.disposers.get(id);
      if (typeof disposer === "function") {
        try { disposer(); } catch { /* already gone with the agent scope */ }
        gate.disposers.delete(id);
      }
      state.released.add(id);
      releasedNow.push(id);
    }
    if (persist && releasedNow.length > 0) await persistReleased(sessionKey, releasedNow);
    return releasedNow;
  };

  const agentsForSession = (sessionId) => {
    const sessionKey = normalizeDisclosureSessionId(sessionId);
    const found = [];
    const seen = new Set();
    const push = (agent) => {
      if (agent === null || agent === undefined || seen.has(agent)) return;
      if (normalizeDisclosureSessionId(agent?.id) !== sessionKey) return;
      seen.add(agent);
      found.push(agent);
    };
    try {
      const agents = ctx?.get?.("agents");
      if (typeof agents?.list === "function") for (const agent of agents.list()) push(agent);
      const get = agents?.get;
      if (typeof get === "function") push(get.call(agents, sessionId));
    } catch { /* registry unavailable */ }
    return found;
  };

  /** session/event: the only legal decision window (design D2). */
  const handleSpliced = async (session, event) => {
    if (!enabled()) return;
    const sessionId = typeof session?.id === "string" ? session.id : "";
    if (sessionId === "") return;
    const inserted = event?.data?.inserted;
    if (!Array.isArray(inserted) || inserted.length === 0) return;
    const state = stateFor(normalizeDisclosureSessionId(sessionId));
    const userTexts = inserted.filter(isUserMessage).map(textOfMessage).filter((text) => text.trim() !== "");
    if (userTexts.length === 0) return;
    // First scan: the rule matcher sees the FIRST user message only.
    if (state.scanned === false) {
      state.scanned = true;
      const suggested = suggestPacksForText(userTexts[0]);
      if (suggested.length > 0) {
        if (autoRelease()) {
          const agents = agentsForSession(sessionId);
          if (agents.length > 0) {
            for (const agent of agents) await releaseForAgent(agent, suggested, { persist: true });
          } else {
            suggestionsBySession.set(sessionId, suggested);
          }
        } else {
          suggestionsBySession.set(sessionId, suggested);
        }
      }
    }
    // Mention path: every user message, independent of the auto-release switch.
    const mentioned = userTexts.flatMap(mentionedPacksForText);
    const unique = [...new Set(mentioned)];
    if (unique.length === 0) return;
    const agents = agentsForSession(sessionId);
    if (agents.length > 0) {
      for (const agent of agents) await releaseForAgent(agent, unique, { persist: true });
    } else {
      suggestionsBySession.set(sessionId, unique);
    }
  };

  /** Skill load path: the bundled fleet-ops skill unlocks both families. */
  const handleToolResult = async (payload, result) => {
    if (!enabled()) return;
    const { agent, name, arguments: args } = payload ?? {};
    if (name !== "skill" || agent === null || agent === undefined) return;
    if (result?.isError === true) return;
    const loaded = args?.name ?? args?.skill;
    if (loaded !== SKILL_NAME) return;
    await releaseForAgent(agent, PACK_IDS, { persist: true });
  };

  const offAgentCreated = typeof ctx?.on === "function"
    // Return the promise so the serial creation dispatch awaits the enforce:
    // the restriction must land before the first prompt assembly, or the
    // model's initial tool catalog is resolved while every family is visible.
    ? ctx.on("agent/created", (payload) => enforceForAgent(payload?.agent).catch(() => {}))
    : null;
  const offSessionEvent = typeof ctx?.on === "function"
    ? ctx.on("session/event", (session, event) => {
        try {
          if (event?.type === "agent/inbox/spliced") void handleSpliced(session, event).catch(() => {});
        } catch { /* never break the session pipeline */ }
      })
    : null;
  const offToolResult = typeof ctx?.on === "function"
    ? ctx.on("tools/result", (payload, result) => {
        void handleToolResult(payload, result).catch(() => {});
      })
    : null;

  // Agents that predate this activation (resume after plugin reload): cover
  // them the same way fresh sessions are covered.
  void (async () => {
    try {
      const agents = ctx?.get?.("agents");
      const list = typeof agents?.list === "function" ? agents.list() : [];
      for (const agent of list) await enforceForAgent(agent);
    } catch { /* best-effort */ }
  })();

  /**
   * v0.7.4: install the guard on the ROOT ctx (the plugin's own context —
   * `ctx.tools.guard` registers a monotonic guard there, after pre-execute
   * and approval, before dispatch). Installed LAST so every function it
   * closes over is initialized. The whole installation is wrapped in
   * try/catch: a failure here must never take the first door (restrict) down
   * with it. Hosts without `tools.guard` fall back to a tools/pre-execute
   * listener — NOTE that fallback is NOT monotonic (a later waterfall
   * listener could flip the deny back); 0.3.0-rc.1 takes the guard() path.
   */
  let offGuard = null;
  let offGuardFallback = null;
  try {
    if (typeof ctx?.tools?.guard === "function") {
      const disposer = ctx.tools.guard((exec) => guardDecision(exec));
      offGuard = typeof disposer === "function" ? disposer : null;
    } else if (typeof ctx?.on === "function") {
      const disposer = ctx.on("tools/pre-execute", (execution, next) => {
        const denial = guardDecision(execution);
        return denial === undefined
          ? (typeof next === "function" ? next() : undefined)
          : { kind: "deny", reason: denial };
      });
      offGuardFallback = typeof disposer === "function" ? disposer : null;
    }
  } catch (error) {
    console.warn(`[dsh-ssh-fleet] disclosure: guard installation threw: ${error instanceof Error ? error.message : String(error)}`); // i18n-ignore
    try { service?.usageLog?.record({ kind: "guard-install-failed", agentKey: null, connectionId: null, source: "guard" }); } catch { /* best-effort */ }
  }

  return {
    SKILL_NAME,
    // The service re-arms a disposed controller when the master switch comes
    // back on (disclosureSet), instead of waiting for a plugin reload.
    get isDisposed() { return disposed; },
    // v0.7.4: the guard decision, exposed read-only so the three approval
    // gates can run the SAME function before they ask (B5b) — an operator
    // must never approve a call the guard is about to refuse.
    guardDecision,
    /** Panel read: gate state for one session (agent live or persisted only). */
    async describe(sessionId) {
      const sessionKey = normalizeDisclosureSessionId(sessionId);
      const state = stateBySession.get(sessionKey);
      const persisted = state === undefined ? await releasedFromStore(sessionKey) : state.released;
      return {
        enabled: enabled(),
        autoRelease: autoRelease(),
        coreTools: [...CORE_TOOLS],
        suggestion: suggestionsBySession.get(sessionId) ?? [],
        // v0.7.4 (B6): restriction-mount failures for this session, so a
        // fail-open restriction is visible instead of silent.
        gateFailures: gateFailures.get(sessionKey) ?? 0,
        packs: DISCLOSURE_PACKS.map((pack) => ({
          id: pack.id,
          zhLabel: pack.zhLabel,
          enLabel: pack.enLabel,
          tools: [...pack.tools],
          released: persisted.has(pack.id)
        }))
      };
    },
    /**
     * Panel read: the tool names this session's live agents can actually see,
     * derived from their scoped registry view — the mechanical third-layer
     * evidence (memory state, disk state, model-visible catalog) for the
     * disclosure E2E, so assertions never rely on the model's self-report.
     */
    async visibleTools(sessionId) {
      const agents = agentsForSession(sessionId);
      if (agents.length === 0) return { ok: false, error: "no-live-agent" };
      const sets = agents
        .map((agent) => visibleNames(agent))
        .filter((set) => set instanceof Set);
      if (sets.length === 0) return { ok: false, error: "no-registry" };
      // Intersection across live twins: one agent that still hides a family
      // must shrink the reported set, never inflate it.
      const lists = sets.map((set) => [...set]);
      const names = lists.reduce((acc, list) => acc.filter((name) => list.includes(name)));
      return { ok: true, tools: [...new Set(names)].sort(), agents: agents.length };
    },
    /** Panel write: release or re-hide families for one session. */
    async apply(sessionId, { packs, action }) {
      const sessionKey = normalizeDisclosureSessionId(sessionId);
      if (sessionKey === "") return { ok: false, error: "invalid-session" };
      const wanted = Array.isArray(packs) ? packs.filter((id) => PACK_IDS.includes(id)) : [];
      const agents = agentsForSession(sessionId);
      if (action === "release") {
        if (agents.length > 0) {
          for (const agent of agents) await releaseForAgent(agent, wanted);
        } else {
          const state = stateFor(sessionKey);
          for (const id of wanted) state.released.add(id);
          await persistReleased(sessionKey, wanted);
        }
        suggestionsBySession.delete(sessionId);
      } else if (action === "rehide") {
        const state = stateFor(sessionKey);
        for (const id of wanted) state.released.delete(id);
        // v0.7.4 (B11): order matters — drop the state, re-mount the
        // restrictions SYNCHRONOUSLY, and only then persist. The old order
        // (persist first) left a window where the restriction was already
        // lifted but the guard still read the stale released set and let the
        // call through: both doors open at once.
        for (const agent of agents) restrictMissingForAgent(agent, sessionKey);
        // Persist the narrowed set (full replace, not merge).
        try {
          const previous = table.get(sessionKey);
          await table.put(sessionKey, {
            ...previous,
            released: [...state.released],
            updatedAt: new Date().toISOString()
          });
        } catch { /* best-effort */ }
      } else {
        return { ok: false, error: "invalid-action" };
      }
      return { ok: true, ...(await this.describe(sessionId)) };
    },
    dispose() {
      if (disposed) return;
      // v0.7.4 (B10): first line — the guard short-circuits on `disposed`
      // even if a call is already in flight, and the explicit uninstalls
      // below stop the guard from surviving this controller. Cordis does not
      // dispose things held at controller level: without these two lines a
      // master-switch off→on cycle would leave the OLD guard live with an
      // empty agentGates, triggering ghost enforce runs (R11).
      disposed = true;
      for (const gate of liveGates) {
        for (const disposer of gate.disposers.values()) {
          try { disposer(); } catch { /* scope gone */ }
        }
        gate.disposers.clear();
      }
      liveGates.clear();
      stateBySession.clear();
      suggestionsBySession.clear();
      const staleGuard = offGuard;
      const staleFallback = offGuardFallback;
      offGuard = null;
      offGuardFallback = null;
      try { staleGuard?.(); } catch { /* ignore */ }
      try { staleFallback?.(); } catch { /* ignore */ }
      try { offAgentCreated?.(); } catch { /* ignore */ }
      try { offSessionEvent?.(); } catch { /* ignore */ }
      try { offToolResult?.(); } catch { /* ignore */ }
    }
  };
}

/** Register the bundled `fleet-ops` skill (global layer, no name collisions). */
export function registerFleetOpsSkill(ctx) {
  const skills = typeof ctx?.get === "function" ? ctx.get("skills") : ctx?.skills;
  if (skills === null || skills === undefined || typeof skills.registerProvider !== "function") {
    return null;
  }
  try {
    const dispose = skills.registerProvider(() => {
      return {
      name: "dsh-ssh-fleet",
      list: async () => {
        return [{
        name: SKILL_NAME,
        description: "解锁 dsh-ssh-fleet 的高级工具族（文件传输 / 远程运维 / 数据库）。Unlock Fleet's advanced tool families.", // i18n-ignore
        invocation: { modelInvocable: true, userInvocable: true },
        source: "custom",
        provider: "dsh-ssh-fleet",
        rank: 300,
        locator: { name: SKILL_NAME }
      }];
      },
      get: async (candidate) => {
        if (candidate?.name !== SKILL_NAME) return undefined;
        return {
            name: SKILL_NAME,
            description: "解锁 dsh-ssh-fleet 的高级工具族（文件传输 / 远程运维 / 数据库）。Unlock Fleet's advanced tool families.", // i18n-ignore
            invocation: { modelInvocable: true, userInvocable: true },
            source: "custom",
            provider: "dsh-ssh-fleet",
            content: SKILL_CONTENT
          };
      }
      };
    });
    return typeof dispose === "function" ? dispose : null;
  } catch (cause) {
    console.warn(`[dsh-ssh-fleet] disclosure: fleet-ops provider registration threw: ${cause}`); // i18n-ignore
    return null;
  }
}
