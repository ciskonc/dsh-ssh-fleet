// Panel error recovery (v0.8.1): a failed connection-list poll must not leave
// its "无法刷新 SSH 连接列表" bar on screen forever, AND clearing it must never
// wipe an action's own error ("转交连接拥有权失败：…" and the like). What must
// hold:
//   - the poll's failure message is shown and remembered by the store;
//   - a later successful poll clears exactly that message;
//   - an action error that replaced it is left alone;
//   - refreshConnections is wired to the poll-specific setters (source pin).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { getSshUiSnapshot, sshUiSetError, sshUiSetPollError, sshUiClearPollError } = await import("../src/client/store.js");

const LIST_ERROR = "无法刷新 SSH 连接列表：Failed to fetch";
const ACTION_ERROR = "转交连接拥有权失败：boom";

// 1. the poll fails, then recovers
sshUiSetPollError(LIST_ERROR);
assert.equal(getSshUiSnapshot().error, LIST_ERROR, "a failed poll shows its message");
sshUiClearPollError();
assert.equal(getSshUiSnapshot().error, null, "the next successful poll clears the stale bar");

// 2. an action error is never wiped by a poll recovery
sshUiSetPollError(LIST_ERROR);
sshUiSetError(ACTION_ERROR);
sshUiClearPollError();
assert.equal(getSshUiSnapshot().error, ACTION_ERROR, "an action's own error survives a poll recovery");

// 3. the action itself cleared the bar first: recovery is a no-op, never a throw
sshUiSetError(null);
sshUiClearPollError();
assert.equal(getSshUiSnapshot().error, null, "recovery after an action already cleared the bar is a no-op");

// 4. a later failure is shown again and clears again
sshUiSetPollError(LIST_ERROR);
assert.equal(getSshUiSnapshot().error, LIST_ERROR, "a later failure shows the bar again");
sshUiClearPollError();
assert.equal(getSshUiSnapshot().error, null, "and the recovery after it clears the bar");

// 5. an empty message is not an error
sshUiSetPollError("");
assert.equal(getSshUiSnapshot().error, null, "an empty poll message is not an error");

// 6. refreshConnections is wired to the poll-specific setters
// Normalise line endings first: on a Windows checkout with core.autocrlf=true
// (the CI windows-latest leg included) the working copy is CRLF, and the
// "\n}\n" function-end lookup below must not depend on that.
const panel = readFileSync(new URL("../src/client/SshPanel.jsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = panel.indexOf("async function refreshConnections(api) {");
const end = panel.indexOf("\n}\n", start);
assert.ok(start > 0 && end > start, "refreshConnections was located");
const body = panel.slice(start, end);
assert.match(body, /sshUiClearPollError\(\);/, "a successful poll clears its own stale error");
assert.match(body, /sshUiSetPollError\(t\(`无法刷新 SSH 连接列表：/, "a failed poll goes through the poll-specific setter");
assert.doesNotMatch(body, /sshUiSetError\(/, "the poll no longer writes through the generic error setter");
const storeImport = panel.match(/import \{[^}]*\} from "\.\/store\.js";/)?.[0] ?? "";
assert.match(storeImport, /\bsshUiSetPollError\b/, "sshUiSetPollError is imported from the store");
assert.match(storeImport, /\bsshUiClearPollError\b/, "sshUiClearPollError is imported from the store");

console.log("panel error recovery: poll failure shown, recovery clears only the poll's own bar, action errors survive, refreshConnections wired — all passed");
