// Disclosure strip regression tests (test plan §11 / fixes 2a-① 2a-② and 2b).
// Three real bugs are pinned here so they can never silently return:
// ① the tab-selector / dataset camelCase pair in index.jsx (the selector was
//    rewritten by the rebrand sweep while the dataset accessors were not, so
//    the tab registration silently stopped matching);
// ② the RPC envelope mis-read: api.call() unwraps BOTH envelopes, so a strip
//    that checks `next.ok` never renders — it must look for the payload shape
//    (an object carrying a packs array);
// ③ one in-flight apply: rapid programmatic double activation must not issue
//    two disclosureSet RPCs (the shared busy flag disables the controls).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// ── 2a-① dataset camelCase contract (source-level, no DOM) ──────────────────
{
  const source = readFileSync(new URL("../src/client/index.jsx", import.meta.url), "utf8");
  const selector = source.match(/SSH_TAB_SELECTOR\s*=\s*'([^']+)'/)?.[1];
  assert.ok(selector, "index.jsx must declare SSH_TAB_SELECTOR");
  const dataName = selector.match(/\[([^=\]]+)=/)?.[1];
  assert.ok(dataName?.startsWith("data-dsh-ssh-fleet-"), `the selector must target a fleet-namespaced attribute, got: ${dataName}`);
  const camel = dataName
    .slice(5)
    .replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
  assert.match(
    source,
    new RegExp(`dataset\\.${camel}\\b`),
    `index.jsx writes the tab marker through dataset.${camel} — the selector '${selector}' and the accessor must stay a matching pair (the 2026-11-30 rebrand sweep broke exactly this)`
  );
  console.log(`disclosure-strip: tab selector/dataset pair consistent (${dataName} ↔ dataset.${camel})`);
}

// ── 2a-② / ③ jsdom render of the strip ──────────────────────────────────────
const payload = {
  disclosureEnabled: true,
  disclosureAutoRelease: false,
  coreTools: ["ssh_connect"],
  packs: [
    { id: "remote-ops", zhLabel: "远程运维", enLabel: "Remote ops", tools: ["ssh_write"], released: false },
    { id: "db", zhLabel: "数据库", enLabel: "Database", tools: ["db_query"], released: false },
    { id: "ftp", zhLabel: "文件传输", enLabel: "File transfer", tools: ["sftp_list", "scp_upload", "ftp_upload"], released: false }
  ],
  suggestion: []
};

