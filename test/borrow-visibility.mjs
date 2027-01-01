/**
 * 借用区的可见性规则（v0.9.1）—— the yellow borrow bar used to paint EVERY
 * live borrow permission in the panel, no matter which connection the operator
 * was looking at. Two consequences the operator actually felt:
 *   - the same fact was shown twice (the amber badge on the tab AND the bar
 *     below it), so the panel looked like it was nagging about the same borrow
 *     twice;
 *   - the bar did not move with the selection — it stayed there when another
 *     tab was opened, so "who is borrowing what" was impossible to read off
 *     the connection on screen.
 *
 * The rule now:
 *   PENDING     stays panel-wide. A request is not a grant yet and has no
 *                badge on any tab, so hiding it would leave nobody to
 *                approve it.
 *   PERMISSIONS (active / revoking) are shown for the connection being looked
 *                at ONLY. The other borrowed connections keep their amber tab
 *                badge, which is where "who borrowed it" belongs.
 *
 * Pure functions, no React and no DOM — the panel only draws what these
 * return.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { borrowRowsForConnection, isLiveBorrowPermission, visibleBorrowPermissions } from "../src/client/borrow-visibility.js";

const CONN_A = "conn-aaaa0001";
const CONN_B = "conn-bbbb0002";

/** A book with two connections, each borrowed, plus a pending request. */
function makeBook() {
  return {
    pending: [
      { agentKey: "agent-pending01", agentLabel: "pending-a", connectionId: CONN_A, commandDigest: "ls" },
      { agentKey: "agent-pending02", agentLabel: "pending-b", connectionId: CONN_B, commandDigest: "pwd" }
    ],
    permissions: [
      { agentKey: "agent-borrow01", agentLabel: "borrow-a", connectionId: CONN_A, status: "active" },
      { agentKey: "agent-borrow02", agentLabel: "borrow-b", connectionId: CONN_B, status: "active" },
      { agentKey: "agent-revoke01", agentLabel: "revoke-a", connectionId: CONN_A, status: "revoking" },
      { agentKey: "agent-revoke02", agentLabel: "revoke-b", connectionId: CONN_B, status: "revoking" },
      // Not live any more: a grant that was revoked and a request that is
      // still waiting. Neither may reach the bar.
      { agentKey: "agent-gone01", agentLabel: "gone", connectionId: CONN_A, status: "revoked" },
      { agentKey: "agent-wait01", agentLabel: "waiting", connectionId: CONN_A, status: "pending" }
    ]
  };
}

test("B1: 只有当前连接的生效许可可见（别人的借用不在黄条里）", () => {
  const book = makeBook();
  const visible = visibleBorrowPermissions(book.permissions, CONN_A);
  assert.deepEqual(visible.map((entry) => entry.agentKey), ["agent-borrow01", "agent-revoke01"], "连接 A 的黄条只有 A 自己的生效许可与收回中的那条");
  assert.ok(visible.every((entry) => entry.connectionId === CONN_A), "没有别的连接的条目混进来");
  assert.ok(!visible.some((entry) => entry.agentKey === "agent-borrow02"), "连接 B 的生效借用不画在连接 A 的黄条里");
  // 切到另一条标签 → 黄条跟着换一条。
  const other = visibleBorrowPermissions(book.permissions, CONN_B);
  assert.deepEqual(other.map((entry) => entry.agentKey), ["agent-borrow02", "agent-revoke02"], "切到 B 之后画的是 B 的那两条");
});

test("B2: 没有当前连接时黄条为空（面板下方没有终端，无从收回）", () => {
  const book = makeBook();
  assert.deepEqual(visibleBorrowPermissions(book.permissions, null), [], "没有选中连接 → 什么都不画");
  assert.deepEqual(visibleBorrowPermissions(book.permissions, ""), [], "空字符串同样什么都不画");
  assert.deepEqual(visibleBorrowPermissions(book.permissions, undefined), [], "未定义同样什么都不画");
  assert.deepEqual(visibleBorrowPermissions(book.permissions, "conn-not-here"), [], "一个不在面板里的连接 id 也不会凭空画出黄条");
});

test("B3: 待批申请全局可见 —— 藏起来就没有人能批准", () => {
  const book = makeBook();
  const rows = borrowRowsForConnection(book, CONN_A);
  assert.equal(rows.pending.length, 2, "两条待批申请都在，与当前看的是哪条连接无关");
  assert.ok(rows.pending.some((entry) => entry.connectionId === CONN_B), "别的连接上的待批申请同样在（它还没有徽标，藏了就没人批）");
  // 换一条连接、或者根本没有当前连接，待批申请都不受影响。
  assert.equal(borrowRowsForConnection(book, CONN_B).pending.length, 2);
  assert.equal(borrowRowsForConnection(book, null).pending.length, 2);
  assert.equal(borrowRowsForConnection(book, null).permissions.length, 0, "只是黄条没了，待批还在");
});

test("B4: 收回中（revoking）的许可保留 —— 它还没收干净", () => {
  const book = makeBook();
  const visible = visibleBorrowPermissions(book.permissions, CONN_A);
  const revoking = visible.find((entry) => entry.status === "revoking");
  assert.ok(revoking, "收回中的那条仍然画出（它还有在途操作在跑）");
  assert.equal(revoking.agentKey, "agent-revoke01");
  // 已失效与待批的许可状态永远不进黄条。
  assert.ok(!visible.some((entry) => entry.status === "revoked"));
  assert.ok(!visible.some((entry) => entry.status === "pending"));
  assert.equal(isLiveBorrowPermission({ status: "active" }), true);
  assert.equal(isLiveBorrowPermission({ status: "revoking" }), true);
  assert.equal(isLiveBorrowPermission({ status: "revoked" }), false);
  assert.equal(isLiveBorrowPermission({ status: "pending" }), false);
  assert.equal(isLiveBorrowPermission(undefined), false);
  assert.equal(isLiveBorrowPermission({}), false);
});

test("B5: 坏输入不炸（面板不能因为一条脏记录白屏）", () => {
  assert.deepEqual(visibleBorrowPermissions(undefined, CONN_A), []);
  assert.deepEqual(visibleBorrowPermissions(null, CONN_A), []);
  assert.deepEqual(visibleBorrowPermissions("not-an-array", CONN_A), []);
  assert.deepEqual(visibleBorrowPermissions([null, undefined, {}], CONN_A), []);
  assert.deepEqual(borrowRowsForConnection(undefined, CONN_A), { pending: [], permissions: [] });
  assert.deepEqual(borrowRowsForConnection({}, CONN_A), { pending: [], permissions: [] });
});
