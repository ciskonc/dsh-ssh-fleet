// Panel render E2E (0.6.3) — closes the "no test ever mounts the browser UI"
// blind spot documented after the 0.6.2 incident: the ownership-confirm RPCs
// shipped on 2026-12-01 and every mechanical test stayed green for 12 days,
// but no button ever rendered, because nothing exercised the JSX layer.
//
// What this file mounts, from a real esbuild bundle of src/client/SshPanel.jsx
// (the whole module graph — store, i18n, styles — not a hand copy):
//   1. OwnershipCard: renders the ownership-pending card from the store,
//      confirms one profile through the api stub, refreshes, and disappears
//      once the book is clean;
//   2. DefaultTargetPickerDialog: prefers the conversation title over the
//      bare agent label, delivers the picked agent object, honours cancel
//      and backdrop dismissal.
//   3. ServerTabRow and TabActionsMenu (v0.8.1): the tab's three text action
//      buttons collapse into one ⋯ key; the menu itself mounts in the panel
//      root, wired to the original callbacks.
// @xterm/* is aliased to inert stubs (jsdom has no canvas); react stays
// external so the test and the bundle share one React instance.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// ── jsdom + shared React ─────────────────────────────────────────────────────
const temp = mkdtempSync(join(process.cwd(), "node_modules", ".panel-render-test-"));
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let root;
try {
  // Inert @xterm stubs: the panel imports Terminal/FitAddon/SearchAddon at
  // module scope; jsdom cannot construct real canvas-backed terminals. They
  // must be ESM (export …), not `module.exports =` — the bundle's output
  // format is CJS and a CJS stub's module.exports assignment would run AFTER
  // the entry's module.exports and wipe the panel's exports down to the last
  // stub's shape (exactly what "got: undefined" was here).
  writeFileSync(join(temp, "xterm.js"), "export class Terminal {};\n");
  writeFileSync(join(temp, "fit.js"), "export class FitAddon {};\n");
  writeFileSync(join(temp, "search.js"), "export class SearchAddon {};\n");

  const bundle = join(temp, "ssh-panel.cjs");
  await build({
    entryPoints: ["src/client/SshPanel.jsx"],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["react"],
    alias: {
      "@xterm/xterm": join(temp, "xterm.js"),
      "@xterm/addon-fit": join(temp, "fit.js"),
      "@xterm/addon-search": join(temp, "search.js")
    },
    logLevel: "silent"
  });
  const { OwnershipCard, DefaultTargetPickerDialog, ServerTabRow } = createRequire(import.meta.url)(bundle);
  const { createRoot } = await import("react-dom/client");

  // ── 1. OwnershipCard ────────────────────────────────────────────────────────
  {
    const confirmCalls = [];
    let book = {
      pending: [
        {
          profileId: "prof-1",
          profileName: "gamer-101",
          username: "root",
          host: "120.233.206.74",
          port: 22,
          staleOwnerKey: "agent-stale01"
        }
      ]
    };
    const api = {
      ownershipPendingList: async () => book,
      ownershipConfirm: async (input) => {
        confirmCalls.push(input);
        book = { pending: [] };
        return { ok: true };
      }
    };

    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(OwnershipCard, { api }));
    });
    await act(flush); // let the mount-time pending pull resolve

    const card = document.querySelector("[data-dsh-ssh-fleet-ownership-pending]");
    assert.ok(card, "the ownership-pending card renders after the mount-time pull");
    assert.equal(card.getAttribute("data-dsh-ssh-fleet-ownership-pending"), "prof-1");
    assert.match(card.textContent, /gamer-101/, "the card names the server by its saved profile name");
    assert.match(card.textContent, /120\.233\.206\.74/, "the card carries the endpoint so the operator can tell hosts apart");

    const confirmButton = [...card.querySelectorAll("button")].find((button) => /确认归属/.test(button.textContent));
    assert.ok(confirmButton, "the card offers an explicit confirm button");
    await act(async () => confirmButton.click());
    await act(flush);

    assert.deepEqual(confirmCalls, [{ profileId: "prof-1" }], "confirming sends exactly the profile payload");
    assert.equal(
      document.querySelector("[data-dsh-ssh-fleet-ownership-pending]"),
      null,
      "the card disappears once the refreshed book is clean"
    );
    await act(async () => root.unmount());
    root = undefined;
  }

  // ── 2. DefaultTargetPickerDialog ────────────────────────────────────────────
  {
    const agents = [
      { agentKey: "agent-title1", label: "agent-title1", title: "帮我写周报的对话", isSubagent: false, running: true },
      { agentKey: "agent-notit2", label: "agent-notit2", isSubagent: false, running: false }
    ];
    let picked = null;
    let cancelled = 0;
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(DefaultTargetPickerDialog, {
        agents,
        onPick: (entry) => { picked = entry; },
        onCancel: () => { cancelled += 1; }
      }));
    });

    const dialog = document.querySelector("[role='dialog']");
    assert.ok(dialog, "the picker renders a dialog");
    assert.match(dialog.textContent, /帮我写周报的对话/, "the conversation title shows instead of the bare agent key");
    assert.ok(!dialog.textContent.includes("agent-title1"), "the titled conversation hides the bare agent label");
    assert.match(dialog.textContent, /agent-notit2/, "an untitled conversation still shows its agent label");
    // v0.7.6: the working/idle split is VISUAL, never a text suffix.
    assert.ok(!dialog.textContent.includes("（工作中）"), "the working text suffix is gone");
    assert.ok(!dialog.textContent.includes("（空闲）"), "the idle text suffix is gone");
    const workingRow = dialog.querySelector("[data-dsh-ssh-fleet-agent-state='working']");
    const idleRow = dialog.querySelector("[data-dsh-ssh-fleet-agent-state='idle']");
    assert.ok(workingRow, "a running conversation carries the working state anchor");
    assert.ok(idleRow, "an idle conversation carries the idle state anchor");
    assert.match(workingRow.getAttribute("style") ?? "", /--dsh-ssh-fleet-working-border/, "the working row is boxed in the active colour");
    assert.doesNotMatch(idleRow.getAttribute("style") ?? "", /--dsh-ssh-fleet-working-border/, "the idle row keeps the default style");
    assert.equal(workingRow.getAttribute("title"), "工作中", "the hover tooltip carries the full state instead");
    assert.equal(idleRow.getAttribute("title"), "空闲");

    const pickButton = [...dialog.querySelectorAll("button")].find((button) => button.textContent.includes("agent-notit2"));
    await act(async () => pickButton.click());
    assert.equal(picked?.agentKey, "agent-notit2", "clicking a row delivers the full agent object");
    await act(async () => root.unmount());
    root = undefined;

    // Cancel paths: the explicit button and a click on the backdrop.
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(DefaultTargetPickerDialog, { agents, onPick: () => {}, onCancel: () => { cancelled += 1; } }));
    });
    const cancelButton = [...document.querySelectorAll("[role='dialog'] button")].find((button) => button.textContent.includes("取消"));
    await act(async () => cancelButton.click());
    assert.equal(cancelled, 1, "the explicit cancel button fires onCancel");
    await act(async () => {
      document.querySelector("[role='dialog']").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(cancelled, 2, "a backdrop click dismisses the picker");
    await act(async () => root.unmount());
    root = undefined;
  }

  // ── 3. ServerTabRow (v0.7.3): ownership colour, badge, read-only tabs ──────
  // The operator asked for three things: own tabs deep blue and other
  // conversations' tabs told apart (design G: the native neutral tab marked
  // by a hollow dashed badge and a dashed edge — the colour-coded cut was
  // rejected); a shorter badge tooltip; and, in a
  // conversation that owns nothing, the other conversations' tabs — with a
  // click on the badge jumping to the owning conversation. What must hold:
  //   - own/other is a class AND a data attribute (E2E anchors), and the
  //     own fill comes from the theme variables, not a literal; the other
  //     tab carries NO fill/ink/edge-colour variable at all (G's core
  //     contract) and is dashed;
  //   - the "other" badge is a real button that hands the row to the
  //     panel's jump handler and never selects the tab by itself, and is the
  //     HOLLOW variant (transparent, 1.5px dashed stroke, `data-owner-badge`);
  //   - the "own" badge stays a solid image (its conversation is the one shown);
  //   - the tooltip ends at "是其默认连接。" — the second sentence is gone;
  //   - a read-only tab has no close button, and clicking it opens it here;
  //   - selection recolours only the rule, never own's fill; a selected
  //     other tab keeps the native accent rule and panel fill;
  //   - without a tone the pre-0.7.3 look is untouched.
  {
    const ME = "session-aaaa0001-0000-4000-8000-000000000001";
    const base = {
      connectionId: "conn-owner01", username: "root", host: "10.0.0.5", port: 22, name: "e2e-owner",
      owner: "agent-00000001", ownerKey: ME, ownerRootKey: ME, ownerTitle: "舆情分析"
    };
    const mount = async (props) => {
      const calls = { select: [], owner: [], setDefault: [], actionsOpen: [], close: [], aux: [] };
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, {
          onSelect: (id) => calls.select.push(id),
          onOwnerClick: (conn) => calls.owner.push(conn),
          onActionsOpen: (conn, el) => calls.actionsOpen.push({ id: conn.connectionId, el }),
          onClose: (id) => calls.close.push(id),
          onAuxClose: (id) => calls.aux.push(id),
          ...props
        }));
      });
      return { calls, row: document.querySelector("[data-dsh-ssh-fleet-server-tab]") };
    };
    const styleText = (el) => el.getAttribute("style") ?? "";
    const buttons = (el) => [...el.querySelectorAll("button")];
    const byLabel = (el, re) => buttons(el).find((b) => re.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));

    // own
    {
      const { row } = await mount({ conn: base, tone: "own", ownerAction: "jump" });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab") && row.classList.contains("dsh-ssh-fleet-tab-own"), "own tab carries the own class");
      assert.equal(row.getAttribute("data-dsh-ssh-fleet-owner-tone"), "own");
      // v0.9.1: an unselected own tab wears the stepped-back blue — both are
      // theme variables, never a literal.
      assert.match(styleText(row), /background: var\(--dsh-ssh-fleet-own-(?:dim-)?bg\)/, "the fill is the theme variable, never a literal");
      const badge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000001']");
      assert.equal(badge.tagName, "SPAN", "the own badge stays an image — its conversation is the one being looked at");
      assert.equal(badge.getAttribute("role"), "img");
      assert.equal(badge.getAttribute("title"), "由对话「舆情分析」建立，是其默认连接。", "v0.7.3: the tooltip ends at 是其默认连接。");
      assert.doesNotMatch(badge.getAttribute("title"), /每个 Agent|点击标签/, "the second sentence is gone (requirement 2)");
      assert.match(styleText(badge), /--dsh-ssh-fleet-own-badge-bg/, "the own badge is recoloured from the theme too");
      assert.equal(badge.getAttribute("data-dsh-ssh-fleet-owner-badge"), null, "the own badge is solid — the hollow marker belongs to other only");
      assert.doesNotMatch(styleText(badge), /dashed/i, "own's badge has no dashed stroke");
      assert.doesNotMatch(styleText(badge), /transparent/i, "and no transparent fill");
      assert.doesNotMatch(styleText(row), /border-style: dashed/i, "own's tab edge is solid");
      assert.ok(byLabel(row, /^关闭此栏的/), "a member tab has a close button");
      assert.ok(row.querySelector("[data-dsh-ssh-fleet-more='true']"), "the tab carries the ⋯ actions key");
      assert.equal(byLabel(row, /设为默认连接$/), undefined, "设默认 no longer sits in the row — it lives in the ⋯ menu");
      assert.equal(row.classList.contains("dsh-ssh-fleet-tab-foreign"), false);
      await act(async () => root.unmount());
    }
    // other: v0.7.6 grey fill + solid grey badge; the badge is a button that
    // jumps (or notes) and never selects the tab
    for (const ownerAction of ["jump", "note"]) {
      const { row, calls } = await mount({ conn: { ...base, connectionId: "conn-other", owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-other") && !row.classList.contains("dsh-ssh-fleet-tab-own"), `${ownerAction}: other class`);
      assert.equal(row.getAttribute("data-dsh-ssh-fleet-owner-tone"), "other");
      // v0.7.6: "other" is a grey FILL (the operator's final semantics) with
      // matching ink and edge — no longer design G's neutral-plus-dashed cut.
      assert.match(styleText(row), /--dsh-ssh-fleet-other-bg/, `${ownerAction}: the grey fill variable`);
      assert.match(styleText(row), /--dsh-ssh-fleet-other-fg/, `${ownerAction}: the grey ink variable`);
      assert.match(styleText(row), /--dsh-ssh-fleet-other-border/, `${ownerAction}: the grey edge variable`);
      assert.doesNotMatch(styleText(row), /border-style: dashed/i, `${ownerAction}: a member other tab is solid-edged (only read-only tabs stay dashed)`);
      const badge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000002']");
      assert.equal(badge.tagName, "BUTTON", `${ownerAction}: the other badge is a real button (focusable, keyboard-clickable)`);
      assert.equal(badge.getAttribute("type"), "button");
      assert.equal(badge.getAttribute("data-dsh-ssh-fleet-owner-action"), ownerAction, "the anchor says which action the host allows");
      assert.equal(badge.getAttribute("data-dsh-ssh-fleet-owner-badge"), null, `${ownerAction}: the hollow marker is gone — the grey fill IS the mark`);
      assert.match(badge.getAttribute("aria-label"), ownerAction === "jump" ? /^跳转到/ : /^显示/, "assistive tech hears the action");
      await act(async () => badge.click());
      assert.equal(calls.owner.length, 1, `${ownerAction}: one click, one owner handler call`);
      assert.equal(calls.owner[0].connectionId, "conn-other", "the handler gets the whole row (it reads ownerRootKey to jump)");
      assert.deepEqual(calls.select, [], `${ownerAction}: clicking the badge does not select the tab — the label does that`);
      assert.match(styleText(badge), /--dsh-ssh-fleet-other-badge-bg/, "the badge is a solid grey chip from the theme");
      assert.match(styleText(badge), /--dsh-ssh-fleet-other-badge-fg/, "and its icon/ink colour too");
      assert.doesNotMatch(styleText(badge), /background: transparent/i, "no hollow fill any more");
      assert.doesNotMatch(styleText(badge), /border-style: dashed/i, "no dashed stroke any more");
      assert.equal(row.querySelector("[data-dsh-ssh-fleet-owner-pill]"), null, "no pill — that was the rejected H design");
      await act(async () => root.unmount());
    }
    // untitled owner: the fallback wording is shortened the same way
    {
      const { row } = await mount({ conn: { ...base, ownerTitle: undefined }, tone: "other", ownerAction: "note" });
      assert.equal(row.querySelector("[data-dsh-ssh-fleet-agent-owner]").getAttribute("title"), "由 Agent（agent-00000001）建立，是其默认连接。", "the fallback tooltip is shortened too");
      await act(async () => root.unmount());
    }
    // v0.8.1: a connection opened by a conversation BELOW this one (a forked
    // session or a sub-agent) reads as own here; the tooltip must say so
    // instead of naming the lower conversation as if it were someone else's.
    {
      const { row } = await mount({ conn: { ...base, connectionId: "conn-branch", ownerKey: "session-cccc0003-0000-4000-8000-000000000003" }, tone: "own", ownerAction: "jump" });
      const badge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000001']");
      assert.equal(badge.tagName, "SPAN", "a branch-opened connection is still an image on its root's tab");
      assert.equal(badge.getAttribute("title"), "由本对话的分支「舆情分析」建立，是其默认连接。", "own + opened below the root: the tooltip names it as this conversation's branch");
      assert.equal(badge.getAttribute("aria-label"), badge.getAttribute("title"), "assistive tech hears the same sentence as the tooltip");
      await act(async () => root.unmount());
    }
    {
      const { row } = await mount({ conn: { ...base, connectionId: "conn-subagent", ownerTitle: undefined, ownerKey: "session-cccc0003-0000-4000-8000-000000000003" }, tone: "own", ownerAction: "note" });
      assert.equal(row.querySelector("[data-dsh-ssh-fleet-agent-owner]").getAttribute("title"), "由本对话的子代理（agent-00000001）建立，是其默认连接。", "an untitled lower conversation is called a sub-agent");
      await act(async () => root.unmount());
    }
    {
      // another conversation's connection keeps the v0.7.3 wording, even when
      // its owner sits below that conversation's root
      const { row } = await mount({ conn: { ...base, connectionId: "conn-other2", owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction: "jump" });
      assert.equal(row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000002']").getAttribute("title"), "由对话「舆情分析」建立，是其默认连接。", "another conversation's connection: wording unchanged");
      await act(async () => root.unmount());
    }
    // read-only tab: no close, opens here on click, keeps 设默认
    {
      const { row, calls } = await mount({ conn: { ...base, connectionId: "conn-foreign" }, tone: "other", ownerAction: "jump", foreign: true });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-foreign"), "read-only tabs carry their own class");
      assert.equal(byLabel(row, /^关闭此栏的/), undefined, "a read-only tab is not in this pane, so it has no close button");
      assert.ok(row.querySelector("[data-dsh-ssh-fleet-more='true']"), "the ⋯ actions key stays: pointing a default does not need pane membership");
      assert.equal(byLabel(row, /设为默认连接$/), undefined, "设默认 no longer sits in the row — it lives in the ⋯ menu");
      await act(async () => row.querySelector("button").click());
      assert.deepEqual(calls.select, ["conn-foreign"], "clicking the label opens it in this pane (that is when it becomes a member)");
      assert.match(row.querySelector("button").getAttribute("title"), /未在此栏打开/, "and its tooltip says so");
      await act(async () => root.unmount());
    }
    // selection recolours the rule only; the fill stays
    {
      const { row } = await mount({ conn: base, tone: "own", ownerAction: "jump", isActive: true });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-active"));
      assert.match(styleText(row), /--dsh-ssh-fleet-own-bg/, "the active own tab keeps its deep-blue fill");
      // v0.9.1: the rule is no longer re-written per tone — the selected tab
      // paints the ONE selection rule, whatever the fill does.
      assert.match(styleText(row), /border-bottom-color: var\(--dsh-ssh-fleet-select-line/i, "and paints the one selection rule");
      assert.doesNotMatch(styleText(row), /--dsh-ssh-fleet-own-line/, "the old per-tone rule colour is gone (it made the selected own tab look like a plain highlight)");
      assert.doesNotMatch(styleText(row), /background: var\(--dsh-ssh-fleet-bg,/, "the panel-coloured active fill does not leak through");
      await act(async () => root.unmount());
    }
    // a selected other tab (v0.7.6): the grey fill survives selection, the
    // same selection rule as everywhere else plus a faint brighten
    {
      const { row } = await mount({ conn: { ...base, connectionId: "conn-other", owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction: "jump", isActive: true });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-active"));
      assert.match(styleText(row), /--dsh-ssh-fleet-other-bg/, "a selected other tab keeps its grey fill");
      assert.match(styleText(row), /--dsh-ssh-fleet-other-fg/, "and its grey ink");
      assert.match(styleText(row), /border-bottom-color: var\(--dsh-ssh-fleet-select-line/i, "and paints the very same selection rule as the own tab (one rule, every tone)");
      assert.match(styleText(row), /box-shadow: inset/i, "the selected state adds the faint brightening");
      const badge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000002']");
      assert.equal(badge.getAttribute("data-dsh-ssh-fleet-owner-badge"), null, "the hollow marker is gone");
      await act(async () => root.unmount());
    }
    // no tone: the pre-0.7.3 look (agent outline, panel-coloured when active)
    {
      const { row } = await mount({ conn: base, tone: null, isActive: true });
      assert.equal(row.getAttribute("data-dsh-ssh-fleet-owner-tone"), null, "no tone, no anchor");
      assert.equal(row.classList.contains("dsh-ssh-fleet-tab-own") || row.classList.contains("dsh-ssh-fleet-tab-other"), false);
      assert.match(styleText(row), /background: var\(--dsh-ssh-fleet-bg,/, "an untoned active tab is panel-coloured as before");
      assert.equal(row.querySelector("[data-dsh-ssh-fleet-agent-owner]").tagName, "SPAN", "and its badge is the old image");
      await act(async () => root.unmount());
    }
  }

  // ── 4. v0.7.6 double-mark: the four fill × top-line states ────────────────
  // FILL (own blue / other grey) and TOP LINE (an agent operating) are two
  // orthogonal marks that stack. The top line is a class + data anchor; its
  // colour comes from the theme variables in the ::before rule (pinned in
  // ownership-tone.mjs), so here we pin the toggle and the stacking.
  {
    const ME = "session-aaaa0001-0000-4000-8000-000000000001";
    const base = { connectionId: "c1", username: "root", host: "h", port: 22, owner: "agent-00000001", ownerKey: ME, ownerRootKey: ME };
    const other = { ...base, connectionId: "c2", owner: "agent-00000002", ownerRootKey: "session-bbbb0002" };
    const mountRow = async (props) => {
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, { ...props }));
      });
      return document.querySelector("[data-dsh-ssh-fleet-server-tab]");
    };
    let row = await mountRow({ conn: { ...base, agentActive: true }, tone: "own" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-own") && row.classList.contains("dsh-ssh-fleet-tab-active-line"), "own + operating: blue fill AND top line");
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), "true");
    assert.match(row.getAttribute("aria-label"), /，Agent 正在操作$/, "v0.7.7: an operating tab says so in its accessible name");
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...base, agentActive: false }, tone: "own" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-own") && !row.classList.contains("dsh-ssh-fleet-tab-active-line"), "own + quiet: blue fill, no top line");
    // v0.7.7 tri-state (plan §6.2/§10.3): host-confirmed idle anchors "false"
    // (the v0.7.6 cut left it null, indistinguishable from "never told").
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), "false");
    assert.doesNotMatch(row.getAttribute("aria-label"), /Agent 正在操作/, "a quiet tab adds no active suffix");
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...other, agentActive: true }, tone: "other" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-other") && row.classList.contains("dsh-ssh-fleet-tab-active-line"), "other + operating: grey fill AND top line");
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), "true");
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...other, agentActive: false }, tone: "other" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-other") && !row.classList.contains("dsh-ssh-fleet-tab-active-line"), "other + quiet: grey fill, no top line");
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), "false");
    await act(async () => root.unmount());
    row = await mountRow({ conn: base, tone: "own" });
    assert.ok(!row.classList.contains("dsh-ssh-fleet-tab-active-line"), "a row without agentActive (older service) gets no top line — never guessed");
    // v0.7.7 tri-state: a MISSING field anchors "unknown" — the same idle look,
    // but a missed report stays distinguishable from a host-confirmed one.
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), "unknown");
    await act(async () => root.unmount());
  }

  // ── 5. v0.7.6 middle-click closes ─────────────────────────────────────────
  // own mirrors the × (the caller wires the same disconnect handler); foreign
  // only hides from this view. Both go through onAuxClick; other aux buttons
  // (button !== 1) must not close anything.
  {
    const conn = { connectionId: "cm-1", username: "root", host: "h", port: 22 };
    const calls = { aux: [] };
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(ServerTabRow, { conn, onAuxClose: (id) => calls.aux.push(id) }));
    });
    const row = document.querySelector("[data-dsh-ssh-fleet-server-tab]");
    const fire = (button) => row.dispatchEvent(new dom.window.MouseEvent("auxclick", { bubbles: true, button }));
    await act(async () => fire(1));
    assert.deepEqual(calls.aux, ["cm-1"], "a middle click hands the connection to the close handler");
    await act(async () => fire(2));
    assert.deepEqual(calls.aux, ["cm-1"], "a right click (aux but not middle) closes nothing");
    await act(async () => root.unmount());
  }

  // ── 6. v0.7.7 ARIA, corner mark and the serverTabAgent degraded state ─────
  // The four-axis model makes the selection axis audible (role/aria-selected),
  // keeps own/other apart by SHAPE (the ↗ corner mark), and pins the ownership
  // axis's degraded sub-state (a pane without a session id shows an agent's
  // connection as a neutral fill + royal-blue FRAME, never own's blue FILL).
  {
    const ME = "session-aaaa0001-0000-4000-8000-000000000001";
    const base = { connectionId: "aria-1", username: "root", host: "h", port: 22, name: "aria-tab", owner: "agent-00000001", ownerKey: ME, ownerRootKey: ME };
    const mountRow = async (props) => {
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, { ...props }));
      });
      return document.querySelector("[data-dsh-ssh-fleet-server-tab]");
    };
    // role=tab + aria-selected on every row; aria-controls ONLY on the selected
    // (the pane area renders the active connection's pane alone).
    let row = await mountRow({ conn: base, tone: "own", isActive: true });
    assert.equal(row.getAttribute("role"), "tab", "each server row is a tab");
    assert.equal(row.getAttribute("aria-selected"), "true", "the selected tab says so");
    assert.equal(row.getAttribute("aria-controls"), "dsh-ssh-fleet-tabpanel-aria-1", "the selected tab points at its pane");
    await act(async () => root.unmount());
    row = await mountRow({ conn: base, tone: "own", isActive: false });
    assert.equal(row.getAttribute("role"), "tab");
    assert.equal(row.getAttribute("aria-selected"), "false");
    assert.equal(row.getAttribute("aria-controls"), null, "an unselected tab points at nothing — its pane is not rendered");
    await act(async () => root.unmount());
    // foreign tabs are never selected (plan §2.1: foreign ⇒ unselected).
    row = await mountRow({ conn: { ...base, connectionId: "aria-foreign" }, tone: "other", ownerAction: "jump", foreign: true });
    assert.equal(row.getAttribute("aria-selected"), "false");
    assert.equal(row.getAttribute("aria-controls"), null);
    await act(async () => root.unmount());
    // the corner mark (D8): other's badge carries the ↗, own's does not.
    row = await mountRow({ conn: { ...base, owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction: "jump" });
    const otherBadge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000002']");
    const otherMark = otherBadge.querySelector("[data-dsh-ssh-fleet-badge-jump='other']");
    assert.ok(otherMark, "the other badge carries the ↗ corner mark");
    assert.equal(otherMark.getAttribute("aria-hidden"), "true", "the mark is decorative — the badge's aria-label carries the meaning");
    assert.match(otherMark.textContent, /↗/);
    await act(async () => root.unmount());
    row = await mountRow({ conn: base, tone: "own", ownerAction: "jump" });
    const ownBadge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000001']");
    assert.equal(ownBadge.querySelector("[data-dsh-ssh-fleet-badge-jump]"), null, "own's badge has no corner mark — the shape difference is other-only");
    await act(async () => root.unmount());
    // serverTabAgent (plan §2.2/§4.5): a pane WITHOUT a session id shows an
    // agent's connection as a neutral fill + royal-blue frame — the ownership
    // axis's degraded sub-state, kept apart from own's blue FILL by frame vs fill.
    row = await mountRow({ conn: base, tone: null, isActive: false });
    const rowStyle = row.getAttribute("style") ?? "";
    assert.match(rowStyle, /border-color: (?:#3a5fcd|rgb\(58, 95, 205\))/i, "the degraded agent tab keeps its royal-blue frame");
    assert.match(rowStyle, /box-shadow: inset/i, "and the inner shadow that frames it");
    assert.doesNotMatch(rowStyle, /--dsh-ssh-fleet-own-bg/, "it is NOT own's blue fill — frame, not fill");
    const agentBadge = row.querySelector("[data-dsh-ssh-fleet-agent-owner='agent-00000001']");
    assert.match(agentBadge.getAttribute("style"), /background: (?:#3a5fcd|rgb\(58, 95, 205\))/i, "the degraded badge is the royal-blue chip");
    await act(async () => root.unmount());
    // the tablist container and the pane ids live in the panel body, not this
    // row — pin them at the source so the row-level contract stays honest.
    const panelSource = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
    assert.ok(panelSource.includes('role="tablist"'), "the server strip is a tablist");
    assert.ok(panelSource.includes('aria-label={t("服务器标签")}'), "the tablist is labelled");
    assert.ok(panelSource.includes("id={serverTabPanelId(conn.connectionId)}"), "each terminal pane carries the id a selected tab's aria-controls points at");
  }

  // ── 7. v0.7.7 tab-state legend (settings page) ────────────────────────────
  // The legend is the panel's user-facing key to the four axes (plan §7). It
  // lives in the settings surface, so it is bundled and mounted on its own.
  {
    const legendBundle = join(temp, "ssh-resources.cjs");
    await build({
      entryPoints: ["src/client/SshResources.jsx"],
      outfile: legendBundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["react"],
      alias: {
        "@xterm/xterm": join(temp, "xterm.js"),
        "@xterm/addon-fit": join(temp, "fit.js"),
        "@xterm/addon-search": join(temp, "search.js")
      },
      logLevel: "silent"
    });
    const { TabStateLegend } = createRequire(import.meta.url)(legendBundle);
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(TabStateLegend));
    });
    const legend = document.querySelector("[data-dsh-ssh-fleet-tab-legend]");
    assert.ok(legend, "the settings page carries the tab-state legend");
    assert.match(legend.textContent, /标签状态图例/, "the legend is titled");
    // One row per axis of the four-axis model (plan §7.2).
    for (const axis of ["ownership", "selection", "agent-active", "membership"]) {
      assert.ok(legend.querySelector(`[data-dsh-ssh-fleet-legend-axis='${axis}']`), `the legend has a ${axis} row`);
    }
    // Membership is worded "cannot be disconnected from this pane", never the
    // blanket "read-only" (plan §1.4, seat A①: foreign tabs can still be
    // opened, defaulted and jumped to).
    assert.match(legend.textContent, /不可在本栏断开/);
    assert.doesNotMatch(legend.textContent, /只读/, "the legend never calls foreign tabs read-only");
    // v0.9.1: the selection row names the thick rule and the whole-tab click
    assert.match(legend.textContent, /激活：底部粗横线/, "the selection row names the rule as it is drawn now");
    assert.match(legend.textContent, /整条标签可点击选中/, "and says the whole tab can be clicked to select it");
    await act(async () => root.unmount());
  }

  // ── 8. v0.8.1 actions menu: three text buttons → one ⋯ key ──────────────
  // v0.8.0 put 设默认 / 保留 / 转交… as always-on text buttons in every tab;
  // together they took ~136px of a tab capped at 190px, squeezed the name to
  // zero and clipped the × (overflow: hidden). What must hold:
  //   - the row has NO text action button any more; its resident children are
  //     the name, status marks, the ⋯ key and the ×;
  //   - the ⋯ key hands the row and itself to the panel, says menu/expanded,
  //     and carries the keep anchor (shape: pin vs dots — never colour alone);
  //   - the menu itself renders outside the tab (in the panel root) with all
  //     three items wired to the original callbacks, focus and keys.
  {
    const base = { connectionId: "menu-1", username: "root", host: "10.0.0.9", port: 22, name: "menu-tab" };
    const mountRow = async (props) => {
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, { ...props }));
      });
      return document.querySelector("[data-dsh-ssh-fleet-server-tab]");
    };
    const styleText = (el) => el.getAttribute("style") ?? "";

    // resident children: name, ⋯, × — nothing else; no text action button
    const calls = { actionsOpen: [] };
    let row = await mountRow({ conn: { ...base, owner: "agent-00000001" }, onActionsOpen: (conn, el) => calls.actionsOpen.push({ id: conn.connectionId, el }), onClose: () => {} });
    const buttonTexts = [...row.querySelectorAll("button")].map((button) => button.textContent);
    assert.deepEqual(buttonTexts, ["menu-tab", "", "×"], "only the name, the ⋯ key and the × are buttons in the row");
    assert.doesNotMatch(row.textContent, /设默认|保留|转交/, "no action label is rendered inside the tab");
    // jsdom serialises `flex: none` to its normalised form `flex: 0 0 auto`
    // (the two are equal per the CSS flexbox spec), so accept both.
    assert.match(row.querySelector("[data-dsh-ssh-fleet-more='true']").getAttribute("style"), /flex: (?:none|0 0 auto)/i, "the ⋯ key cannot shrink");
    assert.match(row.querySelector("button[aria-label^='关闭此栏的']").getAttribute("style"), /flex: (?:none|0 0 auto)/i, "the × cannot be squeezed by the flex algorithm");
    assert.match(row.querySelector("button").getAttribute("style"), /min-width: 68px/i, "the name keeps a minimum visible width: a 68px border-box = 52px of text + 16px padding");
    const more = row.querySelector("[data-dsh-ssh-fleet-more='true']");
    assert.equal(more.getAttribute("aria-haspopup"), "menu");
    assert.equal(more.getAttribute("aria-expanded"), "false");
    assert.equal(more.getAttribute("data-dsh-ssh-fleet-keep"), "false");
    assert.ok(more.querySelector("[data-dsh-ssh-fleet-more-dots='true']"), "an unkept tab shows the three dots");
    assert.equal(more.querySelector("[data-dsh-ssh-fleet-keep-mark]"), null, "and no pin");
    assert.equal(more.getAttribute("aria-label"), "连接操作");
    await act(async () => more.click());
    assert.deepEqual(calls.actionsOpen.map((entry) => entry.id), ["menu-1"], "clicking ⋯ hands the row to the panel");
    assert.equal(calls.actionsOpen[0].el, more, "and itself, for the menu to anchor to");
    assert.equal(row.parentElement, document.getElementById("root"), "the row mounts without the menu — the menu lives in the panel root");
    await act(async () => root.unmount());

    // kept: shape (pin) + anchor + accessible name
    row = await mountRow({ conn: { ...base, keep: true }, onActionsOpen: () => {}, actionsOpen: true });
    const keptKey = row.querySelector("[data-dsh-ssh-fleet-more='true']");
    assert.equal(keptKey.getAttribute("data-dsh-ssh-fleet-keep"), "true", "the keep anchor moved onto the ⋯ key, value unchanged");
    assert.ok(keptKey.querySelector("[data-dsh-ssh-fleet-keep-mark='true']"), "a kept tab shows the pin");
    assert.equal(keptKey.querySelector("[data-dsh-ssh-fleet-more-dots]"), null, "and not the dots — the two states differ by shape");
    assert.equal(keptKey.getAttribute("aria-label"), "连接操作，已保留", "assistive tech hears the kept state without opening the menu");
    assert.ok(keptKey.classList.contains("dsh-ssh-fleet-tab-more-kept"), "the kept wash comes from the class, not an inline style");
    assert.doesNotMatch(styleText(keptKey), /background/i, "no inline background: it would beat the :hover rule");
    assert.equal(keptKey.getAttribute("aria-expanded"), "true");
    await act(async () => root.unmount());

    // no handler → no key (backward compatible)
    row = await mountRow({ conn: base });
    assert.equal(row.querySelector("[data-dsh-ssh-fleet-more]"), null, "without an actions handler the tab renders no ⋯ key");
    await act(async () => root.unmount());

    // the menu itself
    const { TabActionsMenu } = createRequire(import.meta.url)(bundle);
    const mountMenu = async (overrides = {}) => {
      const seen = { set: [], keep: [], transfer: [], close: [] };
      const menuRef = { current: null };
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(TabActionsMenu, {
          conn: { ...base, keep: false },
          anchorRect: { left: 700, bottom: 40 },
          containerRect: { left: 400, top: 0, width: 600, height: 600 },
          menuRef,
          onSetDefault: (id) => seen.set.push(id),
          onKeepToggle: (conn) => seen.keep.push(conn),
          onTransfer: (id) => seen.transfer.push(id),
          onClose: (flag) => seen.close.push(flag),
          ...overrides
        }));
      });
      return { seen, menu: document.querySelector("[data-dsh-ssh-fleet-tab-menu]") };
    };
    const item = (menu, key) => menu.querySelector(`[data-dsh-ssh-fleet-menu-item='${key}']`);
    let { seen, menu } = await mountMenu();
    assert.ok(menu, "the menu renders (in whatever root the caller mounted it — the panel root, never the tab)");
    assert.equal(menu.getAttribute("role"), "menu");
    assert.equal(menu.getAttribute("aria-label"), "连接操作");
    assert.equal(menu.getAttribute("data-dsh-ssh-fleet-tab-menu"), "menu-1");
    assert.deepEqual([...menu.querySelectorAll("[role='menuitem']")].map((el) => el.getAttribute("data-dsh-ssh-fleet-menu-item")), ["set-default", "keep", "transfer"], "the three actions, in order");
    assert.match(menu.getAttribute("style"), /left: 300px/i, "anchored under the ⋯ key, relative to the panel root (700 − 400)");
    assert.match(menu.getAttribute("style"), /top: 44px/i, "just below the key (bottom 40 + 4)");
    assert.match(menu.getAttribute("style"), /max-height: 548px/i, "capped so it never leaves the panel root (600 − 44 − 8)");
    assert.equal(document.activeElement, item(menu, "set-default"), "focus lands on the first item when the menu opens");
    assert.equal(item(menu, "transfer").getAttribute("data-dsh-ssh-fleet-transfer"), "true", "the transfer anchor survives on the menu item");
    await act(async () => root.unmount());
    // a narrow panel root clamps the menu to its right edge instead of
    // letting it overflow (700 − 400 = 300, but 520 − 240 − 8 = 272)
    ({ seen, menu } = await mountMenu({ containerRect: { left: 400, top: 0, width: 520, height: 600 } }));
    assert.match(menu.getAttribute("style"), /left: 272px/i, "the menu is clamped inside the panel root's right edge");
    await act(async () => item(menu, "set-default").click());
    assert.deepEqual(seen.set, ["menu-1"], "设默认 hands over the connection id");
    assert.deepEqual(seen.close, [true], "and closes the menu with focus returned");
    await act(async () => root.unmount());
    ({ seen, menu } = await mountMenu());
    await act(async () => item(menu, "keep").click());
    assert.equal(seen.keep.length, 1, "保留 hands over the whole connection row");
    assert.equal(seen.keep[0].connectionId, "menu-1");
    assert.deepEqual(seen.close, [true]);
    await act(async () => root.unmount());
    ({ seen, menu } = await mountMenu());
    await act(async () => item(menu, "transfer").click());
    assert.deepEqual(seen.transfer, ["menu-1"], "转交… hands over the connection id");
    await act(async () => root.unmount());
    // kept: the item reads as the action that removes the mark
    ({ seen, menu } = await mountMenu({ conn: { ...base, keep: true } }));
    assert.match(item(menu, "keep").textContent, /^取消保留/, "a kept connection offers the removing action");
    assert.equal(item(menu, "keep").getAttribute("aria-label"), "取消保留 menu-tab");
    // keys: ArrowDown moves focus, Escape closes with focus return, Tab closes
    assert.equal(document.activeElement, item(menu, "set-default"));
    await act(async () => menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    assert.equal(document.activeElement, item(menu, "keep"), "ArrowDown moves to the next item");
    await act(async () => menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true })));
    assert.equal(document.activeElement, item(menu, "transfer"), "End jumps to the last item");
    await act(async () => menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    assert.equal(document.activeElement, item(menu, "keep"), "ArrowUp moves back");
    await act(async () => menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    assert.deepEqual(seen.close, [true], "Escape closes with focus return");
    await act(async () => root.unmount());
    ({ seen, menu } = await mountMenu());
    await act(async () => menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
    assert.deepEqual(seen.close, [false], "Tab closes without stealing focus back");
    await act(async () => root.unmount());
    // a middle click inside the menu never reaches the tab's close handler
    ({ seen, menu } = await mountMenu());
    const propagated = [];
    // Listen on BODY, not on #root: React's delegated listeners sit on #root
    // itself, and stopPropagation does not cancel same-element listeners.
    const onBodyAux = (event) => propagated.push(event.button);
    document.body.addEventListener("auxclick", onBodyAux);
    await act(async () => item(menu, "set-default").dispatchEvent(new dom.window.MouseEvent("auxclick", { bubbles: true, button: 1 })));
    assert.deepEqual(propagated, [], "an auxclick inside the menu is stopped at the menu root");
    document.body.removeEventListener("auxclick", onBodyAux);
    await act(async () => root.unmount());

    // the wiring lives in the panel body — pin it at the source
    const panelSource = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
    assert.match(panelSource, /export function TabActionsMenu\(/, "the menu is a named export so it can be mounted on its own");
    // v0.8.2: member and read-only rows share ONE render branch (stripRows),
    // so a single wiring covers both — the count was 2 while they were two blocks.
    assert.equal((panelSource.match(/onActionsOpen=\{openTabMenu\}/g) ?? []).length, 1, "every strip row — member or read-only — opens the menu through the one shared ServerTabRow wiring");
    assert.match(panelSource, /onAuxClose=\{foreign \? hideForeignTab : closePaneTab\}/, "member and read-only rows really share that branch (the middle-click handler is chosen per row)");
    assert.match(panelSource, /<div ref=\{workspaceRef\} style=\{panelStyles\.workspace\}>/, "the panel root is the menu's positioning root");
    assert.match(panelSource, /window\.addEventListener\("scroll", onScroll, true\)/, "scroll goes through the anchor check, not straight to dismiss");
    assert.match(panelSource, /Math\.abs\(rect\.left - tabMenu\.anchorRect\.left\) > 1/, "only a scroll that moves the ⋯ key dismisses the menu — a terminal printing under it must not");
    assert.doesNotMatch(panelSource, /addEventListener\("scroll", dismiss/, "a bare scroll never dismisses: an open menu beside a busy terminal would close at once");
    assert.match(panelSource, /tabMenu !== null && tabMenu\.trigger === trigger/, "clicking the ⋯ key of the menu that is already open closes it (toggle)");
    const rowSignature = panelSource.match(/export function ServerTabRow\(\{[^}]*\}\)/)?.[0] ?? "";
    assert.ok(rowSignature.length > 0, "the ServerTabRow signature was located");
    assert.doesNotMatch(rowSignature, /onSetDefault|onKeepToggle|onTransfer/, "the row no longer takes the three action callbacks — they belong to the menu");
    assert.doesNotMatch(panelSource, /setDefaultBtn/, "the shared text-button style is retired with the buttons");
    assert.doesNotMatch(panelSource, /from "react-dom"/, "no react-dom import: the menu is positioned in the panel root, not portalled");
  }

  // ── 9. v0.9.1: the WHOLE tab selects it ────────────────────────────────────
  // The operator could only change the selection by hitting the server NAME,
  // so clicking the amber borrower badge or own's robot glyph did nothing and
  // read as "the selection is broken". Now the whole tab selects it, while the
  // resident controls keep their own behaviour and never become a selection.
  {
    const ME = "session-aaaa0001-0000-4000-8000-000000000001";
    const conn = {
      connectionId: "click-1", username: "root", host: "10.0.0.7", port: 22, name: "click-tab",
      owner: "agent-00000001", ownerKey: ME, ownerRootKey: ME,
      borrowers: [{ agentKey: "agent-borrow01", label: "检查一下 74", title: "检查一下 74" }]
    };
    const mountRow = async (props) => {
      const calls = { select: [], owner: [], actionsOpen: [], close: [] };
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, {
          onSelect: (id) => calls.select.push(id),
          onOwnerClick: (c) => calls.owner.push(c),
          onActionsOpen: (c) => calls.actionsOpen.push(c.connectionId),
          onClose: (id) => calls.close.push(id),
          ...props
        }));
      });
      return { calls, row: document.querySelector("[data-dsh-ssh-fleet-server-tab]") };
    };
    // the empty space around the name
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      await act(async () => row.click());
      assert.deepEqual(calls.select, ["click-1"], "clicking the tab itself selects it");
      await act(async () => root.unmount());
    }
    // the name button — ONE call, not two: the click bubbles to the row
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      await act(async () => row.querySelector("button").click());
      assert.deepEqual(calls.select, ["click-1"], "the name selects the tab exactly once (the button does not call onSelect itself any more)");
      await act(async () => root.unmount());
    }
    // the amber borrower badge
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      const badge = row.querySelector("[data-dsh-ssh-fleet-borrowers]");
      assert.ok(badge, "the tab carries the amber borrower badge");
      await act(async () => badge.click());
      assert.deepEqual(calls.select, ["click-1"], "the amber badge selects the tab as well");
      await act(async () => root.unmount());
    }
    // own's robot glyph (an image, not a button) selects too
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      const glyph = row.querySelector("[data-dsh-ssh-fleet-agent-owner]");
      assert.equal(glyph.tagName, "SPAN", "own's glyph is still an image");
      await act(async () => glyph.click());
      assert.deepEqual(calls.select, ["click-1"], "own's robot glyph selects the tab");
      await act(async () => root.unmount());
    }
    // the ⋯ key: its own behaviour, never a selection
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      await act(async () => row.querySelector("[data-dsh-ssh-fleet-more='true']").click());
      assert.deepEqual(calls.actionsOpen, ["click-1"], "the ⋯ key still opens the actions menu");
      assert.deepEqual(calls.select, [], "and never selects the tab");
      await act(async () => root.unmount());
    }
    // the ×: it closes, and it does not select
    {
      const { calls, row } = await mountRow({ conn, tone: "own", ownerAction: "jump" });
      const close = [...row.querySelectorAll("button")].find((button) => button.textContent === "×");
      assert.ok(close, "the tab carries its × key");
      await act(async () => close.click());
      assert.deepEqual(calls.close, ["click-1"], "the × still closes the tab");
      assert.deepEqual(calls.select, [], "and never selects it");
      await act(async () => root.unmount());
    }
    // the "other" robot badge: it jumps to the owning conversation, never a selection
    {
      const { calls, row } = await mountRow({ conn: { ...conn, owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction: "jump" });
      await act(async () => row.querySelector("[data-dsh-ssh-fleet-agent-owner]").click());
      assert.equal(calls.owner.length, 1, "the other robot badge still hands the row to the jump handler");
      assert.deepEqual(calls.select, [], "and never selects the tab");
      await act(async () => root.unmount());
    }
    // a read-only tab: clicking it opens it in this pane (that is when it
    // becomes a member) — the whole-tab click must not change that.
    {
      const { calls, row } = await mountRow({ conn: { ...conn, connectionId: "click-foreign" }, tone: "other", ownerAction: "jump", foreign: true });
      await act(async () => row.click());
      assert.deepEqual(calls.select, ["click-foreign"], "a read-only tab opens in this pane when clicked");
      await act(async () => root.unmount());
    }
  }

  // ── 10. v0.9.1: one selection rule, the recede, and the key to both ───────
  // The operator could not tell the two marks apart: a deep-blue fill says
  // "this conversation's connection", a line under the tab says "you are
  // looking at this one" — and on an own tab the line was re-written in a
  // pale blue, so it looked like a plain highlight. What must hold now:
  //   - the SELECTED tab paints ONE rule (the same on every tone), 3px, in
  //     its own reserved slot (so switching the selection moves nothing);
  //   - an UNSELECTED tab keeps that slot empty and wears the stepped-back
  //     blue (the recede), while the selected one keeps the full-strength
  //     blue — the ink and the badges are never dimmed;
  //   - the tooltip says what both marks mean, and the selected tab says so
  //     in its accessible name.
  {
    const ME = "session-aaaa0001-0000-4000-8000-000000000001";
    const base = { connectionId: "rule-1", username: "root", host: "10.0.0.8", port: 22, name: "rule-tab", owner: "agent-00000001", ownerKey: ME, ownerRootKey: ME };
    const mountRow = async (props) => {
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, { ...props }));
      });
      return document.querySelector("[data-dsh-ssh-fleet-server-tab]");
    };
    const styleText = (el) => el.getAttribute("style") ?? "";

    // selected: the one rule, the full-strength blue
    let row = await mountRow({ conn: base, tone: "own", ownerAction: "jump", isActive: true });
    let style = styleText(row);
    assert.match(style, /border-bottom-width: 3px/i, "the rule's 3px slot is reserved on every tab (switching the selection moves nothing)");
    assert.match(style, /border-bottom-style: solid/i, "and the band is a solid rule");
    assert.match(style, /border-bottom-color: var\(--dsh-ssh-fleet-select-line/i, "the selected tab paints the selection rule");
    assert.match(style, /--dsh-ssh-fleet-own-bg/, "the selected own tab wears the full-strength blue");
    assert.doesNotMatch(style, /--dsh-ssh-fleet-own-dim-bg/, "not the stepped-back one");
    assert.match(row.getAttribute("aria-label"), /，正在查看/, "the selected tab says so in its accessible name");
    await act(async () => root.unmount());
    // unselected: the slot stays empty and the own fill steps back
    row = await mountRow({ conn: base, tone: "own", ownerAction: "jump", isActive: false });
    style = styleText(row);
    assert.match(style, /border-bottom-color: transparent/i, "an unselected tab keeps the rule slot empty");
    assert.match(style, /--dsh-ssh-fleet-own-dim-bg/, "an unselected own tab wears the stepped-back blue");
    assert.doesNotMatch(style, /background: var\(--dsh-ssh-fleet-own-bg\)/i, "the full-strength blue is the selected tab's alone");
    assert.doesNotMatch(row.getAttribute("aria-label"), /正在查看/, "an unselected tab does not claim to be the one being viewed");
    await act(async () => root.unmount());
    // a no-tone tab: the recede does not apply (it has no own blue to step back)
    row = await mountRow({ conn: { ...base, owner: undefined }, tone: null, isActive: false });
    assert.doesNotMatch(styleText(row), /--dsh-ssh-fleet-own-dim-bg/, "a neutral tab is not dimmed — it has no own fill to step back");
    await act(async () => root.unmount());

    // the tooltip keeps everything it always showed and adds what the marks mean
    row = await mountRow({ conn: base, tone: "own", ownerAction: "jump" });
    const title = row.getAttribute("title") ?? "";
    assert.match(title, /root@10\.0\.0\.8:22/, "the tooltip still shows the endpoint");
    assert.match(title, /底色＝归属/, "and now says what the fill means");
    assert.match(title, /下划线＝你正在查看的这一条/, "and what the rule means");
    await act(async () => root.unmount());
    // the name button carries the same compound tooltip
    row = await mountRow({ conn: { ...base, connectionId: "rule-2", restrictedHost: true, foreign: true }, tone: "other", ownerAction: "jump", foreign: true });
    const labelTitle = row.querySelector("button").getAttribute("title") ?? "";
    assert.match(labelTitle, /单会话主机/, "the single-session flag is still in the tooltip");
    assert.match(labelTitle, /未在此栏打开/, "and the not-in-this-pane note");
    assert.match(labelTitle, /下划线＝你正在查看的这一条/, "plus the mark explanation");
    await act(async () => root.unmount());

    // the one-line key to the two marks, mounted on its own
    const { TabMarkHint } = createRequire(import.meta.url)(bundle);
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(TabMarkHint));
    });
    const hint = document.querySelector("[data-dsh-ssh-fleet-tab-hint]");
    assert.ok(hint, "the panel carries its one-line key to the two marks");
    assert.match(hint.textContent, /蓝底＝本对话建立/, "it says what the blue fill means");
    assert.match(hint.textContent, /下划线＝正在查看这一条/, "and what the rule means");
    await act(async () => root.unmount());

    // the wiring lives in the panel body — pin it at the source
    const panelSource = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8");
    assert.match(panelSource, /<BorrowCard api=\{api\} viewedConnectionId=\{resolvedActiveConnectionId\} \/>/, "the borrow bar is told which connection is being looked at");
    assert.match(panelSource, /hasOwnToneTab && <TabMarkHint \/>/, "the mark key is shown when this conversation owns a connection");
  }

  console.log("panel render: OwnershipCard, DefaultTargetPickerDialog (de-textualised), ServerTabRow own/other/four-state/active, middle-click, v0.7.7 ARIA/corner-mark/serverTabAgent, tab-state legend, v0.8.1 actions menu, v0.9.1 whole-tab click + one selection rule + the recede + the mark key all passed");
} finally {
  if (root) await act(async () => root.unmount());
  dom.window.close();
  rmSync(temp, { recursive: true, force: true });
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
  else delete globalThis.navigator;
}
