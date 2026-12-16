/**
 * Progressive tool disclosure strip (goal ⑤, panel path ④ of four release
 * routes). One thin bar under the workspace: two global switches plus the
 * per-session pack chips. The chat session id comes from the seat-injected
 * tab info (`tab.sessionId`, same source the gate pane uses); without it the
 * strip degrades to the global switches only.
 *
 * Design rules this component honors (see docs/working 渐进式披露方案 v0.2):
 * - Panel actions are EXPLICIT operator intents — no auto-refresh loop that
 *   could re-release behind the operator's back; state reloads only after an
 *   action or on mount/session change.
 * - Rehide keeps the terminal alive; it only re-restricts the definitions,
 *   so the button never needs a confirmation.
 * - Every pack chip states its STATUS next to the action (v0.7.2, operator
 *   request): with action words alone ("放行" / "重新隐藏") the operator could
 *   not tell whether a family was already released. The status is a flat,
 *   border-less pill and the action stays an outlined button, so the two never
 *   look alike. Status wording shares the verb of the "首条消息自动放行"
 *   switch: 未放行 / 已放行.
 */
import * as React from "react";
import { t } from "../i18n/core.js";

const stripStyles = {
  root: {
    boxSizing: "border-box",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    padding: "6px 10px",
    borderTop: "1px solid var(--dsh-ssh-fleet-border, #262b33)",
    fontSize: 12,
    color: "var(--dsh-ssh-fleet-text, #d8deeb)"
  },
  label: { display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", userSelect: "none" },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "2px 8px",
    borderRadius: 10,
    border: "1px solid var(--dsh-ssh-fleet-border, #262b33)",
    background: "var(--dsh-ssh-fleet-surface, #1b2028)"
  },
  chipOn: { borderColor: "#4ea1ff", color: "#8fc6ff" },
  state: {
    display: "inline-flex",
    alignItems: "center",
    padding: "1px 7px",
    borderRadius: 9,
    fontSize: 11,
    lineHeight: "16px",
    userSelect: "none"
  },
  stateHidden: { background: "rgba(255,255,255,0.07)", color: "#9aa4b2" },
  stateReleased: { background: "rgba(78,161,255,0.20)", color: "#8fc6ff" },
  btn: {
    cursor: "pointer",
    fontSize: 12,
    padding: "1px 8px",
    borderRadius: 8,
    border: "1px solid var(--dsh-ssh-fleet-border, #262b33)",
    background: "transparent",
    color: "inherit"
  },
  suggestion: { color: "#e8c268" },
  catalogueNote: { flexBasis: "100%", color: "var(--dsh-ssh-fleet-text-muted, #9aa4b2)", fontSize: 11 }
};

export function DisclosureStrip({ api, chatSessionId }) {
  const [state, setState] = React.useState(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      // api.call() unwraps both envelopes (gateway + service) and resolves to
      // the payload itself — no { ok, value } wrapper survives here.
      const next = await api.disclosureGet(chatSessionId ?? undefined);
      if (next && typeof next === "object" && Array.isArray(next.packs)) setState(next);
    } catch {
      /* controller off (older host build) — keep the strip quiet */
    }
  }, [api, chatSessionId]);

  React.useEffect(() => { load(); }, [load]);

  const apply = React.useCallback(async (patch) => {
    setBusy(true);
    try {
      const next = await api.disclosureSet({ ...(chatSessionId ? { sessionId: chatSessionId } : {}), ...patch });
      if (next && typeof next === "object" && Array.isArray(next.packs)) setState(next);
    } catch {
      /* keep previous state on failure */
    } finally {
      setBusy(false);
    }
  }, [api, chatSessionId]);

  if (state === null) return null;
  const enabled = state.disclosureEnabled !== false;
  const packs = Array.isArray(state.packs) ? state.packs : [];
  const suggestion = Array.isArray(state.suggestion) ? state.suggestion : [];

  return (
    <div style={stripStyles.root} data-dsh-ssh-fleet-disclosure="true">
      <label style={stripStyles.label}>
        <input
          type="checkbox"
          data-dsh-ssh-fleet-disclosure-enabled="true"
          checked={enabled}
          disabled={busy}
          onChange={(event) => apply({ disclosureEnabled: event.target.checked })}
        />
        {t("工具族按需加载")}
      </label>
      {enabled && (
        <label style={stripStyles.label}>
          <input
            type="checkbox"
            data-dsh-ssh-fleet-disclosure-auto-release="true"
            checked={state.disclosureAutoRelease === true}
            disabled={busy}
            onChange={(event) => apply({ disclosureAutoRelease: event.target.checked })}
          />
          {t("首条消息自动放行")}
        </label>
      )}
      {enabled && (
        <label style={stripStyles.label} title={t("开启后，按需工具族（文件传输 / 远程运维 / 数据库）只接受对话内 Agent 的调用；不经对话的调用会被拒绝并记入使用日志。核心 SSH 工具（含 ssh_exec）不受影响。")}>
          <input
            type="checkbox"
            data-dsh-ssh-fleet-disclosure-strict-standalone="true"
            checked={state.disclosureStrictStandalone === true}
            disabled={busy}
            onChange={(event) => apply({ disclosureStrictStandalone: event.target.checked })}
          />
          {t("仅对话内可调用")}
        </label>
      )}
      {enabled && packs.map((pack) => (
        <span key={pack.id} style={{ ...stripStyles.chip, ...(pack.released ? stripStyles.chipOn : {}) }}>
          {pack.zhLabel}
          <span
            style={{ ...stripStyles.state, ...(pack.released ? stripStyles.stateReleased : stripStyles.stateHidden) }}
            data-dsh-ssh-fleet-pack-state={pack.id}
            data-state={pack.released ? "released" : "hidden"}
          >
            {pack.released ? t("已放行") : t("未放行")}
          </span>
          <button
            type="button"
            style={stripStyles.btn}
            data-dsh-ssh-fleet-pack={pack.id}
            disabled={busy || !chatSessionId}
            title={chatSessionId ? undefined : t("面板未绑定会话，暂不能放行工具族")}
            onClick={() => apply({ packs: [pack.id], action: pack.released ? "rehide" : "release" })}
          >
            {pack.released ? t("重新隐藏") : t("放行")}
          </button>
        </span>
      ))}
      {enabled && suggestion.length > 0 && !packs.some((pack) => suggestion.includes(pack.id) && pack.released) && (
        <span style={stripStyles.suggestion}>{t("本次会话可能需要：")} {suggestion.join(" / ")}</span>
      )}
      {/* v0.7.4 catalogue-calibre note (design C-S3 draft 5): the settings
          page and global tool lists show EVERY tool; what a conversation can
          actually use follows the families released for it. */}
      {enabled && (
        <span style={stripStyles.catalogueNote} data-dsh-ssh-fleet-disclosure-catalogue-note="true">
          {t("设置页与全局工具清单会列出全部工具，那是目录口径；对话里实际能用哪些，以本会话的放行为准。")}
        </span>
      )}
    </div>
  );
}
