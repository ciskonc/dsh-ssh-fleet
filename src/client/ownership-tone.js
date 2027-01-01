/**
 * Ownership tone for the panel's server tabs (v0.7.3).
 *
 * The operator asked for two things the badge alone did not answer at a
 * glance: which tabs are THIS conversation's own connections, and which were
 * opened by another conversation — and, in a conversation that owns nothing,
 * to still see the other conversations' tabs. The answers come from data the
 * panel already receives: the connection row's `ownerRootKey` (the full root
 * conversation key behind the owner, written by the service for the panel
 * only — see `connectionScopeFields`) and the session id the host injects
 * into the pane.
 *
 * Pure functions and a colour table; no React, no DOM, so the thresholds
 * below are asserted with real WCAG arithmetic in test/ownership-tone.mjs.
 */

/**
 * `"own"` for a connection this conversation (or one of its sub-agents)
 * opened, `"other"` for one another conversation opened, `null` when the
 * question has no safe answer: an unowned connection (the operator's own)
 * keeps its neutral look, and a pane without a session id colours nothing
 * rather than guessing — misreading another conversation's connection as
 * "mine" is the one mistake that must never happen.
 */
export function ownershipTone(connection, chatSessionId) {
  const ownerRootKey = connection?.ownerRootKey ?? connection?.ownerKey;
  if (typeof ownerRootKey !== "string" || ownerRootKey === "") return null;
  if (typeof chatSessionId !== "string" || chatSessionId === "") return null;
  return ownerRootKey === chatSessionId ? "own" : "other";
}

/** One colour: a host static-blue step (design-platform.css) with a literal fallback. */
const blue = (step, hex) => `var(--dsw-static-blue-${step}, ${hex})`;

const OWN_BG = blue(600, "#2563eb");

/**
 * Tab colours per theme. Keys map onto `--dsh-ssh-fleet-own-*` /
 * `--dsh-ssh-fleet-other-*`; the literal inside each `var(…, #hex)` is what
 * the unit test computes contrast with (no DOM there).
 *
 * v0.7.6 double-mark cut (the operator's final semantics): TWO independent
 * marks, orthogonal and never confused —
 *   FILL  = who the connection belongs to:
 *     own   — blue-600 with white ink (5.2:1), SOLID white badge. Unchanged
 *             since the first cut.
 *     other — a GREY fill (v0.7.7: grey-500 #6b7280 on BOTH themes, replacing
 *             the v0.7.6 grey-700/grey-200 split that stood only 1.79:1 / 1.17:1
 *             off the panel) with WHITE ink, a solid light-grey badge (#f3f4f6)
 *             with dark ink (#374151), and a "↗" corner mark so own/other differ
 *             by SHAPE too, not colour alone. Grey reads as "another
 *             conversation" without borrowing own's blue.
 *   TOP LINE = an agent is operating on it right now (2px through-line,
 *     VS Code activeBorderTop style), drawn by the panel's ::before rule:
 *     own   — a BRIGHT line (#ffffff) so it stays clear on the blue fill;
 *     other — a WHITE line on the dark theme and a DARK line (#111827) on the
 *             light theme, each ≥ 3:1 off the grey-500 fill;
 *     none  — the NEUTRAL line below (v0.7.7: a per-theme variable, was
 *             hard-coded #ffffff — invisible on the light theme at 1.13:1).
 * The two marks stack: own + active = blue fill AND top line; other + active
 * = grey fill AND top line. The selected tab keeps the active rule (the
 * bottom underline) plus a faint brightening, on top of whichever fill.
 *
 * v0.7.7 (orthogonal state model): ownership→fill, selection→bottom rule,
 * agent-active→top line and membership→edge style each own exactly one
 * primary channel; every indicator's contrast against its physical neighbour
 * is asserted in test/ownership-tone.mjs (WCAG 1.4.11, ≥3:1 non-text).
 *
 * v0.9.1 (selection rule): the bottom underline stopped being a per-tone
 * colour. It used to be re-written on an "own" tab (a pale blue, see the old
 * `line` key), so the SELECTED tab looked like a plain highlight and the two
 * axes were hard to tell apart. Now ONE rule marks the selected tab on every
 * tab — the selection axis has exactly one appearance, and the ownership
 * axis keeps the fill alone. The `line` key is gone with it; the colour
 * lives in SELECTION_LINE below.
 *
 * v0.9.1 (the recede): an UNSELECTED own tab wears `dimBg` — its deep blue
 * stepped back toward the panel, so the selected tab's blue reads brighter
 * than the others. The ink and the badge are NOT dimmed, so every text
 * contrast is unchanged or better. "other" has no counterpart: its grey fill
 * is quiet already, and in the light theme the white ink on that grey has no
 * headroom (4.83:1) — any veil worth the name would drop it under 4.5:1.
 */
