/**
 * Ownership tone for the panel's server tabs (v0.7.3).
 *
 * Why: the operator could not tell, at a glance, which server tabs THIS
 * conversation opened and which another conversation did — every agent tab
 * wore the same royal-blue outline — and a conversation that owned nothing
 * saw an empty panel while other conversations' connections existed.
 *
 * The colour-coded cut ("own deep blue / other pale blue") was rejected:
 * one hue, lightness only, so the two tabs had to be compared one by one.
 * The operator's pick is design "G": own keeps its blue, other goes back to
 * the NATIVE neutral tab and is marked by SHAPE alone — a hollow dashed
 * badge and a dashed edge.
 *
 * What must hold:
 * - `ownershipTone` answers own / other from the row's `ownerRootKey` (the
 *   root conversation behind the owner) against the pane's injected session
 *   id; an unowned row or a pane without a session id gets null, so nothing
 *   is ever marked on a guess — reading another conversation's connection
 *   as "mine" is the one mistake that must never happen;
 * - "other" writes NO fill and NO ink: only `badgeFg` (the dashed stroke),
 *   so the native tab shows through — that is the whole point of G and the
 *   test pins it;
 * - own is byte-for-byte the first cut (blue-600 / white / solid white badge);
 * - contrast with real arithmetic: own ink ≥ 4.5, own badge ink ≥ 4.5 and
 *   fill ≥ 3 off the tab, own's fill ≥ 3 off the native tab (the two tabs
 *   still tell apart by fill), other's dashed stroke ≥ 3 off the tab (a UI
 *   boundary, not text) and ≥ 4 (legible), every rule ≥ 3 off the panel;
 * - the variable table names exactly what the panel reads, kebab-cased, and
 *   the panel references each name — in BOTH directions (a stale var() on
 *   either side must break here).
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

test("T2: both themes clear the contrast thresholds with real arithmetic; other carries no fill (design G)", () => {
  for (const [theme, entry] of Object.entries(OWNER_THEME)) {
    const { bg: panel, tab } = entry.panel;
    const own = resolve(entry.own);
    // own: unchanged first cut.
    assert.ok(contrast(own.fg, own.bg) >= 4.5, `${theme}/own: tab ink ${own.fg} on ${own.bg} = ${ratio(own.fg, own.bg)} (≥ 4.5)`);
    assert.ok(contrast(own.badgeFg, own.badgeBg) >= 4.5, `${theme}/own: solid badge ink on badge = ${ratio(own.badgeFg, own.badgeBg)} (≥ 4.5)`);
    assert.ok(contrast(own.badgeBg, own.bg) >= 3, `${theme}/own: badge ${own.badgeBg} stands off the tab ${own.bg} = ${ratio(own.badgeBg, own.bg)} (≥ 3)`);
    assert.ok(contrast(own.line, panel) >= 3, `${theme}/own: active rule ${own.line} against the panel = ${ratio(own.line, panel)} (≥ 3)`);
    assert.ok(contrast(own.bg, panel) >= 3, `${theme}/own: the fill stands off the panel ${panel} = ${ratio(own.bg, panel)} (≥ 3)`);
    // own's deep blue against the native tab an "other" tab wears: the two
    // still tell apart by fill, which is what makes the shape marks a second
    // channel rather than the only one.
    assert.ok(contrast(own.bg, tab) >= 3, `${theme}: own ${own.bg} against the native tab ${tab} = ${ratio(own.bg, tab)} (≥ 3)`);
    // other: design G — NO fill, NO ink, NO edge colour variables at all.
    for (const key of ["bg", "fg", "border", "line", "badgeBg"]) {
      assert.equal(entry.other[key], undefined, `${theme}/other: no ${key} — the native neutral tab must show through (design G)`);
    }
    const other = resolve(entry.other);
    // Its hollow badge's dashed stroke is the mark: ≥ 3:1 off the tab (UI boundary)…
    assert.ok(contrast(other.badgeFg, tab) >= 3, `${theme}/other: dashed stroke ${other.badgeFg} against the tab ${tab} = ${ratio(other.badgeFg, tab)} (≥ 3, UI boundary)`);
    // …and legible: it is the panel's own muted value (light is the pre-existing 12px boundary, not introduced here).
    assert.ok(contrast(other.badgeFg, tab) >= 4, `${theme}/other: muted ${other.badgeFg} on tab ${tab} = ${ratio(other.badgeFg, tab)} stays legible (≥ 4)`);
  }
});

test("T3: the variable table names exactly what the panel reads, both directions; own is pinned", () => {
  const pairs = ownershipThemeVariables("light");
  const names = pairs.map(([name]) => name);
  // Variable names are kebab-cased; the panel's inline styles read exactly these.
  const kebab = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  // own: every key; other: only the badge stroke.
  assert.deepEqual(names.slice(0, TONE_KEYS.length), TONE_KEYS.map((key) => `--dsh-ssh-fleet-own-${kebab(key)}`));
  assert.deepEqual(names.slice(TONE_KEYS.length), ["--dsh-ssh-fleet-other-badge-fg"], "other writes only the stroke — no fill, no ink, no edge colour (design G)");
  assert.ok(names.includes("--dsh-ssh-fleet-own-badge-bg"), "the badge variables are kebab-cased (a camelCase name would silently resolve to nothing)");
  assert.equal(names.some((name) => /[A-Z]/.test(name)), false, "no CSS variable carries an upper-case letter");
  for (const theme of ["dark", "light"]) assert.deepEqual(ownershipThemeVariables(theme).map(([name]) => name), names, `${theme}: same variable set as light`);
  for (const [, value] of pairs) assert.match(value, /^(#|var\(--dsw-static-blue-)/, `${value} is a host token or a literal`);
  // Both directions against the panel source: every variable written is read,
  // and every var(--dsh-ssh-fleet-own-*/other-*) read is written (a stale
  // reference after a table edit must fail here, not resolve to nothing).
  const panel = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
  for (const [name] of pairs) assert.ok(panel.includes(`var(${name})`), `SshPanel.jsx references ${name}`);
  const read = [...panel.matchAll(/var\((--dsh-ssh-fleet-(?:own|other)-[a-z-]+)\)/g)].map((match) => match[1]);
  assert.ok(read.length > 0, "the panel reads at least one ownership variable");
  for (const name of new Set(read)) assert.ok(names.includes(name), `SshPanel.jsx reads ${name} but the table never writes it`);
  // The stroke is the panel's muted colour (design G: `var(--muted)`), which
  // applyWorkspaceTheme writes beside the tab colour — pin both to the same literal.
  for (const [theme, entry] of Object.entries(OWNER_THEME)) {
    assert.match(panel, new RegExp(`muted: "${entry.other.badgeFg}"[^\\n]*\\btab: "${entry.panel.tab}"`), `${theme}: the stroke ${entry.other.badgeFg} is the panel's muted, beside the tab colour ${entry.panel.tab}`);
  }
  // own is byte-for-byte the first cut.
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
});
