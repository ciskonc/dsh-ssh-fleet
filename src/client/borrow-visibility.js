/**
 * 借用区的可见性规则（v0.9.1）—— 借用卡的两半回答两个不同的问题，
 * 不能互相顶替：
 *
 *   PENDING     = 尚未获批的申请。它还不是「生效的借用」，标签上也没有
 *                 徽标（谁都没借到东西），所以它必须留在面板级、全局可见：
 *                 藏起来就没有人能批准。
 *   PERMISSIONS = 已经生效的许可（active，或温和收回中的 revoking）。
 *                 它只属于一条连接，而且操作者只对**当前正在查看的那条
 *                 连接**有可执行的「收回」动作 —— 所以黄条只画当前连接
 *                 的生效许可。别的被借用连接仍由标签上的琥珀徽标提示
 *                 （见 ServerTabRow 的 borrowerBadge）。
 *
 * 纯函数，无 React、无 DOM：过滤规则可以被单测直接断言，界面只负责画。
 */

/** 生效中的借用许可状态：active（生效）与 revoking（温和收回中）。 */
export function isLiveBorrowPermission(entry) {
  return entry?.status === "active" || entry?.status === "revoking";
}

/**
 * 当前连接可见的生效借用许可。
 *
 * 没有当前连接（面板还没选中任何一条）时返回空：此时面板下方没有终端，
 * 「收回」按钮也无从谈起。
 */
export function visibleBorrowPermissions(permissions, viewedConnectionId) {
  const live = (Array.isArray(permissions) ? permissions : []).filter(isLiveBorrowPermission);
  if (typeof viewedConnectionId !== "string" || viewedConnectionId === "") return [];
  return live.filter((entry) => entry?.connectionId === viewedConnectionId);
}

/**
 * 借用卡一次渲染要显示的两半：待批申请（全局）与当前连接的生效许可。
 */
export function borrowRowsForConnection(book, viewedConnectionId) {
  return {
    pending: Array.isArray(book?.pending) ? book.pending : [],
    permissions: visibleBorrowPermissions(book?.permissions, viewedConnectionId)
  };
}
