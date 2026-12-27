/**
 * Agent tools for the SSH session lifecycle: list, connect, exec, read,
 * write, disconnect. All of them drive the same connections/sessions the
 * right-side panel shows; `service` is the SshOpsService instance.
 */
import { defineTool } from "./define.js";
import { assessShellCommand, CATEGORY_DELETE_FILES } from "../safety.js";
import { parseSimpleDeleteCommand } from "../trash.js";
import { agentKeyOf, isAgentKey } from "../agent-scope.js";
import { t } from "../i18n/core.js";
import { toolHiddenForCaller, guardVerdict, recordHiddenToolProbe } from "./approval-gate.js";

/** Human name for an execution-policy tier, for agent-facing notices. */
export function execPolicyLabel(mode) {
  if (mode === "custom") return t("自定义放行");
  if (mode === "allowAll") return t("全部放行");
  return t("标准");
}

/** connection_id parameter description: every agent has its own default. */
const CONNECTION_ID_DESCRIPTION = "SSH ID. Default: your own default connection (each agent has its own).";

/** ssh_list description (kept next to its output contract). */
const SSH_LIST_DESCRIPTION = "List SSH connections without credentials. Every agent (this conversation's main agent and each sub-agent) has its OWN default connection; by default this returns one row per agent default connection, with `mine` marking yours and `connected` telling you whether that connection's transport is still live. detail: \"full\" returns every open connection, the panel's viewing pointer and (if AI auto-connect is enabled) the saved servers for ssh_connect_profile. Before using a connection_id that comes from conversation history rather than your own ssh_connect result, run ssh_inspect on it: forked or resumed sessions do not inherit connection ownership.";

/**
 * ssh_list's output contract, as the host validates it (additionalProperties
 * is false all the way down).
 *
 * The service value behind it (list() / listAgentView()) carries MORE than
 * this: connectionScopeFields() and list() also attach the operator panel's
 * badge data — who is borrowing a connection, lease and queue state, the
 * terminal flag — and the owner's conversation title. Those belong to the
 * panel channel, never to an agent's tool result. One undeclared key makes
 * the host reject the WHOLE result, which is how `ssh_list` broke from 0.6.0
 * to 0.6.3: it worked in every clean state and failed the moment a connection
 * was actually borrowed — exactly when agents need it most. So the tool
 * projects every row onto the declared properties, and the key lists are
 * derived from the schema itself so the two cannot drift apart again.
 */
const SSH_LIST_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { type: "string", required: true },
    agentKey: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    defaultConnections: {
      type: "array",
      required: true,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          name: { type: "string" },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          owner: { type: "string", required: true },
          mine: { type: "boolean", required: true },
          restrictedHost: { type: "boolean" },
          // W2: whether the transport is LIVE. A row whose connection was
          // confirmed dead says so instead of looking usable.
          connected: { type: "boolean", required: true },
          ownerWorking: { oneOf: [{ type: "boolean" }, { type: "null" }] },
          lastUsedAt: { type: "string" },
          lastUsedAgoMs: { type: "integer" }
        }
      }
    },
    activeConnectionId: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    connections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          name: { type: "string" },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          connected: { type: "boolean", required: true },
          sessions: { type: "array", required: true, items: { type: "string" } },
          agentSession: { type: "boolean" },
          agentRevealId: { type: "string" },
          owner: { type: "string" },
          ownerWorking: { oneOf: [{ type: "boolean" }, { type: "null" }] },
          restrictedHost: { type: "boolean" },
          lastUsedAt: { type: "string" },
          lastUsedAgoMs: { type: "integer" }
        }
      }
    },
    resources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          profileId: { type: "string", required: true },
          name: { type: "string", required: true },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          connected: { type: "boolean", required: true }
        }
      }
    }
  }
};

/** Declared properties per row kind, read off the schema (never hand-listed). */
const SSH_LIST_ROW_KEYS = {
  default: Object.keys(SSH_LIST_OUTPUT_SCHEMA.properties.defaultConnections.items.properties),
  full: Object.keys(SSH_LIST_OUTPUT_SCHEMA.properties.connections.items.properties)
};

/** Row fields that may legitimately be null; any other optional field is dropped when null. */
const SSH_LIST_NULLABLE_ROW_KEYS = new Set(["ownerWorking"]);

/** Copy only what the output schema declares for this row kind. */
function projectConnectionRow(row, keys) {
  const projected = {};
  for (const key of keys) {
    const value = row[key];
    if (value === undefined) continue;
    if (value === null && !SSH_LIST_NULLABLE_ROW_KEYS.has(key)) continue;
    projected[key] = value;
  }
  return projected;
}

/**
 * Ask the operator through the host's approval channel. Returns the raw
 * outcome ("allowed-once" | "rejected" | "cancelled" | "unavailable") so the
 * gate can grant precisely, and degrades to "unavailable" whenever the host
 * composes no approval service, exposes none to plugins, or the call has no
 * agent to route the prompt to — fail-closed in every direction.
 */
export async function askOperatorApproval(ctx, execution, reason) {
  let approval;
  try { approval = ctx.get("approval"); } catch { approval = undefined; }
  if (approval === undefined || execution?.agent === undefined || execution?.callId === undefined) {
    return { outcome: "unavailable" };
  }
  try {
    const outcome = await approval.request({
      agent: execution.agent,
      toolName: execution.name,
      callId: execution.callId,
      reason,
      signal: execution.signal
    });
    return { outcome: typeof outcome === "string" ? outcome : "unavailable" };
  } catch {
    return { outcome: "unavailable" };
  }
}

