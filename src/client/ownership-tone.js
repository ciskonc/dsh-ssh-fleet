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
 * The operator's pick is design "G" (out/design-demos) after rejecting the
 * colour-coded cut (deep blue / pale blue: one hue, lightness only — the two
 * tabs had to be compared one by one). What separates an "other" tab from a
 * plain one is SHAPE, not colour:
 *   own   — blue-600 with white ink (5.2:1), SOLID white badge, active rule
 *           as before. Unchanged since the first cut.
 *   other — the native neutral tab (no fill, no ink override, no edge
 *           colour: the panel's own muted text on the tab colour, the native
 *           accent rule when selected) plus two shape marks — a HOLLOW badge
 *           with a 1.5px dashed stroke in the muted colour, and a dashed edge.
 *           Muted on the tab colour is 5.4:1 (dark) / 4.4:1 (light — the
 *           panel's pre-existing 12px value, not introduced here); the dashed
 *           stroke is ≥ 3:1 against the tab in both themes (a UI boundary,
 *           not text).
 * "other" carries only `badgeFg` (the stroke); every other key is
 * deliberately absent so the panel writes no fill/ink variable for it and
 * the native look shows through.
 */
export const OWNER_THEME = Object.freeze({
  dark: {
    own: { bg: OWN_BG, fg: "#ffffff", line: blue(300, "#93c5fd"), border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG },
    other: { badgeFg: "#8b93a1" },
    panel: { bg: "#101418", tab: "#1a1f26" }
  },
  light: {
    own: { bg: OWN_BG, fg: "#ffffff", line: blue(800, "#1e40af"), border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG },
    other: { badgeFg: "#667085" },
    panel: { bg: "#f7f8fa", tab: "#eef1f5" }
  }
});

/** Keys of the `own` entry; the panel reads exactly these as CSS variables. `other` names a subset. */
export const TONE_KEYS = Object.freeze(["bg", "fg", "line", "border", "badgeBg", "badgeFg"]);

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
