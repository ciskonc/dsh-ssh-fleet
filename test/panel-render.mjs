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
// @xterm/* is aliased to inert stubs (jsdom has no canvas); react stays
// external so the test and the bundle share one React instance.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const { OwnershipCard, DefaultTargetPickerDialog, ServerTabRow, FleetSettingsGear } = createRequire(import.meta.url)(bundle);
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
      const calls = { select: [], owner: [], setDefault: [], close: [], aux: [] };
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(ServerTabRow, {
          onSelect: (id) => calls.select.push(id),
          onOwnerClick: (conn) => calls.owner.push(conn),
          onSetDefault: (id) => calls.setDefault.push(id),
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
      assert.match(styleText(row), /--dsh-ssh-fleet-own-bg/, "the fill is the theme variable, never a literal");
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
      assert.ok(byLabel(row, /设为默认连接$/), "and 设默认");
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
    // read-only tab: no close, opens here on click, keeps 设默认
    {
      const { row, calls } = await mount({ conn: { ...base, connectionId: "conn-foreign" }, tone: "other", ownerAction: "jump", foreign: true });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-foreign"), "read-only tabs carry their own class");
      assert.equal(byLabel(row, /^关闭此栏的/), undefined, "a read-only tab is not in this pane, so it has no close button");
      assert.ok(byLabel(row, /设为默认连接$/), "设默认 stays: pointing a default does not need pane membership");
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
      assert.match(styleText(row), /--dsh-ssh-fleet-own-line/, "and swaps only the active rule");
      assert.doesNotMatch(styleText(row), /background: var\(--dsh-ssh-fleet-bg,/, "the panel-coloured active fill does not leak through");
      await act(async () => root.unmount());
    }
    // a selected other tab (v0.7.6): the grey fill survives selection, the
    // native accent rule stays (no other-line override) plus a faint brighten
    {
      const { row } = await mount({ conn: { ...base, connectionId: "conn-other", owner: "agent-00000002", ownerRootKey: "session-bbbb0002" }, tone: "other", ownerAction: "jump", isActive: true });
      assert.ok(row.classList.contains("dsh-ssh-fleet-tab-active"));
      assert.match(styleText(row), /--dsh-ssh-fleet-other-bg/, "a selected other tab keeps its grey fill");
      assert.match(styleText(row), /--dsh-ssh-fleet-other-fg/, "and its grey ink");
      assert.match(styleText(row), /border-bottom: 2px solid (?:#2d6cdf|rgb\(45, 108, 223\))/i, "and keeps the native accent rule (no other-line override)");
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
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...base, agentActive: false }, tone: "own" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-own") && !row.classList.contains("dsh-ssh-fleet-tab-active-line"), "own + quiet: blue fill, no top line");
    assert.equal(row.getAttribute("data-dsh-ssh-fleet-agent-active"), null);
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...other, agentActive: true }, tone: "other" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-other") && row.classList.contains("dsh-ssh-fleet-tab-active-line"), "other + operating: grey fill AND top line");
    await act(async () => root.unmount());
    row = await mountRow({ conn: { ...other, agentActive: false }, tone: "other" });
    assert.ok(row.classList.contains("dsh-ssh-fleet-tab-other") && !row.classList.contains("dsh-ssh-fleet-tab-active-line"), "other + quiet: grey fill, no top line");
    await act(async () => root.unmount());
    row = await mountRow({ conn: base, tone: "own" });
    assert.ok(!row.classList.contains("dsh-ssh-fleet-tab-active-line"), "a row without agentActive (older service) gets no top line — never guessed");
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

  // ── 6. v0.7.6 settings gear ───────────────────────────────────────────────
  {
    let opened = 0;
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(FleetSettingsGear, { onOpen: () => { opened += 1; } }));
    });
    const gear = document.querySelector("[data-dsh-ssh-fleet-settings-gear]");
    assert.ok(gear, "the gear button renders");
    await act(async () => gear.click());
    assert.equal(opened, 1, "clicking the gear triggers the settings opener");
    await act(async () => root.unmount());
  }

  console.log("panel render: OwnershipCard, DefaultTargetPickerDialog (de-textualised), ServerTabRow own/other/four-state/active, middle-click, settings gear all passed");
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
