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
  const { OwnershipCard, DefaultTargetPickerDialog } = createRequire(import.meta.url)(bundle);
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
    assert.match(dialog.textContent, /空闲/, "idle conversations carry an explicit marker");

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

  console.log("panel render: OwnershipCard mount/confirm/dismiss and DefaultTargetPickerDialog title/pick/cancel all passed");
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
