/**
 * Ownership tone for the panel's server tabs (v0.7.3).
 *
 * Why: the operator could not tell, at a glance, which server tabs THIS
 * conversation opened and which another conversation did — every agent tab
 * wore the same royal-blue outline — and a conversation that owned nothing
 * saw an empty panel while other conversations' connections existed.
 *
 * What must hold:
 * - `ownershipTone` answers own / other from the row's `ownerRootKey` (the
 *   root conversation behind the owner) against the pane's injected session
 *   id; an unowned row or a pane without a session id gets null, so nothing
 *   is ever coloured on a guess — reading another conversation's connection
 *   as "mine" is the one mistake that must not happen;
 * - both themes clear WCAG contrast with real arithmetic: ink on tab ≥ 4.5:1,
 *   badge ink on badge ≥ 4.5:1, tab/badge/active-rule against the panel
 *   ≥ 3:1 (a light-blue tab on a light panel carries a darker border), and
 *   the own and other backgrounds are apart far enough to tell apart;
 * - the variable table names every key the panel reads, for both themes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OWNER_THEME, TONE_KEYS, fallbackHex, ownershipThemeVariables, ownershipTone } from "../src/client/ownership-tone.js";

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
  assert.equal(ownershipTone({ ownerKey: ME, ownerRootKey: ME }, ""), null, "a pane without a session id colours nothing");
  assert.equal(ownershipTone({ ownerKey: ME, ownerRootKey: ME }, undefined), null);
  assert.equal(ownershipTone(undefined, ME), null);
  assert.equal(ownershipTone({ owner: "agent-00000001" }, ME), null, "the tail-8 label alone is never compared — it could collide");
});

test("T2: both themes clear the contrast thresholds with real arithmetic", () => {
  for (const [theme, entry] of Object.entries(OWNER_THEME)) {
    const panel = entry.panel.bg;
    for (const tone of ["own", "other"]) {
      const c = Object.fromEntries(Object.entries(entry[tone]).map(([key, value]) => [key, fallbackHex(value)]));
      assert.ok(contrast(c.fg, c.bg) >= 4.5, `${theme}/${tone}: tab ink ${c.fg} on ${c.bg} = ${contrast(c.fg, c.bg).toFixed(2)} (≥ 4.5)`);
      assert.ok(contrast(c.badgeFg, c.badgeBg) >= 4.5, `${theme}/${tone}: badge ink on badge = ${contrast(c.badgeFg, c.badgeBg).toFixed(2)} (≥ 4.5)`);
      assert.ok(contrast(c.badgeBg, c.bg) >= 3, `${theme}/${tone}: badge ${c.badgeBg} stands off the tab ${c.bg} = ${contrast(c.badgeBg, c.bg).toFixed(2)} (≥ 3)`);
      assert.ok(contrast(c.line, panel) >= 3, `${theme}/${tone}: active rule ${c.line} against the panel = ${contrast(c.line, panel).toFixed(2)} (≥ 3)`);
      // The tab's edge against the panel: its fill, or its border when the fill is too close.
      const edge = contrast(c.bg, panel) >= 3 ? c.bg : c.border;
      assert.ok(edge !== undefined && contrast(edge, panel) >= 3, `${theme}/${tone}: the tab's edge (${edge}) is visible against the panel ${panel} = ${edge ? contrast(edge, panel).toFixed(2) : "none"} (≥ 3)`);
    }
    const own = Object.fromEntries(Object.entries(entry.own).map(([key, value]) => [key, fallbackHex(value)]));
    const other = Object.fromEntries(Object.entries(entry.other).map(([key, value]) => [key, fallbackHex(value)]));
    assert.ok(contrast(own.bg, other.bg) >= 2.5, `${theme}: own ${own.bg} and other ${other.bg} backgrounds tell apart = ${contrast(own.bg, other.bg).toFixed(2)} (≥ 2.5)`);
    assert.notEqual(own.fg, other.fg, `${theme}: the inks are opposite, which is what makes the two tabs unmistakable`);
    assert.notEqual(own.badgeBg, other.badgeBg, `${theme}: so are the badges`);
  }
  // The light theme's pale-blue tab is close to the panel on purpose and
  // must carry the darker border — pin that so a table edit cannot drop it.
  const lightOther = Object.fromEntries(Object.entries(OWNER_THEME.light.other).map(([key, value]) => [key, fallbackHex(value)]));
  assert.ok(contrast(lightOther.bg, OWNER_THEME.light.panel.bg) < 3, "light/other fill alone would not stand off the panel");
  assert.ok(contrast(lightOther.border, OWNER_THEME.light.panel.bg) >= 3, "its border does");
});

test("T3: the variable table names every key the panel reads, for both themes", () => {
  for (const theme of ["dark", "light"]) {
    for (const tone of ["own", "other"]) {
      for (const key of TONE_KEYS) assert.equal(typeof OWNER_THEME[theme][tone][key], "string", `${theme}/${tone}/${key} is a colour`);
    }
  }
  const pairs = ownershipThemeVariables("light");
  const names = pairs.map(([name]) => name);
  // Variable names are kebab-cased; the panel's inline styles read exactly these.
  const kebab = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  assert.deepEqual(names.slice(0, TONE_KEYS.length), TONE_KEYS.map((key) => `--dsh-ssh-fleet-own-${kebab(key)}`));
  assert.deepEqual(names.slice(TONE_KEYS.length), TONE_KEYS.map((key) => `--dsh-ssh-fleet-other-${kebab(key)}`));
  assert.ok(names.includes("--dsh-ssh-fleet-own-badge-bg") && names.includes("--dsh-ssh-fleet-other-badge-bg"), "the badge variables are kebab-cased (a camelCase name would silently resolve to nothing)");
  assert.equal(names.some((name) => /[A-Z]/.test(name)), false, "no CSS variable carries an upper-case letter");
  // And the panel really reads these names (source sentinel: a rename on either side must break here).
  const panel = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  for (const [name] of pairs) {
    assert.ok(panel.includes(`var(${name})`), `SshPanel.jsx references ${name}`);
  }
  for (const [, value] of pairs) assert.match(value, /^(#|var\(--dsw-static-blue-)/, `${value} is a host token or a literal`);
  assert.equal(ownershipThemeVariables("unknown-theme")[0][1], ownershipThemeVariables("dark")[0][1], "an unknown theme falls back to dark, never to undefined");
  assert.equal(fallbackHex("var(--dsw-static-blue-600, #2563eb)"), "#2563eb");
  assert.equal(fallbackHex("#FFFFFF"), "#ffffff");
});
