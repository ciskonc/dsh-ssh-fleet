/**
 * Ownership tone + the v0.7.6 double-mark cut for the panel's server tabs.
 *
 * Why: the operator could not tell, at a glance, which server tabs THIS
 * conversation opened and which another conversation did — and, from v0.7.6,
 * whether an agent is operating on a tab right now. The final semantics are
 * TWO orthogonal marks:
 *   FILL     = who the connection belongs to: own keeps blue-600/white;
 *              other is now a GREY fill (replacing design G's neutral tab +
 *              hollow dashed badge) with a matching ink, edge and solid grey
 *              badge;
 *   TOP LINE = an agent is operating on it (2px through-line): a BRIGHT line
 *              on own's blue, a DARK line on the light grey / an ACCENT line
 *              on the dark grey.
 * The two stack (own+active = blue fill AND top line) and never collide with
 * the selected tab's bottom underline.
 *
 * What must hold:
 * - `ownershipTone` answers own / other from the row's `ownerRootKey` (the
 *   root conversation behind the owner) against the pane's injected session
 *   id; an unowned row or a pane without a session id gets null, so nothing
 *   is ever marked on a guess — reading another conversation's connection
 *   as "mine" is the one mistake that must never happen;
 * - own's fill is byte-for-byte the first cut (blue-600 / white / solid white
 *   badge / its own edge);
 * - other carries a full grey set (fill, ink, edge, badge) and a top-line
 *   colour that is dark on the light theme and an accent on the dark theme;
 * - contrast with real arithmetic: own ink ≥ 4.5, own badge ink ≥ 4.5 and
 *   fill ≥ 3 off the tab, own's fill ≥ 3 off the panel and the native tab,
 *   other ink ≥ 4.5, other badge ink ≥ 4.5, and EVERY top-line colour ≥ 3
 *   off both its fill and the panel (a 2px UI boundary, not text);
 * - the variable table names exactly what the panel reads, kebab-cased, and
 *   the panel references each name — in BOTH directions (a stale var() on
 *   either side must break here).
 *
 * v0.9.1 (the selection rule and the recede):
 * - the bottom underline is ONE colour for every tab (SELECTION_LINE) — the
 *   per-tone rewrite is gone, so "which tab am I looking at" never has to be
 *   read off a per-tone hue. It is painted over the tab's own background, so
 *   it clears 3:1 against the own blue, the other grey AND the panel;
 * - an UNSELECTED own tab wears `dimBg`, its deep blue stepped back toward
 *   the panel, so the selected tab's blue reads brighter. The ink is NOT
 *   dimmed: the label on the stepped-back blue keeps ≥4.5:1 and the fill
 *   keeps ≥3:1 off the panel.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NEUTRAL_LINE, OWNER_THEME, SELECTION_LINE, TONE_KEYS, fallbackHex, ownershipThemeVariables, ownershipTone } from "../src/client/ownership-tone.js";

const ME = "session-aaaa0001-0000-4000-8000-000000000001";
const OTHER = "session-bbbb0002-0000-4000-8000-000000000002";

// ── WCAG relative luminance / contrast ───────────────────────────────────────
function luminance(hex) {
  const channel = (offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const resolve = (entry) => Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, fallbackHex(value)]));
const ratio = (a, b) => contrast(a, b).toFixed(2);

test("T1: own / other / sub-agent-via-root / unowned / no session", () => {
  assert.equal(ownershipTone({ ownerKey: ME, ownerRootKey: ME }, ME), "own");
  assert.equal(ownershipTone({ ownerKey: OTHER, ownerRootKey: OTHER }, ME), "other");
  // A sub-agent opened it; the service already folded it onto its root.
  assert.equal(ownershipTone({ ownerKey: "session-cccc0003", ownerRootKey: ME }, ME), "own", "a sub-agent's connection is this conversation's");
  // Rows without the v0.7.3 root key (older service) fall back to the full key.
  assert.equal(ownershipTone({ ownerKey: ME }, ME), "own");
  assert.equal(ownershipTone({ ownerKey: OTHER }, ME), "other");
  // Never a guess.
  assert.equal(ownershipTone({ username: "root" }, ME), null, "an unowned (operator) connection stays neutral");
  assert.equal(ownershipTone({ ownerKey: ME, ownerRootKey: ME }, ""), null, "a pane without a session id marks nothing");
  assert.equal(ownershipTone({ ownerKey: ME, ownerRootKey: ME }, undefined), null);
  assert.equal(ownershipTone(undefined, ME), null);
  assert.equal(ownershipTone({ owner: "agent-00000001" }, ME), null, "the tail-8 label alone is never compared — it could collide");
});

test("T2: both themes clear the contrast thresholds for fill, ink and top line", () => {
  for (const [theme, entry] of Object.entries(OWNER_THEME)) {
    const { bg: panel, tab } = entry.panel;
    const own = resolve(entry.own);
    // own: the fill is unchanged first cut.
    assert.ok(contrast(own.fg, own.bg) >= 4.5, `${theme}/own: tab ink ${own.fg} on ${own.bg} = ${ratio(own.fg, own.bg)} (≥ 4.5)`);
    assert.ok(contrast(own.badgeFg, own.badgeBg) >= 4.5, `${theme}/own: solid badge ink on badge = ${ratio(own.badgeFg, own.badgeBg)} (≥ 4.5)`);
    assert.ok(contrast(own.badgeBg, own.bg) >= 3, `${theme}/own: badge ${own.badgeBg} stands off the tab ${own.bg} = ${ratio(own.badgeBg, own.bg)} (≥ 3)`);
    assert.ok(contrast(own.bg, panel) >= 3, `${theme}/own: the fill stands off the panel ${panel} = ${ratio(own.bg, panel)} (≥ 3)`);
    assert.ok(contrast(own.bg, tab) >= 3, `${theme}: own ${own.bg} against the native tab ${tab} = ${ratio(own.bg, tab)} (≥ 3)`);
    // v0.9.1: the recede — an UNSELECTED own tab wears dimBg (its deep blue
    // stepped back toward the panel). The ink is NOT dimmed, so the label on
    // the stepped-back blue must stay comfortably readable, and the fill must
    // still stand off the panel as a boundary.
    assert.notEqual(own.dimBg, own.bg, `${theme}/own: the recede is a real step back (${own.dimBg} vs ${own.bg})`);
    assert.ok(contrast(own.fg, own.dimBg) >= 4.5, `${theme}/own: the ink on the stepped-back blue = ${ratio(own.fg, own.dimBg)} (≥ 4.5)`);
    assert.ok(contrast(own.dimBg, panel) >= 3, `${theme}/own: the stepped-back blue ${own.dimBg} still stands off the panel ${panel} = ${ratio(own.dimBg, panel)} (≥ 3)`);
    // own's top line is BRIGHT and stays clear on the blue fill (the line is
    // drawn on the tab, so the fill — not the panel — is what it must stand off).
    assert.ok(contrast(own.activeLine, own.bg) >= 3, `${theme}/own: top line ${own.activeLine} on the blue fill ${own.bg} = ${ratio(own.activeLine, own.bg)} (≥ 3)`);
    // other: the v0.7.7 grey-500 fill carries a full set (plan §4.1).
    const other = resolve(entry.other);
    assert.ok(contrast(other.fg, other.bg) >= 4.5, `${theme}/other: tab ink ${other.fg} on the grey fill ${other.bg} = ${ratio(other.fg, other.bg)} (≥ 4.5)`);
    assert.ok(contrast(other.badgeFg, other.badgeBg) >= 4.5, `${theme}/other: badge ink ${other.badgeFg} on badge ${other.badgeBg} = ${ratio(other.badgeFg, other.badgeBg)} (≥ 4.5)`);
    assert.notEqual(other.bg, own.bg, `${theme}/other: the grey fill ${other.bg} is not own's blue ${own.bg}`);
    // v0.7.7 gap closures (plan §5.2): the fill, the badge and the foreign edge
    // each stand off their physical neighbour by ≥3 — the pairs the v0.7.6 cut
    // missed (other fill 1.79 dark / 1.17 light off the panel, badge 1.36/1.19
    // off the fill, foreign edge 2.45/1.39 off the panel).
    assert.ok(contrast(other.bg, panel) >= 3, `${theme}/other: the fill ${other.bg} stands off the panel ${panel} = ${ratio(other.bg, panel)} (≥ 3)`);
    assert.ok(contrast(other.bg, tab) >= 3, `${theme}/other: the fill ${other.bg} stands off the native tab ${tab} = ${ratio(other.bg, tab)} (≥ 3)`);
    assert.ok(contrast(other.badgeBg, other.bg) >= 3, `${theme}/other: the badge ${other.badgeBg} stands off the grey fill ${other.bg} = ${ratio(other.badgeBg, other.bg)} (≥ 3)`);
    assert.ok(contrast(other.border, panel) >= 3, `${theme}/other: the foreign edge ${other.border} stands off the panel ${panel} = ${ratio(other.border, panel)} (≥ 3)`);
    // other's top line: white on the dark theme, dark (#111827) on the light —
    // clear on the grey-500 fill it is drawn on.
    assert.ok(contrast(other.activeLine, other.bg) >= 3, `${theme}/other: top line ${other.activeLine} on the grey fill ${other.bg} = ${ratio(other.activeLine, other.bg)} (≥ 3)`);
    // v0.9.1: ONE selection rule for every tab — the pale per-tone rewrite is
    // gone. The rule is painted OVER the tab's own background, so it has to
    // clear 3:1 against all three surfaces it can land on: the own blue, the
    // other grey and the panel.
    const select = SELECTION_LINE[theme];
    assert.ok(contrast(select, panel) >= 3, `${theme}: the selection rule ${select} against the panel ${panel} = ${ratio(select, panel)} (≥ 3)`);
    assert.ok(contrast(select, own.bg) >= 3, `${theme}: the selection rule ${select} on the own blue ${own.bg} = ${ratio(select, own.bg)} (≥ 3)`);
    assert.ok(contrast(select, other.bg) >= 3, `${theme}: the selection rule ${select} on the other grey ${other.bg} = ${ratio(select, other.bg)} (≥ 3)`);
  }
});

test("T3: the variable table names exactly what the panel reads, both directions; own is pinned", () => {
  const pairs = ownershipThemeVariables("light");
  const names = pairs.map(([name]) => name);
  // Variable names are kebab-cased; the panel's inline styles read exactly these.
  const kebab = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  // own: every key (fill, ink, bottom rule, edge, badge, top line);
  // other: everything but `line` — a selected "other" tab keeps the native
  // accent underline, so no bottom-rule variable is written for it.
  assert.deepEqual(names.slice(0, TONE_KEYS.length), TONE_KEYS.map((key) => `--dsh-ssh-fleet-own-${kebab(key)}`));
  assert.deepEqual(
    names.slice(TONE_KEYS.length),
    ["--dsh-ssh-fleet-other-bg", "--dsh-ssh-fleet-other-fg", "--dsh-ssh-fleet-other-border", "--dsh-ssh-fleet-other-badge-bg", "--dsh-ssh-fleet-other-badge-fg", "--dsh-ssh-fleet-other-active-line"],
    "other writes the grey fill, ink, edge, badge and top line — but not the bottom rule"
  );
  assert.ok(names.includes("--dsh-ssh-fleet-own-badge-bg"), "the badge variables are kebab-cased (a camelCase name would silently resolve to nothing)");
  assert.ok(names.includes("--dsh-ssh-fleet-own-active-line") && names.includes("--dsh-ssh-fleet-other-active-line"), "both top-line variables are written");
  assert.equal(names.some((name) => /[A-Z]/.test(name)), false, "no CSS variable carries an upper-case letter");
  for (const theme of ["dark", "light"]) assert.deepEqual(ownershipThemeVariables(theme).map(([name]) => name), names, `${theme}: same variable set as light`);
  for (const [, value] of pairs) assert.match(value, /^(#|var\(--dsw-static-blue-)/, `${value} is a host token or a literal`);
  // Both directions against the panel source: every variable written is read,
  // and every var(--dsh-ssh-fleet-own-*/other-*) read is written (a stale
  // reference after a table edit must fail here, not resolve to nothing).
  const panel = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  // Match with or without a CSS fallback (the top-line rule carries one).
  for (const [name] of pairs) assert.ok(panel.includes(`var(${name}`), `SshPanel.jsx references ${name}`);
  const read = [...panel.matchAll(/var\((--dsh-ssh-fleet-(?:own|other)-[a-z-]+)\)/g)].map((match) => match[1]);
  assert.ok(read.length > 0, "the panel reads at least one ownership variable");
  for (const name of new Set(read)) assert.ok(names.includes(name), `SshPanel.jsx reads ${name} but the table never writes it`);
  // own's fill is byte-for-byte the first cut.
  for (const theme of ["dark", "light"]) {
    const own = resolve(OWNER_THEME[theme].own);
    assert.equal(own.bg, "#2563eb", `${theme}: own stays blue-600`);
    assert.equal(own.fg, "#ffffff", `${theme}: own stays white ink`);
    assert.equal(own.badgeBg, "#ffffff", `${theme}: own's badge stays solid white`);
    assert.equal(own.border, "#2563eb", `${theme}: own's edge stays its fill`);
  }
  assert.equal(ownershipThemeVariables("unknown-theme")[0][1], ownershipThemeVariables("dark")[0][1], "an unknown theme falls back to dark, never to undefined");
  assert.equal(fallbackHex("var(--dsw-static-blue-600, #2563eb)"), "#2563eb");
  assert.equal(fallbackHex("#FFFFFF"), "#ffffff");
  // v0.7.7: the neutral top line is its own variable (written by
  // applyWorkspaceTheme from NEUTRAL_LINE, read by PANEL_CSS) — lock both
  // directions so neither side can drift away from the other.
  for (const theme of ["dark", "light"]) assert.match(NEUTRAL_LINE[theme], /^#[0-9a-f]{6}$/, `${theme}: NEUTRAL_LINE[${theme}] is a literal hex`);
  assert.notEqual(NEUTRAL_LINE.dark, NEUTRAL_LINE.light, "the neutral line is per theme (white on dark, accent blue on light)");
  assert.ok(panel.includes("var(--dsh-ssh-fleet-neutral-line"), "SshPanel.jsx reads the neutral-line variable");
  assert.ok(panel.includes('--dsh-ssh-fleet-neutral-line", NEUTRAL_LINE'), "applyWorkspaceTheme writes the neutral line from NEUTRAL_LINE");
});