export function registerSshSessionTools(ctx, service) {
  // Dangerous-command gate for ssh_exec: the tools/pre-execute waterfall
  // evaluates the exact policy the exec path will enforce and, when the
  // command is deny-listed, suspends the whole call on the host's approval
  // channel — the agent cannot act, retry, or route around while the
  // operator decides. On "allow" a one-shot voucher (callId -> connection +
  // command) is recorded for the tool body to consume past the inner gate.
  // No approval channel at all degrades to deny, never to execute.
  if (typeof ctx.on === "function") ctx.on("tools/pre-execute", (execution, next) => {
    const proceed = () => (typeof next === "function" ? next() : undefined);
    // v0.7.4: a call the host already refuses for this agent (restricted or
    // unregistered tool) must not register a borrow entry nor reach the
    // danger gate — pass it straight through to the host's neutral
    // UNKNOWN_TOOL. ssh_exec is a CORE tool and is never hidden by fleet,
    // so this check only ever fires for other plugins' tools riding this
    // listener; no guard pre-check here on purpose (the core family never
    // triggers the guard).
    if (toolHiddenForCaller(ctx, execution)) {
      recordHiddenToolProbe(service, execution);
      return proceed();
    }
    // In-flight registry for gentle revocation (0.6.4): every plugin tool
    // call that rides on a borrowed connection is registered before its body
    // starts (own connections and unrelated tools are ignored by the service)
    // and released by the post-execute hook below, so a revocation knows when
    // the borrower's last call is over. Best-effort: tracking must never
    // decide whether a call runs.
    try { service.trackBorrowedCallStart?.(execution); } catch { /* best-effort */ }
    // A call that is refused before its body starts never reaches
    // post-execute; its registry entry is dropped here instead — for the
    // ssh_exec danger gate below and for any other hook's refusal (next()
    // resolves to the final decision).
    const dropIfRefused = (decision) => {
      if (decision !== null && typeof decision === "object" && decision.kind === "deny") {
        try { service.finishBorrowedCall?.(execution); } catch { /* best-effort */ }
      }
      return decision;
    };
    if (execution?.name !== "ssh_exec") return Promise.resolve(proceed()).then(dropIfRefused);
    return Promise.resolve((async () => {
      const command = typeof execution.arguments?.command === "string" ? execution.arguments.command : "";
      const agentKey = agentKeyOf(execution);
      // Resolve ONCE for this call: the result is pinned under the call id so
      // the tool body uses the very same connection (decision 56).
      let selected = service.resolveConnection(execution.arguments?.connection_id, agentKey);
      if (!selected.ok && selected.error?.code === "borrow-required" && isAgentKey(agentKey)) {
        // The call names a foreign connection: run the borrow flow right
        // here, so the danger matrix below sees the caller's permission —
        // letting the body re-resolve on its own would bypass this gate
        // entirely (decision 2: 面板同意=授权, auto-source subagents are
        // refused outright). Rejected/timeout/aborted waits deny honestly.
        const borrow = await service.acquireBorrow(selected.error.connectionId, agentKey, { command, signal: execution.signal });
        if (!borrow.ok) return { kind: "deny", reason: borrow.error?.message ?? t("借用申请未能获得授权，命令未执行。") };
        selected = service.resolveConnection(execution.arguments?.connection_id, agentKey);
      }
      if (!selected.ok) return typeof next === "function" ? next() : undefined; // no target: let the tool report the honest error
      if (execution.callId !== undefined) service.pinResolvedConnection(execution.callId, selected.connectionId, agentKey);
      const policy = service.resolveExecPolicy(selected.connectionId);
      const decision = assessShellCommand(command, policy);
      if (decision.ok) return typeof next === "function" ? next() : undefined;
      // The command is deny-listed under the connection's policy. Borrowers
      // do NOT get the ordinary approval dialog for free — their grant
      // source decides (裁决 2):
      //   operator (the panel approved the borrow itself) → the panel's
    //     consent IS the authorization: voucher the command for the inner
    //     gate, no second dialog;
      //   auto (switch on / same-conversation idle) → refuse outright and
      //     route the danger back to the owning conversation;
      //   the owner agent keeps the ordinary dialog, as always.
      const scope = service.agentScope();
      const permission = scope.permissionOf(agentKey, selected.connectionId);
      if (permission !== undefined && permission.status === "active") {
        const meta = service.resolveAgentMeta(agentKey);
        if (meta.isSubagent) {
          if (permission.source === "operator") {
            service.recordOperatorApproval(execution.callId, selected.connectionId, command);
            return typeof next === "function" ? next() : undefined;
          }
          return { kind: "deny", reason: t(`你在借用连接 ${service.shortConnectionLabel(selected.connectionId)}，且该借用是自动授予的（开关开启或同对话空闲直授）。危险命令必须由操作者确认：请把这个命令交回拥有者对话执行，或让操作者在面板改以「同意」方式重新授予借用后再试。命令未执行：${command}`) };
        }
      }
      let trashNote = "";
      if (decision.category === CATEGORY_DELETE_FILES && parseSimpleDeleteCommand(command)) {
        trashNote = t("（批准后实际执行的是移入回收站的可逆操作，不会真删）");
      }
      const host = selected.connection.host ?? "";
      const reason = t(`AI 请求在 ${host} 上执行危险命令，已被执行策略（${execPolicyLabel(policy.mode)}）拦截：\n${command}\n风险类别：${t(decision.category ?? decision.reason)}${trashNote}\n批准=本次执行；拒绝=命令不会运行。`);
      const { outcome } = await askOperatorApproval(ctx, execution, reason);
      if (outcome === "allowed-once") {
        service.recordOperatorApproval(execution.callId, selected.connectionId, command);
        return typeof next === "function" ? next() : undefined;
      }
      if (outcome === "rejected") {
        return { kind: "deny", reason: t(`操作者拒绝了该危险命令（${command}）。请勿重试或换写法绕行；如确需执行，请让操作者自行在终端运行，或请其调整右侧面板的执行策略。`) };
      }
      if (outcome === "cancelled") {
        return { kind: "deny", reason: t("危险命令的确认被取消，命令未执行。请勿重试；如确需执行请与操作者确认。") };
      }
      return { kind: "deny", reason: t(`该命令属于危险操作（${t(decision.category ?? decision.reason)}），必须由操作者确认，但当前宿主没有可用的审批通道，命令未执行。请勿重试或绕行；请操作者直接在终端手动执行。`) };
    })()).then(dropIfRefused);
  });

  // The other end of the registry: the call's body has ended (post-execute
  // runs only for bodies that started), so release its entry and let a
  // pending revocation complete. NEVER throws — a throwing post-execute
  // listener turns a successful tool call into an error.
  if (typeof ctx.on === "function") ctx.on("tools/post-execute", (execution, _result, next) => {
    try { service.finishBorrowedCall?.(execution); } catch { /* best-effort */ }
    return typeof next === "function" ? next() : undefined;
  });

  ctx.tools.register(defineTool({
    name: "ssh_shell_integration",
    description: "Enable shell integration (OSC 133 markers) in an open SSH terminal's bash/zsh shell. Afterwards ssh_terminal_context reports the shell's current directory, the last command's exit code and whether it sits at a prompt — far more reliable than guessing from output text. Requires an idle, single interactive shell; the session must be one from ssh_terminal_sessions.",
    parameters: { session_id: { type: "string", required: true, description: "Session id from ssh_terminal_sessions." } },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { sessionId: { type: "string", required: true }, enabled: { type: "boolean", required: true } } },
      render(_args, value) {
        return [{ type: "text", text: value.enabled ? t(`已在会话 ${value.sessionId} 启用 shell integration；此后 ssh_terminal_context 会带上 cwd/退出码/提示符状态。`) : t("启用失败。") }];
      }
    },
    async execute(args, _exec) {
      const result = await service.enableShellIntegration({ sessionId: args.session_id });
      if (!result.ok) throw new Error(`ssh_shell_integration failed: ${result.error.message}`);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_terminal_sessions",
    description: "List user-operated SSH terminals, with metadata and history cursors only.",
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: false, properties: { sessions: { type: "array", required: true, items: { type: "object", additionalProperties: true } } } },
      render(_args, value) { return [{ type: "text", text: JSON.stringify(value, null, 2) }]; }
    },
    async execute(_args, _exec) { const result = service.listTerminalContexts(); if (!result.ok) throw new Error(`ssh_terminal_sessions failed: ${result.error.message}`); return result.value; }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_terminal_context",
    description: "Read a bounded, redacted range from a user-operated SSH terminal after approval. Use ssh_terminal_sessions first to select a session. This does not consume or alter the visible terminal history.",
    parameters: { session_id: { type: "string", required: true }, after: { type: "integer", description: "Optional cursor from a previous read." }, max_bytes: { type: "integer", description: "1024..98304 bytes; defaults to 24576." } },
    output: {
      schema: { type: "object", additionalProperties: true },
      render(_args, value) { return [{ type: "text", text: JSON.stringify(value, null, 2) }]; }
    },
    async execute(args, _exec) { const result = service.readTerminalContext({ sessionId: args.session_id, after: args.after, maxBytes: args.max_bytes }); if (!result.ok) throw new Error(`ssh_terminal_context failed: ${result.error.message}`); return result.value; }
  }));

  if (typeof ctx.on === "function") ctx.on("tools/pre-execute", (execution, next) => {
    const proceed = () => (typeof next === "function" ? next() : undefined);
    if (execution?.name !== "ssh_terminal_context") return proceed();
    // v0.7.4 two-stage verdict (design §6.1, fixed order):
    // ① pass-through — the host already refuses this call for this agent:
    //    audit the probe and let the host answer with its neutral
    //    UNKNOWN_TOOL instead of popping a card whose "allow" goes nowhere.
    if (toolHiddenForCaller(ctx, execution)) {
      recordHiddenToolProbe(service, execution);
      return proceed();
    }
    // ② guard pre-check — when the disclosure guard refuses this call
    //    anyway (restriction-mount failure window), deny directly: the host
    //    resolves `ask` BEFORE its guards run, so asking here would make the
    //    operator approve a doomed call. Same function, same reason as the
    //    T_guard guard (B5b).
    const denial = guardVerdict(service, execution);
    if (denial !== undefined) return { kind: "deny", reason: denial };
    return { kind: "ask", reason: "Agent requests recent manual SSH terminal activity, which may contain sensitive output." };
  });

  ctx.tools.register(defineTool({
    name: "ssh_inspect",
    description: "Diagnose SSH connection ownership BEFORE using a connection_id. Read-only: runs nothing, files no borrow request, wakes nobody. Omit connection_id to list YOUR own connections. With connection_id it reports who owns it (ownership is recorded per conversation session: a forked, rewound or resumed session does NOT inherit connections named in its transcript), any borrow permission you hold, what using it would do right now (granted automatically, or suspended until the operator approves; ownerNotified tells whether a grant would remind the owner's session — once per borrower per connection, non-waking, and only while the operator's borrow-reminder switch is on), and the advised next step. Use it whenever a connection_id comes from conversation history rather than from your own ssh_connect result.",
    parameters: {
      connection_id: { type: "string", description: "The connection id to diagnose, as returned by ssh_connect or ssh_list. Omit to list your own connections." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", required: true },
          agentKey: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
          caller: {
            type: "object",
            required: true,
            additionalProperties: false,
            properties: {
              label: { type: "string", required: true },
              isAgent: { type: "boolean", required: true },
              defaultConnectionId: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
              isSubagent: { oneOf: [{ type: "boolean" }, { type: "null" }], required: true },
              seeded: { oneOf: [{ type: "boolean" }, { type: "null" }], required: true }
            }
          },
          ownConnections: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                connectionId: { type: "string", required: true },
                name: { type: "string" },
                host: { type: "string", required: true },
                port: { type: "integer", required: true },
                username: { type: "string", required: true },
                connected: { type: "boolean", required: true }
              }
            }
          },
          target: {
            type: "object",
            additionalProperties: false,
            properties: {
              connectionId: { type: "string", required: true },
              exists: { type: "boolean", required: true },
              name: { type: "string" },
              host: { type: "string" },
              port: { type: "integer" },
              username: { type: "string" },
              connected: { type: "boolean" },
              restrictedHost: { type: "boolean" },
              ownership: { type: "string" },
              owner: { type: "string" },
              ownerWorking: { oneOf: [{ type: "boolean" }, { type: "null" }] },
              lastUsedAt: { type: "string" },
              lastUsedAgoMs: { type: "integer" }
            }
          },
          // Nullable on purpose: there is no permission and no borrow when the
          // caller owns the connection, it is unowned, or nothing was granted
          // yet — exactly the tool's main use case. The host validates this
          // output against the schema before the model sees it, so a bare
          // `type: "object"` here would fail the call (0.6.4 robustness pass).
          permission: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                properties: {
                  status: { type: "string", required: true },
                  source: { oneOf: [{ type: "string" }, { type: "null" }], required: true }
                }
              },
              { type: "null" }
            ]
          },
          borrow: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                properties: {
                  outcome: { type: "string", required: true },
                  waitsForOperator: { type: "boolean", required: true },
                  maxWaitSeconds: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
                  ownerNotified: { type: "boolean", required: true },
                  requestCap: { oneOf: [{ type: "string" }, { type: "null" }], required: true }
                }
              },
              { type: "null" }
            ]
          },
          advice: { type: "array", required: true, items: { type: "string" } }
        }
      },
      render(_args, value) {
        const lines = [];
        const caller = value.caller ?? {};
        lines.push(`caller: ${caller.label}${caller.isAgent ? "" : " (not an agent)"}; default connection: ${caller.defaultConnectionId ?? "none"}`);
        if (caller.seeded === true) lines.push("note: this session was seeded (rewind/fork) — connection ids named in the transcript are NOT inherited");
        lines.push(value.ownConnections.length === 0
          ? "own connections: none"
          : `own connections: ${value.ownConnections.map((own) => `${own.name ?? own.host} (${own.connectionId})`).join("; ")}`);
        const target = value.target;
        if (target !== undefined && target !== null) {
          if (target.exists === false) {
            lines.push(`target ${target.connectionId}: no such connection`);
          } else {
            const working = target.ownerWorking === true ? ", working" : target.ownerWorking === false ? ", idle" : "";
            lines.push(`target ${target.connectionId}: ${target.username}@${target.host}:${target.port}${target.connected ? "" : " (disconnected)"} — ownership: ${target.ownership} (${target.owner}${working})`);
            if (value.borrow) {
              const borrow = value.borrow;
              lines.push(`using it now: ${borrow.outcome}${borrow.waitsForOperator ? ` (waits up to ${borrow.maxWaitSeconds}s for the operator)` : ""}${borrow.ownerNotified ? "; the owner's session gets one non-waking reminder (first borrow only)" : ""}${borrow.requestCap ? `; request cap: ${borrow.requestCap}` : ""}`);
            }
          }
        }
        for (const line of value.advice) lines.push(`- ${line}`);
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    async execute(args, exec) {
      const agentKey = agentKeyOf(exec);
      const result = service.inspectAgentView(agentKey, typeof args?.connection_id === "string" && args.connection_id !== "" ? args.connection_id : null);
      if (!result.ok) throw new Error(`ssh_inspect failed: ${result.error.message}`);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_list",
    description: SSH_LIST_DESCRIPTION,
    parameters: {
      detail: { type: "string", enum: ["default", "full"], description: "\"default\": one row per agent default connection. \"full\": every open connection with ownership fields, plus saved servers when AI auto-connect is on." }
    },
    output: {
      schema: SSH_LIST_OUTPUT_SCHEMA,
      render(_args, value) {
        const lines = [];
        if (value.mode === "full") {
          if (!value.connections || value.connections.length === 0) lines.push("No SSH connection is currently open.");
          else lines.push(...value.connections.map((connection) => `${connection.connectionId === value.activeConnectionId ? "* " : "- "}${connection.name ?? connection.host}: ${connection.username}@${connection.host}:${connection.port}${connection.sessions.length ? " (terminal open)" : ""}${connection.owner ? ` [${connection.owner}]` : ""}`));
          if (value.resources !== undefined) {
            lines.push("");
            lines.push(value.resources.length === 0
              ? t("Saved SSH resources: none saved yet — the operator can add servers in 设置 → SSH 资源.")
              : `Saved SSH resources (connectable via ssh_connect_profile): ${value.resources.map((resource) => `${resource.name} → ${resource.username}@${resource.host}:${resource.port}${resource.connected ? " [connected]" : ""}`).join("; ")}`);
          }
          return [{ type: "text", text: lines.join("\n") }];
        }
        if (!value.defaultConnections || value.defaultConnections.length === 0) {
          lines.push(t("还没有任何 Agent 建立默认连接。用 ssh_connect_profile（或 ssh_connect）新建你自己的连接。"));
        } else {
          for (const row of value.defaultConnections) {
            lines.push(`${row.mine ? "* " : "- "}${row.name ?? row.host}: ${row.username}@${row.host}:${row.port} — ${t("归属")} ${row.mine ? t("你") : row.owner} (id: ${row.connectionId})${row.connected === false ? ` — ${t("已断开")}` : ""}`);
          }
        }
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    async execute(args, exec) {
      const agentKey = agentKeyOf(exec);
      const result = await service.listAgentView(agentKey, { detail: args?.detail ?? "default" });
      if (!result.ok) throw new Error(`ssh_list failed: ${result.error.message}`);
      if (args?.detail === "full") {
        return {
          mode: "full",
          agentKey,
          defaultConnections: [],
          activeConnectionId: result.value.activeConnectionId ?? null,
          connections: (result.value.connections ?? []).map((row) => projectConnectionRow(row, SSH_LIST_ROW_KEYS.full)),
          ...(result.value.resources !== undefined ? { resources: result.value.resources } : {})
        };
      }
      return {
        mode: "default",
        agentKey,
        defaultConnections: (result.value.defaultConnections ?? []).map((row) => projectConnectionRow(row, SSH_LIST_ROW_KEYS.default)),
        activeConnectionId: result.value.activeConnectionId ?? null
      };
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_connect",
    description: "Open an SSH connection in the right-side terminal and make it YOUR default connection. Each agent has its own default connection; this one belongs to you and no other agent routes through it. Credentials come from the operator or the host credential store — never guess them. If authentication fails ONCE, stop: do not retry with other passwords or usernames; ask the operator, or use ssh_connect_profile with a saved resource instead.",
    parameters: {
      host: { type: "string", required: true, description: "Remote hostname or IP address." },
      port: { type: "integer", description: "SSH port, defaults to 22." },
      username: { type: "string", required: true, description: "SSH username." },
      auth: {
        type: "object",
        required: true,
        additionalProperties: false,
        description: "Authentication. Either {kind: 'password', password} or {kind: 'key', privateKey, passphrase?}. Only credentials the operator gave you; one failed attempt means stop and ask, never cycle passwords.",
        properties: {
          kind: { type: "string", enum: ["password", "key"], required: true },
          password: { type: "string" },
          privateKey: { type: "string" },
          passphrase: { type: "string" }
        }
      },
      legacy: { type: "boolean", description: "Only for old network devices (Huawei legacy VRP e.g. S12712, some old IOS/Comware) that offer no modern SSH key exchange. Omit it and the plugin retries automatically once if the handshake fails on key-exchange selection, returning legacyFallback. Pass true to use the legacy algorithm set immediately, or false to forbid the automatic retry." },
      name: { type: "string", description: "Optional display name for this connection." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          name: { type: "string" },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          legacyFallback: { type: "boolean" },
          bannerRepair: { type: "boolean" },
          warning: { type: "string" }
        }
      },
      render(args, value) {
        const conn = value ?? {};
        const base = `Connected ${args.username}@${args.host} (id: ${conn.connectionId ?? "?"})`;
        // Anything unusual about the handshake must be visible in the tool
        // result, not only in the host log — a weakened transport or a rewritten
        // banner is something the operator has to know about to act on it.
        return [{ type: "text", text: conn.warning ? `${base}\n⚠️ ${conn.warning}` : base }];
      }
    },
    async execute(args, exec) {
      const result = await service.connect({
        host: args.host,
        port: args.port,
        username: args.username,
        auth: args.auth,
        legacy: args.legacy,
        name: args.name,
        agentKey: agentKeyOf(exec)
      });
      if (!result.ok) throw new Error(`ssh_connect failed: ${result.error.message}`);
      // Identify the remote shell in the background so the first ssh_exec already carries the syntax note.
      void service.probeRemoteShell?.(result.value.connectionId);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_connect_profile",
    description: "Open a saved server by name and make it YOUR default connection; it appears in the right-side terminal. If that saved server ALREADY has a usable connection (yours, another agent's, or the operator's), this call opens nothing and returns status \"choice_required\" with the candidates — call it again with choice: \"new\" to open your own connection, or choice: \"reuse\" plus the connection_id of the candidate to adopt it (reusing another agent's connection still needs the SSH panel's approval). On a server that keeps only ONE login session alive (a single-session host) there is no choice to make: the existing connection is shared instead (reused is true) and the borrow has to be approved in the SSH panel first. Requires AI auto-connect. If disabled, ask the operator to connect. Never fall back to ssh_connect with credentials from chat.",
    parameters: {
      resource: { type: "string", required: true, description: "The saved resource's name as shown by ssh_list (e.g. 'dev', 'prod'), or its profile id. A unique partial name is accepted; unknown or ambiguous names fail with the list of available resources. Saved names are often the raw host/IP literal — check ssh_list detail:'full' first instead of guessing a name." },
      choice: { type: "string", enum: ["new", "reuse"], description: "What to do when the saved server already has a usable connection: \"new\" opens your own connection, \"reuse\" adopts an existing one (name it with connection_id). Omit it and the call only reports the candidates for you to choose from." },
      connection_id: { type: "string", description: "The connection to reuse, as listed in the candidates of a previous choice_required answer. Only valid with choice: \"reuse\" (or on its own, which means the same thing)." }
    },
    output: {
      schema: {
        oneOf: [
          {
            // W4: the call connected (or adopted) a connection.
            type: "object",
            additionalProperties: false,
            properties: {
              status: { type: "string", const: "connected", required: true },
              connectionId: { type: "string", required: true },
              profileId: { type: "string", required: true },
              name: { type: "string", required: true },
              host: { type: "string", required: true },
              port: { type: "integer", required: true },
              username: { type: "string", required: true },
              reused: { type: "boolean", required: true },
              // True when the connection was shared instead of opened: the host
              // keeps one login session, so a second one would have dropped the
              // session another agent is using. Optional so an older caller shape
              // still validates.
              shared: { type: "boolean" },
              // True when the shared connection belongs to another conversation and
              // the borrow was granted (by the operator or by the borrow switch).
              borrowed: { type: "boolean" },
              terminalOpened: { type: "boolean", required: true },
              // How this call ended: "new" opened the agent's own connection,
              // "reuse-own"/"reuse-unowned"/"reuse-borrowed" adopted one.
              outcome: { type: "string", required: true },
              // Who owns the adopted connection: self / unowned / other.
              ownership: { type: "string", required: true },
              // Short owner label ("you", "unowned", "agent-xxxx") — never
              // another conversation's title.
              owner: { type: "string", required: true },
              warning: { type: "string" }
            }
          },
          {
            // W4: the call asked nothing and the server already had a usable
            // connection — nothing was opened, nothing was borrowed.
            type: "object",
            additionalProperties: false,
            properties: {
              status: { type: "string", const: "choice_required", required: true },
              profileId: { type: "string", required: true },
              name: { type: "string", required: true },
              host: { type: "string", required: true },
              port: { type: "integer", required: true },
              username: { type: "string", required: true },
              reused: { type: "boolean", required: true },
              shared: { type: "boolean" },
              borrowed: { type: "boolean" },
              terminalOpened: { type: "boolean", required: true },
              outcome: { type: "string", required: true },
              candidates: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    connectionId: { type: "string", required: true },
                    ownership: { type: "string", required: true },
                    owner: { type: "string", required: true },
                    restrictedHost: { type: "boolean", required: true },
                    terminalOpen: { type: "boolean", required: true },
                    ownerWorking: { oneOf: [{ type: "boolean" }, { type: "null" }] },
                    lastUsedAgoMs: { type: "integer" },
                    host: { type: "string", required: true },
                    port: { type: "integer", required: true },
                    username: { type: "string", required: true }
                  }
                }
              },
              message: { type: "string", required: true }
            }
          }
        ]
      },
      render(_args, value) {
        // W4: the "please choose" answer — the model must see the candidates
        // and the second call it has to make.
        if (value?.status === "choice_required") {
          return [{ type: "text", text: value.message ?? "" }];
        }
        // The share note is resolved first so the template keeps one
        // interpolation per value — the i18n catalog keys messages by their
        // template source and needs the English form to have the same number
        // of placeholders.
        const shareNote = value.borrowed === true ? t("借用已获批准") : t("连接属于你");
        const base = value.shared === true
          ? t(`已连接保存的服务器「${value.name}」（${value.username}@${value.host}:${value.port}，id: ${value.connectionId}）。该服务器只允许 1 个登录会话，本次没有新建连接，而是共用已有连接（${shareNote}），并已设为你的默认 SSH 连接，后续 ssh_exec 等工具默认作用于这台机器。`)
          : value.reused === true
            ? t(`已复用保存的服务器「${value.name}」的现有连接（${value.username}@${value.host}:${value.port}，id: ${value.connectionId}），本次没有新建连接，并已设为你的默认 SSH 连接，后续 ssh_exec 等工具默认作用于这台机器。${value.terminalOpened ? t("已为它打开终端会话（可在右侧 SSH 面板查看该机器）。") : ""}`)
            : t(`已连接保存的服务器「${value.name}」（${value.username}@${value.host}:${value.port}，id: ${value.connectionId}），并已设为你的默认 SSH 连接，后续 ssh_exec 等工具默认作用于这台机器。${value.terminalOpened ? t("已为它打开终端会话（可在右侧 SSH 面板查看该机器）。") : ""}`);
        return [{ type: "text", text: value.warning ? `${base}\n⚠️ ${value.warning}` : base }];
      }
    },
    async execute(args, exec) {
      const result = await service.agentConnectProfile({
        resource: args.resource,
        agentKey: agentKeyOf(exec),
        choice: typeof args.choice === "string" ? args.choice : null,
        connectionId: typeof args.connection_id === "string" && args.connection_id !== "" ? args.connection_id : null,
        signal: exec?.signal ?? null
      });
      if (!result.ok) throw new Error(`ssh_connect_profile failed: ${result.error.message}`);
      // Same background shell probe as ssh_connect (optional for the same reason).
      if (typeof result.value.connectionId === "string") void service.probeRemoteShell?.(result.value.connectionId);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_exec",
    description: "Run one non-interactive SSH command. Omit connection_id for your own default connection. A connection_id taken from conversation history rather than your own ssh_connect result must be checked with ssh_inspect first: ownership is per session and is not inherited by forked or resumed sessions, and using someone else's connection suspends this call until the operator approves. Use ssh_write for interactive shells, containers or onward SSH. On Linux, starts in the verified CWD of one idle terminal shell, or login CWD if no shell is detected. Busy, ambiguous or inaccessible CWD fails. DSH permissions apply. Destructive commands require operator approval to run once. Never retry or bypass rejection. The terminal also shows the command and output. Results may open with up to two notes under the cwd line: the remote shell (when its syntax differs from bash — e.g. zsh fails on an unmatched glob; shown once per session per connection) and a warning that another session ran a command on this host seconds ago (not shown while the connection is shared through an approved borrow). Read them before composing the next command. If the transport drops before the command finishes, the result carries outcome \"unknown\" and incomplete: true — exitCode is null and stdout/stderr hold only the bytes that arrived before the break. That output is partial: the command may or may not have run on the remote, and it is never replayed automatically, so check the remote state before deciding to retry. If the remote refuses the channel itself (a session limit, a policy refusal), the result carries outcome \"not-dispatched\" and a reason: the command provably did NOT run, so there is nothing to check remotely.",
    parameters: {
      connection_id: { type: "string", description: CONNECTION_ID_DESCRIPTION },
      command: { type: "string", required: true, description: "The shell command to execute." },
      timeout_ms: { type: "integer", description: "Timeout in milliseconds, defaults to 30000." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          // v0.8.0 step 3d: async-queue receipt (design §5). When queueMode is
          // "async" and the FIFO is contended, the call returns THIS receipt
          // instead of an execution result; the agent is woken (follow-up) to
          // re-invoke when its turn comes. All optional — a sync result never
          // carries them.
          queued: { type: "boolean" },
          ticket: { type: "string" },
          position: { type: "integer" },
          queueLength: { type: "integer" },
          message: { type: "string" },
          exitCode: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
          stdout: { type: "string", required: true },
          stderr: { type: "string", required: true },
          cwd: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
          commandId: { type: "string", required: true },
          startedAt: { type: "string", required: true },
          finishedAt: { type: "string", required: true },
          durationMs: { type: "integer", required: true },
          truncated: { type: "boolean", required: true },
          timedOut: { type: "boolean", required: true },
          redacted: { type: "boolean", required: true },
          // W3: the outcome of the run. "unknown" means the transport dropped
          // before the command finished: exitCode is null and stdout/stderr
          // carry only the bytes that had arrived when it broke.
          // "not-dispatched" means the remote refused the channel, so the
          // command provably did NOT run. The fields below are absent on
          // every other (older) result — a normal run and a timeout keep
          // their old shape (timedOut tells them apart), so "complete" and
          // "timeout" are reserved values this build never emits.
          outcome: { type: "string", enum: ["complete", "timeout", "unknown", "not-dispatched"] },
          incomplete: { type: "boolean" },
          // The bounded, redacted local copy of the partial output.
          partialLogPath: { type: "string" },
          partialLogBytes: { type: "integer" },
          blocked: { type: "boolean" },
          reason: { type: "string" },
          command: { type: "string" },
          policy: { type: "string" },
          policySource: { type: "string" },
          peerActivity: {
            type: "object",
            additionalProperties: false,
            properties: {
              secondsAgo: { type: "integer", required: true },
              agent: { type: "string", required: true },
              digest: { type: "string", required: true }
            }
          },
          remote: {
            type: "object",
            additionalProperties: false,
            properties: {
              os: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
              shell: { oneOf: [{ type: "string" }, { type: "null" }], required: true }
            }
          }
        }
      },
      render(args, value) {
        // v0.8.0 step 3d: the async-queue receipt renders as its own one-line
        // notice — there is no command output yet; the wake re-invokes the tool.
        if (value?.queued === true) {
          return [{ type: "text", text: value.message ?? t("执行请求已排队，轮到时会唤醒你，请重新调用 ssh_exec。") }];
        }
        if (value.blocked) {
          const tierNote = value.policy
            ? "\n" + t(`当前连接执行策略：${execPolicyLabel(value.policy)}${value.policySource === "session" ? t("（操作者本次会话内切换）") : ""}。若操作者希望放开此类命令，请其自行在右侧面板的策略开关中调整；请勿重试。`)
            : "";
          return [{ type: "text", text: t(`⚠️ 已拦截：${value.reason ?? ""}\n命令未执行。危险命令必须由操作者确认，本次调用没有获得批准（操作者拒绝，或宿主没有可用的审批通道）。\n\`\`\`bash\n${value.command ?? ""}\n\`\`\`\n请勿重试或换写法绕行；把命令交给操作者自行执行，或请其调整执行策略。`) + tierNote }];
        }
        const out = value.stdout ?? "";
        const err = value.stderr ?? "";
        // W3: an unknown outcome is not a normal result — the transport
        // dropped before the command finished, so the output is only what had
        // arrived when it broke and there is no exit code at all. A refused
        // channel is the opposite: the command provably did not run.
        const unknown = value.outcome === "unknown";
        const notDispatched = value.outcome === "not-dispatched";
        if (notDispatched) {
          // Nothing ran, so there is no output, no exit code and no directory
          // to report — and no "maybe it ran" warning either.
          return [{
            type: "text",
            text: [
              t("⚠️ 命令未执行：远端拒绝或未能打开执行通道"),
              `${t("· 原因：")}${value.reason ?? t("远端没有说明原因")}`,
              t("· 命令确定没有在远端执行（这不是「结果未知」）；本次调用没有自动重试。")
            ].join("\n")
          }];
        }
        let body = out;
        if (err.length > 0) {
          if (body.length > 0 && !body.endsWith("\n")) body += "\n";
          body += `[stderr]\n${err}`;
        }
        if (body.length === 0) body = unknown ? t("(断开前没有收到任何输出)") : "(no output)";
        if (value.exitCode !== null && value.exitCode !== 0) body += `\n[exit code: ${value.exitCode}]`;
        if (value.timedOut) body += "\n[command timed out]";
        if (value.truncated) body += "\n[output truncated for safe model context]";
        if (value.redacted) body += "\n[sensitive values redacted]";
        // Where the command ran. First line, so relative-path output always
        // has its context above it; null spells out the home fallback — but
        // an unknown outcome confirms nothing, so it must not claim a home.
        const cwdNote = value.cwd
          ? `[cwd: ${value.cwd}]`
          : unknown
            ? t("[cwd: 未知（传输在命令完成前断开，未确认执行目录）]")
            : "[cwd: login directory — no interactive shell directory detected]";
        // 0.6.4 hints, directly under the cwd line so they are read before the
        // output: which shell answers here, and who else just used this host.
        const notes = [];
        if (value.remote?.shell) {
          const label = `${value.remote.shell}${value.remote.os ? ` ${value.remote.os}` : ""}`;
          const note = service.remoteShellNote?.(value.remote.shell) ?? null;
          notes.push(note ? t(`远端 shell：${label}。${note}`) : t(`远端 shell：${label}`));
        }
        if (value.peerActivity) {
          notes.push(t(`⚠ 另一个会话（${value.peerActivity.agent}）${value.peerActivity.secondsAgo} 秒前在这台主机执行过：${value.peerActivity.digest}`));
        }
        // The unknown banner comes first: it is the one thing the agent must
        // read before it treats the output below as a finished command.
        const banner = unknown
          ? [
            t("⚠️ 结果未知：SSH 传输在命令完成前断开"),
            t("· 命令可能已经在远端执行，也可能没有；本次不会自动重放"),
            t("· 以下只是断开前已收到的部分输出，不是完整结果"),
            t("· 请先检查远端状态，再决定是否重试")
          ].join("\n")
          : "";
        const head = [cwdNote, ...notes].join("\n");
        return [{ type: "text", text: `${banner.length > 0 ? `${banner}\n` : ""}${head}\n${body}` }];
      }
    },
    async execute(args, exec) {
      const result = await service.executeCommand({
        connectionId: args.connection_id,
        command: args.command,
        timeoutMs: args.timeout_ms ?? 30000,
        // The pre-execute gate records its voucher under the execution id;
        // the inner gate consumes it so an operator-approved command runs.
        approvalToken: exec?.callId,
        agentKey: agentKeyOf(exec),
        callId: exec?.callId,
        // Queue cancellation (S9): a caller abort drops the FIFO slot.
        signal: exec?.signal ?? null
      });
      if (!result.ok) throw new Error(`ssh_exec failed: ${result.error.message}`);
      // Optional on purpose: a service object from another build must not
      // turn a command that already succeeded into a failure.
      return service.decorateExecResult?.(result.value, agentKeyOf(exec), args.command) ?? result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_read",
    description: "Read SSH terminal output, including manual input results. No ssh_list needed. Your read position is your own: output another agent already read is still returned to you. Use after ssh_write for new output, or mode=tail for the full recent capture.",
    parameters: {
      connection_id: { type: "string", description: CONNECTION_ID_DESCRIPTION },
      mode: { type: "string", enum: ["new", "tail"], description: "'new' (default): since the previous read. 'tail': full recent capture, may repeat output." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          data: { type: "string", required: true },
          hasSession: { type: "boolean", required: true },
          truncated: { type: "boolean", required: true },
          redacted: { type: "boolean", required: true }
        }
      },
      render(args, value) {
        const body = !value.hasSession
          ? "(no open shell session on this connection)"
          : value.data || (args.mode === "tail" ? "(no output yet)" : "(no new output since the previous read)");
        const notes = [
          value.truncated ? "[terminal capture truncated]" : "",
          value.redacted ? "[sensitive values redacted]" : ""
        ].filter(Boolean);
        return [{ type: "text", text: notes.length > 0 ? `${body}\n${notes.join("\n")}` : body }];
      }
    },
    async execute(args, exec) {
      // readCurrentConnection is async (it resolves the target through the
      // borrow flow). Without the await the tool held a Promise, read `ok` as
      // undefined and threw on every call — the state ssh_read shipped in from
      // 0.6.0 to 0.6.3.
      const result = await service.readCurrentConnection({ connectionId: args.connection_id, mode: args.mode, agentKey: agentKeyOf(exec) });
      if (!result.ok) throw new Error(`ssh_read failed: ${result.error.message}`);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_write",
    description: "Send input to your default or the specified SSH terminal, opening it if needed. Use Ctrl-C to interrupt. DSH permissions apply and agent-issued destructive or irreversible commands are blocked.",
    parameters: {
      connection_id: { type: "string", description: "SSH ID from ssh_connect or ssh_list. Default: your own default connection (each agent has its own)." },
      input: { type: "string", description: "The input to send, e.g. 'y' to answer a prompt, or 'ls -la' to run a command. Omit it when release_lease is true." },
      press_enter: { type: "boolean", description: "Default true: append Enter unless input ends with a newline. False: send raw input." },
      release_lease: { type: "boolean", description: "Give up the write lease on a borrowed connection instead of sending input. Use this when you are done with a borrowed terminal so its owner gets it back immediately." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          written: { type: "integer", required: true },
          leaseReleased: { type: "boolean" }
        }
      },
      render(args, value) {
        if (value.leaseReleased === true) return [{ type: "text", text: "Released the write lease; the connection's owner regains it." }];
        return [{ type: "text", text: `Sent ${value.written} bytes to the terminal session.` }];
      }
    },
    async execute(args, exec) {
      const agentKey = agentKeyOf(exec);
      // The give-up path (step two D): release the lease, send nothing.
      if (args.release_lease === true) {
        const release = await service.writeCurrentConnection({
          connectionId: args.connection_id,
          releaseLease: true,
          agentKey
        });
        if (!release.ok) throw new Error(`ssh_write failed: ${release.error.message}`);
        return release.value;
      }
      let input = typeof args.input === "string" ? args.input : String(args.input ?? "");
      // The physical Enter key emits a carriage return (\\r). Send that —
      // not a bare \\n — so the input also submits to programs that put the
      // terminal in raw mode (password prompts, [Y/n] confirmations).
      if (args.press_enter !== false && !/[\r\n]$/.test(input)) input += "\r";
      // The input must land in a live terminal session. If the target
      // connection has none open, open one first so "write + enter" actually
      // executes instead of silently writing 0 bytes.
      const ensure = await service.ensureSessionForWrite(args.connection_id, agentKey);
      if (!ensure.ok) throw new Error(`ssh_write failed: ${ensure.error.message}`);
      const result = await service.writeCurrentConnection({ connectionId: ensure.connectionId, input, agentKey, signal: exec?.signal ?? null });
      if (!result.ok) throw new Error(`ssh_write failed: ${result.error.message}`);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_disconnect",
    description: "Close your default or the specified SSH connection and its terminal sessions.",
    parameters: {
      connection_id: { type: "string", description: CONNECTION_ID_DESCRIPTION }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          disconnected: { type: "boolean", required: true }
        }
      },
      render(args, value) {
        return [{ type: "text", text: value.disconnected ? "Disconnected." : "Connection not found." }];
      }
    },
    async execute(args, exec) {
      const result = await service.disconnectCurrentConnection({ connectionId: args.connection_id, agentKey: agentKeyOf(exec) });
      if (!result.ok) throw new Error(`ssh_disconnect failed: ${result.error.message}`);
      return result.value;
    }
  }));
}