export const OWNER_THEME = Object.freeze({
  dark: {
    // v0.9.1: dimBg = the own fill as it reads while the tab is NOT the
    // selected one — the deep blue stepped back 10% toward the panel, so the
    // selected tab's blue reads brighter than the others. The ink and the
    // badge are untouched: only the loud fill moves, so no text contrast
    // changes for the worse (the white ink even gains: 5.17:1 → 5.86:1).
    own: { bg: OWN_BG, dimBg: "#225bd6", fg: "#ffffff", border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG, activeLine: "#ffffff" },
    // v0.7.7 grey-500 set (was #374151/#d1d5db/#4b5563/#4b5563/#d1d5db/#93c5fd;
    // the old fill stood only 1.79:1 off the dark panel). Plan §4.1/§5.3.
    other: { bg: "#6b7280", fg: "#ffffff", border: "#9ca3af", badgeBg: "#f3f4f6", badgeFg: "#374151", activeLine: "#ffffff" },
    panel: { bg: "#101418", tab: "#1a1f26" }
  },
  light: {
    // v0.9.1: the same recede in the light theme, 7% toward the panel — the
    // white ink on the own blue has less headroom here (5.17:1), so the step
    // is smaller: 4.60:1 on the ink, 4.33:1 off the panel.
    own: { bg: OWN_BG, dimBg: "#336dec", fg: "#ffffff", border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG, activeLine: "#ffffff" },
    // v0.7.7 grey-500 set (was #e5e7eb/#1f2937/#d1d5db/#d1d5db/#374151/#111827;
    // the old fill stood only 1.17:1 off the light panel). Plan §4.1/§5.3.
    other: { bg: "#6b7280", fg: "#ffffff", border: "#4b5563", badgeBg: "#f3f4f6", badgeFg: "#374151", activeLine: "#111827" },
    panel: { bg: "#f7f8fa", tab: "#eef1f5" }
  }
});

/**
 * v0.9.1: the SELECTION rule — the bright line under the tab the operator is
 * looking at. One colour for every tab, on purpose: the selection axis must
 * look the same whether the tab is own (blue), other (grey) or neutral, so
 * "which one am I looking at" never has to be read off a per-tone hue.
 *
 * The rule is painted OVER the tab's own background — the fill it may sit on
 * is the own blue, the other grey or the panel colour — so the colour has to
 * clear ≥3:1 against ALL THREE, not just against the panel:
 *   dark theme  — white: 5.20:1 off the own blue, 4.83:1 off the other grey,
 *                 16.56:1 off the panel.
 *   light theme — #111827: 3.43:1 off the own blue, 3.67:1 off the other
 *                 grey, 16.69:1 off the light panel.
 * (all asserted in test/ownership-tone.mjs). Written to the document as
 * `--dsh-ssh-fleet-select-line` by applyWorkspaceTheme.
 */
export const SELECTION_LINE = Object.freeze({ dark: "#ffffff", light: "#111827" });

/**
 * v0.7.7 neutral top line: the 2px active line a NO-TONE tab draws (PANEL_CSS
 * default, formerly hard-coded #ffffff — 1.13:1 off the light tab, invisible).
 * Per theme so the line always stands off the neutral tab fill: dark keeps
 * white (16.56:1 off the tab), light uses the accent blue (4.56:1). Written by
 * applyWorkspaceTheme as --dsh-ssh-fleet-neutral-line; the panel's ::before
 * rule reads it with a #ffffff fallback.
 */
export const NEUTRAL_LINE = Object.freeze({ dark: "#ffffff", light: "#2563eb" });

/**
 * Keys of the `own` entry; the panel reads exactly these as CSS variables.
 * `other` names the subset it carries. Neither tone carries a bottom-rule
 * colour since v0.9.1 — the selection rule is tone-independent (see
 * SELECTION_LINE), so the fill is the only thing a tone paints.
 * `dimBg` is the own tone's fill as it reads while the tab is NOT selected
 * (the recede); `other` has no counterpart on purpose — see the note on the
 * `other` entry.
 */
export const TONE_KEYS = Object.freeze(["bg", "dimBg", "fg", "border", "badgeBg", "badgeFg", "activeLine"]);

/** The literal `#rrggbb` a `var(--…, #hex)` value falls back to. */
export function fallbackHex(value) {
  const match = /#([0-9a-f]{6})\s*\)?$/i.exec(String(value));
  return match ? `#${match[1].toLowerCase()}` : String(value).toLowerCase();
}

/** `badgeBg` → `badge-bg`: the CSS variables are kebab-cased, the table keys camelCase. */
const cssName = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/**
 * `[name, value]` pairs for `document.documentElement.style.setProperty`:
 * `--dsh-ssh-fleet-own-bg`, …, `--dsh-ssh-fleet-other-badge-fg` for one theme.
 */
export function ownershipThemeVariables(theme) {
  const entry = OWNER_THEME[theme] ?? OWNER_THEME.dark;
  const pairs = [];
  for (const tone of ["own", "other"]) {
    // "other" carries only the keys it has (design G): an absent key writes
    // no variable, so the native neutral tab shows through.
    for (const key of TONE_KEYS) {
      if (entry[tone][key] !== undefined) pairs.push([`--dsh-ssh-fleet-${tone}-${cssName(key)}`, entry[tone][key]]);
    }
  }
  return pairs;
}
