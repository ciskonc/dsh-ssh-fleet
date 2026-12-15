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
const OTHER_INK = blue(950, "#172554");

/**
 * Tab colours per theme. Keys map onto `--dsh-ssh-fleet-own-*` /
 * `--dsh-ssh-fleet-other-*`; `fallback` is the literal the CSS variable
 * carries so tests can compute contrast without a DOM.
 *
 * Reading of the steps (WCAG 2.x relative luminance, see the test):
 *   dark  — own bg blue-600 with white ink 5.2:1; other bg blue-300 with
 *           blue-950 ink 8.2:1 and 10.3:1 against the panel; active rules
 *           (line) ≥ 3:1 against the panel.
 *   light — own unchanged (4.9:1 against the panel); other bg blue-100 is
 *           only 1.2:1 against the panel, so its border is blue-500
 *           (3.5:1) to keep the tab's edge visible.
 * The two backgrounds sit 2.9:1 apart; the inks are opposite (white vs deep
 * blue) and so are the badges, which is what makes own/other unmistakable.
 */
export const OWNER_THEME = Object.freeze({
  dark: {
    own: { bg: OWN_BG, fg: "#ffffff", line: blue(300, "#93c5fd"), border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG },
    other: { bg: blue(300, "#93c5fd"), fg: OTHER_INK, line: OWN_BG, border: blue(300, "#93c5fd"), badgeBg: OTHER_INK, badgeFg: "#ffffff" },
    panel: { bg: "#101418", tab: "#1a1f26" }
  },
  light: {
    own: { bg: OWN_BG, fg: "#ffffff", line: blue(800, "#1e40af"), border: OWN_BG, badgeBg: "#ffffff", badgeFg: OWN_BG },
    other: { bg: blue(100, "#dbeafe"), fg: blue(900, "#0e3074"), line: OWN_BG, border: blue(500, "#3b82f6"), badgeBg: blue(900, "#0e3074"), badgeFg: "#ffffff" },
    panel: { bg: "#f7f8fa", tab: "#eef1f5" }
  }
});

/** Keys of a tone entry; the panel reads exactly these as CSS variables. */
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
 * `--dsh-ssh-fleet-own-bg`, `--dsh-ssh-fleet-other-badge-bg`, … for one theme.
 */
export function ownershipThemeVariables(theme) {
  const entry = OWNER_THEME[theme] ?? OWNER_THEME.dark;
  const pairs = [];
  for (const tone of ["own", "other"]) {
    for (const key of TONE_KEYS) pairs.push([`--dsh-ssh-fleet-${tone}-${cssName(key)}`, entry[tone][key]]);
  }
  return pairs;
}