{
  const temp = mkdtempSync(join(process.cwd(), "node_modules", ".disclosure-strip-test-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  try {
    const bundle = join(temp, "strip.cjs");
    await build({ entryPoints: ["src/client/DisclosureStrip.jsx"], outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react"], logLevel: "silent" });
    const { DisclosureStrip } = createRequire(import.meta.url)(bundle);
    const { createRoot } = await import("react-dom/client");

    // ② envelope regression: the raw double envelope must NOT render the strip.
    {
      const api = { disclosureGet: async () => ({ ok: true, value: payload }) };
      await act(async () => {
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(DisclosureStrip, { api, chatSessionId: "session-x" }));
      });
      assert.equal(
        document.querySelector("[data-dsh-ssh-fleet-disclosure]"),
        null,
        "a raw {ok,value} envelope must never render — api.call() already unwraps both envelopes, so ok-shaped data means the unwrap contract broke"
      );
      await act(async () => root.unmount());
      root = undefined;
    }

    // Unwrapped payload renders, with the mechanical anchors for CI.
    const setCalls = [];
    let releaseResolve;
    const api = {
      disclosureGet: async () => payload,
      disclosureSet: (input) => {
        setCalls.push(input);
        if (input.packs !== undefined) {
          // Only the family that was clicked flips (v0.7.2: the strip shows
          // every family's status, so the other one must stay as it was).
          const target = input.packs[0];
          const turningReleased = input.action !== "rehide";
          return new Promise((resolve) => { releaseResolve = () => resolve({ ...payload, packs: payload.packs.map((p) => (p.id === target ? { ...p, released: turningReleased } : p)) }); });
        }
        return Promise.resolve(payload);
      }
    };
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(DisclosureStrip, { api, chatSessionId: "session-x" }));
    });
    assert.ok(document.querySelector("[data-dsh-ssh-fleet-disclosure]"), "the unwrapped payload renders the strip");
    assert.ok(document.querySelector("[data-dsh-ssh-fleet-disclosure-enabled]"), "the master switch carries a stable anchor");
    assert.ok(document.querySelector("[data-dsh-ssh-fleet-disclosure-auto-release]"), "the auto-release switch carries a stable anchor");
    assert.ok(document.querySelector('[data-dsh-ssh-fleet-pack="remote-ops"]'), "every pack button carries its pack id as an anchor");
    // v0.7.2 (operator request): every chip states its current status next to
    // the action button — action words alone did not say whether a family was
    // already released.
    const stateOf = (id) => document.querySelector(`[data-dsh-ssh-fleet-pack-state="${id}"]`);
    const releaseButton = document.querySelector('[data-dsh-ssh-fleet-pack="remote-ops"]');
    assert.ok(stateOf("remote-ops") && stateOf("db"), "every pack carries a status badge anchored by pack id");
    // 0.7.3: the file-transfer family is the third chip and reads by its new name.
    const transferButton = document.querySelector('[data-dsh-ssh-fleet-pack="ftp"]');
    const transferChip = transferButton?.parentElement;
+    assert.ok(transferChip && stateOf("ftp"), "the file-transfer family renders its chip and status badge");
+    assert.match(transferChip.textContent, /文件传输/, "the chip carries the renamed label, not FTP 文件传输");
+    assert.doesNotMatch(transferChip.textContent, /FTP 文件传输/, "the old protocol-named label is gone");
+    assert.equal(stateOf("ftp").textContent, "未放行");
+    assert.equal(transferButton.textContent, "放行");
+    assert.equal(document.querySelectorAll("[data-dsh-ssh-fleet-pack-state]").length, 3, "three families render");
+    assert.match(transferButton.closest("[data-dsh-ssh-fleet-disclosure]").textContent, /远程运维[\s\S]*数据库[\s\S]*文件传输/, "the strip lists the families in pack order");
    assert.equal(stateOf("remote-ops").tagName, "SPAN", "the status is a badge, not a second button");
    assert.equal(stateOf("remote-ops").getAttribute("data-state"), "hidden", "the badge exposes the state mechanically");
    assert.equal(stateOf("remote-ops").textContent, "未放行", "a hidden family says so");
    assert.equal(releaseButton.textContent, "放行", "and the button stays the action");

    // ③ double activation: the second click lands on a disabled control.
    assert.equal(releaseButton.disabled, false);
    await act(async () => releaseButton.click());
    await act(async () => releaseButton.click());
    assert.equal(setCalls.length, 1, "an in-flight apply blocks re-entry — one click, one RPC");
    await act(async () => { releaseResolve?.(); });
    assert.equal(setCalls.length, 1);
    const releasedAfter = document.querySelector('[data-dsh-ssh-fleet-pack="remote-ops"]');
    assert.match(releasedAfter.textContent, /重新隐藏/, "the button flips to the rehide label once released");
    assert.equal(stateOf("remote-ops").getAttribute("data-state"), "released", "the badge flips with the state");
    assert.equal(stateOf("remote-ops").textContent, "已放行", "a released family says so");
    assert.equal(stateOf("db").textContent, "未放行", "the other family is untouched");

    // v0.7.4 (T11): the strict switch and the catalogue-calibre note render
    // with stable anchors; flipping the switch writes through disclosureSet
    // with the new key and nothing else.
    const strictBox = document.querySelector("[data-dsh-ssh-fleet-disclosure-strict-standalone]");
    assert.ok(strictBox, "the chat-only switch carries a stable anchor");
    assert.equal(strictBox.checked, false, "the switch defaults off (payload omits the key)");
    const note = document.querySelector("[data-dsh-ssh-fleet-disclosure-catalogue-note]");
    assert.ok(note, "the catalogue-calibre note renders with its anchor");
    assert.match(note.textContent, /目录口径/, "the note explains the catalogue calibre");
    const strictCallsBefore = setCalls.length;
    await act(async () => strictBox.click());
    assert.equal(setCalls.length, strictCallsBefore + 1, "flipping the switch issues exactly one RPC");
    assert.deepEqual(setCalls[setCalls.length - 1], { sessionId: "session-x", disclosureStrictStandalone: true }, "the RPC carries only the new key plus the session");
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
}

console.log("disclosure strip: envelope contract, anchors and single-flight apply all passed");