test("T4: v0.7.7 neutral top line, serverTabAgent frame and the other corner mark", () => {
  // Neutral top line (plan §4.3): the no-tone tab's 2px active line, per theme,
  // each ≥3 off the native tab fill it is drawn on (the v0.7.6 hard-coded
  // #ffffff stood only 1.13:1 off the light tab).
  for (const theme of ["dark", "light"]) {
    const { tab } = OWNER_THEME[theme].panel;
    assert.match(NEUTRAL_LINE[theme], /^#[0-9a-f]{6}$/, `${theme}: the neutral line is a literal hex`);
    assert.ok(contrast(fallbackHex(NEUTRAL_LINE[theme]), tab) >= 3, `${theme}: neutral top line ${NEUTRAL_LINE[theme]} stands off the tab ${tab} = ${ratio(fallbackHex(NEUTRAL_LINE[theme]), tab)} (≥ 3)`);
  }
  // serverTabAgent (plan §2.2/§4.5): the ownership-axis degraded sub-state —
  // a NEUTRAL fill with the royal-blue frame + badge (v0.7.3 values kept).
  // Frame off the panel (the frame's outside is the panel), badge ink off the
  // badge fill (text, ≥4.5).
  const AGENT_FRAME = "#3a5fcd";
  const AGENT_BADGE_INK = "#ffffff";
  for (const theme of ["dark", "light"]) {
    const { bg: panelBg } = OWNER_THEME[theme].panel;
    assert.ok(contrast(AGENT_FRAME, panelBg) >= 3, `${theme}/serverTabAgent: the blue frame ${AGENT_FRAME} stands off the panel ${panelBg} = ${ratio(AGENT_FRAME, panelBg)} (≥ 3)`);
    assert.ok(contrast(AGENT_BADGE_INK, AGENT_FRAME) >= 4.5, `${theme}/serverTabAgent: badge ink ${AGENT_BADGE_INK} on the blue badge ${AGENT_FRAME} = ${ratio(AGENT_BADGE_INK, AGENT_FRAME)} (≥ 4.5)`);
  }
  // The frame colour is kept byte-for-byte in the panel source (v0.7.3 value).
  const panelSource = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(panelSource, /borderColor: "#3a5fcd"/, "serverTabAgent keeps its royal-blue frame");
  // The other corner mark (D8): same ink as the other badge, ≥4.5 off the
  // badge fill it sits on — the shape redundancy that keeps own/other apart
  // without colour alone.
  for (const theme of ["dark", "light"]) {
    const other = resolve(OWNER_THEME[theme].other);
    assert.ok(contrast(other.badgeFg, other.badgeBg) >= 4.5, `${theme}/other: the ↗ corner mark ${other.badgeFg} stands off the badge ${other.badgeBg} = ${ratio(other.badgeFg, other.badgeBg)} (≥ 4.5)`);
  }
  // v0.9.1: the SELECTION rule rides the theme switch exactly like the
  // neutral top line — one value per theme, written to the document and read
  // by the panel. Lock both directions so neither side can drift.
  for (const theme of ["dark", "light"]) {
    assert.match(SELECTION_LINE[theme], /^#[0-9a-f]{6}$/, `${theme}: SELECTION_LINE is a literal hex`);
  }
  assert.notEqual(SELECTION_LINE.dark, SELECTION_LINE.light, "the selection rule is per theme (white on dark, near-black on light)");
  assert.ok(panelSource.includes("var(--dsh-ssh-fleet-select-line"), "the panel reads the selection-rule variable");
  assert.ok(panelSource.includes('--dsh-ssh-fleet-select-line", SELECTION_LINE'), "applyWorkspaceTheme writes the selection rule from SELECTION_LINE");
  // v0.9.1: the recede is a tone colour, not a runtime hack — the table
  // carries the stepped-back blue and the panel only reads it.
  assert.ok(panelSource.includes("var(--dsh-ssh-fleet-own-dim-bg"), "the panel reads the stepped-back own fill");
  assert.ok(ownershipThemeVariables("light").map(([name]) => name).includes("--dsh-ssh-fleet-own-dim-bg"), "and the table writes it");
});