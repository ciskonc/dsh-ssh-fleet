/**
 * The SSH workspace: connection toolbar, inner tabs (terminal / files /
 * tunnels / snippets / database) and the dialogs. It is the shared INNER
 * content rendered by one host:
 *
 * - `SshSidebarBody.jsx` — a body of the official right-Sidebar tab
 *   (`sidebar.right.pane.tab`), which owns width, split and fullscreen.
 *
 * The workspace itself owns no outer geometry. Terminals are keep-alive:
 * unmounting a view (tab switch, sidebar collapse, chat switch) never
 * disposes the xterm instance, so remounting restores the full scrollback
 * while the host replays output buffered in the meantime.
 */
import * as React from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { OutputHighlightAddon } from "./terminal-display/addon.js";
import { TerminalAppearanceButton } from "./terminal-display/TerminalAppearanceButton.jsx";
import { getDisplaySettings, subscribeDisplaySettings } from "./terminal-display/settings.js";
import { terminalTheme, subscribeHostTheme, getHostTheme } from "./terminal-display/theme.js";
import { isMacPlatform, runFind, searchResultLabel, searchShortcutLabel, searchShortcutMatches } from "./terminal-search.js";
import { XTERM_CSS } from "./xterm-css.js";
import { getSshUiSnapshot, useSshUi, sshUiClearPollError, sshUiSetActiveConnection, sshUiSetBusy, sshUiSetConnections, sshUiSetError, sshUiSetFeatures, sshUiAnnounceAgentConnections, sshUiSetBorrowBook, sshUiSetOwnershipPending, sshUiSetPollError } from "./store.js";
import { IconRobot16 } from "./IconRobot16.jsx";
import { SshFiles } from "./SshFiles.jsx";
import { SshTunnels } from "./SshTunnels.jsx";
import { SshDatabase } from "./SshDatabase.jsx";
import { SshLogs } from "./SshLogs.jsx";
import { privateKeyProblem } from "./pemkey.js";
import { availableCommandSnippets, expandSnippet, loadCommandSnippets, matchingCommandSnippets, saveCommandSnippets, searchCommandSnippets, snippetParameters } from "./command-snippets.js";
import { createTerminalPool } from "./terminal-pool.js";
import { createTerminalThemeWatcher } from "./terminal-theme.js";
import { clampFontSize, createWheelZoom, loadTerminalFontSize, saveTerminalFontSize } from "./terminal-zoom.js";
import { pickDefaultTarget } from "./default-target.js";
import { NEUTRAL_LINE, SELECTION_LINE, ownershipTone, ownershipThemeVariables } from "./ownership-tone.js";
import { visibleBorrowPermissions } from "./borrow-visibility.js";
import { TIER_ORDER, execPolicyLabel, execPolicyLooseningDetail } from "./exec-policy-ui.js";
import {
  DEFAULT_VIEW_ID,
  adoptIntoView,
  adoptRecoveredIntoView,
  bindViewSession,
  claimPendingOpens,
  closeInView,
  foreignPaneConnections,
  forgetView,
  hideForeignInView,
  openInView,
  paneForeignRevision,
  paneOpenRequestsRevision,
  reconcileViews,
  resolvePaneActiveConnection,
  revealInView,
  stripRows,
  subscribePaneSessions,
  visiblePaneConnections,
  viewSession
} from "./pane-selection.js";
import { t } from "../i18n/core.js";
import { useLanguage } from "./locale.js";

const { useEffect, useRef, useState, useSyncExternalStore, Component } = React;

/** Error boundary so a crash in one tab (Files/Tunnels) never closes the panel. */
class TabErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    console.error("[dsh-ssh-fleet] tab crashed:", error);
  }
  render() {
    if (this.state.error) {
      return React.createElement("div", {
        style: { margin: "auto", padding: 16, fontSize: 12, color: "#f85149", textAlign: "center" }
      }, t(`此页签出错：${this.state.error?.message ?? String(this.state.error)}`));
    }
    return this.props.children;
  }
}

let stylesInjected = false;

/**
 * Workspace button visuals that need real pseudo-classes (hover/active on the
 * add-server button) and therefore cannot live in inline style objects. Kept
 * class-scoped and plugin-prefixed; only colors/borders live here — geometry
 * stays with the inline styles so the two cannot drift.
 */
const PANEL_CSS = `
.dsh-ssh-fleet-policy-chip {
  transition: opacity .18s ease, background .18s ease, padding .15s ease;
}
.dsh-ssh-fleet-policy-chip:hover,
.dsh-ssh-fleet-policy-chip:focus-visible {
  opacity: 1 !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ssh-fleet-policy-chip { transition: none; }
}
.dsh-ssh-fleet-add-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px solid rgba(45, 108, 223, 0.55);
  background: rgba(45, 108, 223, 0.14);
  color: #7fb0f5;
  border-radius: 6px;
  cursor: pointer;
  font-weight: 550;
  line-height: 1;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.dsh-ssh-fleet-add-btn:hover {
  background: #2d6cdf;
  border-color: #2d6cdf;
  color: #fff;
}
.dsh-ssh-fleet-add-btn:active {
  background: #255cba;
  border-color: #255cba;
  color: #fff;
}
.dsh-ssh-fleet-tab {
  position: relative;
}
.dsh-ssh-fleet-tab-active-line::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--dsh-ssh-fleet-neutral-line, #ffffff);
  pointer-events: none;
}
.dsh-ssh-fleet-tab-own.dsh-ssh-fleet-tab-active-line::before {
  background: var(--dsh-ssh-fleet-own-active-line, #ffffff);
}
.dsh-ssh-fleet-tab-other.dsh-ssh-fleet-tab-active-line::before {
  background: var(--dsh-ssh-fleet-other-active-line, #111827);
}
.dsh-ssh-fleet-tab-more {
  background: transparent;
}
/* Kept: a faint green wash under the pin. Decoration only — the SHAPE
   (pin vs three dots) and the aria-label carry the meaning, so nothing is
   lost if the wash is hard to see on an own-blue or other-grey tab. */
.dsh-ssh-fleet-tab-more-kept {
  background: rgba(5, 150, 105, 0.18);
}
.dsh-ssh-fleet-tab-more:hover,
.dsh-ssh-fleet-tab-more:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.18));
}
.dsh-ssh-fleet-tab-menu-item:hover,
.dsh-ssh-fleet-tab-menu-item:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
}
`;

/**
 * v0.7.7: the terminal pane a SELECTED server tab's aria-controls points at.
 * Only the selected tab carries aria-controls — the pane area renders the
 * active connection's pane alone, so an unselected tab would point at nothing.
 */
const serverTabPanelId = (connectionId) => `dsh-ssh-fleet-tabpanel-${connectionId}`;

/**
 * Inject the xterm stylesheet and the workspace button styles once. Neither
 * carries outer-geometry rules: outer geometry (placement, width, split)
 * belongs to the Sidebar host.
 */
function ensureStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.textContent = XTERM_CSS + PANEL_CSS;
  document.head.appendChild(style);
  ensureTerminalThemeWatcher();
}

/**
 * Keep-alive pool for this workspace's terminals, keyed by host SSH session
 * id. The official Sidebar draws only the ACTIVE tab's body, so switching to
 * the Files tab (or closing the SSH tab, or switching chats) unmounts every
 * XtermView; the pool keeps each xterm instance — and with it the scrollback —
 * alive across those unmounts. Host-side, output written while no view is
 * attached accumulates in the session buffer and is replayed on re-attach.
 */
/**
 * One zoom level for the whole workspace: every pooled terminal shares the
 * font size, loaded once and persisted on change. Mounted views register a
 * refit so the PTY columns/rows follow the new glyph size.
 */
let terminalFontSize = loadTerminalFontSize();
const terminalFontSizeListeners = new Set();

function applyTerminalFontSize(size) {
  const next = clampFontSize(size);
  if (next === terminalFontSize) return;
  terminalFontSize = next;
  saveTerminalFontSize(next);
  terminalPool.forEachTerm((term) => { term.options.fontSize = next; });
  for (const listener of terminalFontSizeListeners) listener();
}

const terminalPool = createTerminalPool({
  create: () => {
    const term = new Terminal({
      cursorBlink: true,
      fontSize: terminalFontSize,
      // The CJK faces come after the ASCII ones: the primary font still
      // provides the cell metrics, and a Chinese character can now be drawn
      // by a face that has the glyph. This lowers the odds of a missing
      // glyph on a machine without a CJK fallback; it cannot remove them
      // (a character no installed font covers still renders as a box).
      fontFamily: 'Menlo, Monaco, "Courier New", "Cascadia Mono", "Microsoft YaHei", "Noto Sans SC", "PingFang SC", "Noto Sans Mono CJK SC", monospace',
      scrollback: 5000,
      // The search addon's match HIGHLIGHTS are gated behind this flag; the
      // search itself still works, but without it every find throws
      // "proposed API" and the reader sees no matches at all.
      allowProposedApi: true,
      // Some remote commands produce LF-only text. Treat it as a normal
      // terminal newline so rows do not continue at the previous column.
      convertEol: true,
      theme: terminalTheme(getDisplaySettings().theme, getDisplaySettings().backgrounds)
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // One SearchAddon per terminal: it searches the live scrollback (the
    // session's own history), so a view can be attached and detached freely.
    const search = new SearchAddon();
    term.loadAddon(search);
    term.loadAddon(new OutputHighlightAddon());
    return { term, fit, search };
  },
  max: 8
});

let stopTerminalThemeWatcher = null;

function ensureTerminalThemeWatcher() {
  if (stopTerminalThemeWatcher !== null || typeof document === "undefined") return;
  stopTerminalThemeWatcher = createTerminalThemeWatcher({
    // Host changes only affect the surrounding UI. Each terminal follows
    // the explicit display preference through its addon subscription.
    apply: applyWorkspaceTheme
  });
}

function applyWorkspaceTheme(theme) {
  const light = theme.background === "#f7f8fa";
  const colors = light
    ? { bg: "#f7f8fa", surface: "#ffffff", input: "#ffffff", border: "#d9dee7", text: "#1d2128", muted: "#667085", tab: "#eef1f5", workingBorder: "#059669", workingBg: "rgba(5, 150, 105, 0.08)" }
    : { bg: "#101418", surface: "#161b21", input: "#101418", border: "#3a414b", text: "#d7dbe2", muted: "#8b93a1", tab: "#1a1f26", workingBorder: "#34d399", workingBg: "rgba(52, 211, 153, 0.10)" };
  for (const [name, value] of Object.entries(colors)) document.documentElement.style.setProperty(`--dsh-ssh-fleet-${name}`, value);
  // v0.7.3: the ownership variables ride the same switch — own's colours and
  // other's badge stroke (see ownership-tone.js). Own's values are host
  // static-blue steps with a literal fallback, so the panel follows the host
  // palette without hard-coding a hex here.
  for (const [name, value] of ownershipThemeVariables(light ? "light" : "dark")) {
    document.documentElement.style.setProperty(name, value);
  }
  // v0.7.7: the neutral top line (a no-tone tab's agent-active rule) rides the
  // same switch too, per theme so it always stands off the neutral tab fill.
  document.documentElement.style.setProperty("--dsh-ssh-fleet-neutral-line", NEUTRAL_LINE[light ? "light" : "dark"]);
  // v0.9.1: the SELECTION rule (the bright line under the tab being looked
  // at) rides the same switch: one colour for every tab, per theme, so the
  // selection axis never has to be read off a per-tone hue.
  document.documentElement.style.setProperty("--dsh-ssh-fleet-select-line", SELECTION_LINE[light ? "light" : "dark"]);
}

/** One xterm view bound to one host session via long-poll reads / stream push. */
function XtermView({ api, sessionId, connectionId }) {
  const containerRef = useRef(null);
  const searchInputRef = useRef(null);
  /** The pooled entry (terminal + addons) this mount attached to. */
  const entryRef = useRef(null);
  const [closed, setClosed] = useState(() => terminalPool.get(sessionId)?.closed ?? false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState(null);
  // True while the viewport sits above the latest output — the only moment a
  // "jump to bottom" affordance is worth showing.
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    ensureStyles();
    const container = containerRef.current;
    if (!container) return undefined;
    const owner = { sessionId };
    const entry = terminalPool.acquire(sessionId, owner);
    entryRef.current = entry;
    const term = entry.term;
    const fit = entry.fit;

    // (Re)attach: a pooled terminal keeps its DOM element — move it into this
    // mount's container instead of opening it a second time. xterm's open()
    // early-returns once opened, so the re-parent plus a full refresh is what
    // actually redraws it at the new size.
    if (entry.reused && term.element) {
      if (term.element.parentElement !== container) container.appendChild(term.element);
      try { term.refresh(0, Math.max(0, term.rows - 1)); } catch {}
    } else {
      term.open(container);
    }

    // Scroll watcher for the jump-to-bottom button: visible only while the
    // viewport is scrolled above the latest output (autoscroll on new data
    // and manual scrolling both land here via onScroll / the scroll event).
    const viewport = container.querySelector(".xterm-viewport");
    const updateJump = () => {
      if (!viewport) { setShowJump(false); return; }
      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      setShowJump(distFromBottom > 8);
    };
    viewport?.addEventListener("scroll", updateJump, { passive: true });
    const scrollSubscription = term.onScroll(updateJump);
    updateJump();

    let alive = true;
    let writing = false;
    let pendingInput = "";
    const MAX_PENDING_INPUT = 64 * 1024;

    const flushInput = () => {
      if (!alive || writing || pendingInput.length === 0) return;
      const data = pendingInput;
      pendingInput = "";
      writing = true;
      api.write(sessionId, data).catch(() => {}).finally(() => {
        writing = false;
        flushInput();
      });
    };

    const onData = (data) => {
      // A stalled transport gets one bounded buffer, rather than an unbounded
      // promise chain. Input after close is discarded and never replayed.
      if (!alive) return;
      if (pendingInput.length + data.length > MAX_PENDING_INPUT) return;
      pendingInput += data;
      flushInput();
    };
    const inputSubscription = term.onData(onData);

    // Search runs over this terminal's live scrollback via the addon; the
    // pane only adds the bar, the count and the keyboard path. Ctrl/Cmd+F is
    // caught before xterm sees it (and before the browser's own find opens).
    const search = entry.search;
    const resultsSubscription = search?.onDidChangeResults?.((value) => {
      if (alive) setSearchResults(value);
    });
    const isMac = isMacPlatform(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent);
    const onKeyDown = (event) => {
      if (!searchShortcutMatches(event, isMac)) return;
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(true);
      setTimeout(() => searchInputRef.current?.focus(), 0);
    };
    container.addEventListener("keydown", onKeyDown, true);

    // Ctrl+wheel / trackpad pinch zooms the font. Caught on the container in
    // the capture phase so xterm's viewport never scrolls on it, and with
    // preventDefault so the browser's page zoom stays out of it.
    const wheelZoom = createWheelZoom();
    const onWheel = (event) => {
      const step = wheelZoom(event);
      if (step === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (step !== 0) applyTerminalFontSize(terminalFontSize + step);
    };
    container.addEventListener("wheel", onWheel, { capture: true, passive: false });

    // Copy-on-select, terminal-emulator style. Selection changes fire
    // continuously during a drag, so settle briefly before copying; a cleared
    // selection never copies, so unrelated clicks cannot overwrite the
    // clipboard. Silent when the clipboard is unavailable — the selection is
    // still on screen to copy by hand.
    let copyTimer = null;
    const selectionSubscription = term.onSelectionChange(() => {
      if (copyTimer !== null) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (!alive || !term.hasSelection()) return;
        const text = term.getSelection();
        if (text) { try { globalThis.navigator?.clipboard?.writeText?.(text)?.catch?.(() => {}); } catch {} }
      }, 180);
    });

    const controller = new AbortController();
    const NO_SESSION_NOTICE = t(`\r\n\x1b[31m[终端会话已失效：DSH 服务已重启或该连接已关闭。请到 设置 → SSH 资源 重新连接]\x1b[0m\r\n`);
    const exitNotice = (exit) => {
      const message = exit.reason === "transport-lost" ? t("SSH 连接中断，原终端已结束。请打开新终端。")
        : exit.reason === "channel-closed" || exit.reason === "channel-error" ? t("终端通道关闭，远端未返回退出状态。")
        : exit.reason === "operator-close" ? t("终端已关闭。")
        : exit.reason === "remote-signal" ? t("远端终端被信号终止。")
        : t(`远端终端已退出（退出码 ${exit.code}）。`);
      return `\r\n\x1b[90m[${message}]\x1b[0m\r\n`;
    };
    const markClosed = () => {
      // The closed flag belongs to the session, not this mount: a remount
      // (tab switch back, sidebar reopen) must not reset it.
      terminalPool.setClosed(sessionId, true);
      setClosed(true);
    };
    const showItem = ({ data, exit, startOffset, offset }) => {
      const fresh = entry.consume(data ?? "", startOffset, offset);
      if (fresh) term.write(fresh);
      if (exit !== null) {
        markClosed();
        term.write(exitNotice(exit));
        return true;
      }
      return false;
    };

    const backoff = async (steps) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(4000, 500 * 2 ** steps)));
    };

    // Preferred path: host push over the Gateway WebSocket mux (typert
    // mode:'stream'). The keepalive heartbeat resets the error backoff, so a
    // quiet-but-alive terminal never degrades into retries.
    const streamLoop = async () => {
      let errorBackoff = 0;
      while (alive) {
        const stream = await api.streamTerminal(sessionId, controller.signal, entry.offset);
        if (!stream) return false;
        try {
          for await (const item of stream) {
            if (!alive) return true;
            errorBackoff = 0;
            if (showItem(item)) return true;
          }
          // Generator ended without an exit item: the mux dropped the stream
          // (host reload, network blip). Back off, then resubscribe — output
          // written meanwhile is buffered host-side and delivered on attach.
        } catch (error) {
          if (!alive) return true;
          if (error?.code === "no-session") {
            // The host restarted or the connection was closed server-side.
            // Without this notice the pane freezes on stale output and it
            // looks like agent commands stopped being echoed.
            markClosed();
            term.write(NO_SESSION_NOTICE);
            return true;
          }
        }
        if (!alive) return true;
        await backoff(errorBackoff++);
      }
      return true;
    };

    // Fallback path: the original 300ms long-poll, kept for hosts/carriers
    // without the stream mux.
    const pollLoop = async () => {
      let errorBackoff = 0;
      while (alive) {
        try {
          const { data, exit, startOffset, offset } = await api.read(sessionId, 300, entry.offset);
          if (!alive) return;
          errorBackoff = 0;
          if (showItem({ data, exit, startOffset, offset })) return;
        } catch (error) {
          if (!alive) return;
          if (error?.code === "no-session") {
            markClosed();
            term.write(NO_SESSION_NOTICE);
            return;
          }
          // Back off so a dead transport cannot become a tight retry loop.
          await backoff(errorBackoff++);
        }
      }
    };

    const loop = async () => {
      const handled = await streamLoop();
      if (handled || !alive) return;
      await pollLoop();
    };
    loop();

    // Refit whenever the container gets a new box: sidebar drag-resize,
    // fullscreen switch, tab re-activation, server-tab switch — and the first
    // observe after a remount, which is what restores correct dimensions when
    // the terminal returns while the sidebar changed size while hidden.
    let lastCols = 0;
    let lastRows = 0;
    const fitNow = () => {
      if (!alive) return;
      try {
        fit.fit();
        if (term.cols > 0 && term.rows > 0 && (term.cols !== lastCols || term.rows !== lastRows)) {
          lastCols = term.cols;
          lastRows = term.rows;
          api.resize(sessionId, term.cols, term.rows).catch(() => {});
        }
      } catch {}
    };
    const raf = requestAnimationFrame(fitNow);
    const resizeObserver = new ResizeObserver(fitNow);
    resizeObserver.observe(container);
    // A font-size change leaves the container box as it was, so the
    // ResizeObserver stays silent — refit explicitly to resync the PTY grid.
    terminalFontSizeListeners.add(fitNow);

    return () => {
      alive = false;
      controller.abort();
      cancelAnimationFrame(raf);
      pendingInput = "";
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("wheel", onWheel, true);
      terminalFontSizeListeners.delete(fitNow);
      if (copyTimer !== null) clearTimeout(copyTimer);
      selectionSubscription.dispose();
      resultsSubscription?.dispose?.();
      search?.clearDecorations?.();
      entryRef.current = null;
      setSearchOpen(false);
      resizeObserver.disconnect();
      viewport?.removeEventListener("scroll", updateJump);
      scrollSubscription?.dispose?.();
      inputSubscription.dispose();
      // Detach only — the pooled terminal (and its scrollback) survives this
      // unmount. Connections are host-side and are not touched here either.
      terminalPool.release(sessionId, owner);
    };
  }, [sessionId, connectionId, api]);

  const runSearch = (backwards) => {
    const search = entryRef.current?.search;
    if (search === undefined || query.trim() === "") return;
    runFind(search, query, { backwards, warn: console.warn });
  };
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchResults(null);
    entryRef.current?.search?.clearDecorations?.();
    containerRef.current?.parentElement?.querySelector("textarea")?.focus?.();
  };

  return (
    <div style={panelStyles.xtermHost}>
      <div style={panelStyles.xtermWrap} ref={containerRef} data-closed={closed || undefined} />
      {/* The shortcut alone is not discoverable: this button is the visible
          entry point, and its tooltip teaches the keyboard path. */}
      {/* Jump-to-bottom, DSH-session-style floating chevron: only appears
          while the view is scrolled above the latest output. */}
      {showJump && (
        <button
          type="button"
          onClick={() => {
            entryRef.current?.term?.scrollToBottom();
            setShowJump(false);
          }}
          style={panelStyles.jumpFab}
          title={t("滚动到底部（最新输出）")}
          aria-label={t("滚动到底部（最新输出）")}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {!searchOpen && (
        <button
          type="button"
          onClick={() => {
            setSearchOpen(true);
            setTimeout(() => searchInputRef.current?.focus(), 0);
          }}
          style={panelStyles.searchOpenBtn}
          title={t(`在终端里查找（${searchShortcutLabel(isMacPlatform(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent))}）`)}
          aria-label={t("在终端里查找")}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10 10L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {searchOpen && (
        <div style={panelStyles.searchBar}>
          <input
            ref={searchInputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              const text = event.target.value.trim();
              const search = entryRef.current?.search;
              if (text !== "" && search !== undefined) runFind(search, text, { warn: console.warn });
              else {
                setSearchResults(null);
                entryRef.current?.search?.clearDecorations?.();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); runSearch(event.shiftKey); }
              else if (event.key === "Escape") { event.preventDefault(); closeSearch(); }
            }}
            placeholder={t("在终端里查找…")}
            aria-label={t("在终端里查找")}
            style={panelStyles.searchInput}
          />
          <span style={panelStyles.searchCount} aria-live="polite">{searchResultLabel(searchResults, query)}</span>
          <button type="button" onClick={() => runSearch(true)} style={panelStyles.searchBtn} title={t("上一个匹配 (Shift+Enter)")}>↑</button>
          <button type="button" onClick={() => runSearch(false)} style={panelStyles.searchBtn} title={t("下一个匹配 (Enter)")}>↓</button>
          <button type="button" onClick={closeSearch} style={panelStyles.searchBtn} title={t("关闭 (Esc)")}>×</button>
        </div>
      )}
    </div>
  );
}

function ConnectDialog({ api, credentials, onClose, onConnected }) {
  const [form, setForm] = useState({
    name: "",
    host: "",
    port: "22",
    username: "root",
    authKind: "password",
    credentialId: "",
    password: "",
    privateKey: "",
    passphrase: ""
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [keyFileName, setKeyFileName] = useState(null);
  const [profiles, setProfiles] = useState([]);
  const [sharedCredentials, setSharedCredentials] = useState([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const profilePickerRef = useRef(null);
  // Off by default: joining a live connection makes this pane share that
  // connection's single shell, so both panes would mirror each other and the
  // operator could not work in them independently. Opting in is for deliberately
  // watching the agent in the same shell.
  const [reuseExisting, setReuseExisting] = useState(false);
  const keyFileInputRef = useRef(null);
  const [showProxyJump, setShowProxyJump] = useState(false);
  const [proxyJumps, setProxyJumps] = useState([]);

  useEffect(() => {
    let alive = true;
    Promise.all([api.profileList(), api.credentialList?.() ?? { credentials: [] }]).then(([profileResult, credentialResult]) => {
      if (!alive) return;
      setProfiles(profileResult.profiles);
      setSharedCredentials(credentialResult.credentials ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [api]);

  useEffect(() => {
    const dismiss = (event) => {
      if (profilePickerRef.current && !profilePickerRef.current.contains(event.target)) profilePickerRef.current.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);

  const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));

  const addProxyJump = () => setProxyJumps((hops) => [...hops, { profileId: "" }]);
  const removeProxyJump = (index) => {
    setProxyJumps((hops) => hops.filter((_, i) => i !== index));
  };
  const updateProxyJump = (index, key, value) => {
    setProxyJumps((hops) => hops.map((hop, i) => i === index ? { ...hop, [key]: value } : hop));
  };

  const submit = async () => {
    // Temporary connections carry the key inline: reject a truncated or
    // empty-shell paste up front instead of surfacing it as a bare auth
    // failure 20 seconds later. Saved profiles keep their keys server-side.
    if (proxyJumps.some((hop) => !hop.profileId)) {
      setError(t("请选择每台跳板服务器"));
      return;
    }
    if (!selectedProfileId && !form.credentialId) {
      for (const secret of [form.privateKey]) {
        const problem = privateKeyProblem(secret, form.passphrase);
        if (problem) {
          setError(problem);
          return;
        }
      }
    }
    setBusy(true);
    setError(null);
    sshUiSetError(null);
    setStatus(t("正在连接服务器，最多需要 20 秒…"));
    try {
      const connection = selectedProfileId
        ? await api.profileConnect({ profileId: selectedProfileId, readyTimeout: 15000, retries: 0, reuseExisting: reuseExisting && proxyJumps.length === 0, ...(proxyJumps.length > 0 ? { proxyJumpProfileIds: proxyJumps.map((hop) => hop.profileId) } : {}) })
        : await api.connect({
            host: form.host.trim(),
            port: Number(form.port) || 22,
            username: form.username.trim(),
            ...(form.credentialId
              ? { credentialId: form.credentialId }
              : { auth: form.authKind === "password"
                ? { kind: "password", password: form.password }
                : { kind: "key", privateKey: form.privateKey, ...(form.passphrase ? { passphrase: form.passphrase } : {}) } }),
            name: form.name.trim() || undefined,
            ...(proxyJumps.length > 0 ? { proxyJumpProfileIds: proxyJumps.map((hop) => hop.profileId) } : {})
          });
      // The service returns a live connection, but it is not useful to the
      // panel until it becomes the active record.  Without this, a successful
      // connect looked exactly like "No connections" to the user.
      onConnected?.(connection.connectionId);
      await refreshConnections(api);
      // The panel is a terminal, not merely a connection list: open the PTY
      // immediately so a successful connection is ready to use at once.
      try {
        await api.openSession(connection.connectionId, 100, 30);
        await refreshConnections(api);
      } catch (sessionError) {
        sshUiSetError(t(`已连接，但无法自动打开终端：${sessionError?.message ?? String(sessionError)}`));
      }
      setStatus(null);
      onClose();
    } catch (err) {
      const message = err?.message ?? String(err);
      setError(message);
      sshUiSetError(message);
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  /** Save the temporary form as a durable SSH resource, then connect via it. */
  const submitSaveAndConnect = async () => {
    if (!credentials) {
      setError(t("当前 DSH 未提供凭据服务，不能安全保存 SSH 认证信息"));
      return;
    }
    if (!form.name.trim() || !form.host.trim() || !form.username.trim()) {
      setError(t("请填写名称、主机和用户名（名称会用于保存的资源）"));
      return;
    }
    if (form.authKind === "password" && !form.password) {
      setError(t("请输入密码后再保存并连接"));
      return;
    }
    if (proxyJumps.some((hop) => !hop.profileId)) {
      setError(t("请选择每台跳板服务器"));
      return;
    }
    if (form.authKind === "key") {
      const problem = privateKeyProblem(form.privateKey, form.passphrase);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    sshUiSetError(null);
    setStatus(t("正在保存并连接…"));
    try {
      const saved = await api.profileSave({
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim(),
        authKind: form.authKind,
        hostKeyMode: "accept-new",
        groupId: null,
        proxyJump: proxyJumps.map((hop) => ({ profileId: hop.profileId }))
      });
      const primaryRef = form.authKind === "password" ? saved.credentialRefs.password : saved.credentialRefs.privateKey;
      const secret = form.authKind === "password" ? form.password : form.privateKey;
      if (secret) {
        const response = await credentials.set(primaryRef, secret);
        if (response && !response.ok) throw new Error(response.error?.message ?? t("无法保存凭据"));
      }
      if (form.authKind === "key" && form.passphrase) {
        const response = await credentials.set(saved.credentialRefs.passphrase, form.passphrase);
        if (response && !response.ok) throw new Error(response.error?.message ?? t("无法保存私钥口令"));
      }
      // profileSave returns { profile: { profileId, ... }, credentialRefs }.
      const profileId = saved?.profile?.profileId;
      if (!profileId) throw new Error(t("保存资源后未能取得 profileId"));
      const connection = await api.profileConnect({ profileId, readyTimeout: 15000, retries: 0 });
      onConnected?.(connection.connectionId);
      await refreshConnections(api);
      try {
        await api.openSession(connection.connectionId, 100, 30);
        await refreshConnections(api);
      } catch (sessionError) {
        sshUiSetError(t(`已连接，但无法自动打开终端：${sessionError?.message ?? String(sessionError)}`));
      }
      setStatus(null);
      onClose();
    } catch (cause) {
      const message = cause?.message ?? String(cause);
      setError(message);
      sshUiSetError(message);
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const importPrivateKey = async (event) => {
    const file = event.target.files?.[0];
    // Reset first so importing the same file again still triggers change.
    event.target.value = "";
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setError(t("私钥文件不能超过 1 MB"));
      return;
    }
    try {
      const privateKey = await file.text();
      if (!privateKey.trim()) throw new Error(t("所选私钥文件为空"));
      setForm((current) => ({ ...current, privateKey }));
      setKeyFileName(file.name);
      setError(null);
    } catch (err) {
      setError(err?.message ?? t("无法读取私钥文件"));
    }
  };

  const selectProfile = (id) => {
    setSelectedProfileId(id);
    setError(null);
    if (profilePickerRef.current) profilePickerRef.current.open = false;
  };

  const profileGroups = new Map();
  for (const profile of profiles) {
    const key = profile.groupId ?? "";
    if (!profileGroups.has(key)) profileGroups.set(key, { name: profile.groupName || t("未分组"), profiles: [] });
    profileGroups.get(key).profiles.push(profile);
  }
  const selectedProfile = profiles.find((profile) => profile.profileId === selectedProfileId);

  return (
    <div style={panelStyles.dialogBackdrop} onClick={busy ? undefined : onClose}>
      <div style={panelStyles.dialog} onClick={(e) => e.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("连接服务器")}</div>
        {profiles.length > 0 && (
          <div style={panelStyles.savedProfileRow}>
            <div style={{ ...panelStyles.field, flex: 1, minWidth: 0 }}>
              <span>{t("已保存的服务器（单选连接）")}</span>
              <details ref={profilePickerRef} style={panelStyles.profilePickerWrap} onKeyDown={(event) => {
                if (event.key === "Escape") { event.stopPropagation(); profilePickerRef.current.open = false; profilePickerRef.current.querySelector("summary")?.focus(); }
              }}>
                <summary style={panelStyles.profilePickerTrigger}>
                  {selectedProfile ? `${selectedProfile.name || selectedProfile.host} — ${selectedProfile.username}@${selectedProfile.host}:${selectedProfile.port}` : t("选择一台服务器…")}
                </summary>
                <div style={panelStyles.profilePicker}>
                  <button type="button" onClick={() => selectProfile("")} aria-pressed={!selectedProfileId} style={panelStyles.profileChoice}>{t("临时连接")}</button>
                  {[...profileGroups.entries()].map(([key, group]) => (
                    <details key={key}>
                      <summary style={panelStyles.profileGroup}>{group.name} ({group.profiles.length})</summary>
                      {group.profiles.map((profile) => (
                        <button type="button" key={profile.profileId} onClick={() => selectProfile(profile.profileId)} aria-pressed={selectedProfileId === profile.profileId} style={panelStyles.profileChoice}>
                          {selectedProfileId === profile.profileId ? "✓ " : ""}{profile.name || profile.host} — {profile.username}@{profile.host}:{profile.port}
                        </button>
                      ))}
                    </details>
                  ))}
                </div>
              </details>
            </div>
            {selectedProfileId && (
              <label style={panelStyles.reuseToggle} title={t("默认各自一条独立通道；勾选后本栏将加入已打开的那条连接，与另一栏共用同一个终端")}>
                <input type="checkbox" checked={reuseExisting} onChange={(event) => setReuseExisting(event.target.checked)} />
                <span>{t("复用已打开的连接")}</span>
              </label>
            )}
          </div>
        )}
        {!selectedProfileId && <><div style={panelStyles.temporaryTitle}>{t("临时连接（不会保存）")}</div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("名称（可选）")}</span>
            <input value={form.name} onChange={set("name")} placeholder="my-server" style={panelStyles.input} />
          </label>
          <label style={panelStyles.field}>
            <span>{t("主机")}</span>
            <input value={form.host} onChange={set("host")} placeholder="192.168.1.100" style={panelStyles.input} />
          </label>
        </div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("端口")}</span>
            <input value={form.port} onChange={set("port")} style={panelStyles.input} />
          </label>
          <label style={panelStyles.field}>
            <span>{t("用户名")}</span>
            <input value={form.username} onChange={set("username")} style={panelStyles.input} />
          </label>
        </div><div style={panelStyles.formRow}>
          <label style={panelStyles.field}>
            <span>{t("认证方式")}</span>
            <select value={form.authKind} onChange={(event) => setForm((current) => ({ ...current, authKind: event.target.value, credentialId: "" }))} style={panelStyles.input}>
              <option value="password">{t("密码")}</option>
              <option value="key">{t("私钥")}</option>
            </select>
          </label>
          <label style={panelStyles.field}>
            <span>{t("复用共享凭据（可选）")}</span>
            <select value={form.credentialId} onChange={set("credentialId")} style={panelStyles.input}>
              <option value="">{t(`不复用，临时输入${form.authKind === "password" ? t("密码") : t("私钥")}`)}</option>
              {sharedCredentials.filter((credential) => credential.authKind === form.authKind && credential.credentialConfigured).map((credential) => <option key={credential.credentialId} value={credential.credentialId}>{credential.name}</option>)}
            </select>
          </label>
        </div>
        {!form.credentialId && (form.authKind === "password" ? (
          <label style={panelStyles.field}>
            <span>{t("密码")}</span>
            <input type="password" value={form.password} onChange={set("password")} style={panelStyles.input} />
          </label>
        ) : (
          <>
            <label style={panelStyles.field}>
              <span>{t("私钥文件（PEM / .key，粘贴或导入）")}</span>
              <textarea value={form.privateKey} onChange={set("privateKey")} rows={4} style={{ ...panelStyles.input, fontFamily: "monospace" }} />
            </label>
            <div style={panelStyles.keyImportRow}>
              <input
                ref={keyFileInputRef}
                type="file"
                accept=".pem,.key,.rsa,.ed25519,.txt,application/x-pem-file,application/x-pkcs8,text/plain"
                onChange={importPrivateKey}
                style={panelStyles.hiddenFileInput}
              />
              <button type="button" onClick={() => keyFileInputRef.current?.click()} style={panelStyles.btnSecondary}>{t("导入 PEM / 私钥文件")}</button>
              <span style={panelStyles.keyImportHint}>{keyFileName ? t(`已导入：${keyFileName}`) : t("不会保存到本机")}</span>
            </div>
            <label style={panelStyles.field}>
              <span>{t("私钥口令")}</span>
              <input type="password" value={form.passphrase} onChange={set("passphrase")} style={panelStyles.input} />
            </label>
          </>
        ))}</>}
        {(
          <div style={panelStyles.proxyJumpSection}>
            <button type="button" onClick={() => setShowProxyJump(!showProxyJump)} style={panelStyles.proxyJumpToggle}>{t(`${showProxyJump ? "▼" : "▶"} 跳板机（ProxyJump）${selectedProfileId ? t(" · 留空沿用已保存配置") : ""}`)}</button>
            {showProxyJump && (
              <div style={panelStyles.proxyJumpList}>
                {proxyJumps.map((hop, index) => (
                  <div key={index} style={panelStyles.proxyJumpRow}>
                    <select value={hop.profileId} onChange={(e) => updateProxyJump(index, "profileId", e.target.value)} style={panelStyles.input}>
                      <option value="">{t("选择已保存服务器")}</option>
                      {profiles.map((profile) => <option key={profile.profileId} value={profile.profileId}>{profile.name} · {profile.username}@{profile.host}:{profile.port}</option>)}
                    </select>
                    <button type="button" onClick={() => removeProxyJump(index)} style={panelStyles.btnSmall}>✕</button>
                  </div>
                ))}
                <button type="button" onClick={addProxyJump} style={panelStyles.btnSecondary}>{t("＋ 添加跳板")}</button>
              </div>
            )}
          </div>
        )}
        {status && <div style={panelStyles.dialogStatus} role="status" aria-live="polite">{status}</div>}
        {error && <div style={panelStyles.dialogError} role="alert">{error}</div>}
        <div style={panelStyles.dialogActions}>
          <button onClick={onClose} disabled={busy} style={panelStyles.btnSecondary}>{t("取消")}</button>
          {!selectedProfileId && (
            <button
              onClick={submitSaveAndConnect}
              disabled={busy || !form.host.trim()}
              style={panelStyles.btnSecondary}
              title={t("保存为 SSH 资源并连接（名称、主机、认证信息存入本机 DSH 凭据库）")}
            >
              {busy ? t("保存中…") : t("保存并连接")}
            </button>
          )}
          <button onClick={submit} disabled={busy || (!selectedProfileId && !form.host.trim())} style={panelStyles.btnPrimary}>
            {busy ? t("连接中…") : selectedProfileId ? t("连接并打开") : t("临时连接")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Mirror the host's connection list and its current binding. The active
 * connection is host state, not a client guess: it is what the agent's
 * connection-less tool calls target, and a page reload must not invent a value
 * for it. The badge reads this field, so it always reports the host's truth.
 */
async function refreshConnections(api) {
  try {
    const { connections, activeConnectionId } = await api.list();
    sshUiSetConnections(connections);
    sshUiSetActiveConnection(activeConnectionId ?? null);
    // The panel's own poll is the fast path for agent-connected servers while
    // the SSH surface is open; the plugin-root poll covers the closed case.
    sshUiAnnounceAgentConnections(connections);
    // v0.8.1: the list is back — drop the stale "cannot refresh" bar this
    // poll's own failure put up, and only that one.
    sshUiClearPollError();
  } catch (error) {
    sshUiSetPollError(t(`无法刷新 SSH 连接列表：${error?.message ?? String(error)}`));
  }
}

/**
 * The borrow flow's operator surface (step two): pending request cards need a
 * decision (decision 2: 同意=授权，授予绑定本次同意的指纹；拒绝唤醒调用方并给
 * 出诚实的拒绝), and live permissions stay visible with a gentle-revocation
 * button (在途操作执行完才收，新操作立即被拒). An empty book renders nothing.
 *
 * v0.9.1: the card split in two. The PENDING requests stay panel-wide — they
 * have no badge on any tab (nothing is borrowed yet), so hiding them would
 * leave nobody to approve them. The LIVE permissions (active / revoking) are
 * drawn for the connection the operator is looking at ONLY: the yellow bar
 * used to list every borrow in the panel, so the same fact was shown twice
 * (once as the amber badge on the tab, once as the bar) and the bar did not
 * move with the selection. The other borrowed connections keep their amber
 * badge; the bar follows the selection and carries the 收回 button for the
 * connection whose terminal is on screen.
 */
function BorrowCard({ api, viewedConnectionId = null }) {
  const ui = useSshUi();
  const [busyKey, setBusyKey] = useState(null);
  const pending = ui.borrowPending ?? [];
  // 生效许可按当前连接过滤（revoking 保留它的样式与收回按钮）。
  const permissions = visibleBorrowPermissions(ui.borrowPermissions, viewedConnectionId);
  const refresh = async () => {
    try {
      const book = await api.borrowList();
      sshUiSetBorrowBook(book.pending ?? [], book.permissions ?? []);
    } catch { /* the poll effect refreshes on its next tick anyway */ }
  };
  const decide = async (kind, entry) => {
    const key = `${kind}:${entry.agentKey}:${entry.connectionId}`;
    setBusyKey(key);
    try {
      if (kind === "approve") await api.borrowApprove(entry.agentKey, entry.connectionId);
      else if (kind === "reject") await api.borrowReject(entry.agentKey, entry.connectionId);
      else await api.borrowRevoke(entry.agentKey, entry.connectionId);
    } catch { /* stale request: the refreshed book is the honest state */ }
    await refresh();
    setBusyKey(null);
  };
  // 待批申请全局可见；黄条只跟当前连接走 —— 两者都没有才不渲染。
  if (pending.length === 0 && permissions.length === 0) return null;
  const shortConn = (id) => `#${String(id ?? "").slice(-8)}`;
  return (
    <div style={panelStyles.borrowCard}>
      {pending.map((entry) => {
        const key = `pending:${entry.agentKey}:${entry.connectionId}`;
        // A single-session host is the case where the operator must read more
        // than a command digest before pressing 同意: the borrow is long-lived,
        // it covers the whole terminal, and it carries the danger-matrix
        // authorization for the borrower's subagents. Say so on the card.
        const shared = entry.restricted === true;
        // W4: an ordinary-host borrow may adopt an existing PHYSICAL
        // connection: the borrower then shares that connection's terminal —
        // it can READ its history and the output that follows, and it can
        // WRITE into the connection's interactive terminals (ssh_write). The
        // operator must know both before pressing 同意, so the card says so.
        const sharedTerminal = entry.sharedTerminal === true;
        // The reuse request carries no command, so the digest line would be
        // empty — name the intent instead so the operator knows WHAT they
        // are approving.
        const reuseRequest = entry.reuseRequest === true;
        return (
          <div key={key} style={panelStyles.borrowRow}>
            <span style={panelStyles.borrowDigest} title={entry.commandDigest ?? ""}>
              {entry.agentTitle ? t(`对话「${entry.agentTitle}」`) : `${t("Agent")} ${entry.agentLabel ?? entry.agentKey}`} {reuseRequest ? t("请求复用连接") : t("请求借用连接")} {shortConn(entry.connectionId)}{entry.commandDigest ? `: ${entry.commandDigest}` : ""}
            </span>
            {shared ? (
              <span style={{ ...panelStyles.borrowDigest, display: "block", whiteSpace: "normal" }}>
                {t("该服务器只允许 1 个登录会话，共用同一条连接可以避免互相踢线。")}
                {"\n"}
                {t("批准后生效，且长期有效（直到你点「收回」）：")}
                {"\n"}
                {t("① 对方可在该连接上执行任意命令；本次批准同时授权对方及其子代理执行危险命令。")}
                {"\n"}
                {t("② 对方可读取该连接终端的全部历史输出与后续输出。")}
                {"\n"}
                {t("③ 对方可在本连接上使用文件传输、隧道等工具。")}
                {"\n"}
                {t(`当前生效的危险命令策略：${entry.policyMode ? execPolicyLabel(entry.policyMode) : "—"}`)}
              </span>
            ) : null}
            {sharedTerminal && !shared ? (
              <span style={{ ...panelStyles.borrowDigest, display: "block", whiteSpace: "normal" }}>
                {reuseRequest
                  ? t("对方要复用这条已存在的物理连接作为自己的默认连接（不会新建连接）。")
                  : t("对方正在借用这条已存在的物理连接。")}
                {"\n"}
                {t("因此对方可读取该连接终端的历史输出与后续输出，也可在该连接的交互终端上输入内容（写入会进入对方正在使用的终端）。")}
              </span>
            ) : null}
            <button type="button" style={panelStyles.btnPrimary} disabled={busyKey === key} onClick={() => decide("approve", entry)}>
              {busyKey === key ? t("处理中…") : t("同意")}
            </button>
            <button type="button" style={panelStyles.btnSecondary} disabled={busyKey === key} onClick={() => decide("reject", entry)}>
              {t("拒绝")}
            </button>
          </div>
        );
      })}
      {permissions.map((entry) => {
        const key = `revoke:${entry.agentKey}:${entry.connectionId}`;
        const revoking = entry.status === "revoking";
        return (
          <div key={key} style={{ ...panelStyles.borrowRow, ...(revoking ? panelStyles.borrowRowRevoking : {}) }}>
            <span style={panelStyles.borrowDigest}>
              {entry.agentTitle ? t(`对话「${entry.agentTitle}」`) : `${t("Agent")} ${entry.agentLabel ?? entry.agentKey}`} {revoking ? t("借用收回中：") : t("正在借用")} {shortConn(entry.connectionId)}
            </span>
            <button
              type="button"
              style={panelStyles.btnSecondary}
              disabled={busyKey === key || revoking}
              title={revoking
                ? t("收回中：在途操作结束后该借用自动失效")
                : t("收回借用（温和收回：在途操作执行完，新操作立即被拒）")}
              onClick={() => decide("revoke", entry)}
            >
              {revoking ? t("收回中…") : t("收回")}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * v0.9.1: the one-line key to the two tab marks, shown in the panel itself
 * (the settings page carries the full legend — a page away, and the confusion
 * happened right here). A named export so it can be mounted on its own in the
 * render test, like TabStateLegend in the settings surface.
 */
export function TabMarkHint() {
  return (
    <div style={panelStyles.tabMarkHint} data-dsh-ssh-fleet-tab-hint="true">
      {t("蓝底＝本对话建立 · 下划线＝正在查看这一条")}
    </div>
  );
}

/**
 * The ownership confirm gate's operator surface (step two F decision 5; the
 * panel UI itself arrived in 0.6.2 — until then the RPCs were dangling and an
 * agent blocked by ownership-unconfirmed had no clickable way out). One row
 * per profile that had an agent owner when the plugin last restarted; one
 * click clears the stale record so the agent can re-bind. An empty list
 * renders nothing.
 */
export function OwnershipCard({ api }) {
  const ui = useSshUi();
  const [busy, setBusy] = useState(false);
  const pending = ui.ownershipPending ?? [];
  const refresh = async () => {
    try {
      const book = await api.ownershipPendingList();
      sshUiSetOwnershipPending(book.pending ?? []);
    } catch { /* the poll effect refreshes on its next tick anyway */ }
  };
  // Pull the pending book on mount: after a plugin restart nothing else
  // seeds the store, so without this the card (and its only path back to a
  // bindable connection) stays hidden until some other action refills it.
  // Deliberately mount-only ([]); refresh re-runs after every confirm.
  useEffect(() => { void refresh(); }, []);
  const confirm = async (payload) => {
    setBusy(true);
    try { await api.ownershipConfirm(payload); } catch { /* the refreshed list is the honest state */ }
    await refresh();
    setBusy(false);
  };
  if (pending.length === 0) return null;
  const endpoint = (row) => `${row.username ? `${row.username}@` : ""}${row.host ?? "?"}${row.port ? `:${row.port}` : ""}`;
  return (
    <div style={panelStyles.borrowCard} data-dsh-ssh-fleet-ownership-pending={pending.map((row) => row.profileId).join(",")}>
      {pending.map((row) => (
        <div key={row.profileId} style={panelStyles.borrowRow}>
          <span style={panelStyles.borrowDigest}>
            {t("归属待确认")}：{row.profileName ?? endpoint(row)}（{endpoint(row)}）—— {t("重启前由")} {row.staleOwnerLabel ?? row.staleOwnerKey} {t("建立；确认后 Agent 才能重新绑定该服务器。")}
          </span>
          <button type="button" style={panelStyles.btnPrimary} disabled={busy} onClick={() => confirm({ profileId: row.profileId })}>
            {busy ? t("处理中…") : t("确认归属")}
          </button>
        </div>
      ))}
      {pending.length > 1 && (
        <div style={panelStyles.borrowRow}>
          <span style={panelStyles.borrowDigest}>{t(`共 ${pending.length} 台服务器的归属待确认。`)}</span>
          <button type="button" style={panelStyles.btnSecondary} disabled={busy} onClick={() => confirm({ all: true })}>{t("全部确认")}</button>
        </div>
      )}
    </div>
  );
}

/**
 * The explicit target picker for "set as default connection" (0.6.2 deadlock
 * fix). Rendered whenever the auto-pick is ambiguous: zero or several running
 * root conversations. Exported for the render tests (test/panel-render.mjs).
 */
export function DefaultTargetPickerDialog({ agents, onPick, onCancel }) {
  return (
    <div style={panelStyles.dialogBackdrop} role="dialog" aria-label={t("选择目标对话")} onClick={onCancel}>
      <div style={panelStyles.dialog} onClick={(event) => event.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("选择目标对话")}</div>
        <span style={panelStyles.temporaryTitle}>{t("无法自动确定目标（没有或多个对话正在工作）；请点选要把该连接设为默认连接的对话。空闲对话同样可以选。")}</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: "50vh", overflowY: "auto" }}>
          {(agents ?? []).map((agent) => (
            <button
              key={agent.agentKey}
              type="button"
              // v0.7.6: the working/idle split is VISUAL, not a text suffix —
              // a working conversation gets a boxed active (emerald) row that
              // reads in both themes and never collides with own-blue or the
              // top line; idle rows keep the default style. The full state
              // lives in the hover tooltip instead of the label.
              style={agent.running
                ? { ...panelStyles.btnSecondary, borderWidth: 1.5, borderColor: "var(--dsh-ssh-fleet-working-border, #059669)", background: "var(--dsh-ssh-fleet-working-bg, rgba(5, 150, 105, 0.08))" }
                : panelStyles.btnSecondary}
              data-dsh-ssh-fleet-agent-state={agent.running ? "working" : "idle"}
              title={agent.running ? t("工作中") : t("空闲")}
              onClick={() => onPick(agent)}
            >
              {agent.title || agent.label}
            </button>
          ))}
        </div>
        <div style={panelStyles.dialogActions}>
          <button type="button" style={panelStyles.btnSecondary} onClick={onCancel}>{t("取消")}</button>
        </div>
      </div>
    </div>
  );
}

/**
 * v0.8.0 step 3a: the 「转交…」 dialog (design §2.6). Lists the live agents
 * (agentsList — roots first, running before idle) and hands the chosen one the
 * connection's ownership on click. Errors (agent-not-found /
 * conflict-restricted-owner / connection-gone …) surface through the panel
 * error strip via the caller.
 */
export function OwnershipTransferDialog({ agents, onPick, onCancel }) {
  return (
    <div style={panelStyles.dialogBackdrop} role="dialog" aria-label={t("转交连接拥有权")} onClick={onCancel}>
      <div style={panelStyles.dialog} onClick={(event) => event.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("转交连接拥有权")}</div>
        <span style={panelStyles.temporaryTitle}>{t("选择要接收该连接拥有权的对话。转交后该对话成为连接的拥有者；若它正在借用此连接，其借用许可将自动并入拥有权。无主连接（操作者自建）也可以转交。")}</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: "50vh", overflowY: "auto" }}>
          {(agents ?? []).map((agent) => (
            <button
              key={agent.agentKey}
              type="button"
              style={agent.running
                ? { ...panelStyles.btnSecondary, borderWidth: 1.5, borderColor: "var(--dsh-ssh-fleet-working-border, #059669)", background: "var(--dsh-ssh-fleet-working-bg, rgba(5, 150, 105, 0.08))" }
                : panelStyles.btnSecondary}
              data-dsh-ssh-fleet-agent-state={agent.running ? "working" : "idle"}
              title={agent.isSubagent ? t("子对话") : (agent.running ? t("工作中") : t("空闲"))}
              onClick={() => onPick(agent)}
            >
              {agent.title || agent.label}
            </button>
          ))}
        </div>
        <div style={panelStyles.dialogActions}>
          <button type="button" style={panelStyles.btnSecondary} onClick={onCancel}>{t("取消")}</button>
        </div>
      </div>
    </div>
  );
}

function BatchDialog({ api, task, onDone }) {
  const [profiles, setProfiles] = useState([]);
  const [selected, setSelected] = useState({});
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.profileList().then((v) => setProfiles(v.profiles || [])).catch(() => {});
  }, [api]);

  const run = async () => {
    const ids = Object.keys(selected).filter((id) => selected[id]);
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.batchRun(task.batchId, ids);
      setResults(r.results);
    } catch (err) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy(false);
    }
  };

  // Escape defers the dialog like the policy confirmation dialog does — but
  // never while a run is in flight, which would drop the results.
  useEffect(() => {
    if (busy) return;
    const onKey = (event) => {
      if (event.key === "Escape") onDone();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onDone]);

  return (
    <div style={panelStyles.dialogBackdrop} onClick={busy ? undefined : onDone}>
      <div style={{ ...panelStyles.dialog, width: 480 }} onClick={(e) => e.stopPropagation()}>
        <div style={panelStyles.dialogTitle}>{t("批量执行")}</div>
        {task.dangerous && (
          <div style={{ fontSize: 12, color: "#ffb86b", background: "rgba(255,184,107,.12)", border: "1px solid #4a3520", borderRadius: 6, padding: "7px 8px" }}>{t(`⚠️ 危险命令：${task.reason}。确认将对勾选的全部服务器执行。`)}</div>
        )}
        <pre style={panelStyles.pendingCommand}>{task.command}</pre>
        <div style={panelStyles.batchTitle}>{t("目标服务器（每次手动勾选）")}</div>
        <div style={panelStyles.batchList}>
          {profiles.map((p) => (
            <label key={p.profileId} style={panelStyles.batchItem}>
              <input type="checkbox" checked={!!selected[p.profileId]}
                onChange={() => setSelected((s) => ({ ...s, [p.profileId]: !s[p.profileId] }))} />
              <span>{p.name || p.host} — {p.username}@{p.host}:{p.port}</span>
            </label>
          ))}
        </div>
        {error && <div style={panelStyles.dialogError}>{error}</div>}
        {results && (
          <div style={{ maxHeight: 300, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
            {results.map((r, i) => (
              <div key={i} style={{ padding: "6px 8px", background: "#101418", borderRadius: 6, border: `1px solid ${r.ok ? "#3fb950" : "#f85149"}` }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: r.ok ? "#3fb950" : "#f85149" }}>{r.name || r.host}</div>
                <pre style={{ fontSize: 11, color: "#d7dbe2", margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{r.error || r.stdout || t("(无输出)")}</pre>
              </div>
            ))}
          </div>
        )}
        <div style={panelStyles.dialogActions}>
          <button type="button" style={panelStyles.btnSecondary} disabled={busy} onClick={() => { api.batchCancel(task.batchId).catch(() => {}); onDone(); }}>{t("取消")}</button>
          <button
            type="button"
            style={panelStyles.btnPrimary}
            // The task is consumed by the first run; results === null guards
            // against a second click that could only ever error out.
            disabled={busy || results !== null || !Object.values(selected).some(Boolean)}
            onClick={run}
          >
            {busy ? t("执行中…") : t(`执行（${Object.values(selected).filter(Boolean).length} 台）`)}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * `chatSessionId` is the conversation the host injected into this Sidebar
 * body (v0.7.3): it is what tells a tab "this conversation's own" from
 * "another conversation's", and what keeps a split's panes from shadowing
 * each other. Empty on a host that injects none — then no tab is coloured
 * and no read-only tab appears (see ownership-tone.js / pane-selection.js).
 * `openOwnerSession(sessionId)` asks the host to show that conversation;
 * absent when the host has no navigation service, and the owner badge then
 * answers a click with an on-screen note instead of a jump.
 */
export function SshPanel({ api, credentials, viewId = DEFAULT_VIEW_ID, viewSignal, chatSessionId = "", openOwnerSession }) {
  // Repaint on language change; child tabs re-render with this root.
  useLanguage();
  const ui = useSshUi();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [tab, setTab] = useState("terminal");
  /** The read-only-tab note shown when the host cannot navigate (v0.7.3). */
  const [ownerBubble, setOwnerBubble] = useState(null);
  const showDatabase = ui.features?.showDatabase !== false;
  const showTunnels = ui.features?.showTunnels !== false;
  const showSnippets = ui.features?.showSnippets !== false;
  const showLogs = ui.features?.showLogs !== false;
  useEffect(() => {
    let alive = true;
    const before = getSshUiSnapshot().features;
    api.agentSettingsGet().then(({ features }) => {
      if (alive && features && getSshUiSnapshot().features === before) sshUiSetFeatures(features);
    }).catch(() => {});
    return () => { alive = false; };
  }, [api]);
  useEffect(() => {
    const visibleTabs = { database: showDatabase, tunnels: showTunnels, snippets: showSnippets, logs: showLogs };
    if (visibleTabs[tab] === false) {
      setTab("terminal");
    }
  }, [tab, showDatabase, showTunnels, showSnippets, showLogs]);
  const terminalDisplay = useSyncExternalStore(subscribeDisplaySettings, getDisplaySettings);
  useSyncExternalStore(subscribeHostTheme, getHostTheme);
  const terminalColors = terminalTheme(terminalDisplay.theme, terminalDisplay.backgrounds);
  const [batchTask, setBatchTask] = useState(null);
  const [pendingBatchCount, setPendingBatchCount] = useState(0);
  // Batch ids already surfaced this panel session. Dismissing the dialog (e.g.
  // clicking the backdrop) must not re-pop it on the next poll tick; only a
  // brand-new task auto-opens. Handled tasks are gone from the server, and the
  // leftover count stays visible in the inline notice for manual re-open.
  const seenBatchIdsRef = useRef(new Set());
  const [commandSnippets, setCommandSnippets] = useState(loadCommandSnippets);
  const [profiles, setProfiles] = useState([]);
  const [groups, setGroups] = useState([]);
  const [snippetQuery, setSnippetQuery] = useState("");
  const [snippetDraft, setSnippetDraft] = useState(null);
  const [snippetEditorOpen, setSnippetEditorOpen] = useState(false);
  const [snippetForm, setSnippetForm] = useState({ name: "", command: "", scope: "global", scopeId: "" });
  /** Whether this mount already offered to adopt the live host connections. */
  const adoptedRef = useRef(false);
  const snippetSearchRef = useRef(null);

  // The workspace runs its data loops for exactly as long as it is mounted:
  // the host (the SSH tab being the Sidebar's active tab in an expanded
  // panel) decides visibility, and unmounting never touches the
  // host-side connections. Style injection rides the first effect too, so the
  // empty-state add button is styled before any terminal exists.
  useEffect(() => {
    ensureStyles();
    refreshConnections(api);
    const timer = setInterval(() => refreshConnections(api), 5000);
    return () => clearInterval(timer);
  }, [api]);

  useEffect(() => {
    const sync = () => setCommandSnippets(loadCommandSnippets());
    window.addEventListener("dsh-ssh-fleet-command-snippets", sync);
    return () => window.removeEventListener("dsh-ssh-fleet-command-snippets", sync);
  }, []);

  useEffect(() => {
    Promise.all([api.profileList(), api.groupList()]).then(([profileValue, groupValue]) => {
      setProfiles(profileValue.profiles ?? []);
      setGroups(groupValue.groups ?? []);
    }).catch(() => {});
  }, [api]);

  const refreshBatchTasks = async () => {
    try {
      const { tasks } = await api.batchTaskList();
      setPendingBatchCount(tasks.length);
      if (tasks.length > 0) {
        const unseen = tasks.find((task) => !seenBatchIdsRef.current.has(task.batchId));
        if (unseen) {
          seenBatchIdsRef.current.add(unseen.batchId);
          setBatchTask((current) => current ?? unseen);
        }
      }
    } catch {}
  };

  const openBatchTask = async () => {
    try {
      const { tasks } = await api.batchTaskList();
      if (tasks.length > 0) {
        seenBatchIdsRef.current.add(tasks[0].batchId);
        setBatchTask(tasks[0]);
      }
    } catch {}
  };

  useEffect(() => {
    refreshBatchTasks();
    const timer = setInterval(refreshBatchTasks, 1000);
    return () => clearInterval(timer);
  }, [api]);

  // The borrow account book (step two): pending request cards and live
  // permissions. Cheap dedicated poll — a suspended agent call waits on the
  // operator seeing this card, so a few seconds of latency is the budget.
  useEffect(() => {
    let alive = true;
    const pull = async () => {
      try {
        const book = await api.borrowList();
        if (alive) sshUiSetBorrowBook(book.pending ?? [], book.permissions ?? []);
      } catch { /* a temporarily unavailable host must not stop later polls */ }
      try {
        // Same 3s cadence as the borrow book: the ownership card rides along
        // so a restart-stale profile shows up within one tick (0.6.2).
        const ownership = await api.ownershipPendingList();
        if (alive) sshUiSetOwnershipPending(ownership.pending ?? []);
      } catch { /* the next tick retries */ }
    };
    pull();
    const timer = setInterval(pull, 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [api]);

  // Split panes are sibling trees over one connection list, and the dock kit
  // remounts this body when the layout root turns into a split. Which servers
  // this pane shows therefore lives in the shared pane store, keyed by the
  // host's tab id, so a split carries the pane's servers across the remount.
  const view = useSyncExternalStore(subscribePaneSessions, () => viewSession(viewId));
  const paneConnections = visiblePaneConnections(ui.connections, view.connectionIds);
  const resolvedActiveConnectionId = resolvePaneActiveConnection(paneConnections, view.activeConnectionId);
  const active = paneConnections.find((c) => c.connectionId === resolvedActiveConnectionId);

  // v0.7.3: which conversation this pane belongs to drives both the tab
  // colouring and the read-only tabs. Bound on every change of either id;
  // the binding itself lives in the pane store so other panes can ask it.
  useEffect(() => {
    bindViewSession(viewId, chatSessionId);
  }, [viewId, chatSessionId]);
  // Re-render when another pane's binding changes what this pane's
  // read-only set is (our own view snapshot would not move).
  useSyncExternalStore(subscribePaneSessions, paneForeignRevision);
  const foreignConnections = foreignPaneConnections(ui.connections, viewId);

  // v0.9.1: does this conversation own any connection the operator can see?
  // That is exactly when the two marks (blue fill = ownership, rule = the tab
  // being looked at) sit side by side and can be mixed up — so that is when
  // the panel shows the one-line key to them.
  const hasOwnToneTab = ui.connections.some((conn) => ownershipTone(conn, chatSessionId) === "own");

  useEffect(() => {
    reconcileViews(ui.connections);
  }, [ui.connections]);

  // W2: a connection that was dead when this pane mounted is alive again —
  // the automatic reconnect won the race inside the grace window. It returns
  // to the SAME tab (the host keeps one record per connection), so no
  // duplicate row can appear.
  useEffect(() => {
    adoptRecoveredIntoView(viewId, ui.connections);
  }, [ui.connections, viewId]);

  // Host-side sessions outlive a page reload; without adopting them into the
  // first pane to mount they would be invisible zombies no pane can disconnect.
  // One attempt per mount only: re-adopting on every poll would hand back a
  // server the operator just closed, which is the one thing a close must not do.
  useEffect(() => {
    if (adoptedRef.current || ui.connections.length === 0) return;
    adoptedRef.current = true;
    adoptIntoView(viewId, ui.connections);
  }, [ui.connections, viewId]);

  // A surface that owns no pane (the resources page, or the poll announcing an
  // agent's connection) queues what it connected. The first pane to render
  // claims it, so an operator-initiated connect lands in exactly one pane —
  // not none, and not mirrored into every pane. An operator's own request
  // selects the tab; an agent's arrives as a background tab so the terminal
  // the operator is watching keeps the selection (decision 8). This
  // subscribes to the queue's revision rather than the view snapshot, which is
  // identity-stable and would not re-render for a queue-only change.
  const paneOpenRequests = useSyncExternalStore(subscribePaneSessions, paneOpenRequestsRevision);
  useEffect(() => {
    for (const request of claimPendingOpens()) {
      if (request.select) openInView(viewId, request.connectionId);
      else revealInView(viewId, request.connectionId);
    }
  }, [paneOpenRequests, viewId]);

  // The host aborts this signal when the tab record disappears (or the plugin
  // unloads). Release the view's references so another pane's later close is
  // still recognized as the last one — closing a view never disconnects.
  useEffect(() => {
    if (viewSignal === undefined) return;
    const onAbort = () => forgetView(viewId);
    viewSignal.addEventListener("abort", onAbort);
    return () => viewSignal.removeEventListener("abort", onAbort);
  }, [viewSignal, viewId]);

  const openConnectionInPane = (connectionId) => {
    openInView(viewId, connectionId);
  };

  /**
   * v0.7.3: what a click on ANOTHER conversation's owner badge does. With the
   * host's navigation service the badge is a button that shows that
   * conversation; without one (an older host) it is still a button, but it
   * answers with an on-screen note naming the conversation — never a silent
   * no-op, and never a fake jump.
   */
  const ownerAction = typeof openOwnerSession === "function" ? "jump" : "note";
  const ownerBubbleTimer = useRef(null);
  useEffect(() => () => { if (ownerBubbleTimer.current !== null) clearTimeout(ownerBubbleTimer.current); }, []);
  const openOwnerTab = (conn) => {
    if (ownerAction === "jump") {
      try {
        openOwnerSession(conn.ownerRootKey ?? conn.ownerKey);
      } catch (error) {
        sshUiSetError(t(`跳转到对话失败：${error?.message ?? String(error)}`));
      }
      return;
    }
    const name = conn.ownerTitle ? t(`对话「${conn.ownerTitle}」`) : `${t("Agent")} ${conn.owner}`;
    setOwnerBubble({ connectionId: conn.connectionId, text: t(`${name} 建立了此连接；当前宿主没有提供切换对话的接口，无法跳转。`) });
    if (ownerBubbleTimer.current !== null) clearTimeout(ownerBubbleTimer.current);
    ownerBubbleTimer.current = setTimeout(() => setOwnerBubble(null), 4000);
  };

  /**
   * Hand the agent this pane's connection. Panes are independent, so the agent
   * needs one answer to "which server am I working on"; the operator's click is
   * that answer. Clicking the already-bound pane is a no-op rather than a fresh
   * round trip.
   *
   * The report comes back from the host, not from a local guess: writing the
   * badge optimistically made a failed switch look applied for one poll tick and
   * then flip back, which reads as the agent wandering off on its own.
   */
  const bindAgent = (connectionId) => {
    if (connectionId === null || connectionId === ui.activeConnectionId) return;
    if (ui.connections.find((connection) => connection.connectionId === connectionId)?.connected === false) return;
    api.selectConnection(connectionId)
      .then(() => refreshConnections(api))
      .catch((error) => {
        const message = error?.message ?? String(error);
        // A missing route means the running host half predates this build:
        // client code reloads with the page, host code only with a restart.
        // Say so instead of leaving a bare transport error to decode.
        sshUiSetError(/404|not mounted|not-mounted/i.test(message)
          ? t("切换 Agent 目标失败：宿主端仍是旧版本（没有 selectConnection 接口），重启 dsh web / DSH.app 后即可生效")
          : t(`切换 Agent 目标失败：${message}`));
      });
  };
  const visibleCommandSnippets = searchCommandSnippets(
    matchingCommandSnippets(availableCommandSnippets(commandSnippets), active, profiles),
    snippetQuery
  );

  useEffect(() => {
    if (tab !== "snippets") return;
    const frame = requestAnimationFrame(() => snippetSearchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [tab]);

  const openSession = async () => {
    if (!active) return;
    sshUiSetBusy(true);
    sshUiSetError(null);
    try {
      await api.openSession(active.connectionId, 100, 30);
      await refreshConnections(api);
    } catch (err) {
      sshUiSetError(err?.message ?? String(err));
    } finally {
      sshUiSetBusy(false);
    }
  };

  const fillSnippet = async (command, expectedSessionId) => {
    const sessionId = active?.sessions?.[0];
    if (!command || !sessionId) return sshUiSetError(t("请先打开当前服务器的终端，再填入快捷命令"));
    if (expectedSessionId !== undefined && sessionId !== expectedSessionId) return;
    try {
      await api.write(sessionId, command);
      setSnippetDraft(null);
      setSnippetQuery("");
      setTab("terminal");
    } catch (error) {
      sshUiSetError(t(`填入快捷命令失败：${error?.message ?? String(error)}`));
    }
  };

  const chooseSnippet = (item) => {
    const sessionId = active?.sessions?.[0];
    if (!sessionId) return sshUiSetError(t("请先打开当前服务器的终端，再填入快捷命令"));
    const parameters = snippetParameters(item.command);
    if (parameters.length > 0) {
      setSnippetDraft({ item, parameters, sessionId });
    } else {
      void fillSnippet(item.command);
    }
  };

  useEffect(() => {
    if (tab !== "snippets" || snippetDraft?.sessionId !== active?.sessions?.[0]) setSnippetDraft(null);
  }, [tab, active?.sessions?.[0], snippetDraft?.sessionId]);

  // The host verifies a single idle POSIX shell and an empty input line.
  // Never append a command to an operator draft or a foreground program.
  const cdFromFiles = async (dir) => {
    const sessionId = active?.sessions?.[0];
    if (!sessionId || !dir) return sshUiSetError(t("请先打开当前服务器的终端，再使用 cd"));
    try {
      await api.changeDirectory(sessionId, dir);
      setTab("terminal");
    } catch (error) {
      sshUiSetError(t(`cd 失败：${error?.message ?? String(error)}`));
    }
  };

  const saveSnippet = () => {
    const name = snippetForm.name.trim();
    const command = snippetForm.command.trim();
    if (!name || !command) return sshUiSetError(t("请填写快捷命令的名称和命令内容"));
    if (snippetForm.scope !== "global" && !snippetForm.scopeId) return sshUiSetError(t("请选择命令适用的分组或服务器"));
    const next = [...commandSnippets, {
      id: crypto.randomUUID(), name, command, scope: snippetForm.scope,
      scopeId: snippetForm.scope === "global" ? null : snippetForm.scopeId
    }];
    saveCommandSnippets(next);
    setCommandSnippets(next);
    setSnippetForm({ name: "", command: "", scope: "global", scopeId: "" });
    setSnippetEditorOpen(false);
    sshUiSetError(null);
  };

  const removeSnippet = (item) => {
    if (!window.confirm(t(`删除自定义快捷命令“${item.name}”？`))) return;
    const next = commandSnippets.filter((entry) => entry.id !== item.id);
    saveCommandSnippets(next);
    setCommandSnippets(next);
  };

  /**
   * Hide one server tab from this pane. The host session is disconnected only
   * when no pane shows it any more, so a server open in both panes survives
   * closing it in one of them.
   */
  const closePaneTab = async (connectionId) => {
    if (!closeInView(viewId, connectionId)) return;
    try {
      await api.disconnect(connectionId);
      await refreshConnections(api);
    } catch (error) {
      // The server-side session remains alive when disconnect fails, so put the
      // local tab back rather than pretending it was released.
      openInView(viewId, connectionId);
      sshUiSetError(t(`断开服务器失败：${error?.message ?? String(error)}`));
    }
  };

  /**
   * v0.7.6 middle-click on a FOREIGN tab: hide it from this view's read-only
   * tabs only. The owner's connection keeps running (no disconnect call) —
   * this pane simply stops showing the other conversation's server.
   */
  const hideForeignTab = (connectionId) => {
    hideForeignInView(viewId, connectionId);
  };

  /**
   * Panel action "设为我的默认连接" (step two H, design: 连接上的按钮). The
   * panel has no conversation context of its own, so the target agent comes
   * from the host: exactly one RUNNING root agent gets picked automatically —
   * the operator is looking at that conversation. Any other shape opens the
   * explicit picker (0.6.2): the old "refuse with guidance" path deadlocked
   * real sessions, because an agent thinking, searching or waiting on a
   * question is alive but not running a fleet exec tool, so the working
   * probe never lit up and the refusal could never clear. Pointing at a
   * foreign connection is allowed: the borrow flow gates the agent's next
   * call, pointing is not using.
   */
  const [defaultTargetPicker, setDefaultTargetPicker] = useState(null);
  const confirmDefaultTarget = async (agent) => {
    const connectionId = defaultTargetPicker?.connectionId;
    setDefaultTargetPicker(null);
    if (!connectionId) return;
    try {
      await api.setDefaultConnectionForAgent(agent.agentKey, connectionId);
      sshUiSetError(null);
      await refreshConnections(api);
    } catch (error) {
      sshUiSetError(t(`设为默认连接失败：${error?.message ?? String(error)}`));
    }
  };
  const setAsDefaultConnection = async (connectionId) => {
    try {
      const { agents } = await api.agentsList();
      const decision = pickDefaultTarget(agents);
      if (decision.mode === "empty") {
        sshUiSetError(t("没有可指派的对话：当前没有任何活跃对话。"));
        return;
      }
      if (decision.mode === "auto") {
        await api.setDefaultConnectionForAgent(decision.agent.agentKey, connectionId);
        sshUiSetError(null);
        await refreshConnections(api);
        return;
      }
      setDefaultTargetPicker({ connectionId, agents: decision.agents });
    } catch (error) {
      sshUiSetError(t(`设为默认连接失败：${error?.message ?? String(error)}`));
    }
  };

  /**
   * v0.8.0 step 3a: 「转交…」 (design §2.6). Unlike "set as default" there is
   * no auto-pick — ownership is a deliberate hand-over, so the operator always
   * chooses from the live-agent list. The dialog confirms; the RPC runs on pick.
   */
  const [ownershipTransferPicker, setOwnershipTransferPicker] = useState(null);
  const startOwnershipTransfer = async (connectionId) => {
    try {
      const { agents } = await api.agentsList();
      if (!agents || agents.length === 0) {
        sshUiSetError(t("没有可转交的对话：当前没有任何活跃对话。"));
        return;
      }
      setOwnershipTransferPicker({ connectionId, agents });
    } catch (error) {
      sshUiSetError(t(`转交连接拥有权失败：${error?.message ?? String(error)}`));
    }
  };
  const confirmOwnershipTransfer = async (agent) => {
    const connectionId = ownershipTransferPicker?.connectionId;
    setOwnershipTransferPicker(null);
    if (!connectionId) return;
    try {
      await api.ownershipTransfer(connectionId, agent.agentKey);
      sshUiSetError(null);
      await refreshConnections(api);
    } catch (error) {
      sshUiSetError(t(`转交连接拥有权失败：${error?.message ?? String(error)}`));
    }
  };
  /** v0.8.0 step 3a: 「保留」 toggle (design §2.7) — flips the mark, refreshes. */
  const toggleConnectionKeep = async (conn) => {
    try {
      await api.connectionKeepSet(conn.connectionId, !(conn.keep === true));
      sshUiSetError(null);
      await refreshConnections(api);
    } catch (error) {
      sshUiSetError(t(`设置保留失败：${error?.message ?? String(error)}`));
    }
  };

  /**
   * v0.8.1: one action menu for the server strip. The three text buttons that
   * used to sit in every tab (设默认 / 保留 / 转交…) took ~136px of a tab
   * capped at 190px and squeezed the name to nothing, clipping the ×. They
   * now live behind each tab's ⋯ key. The menu renders in the panel ROOT —
   * the tab itself is `overflow: hidden` — and closes on an outside press,
   * a scroll that moves its anchor, a window resize, and whenever its
   * connection disappears.
   */
  const workspaceRef = useRef(null);
  const tabMenuRef = useRef(null);
  const [tabMenu, setTabMenu] = useState(null);
  const openTabMenu = (conn, trigger) => {
    // Toggle: clicking the ⋯ key of the already-open menu closes it. The
    // outside-click check skips the trigger, so the click lands here.
    if (tabMenu !== null && tabMenu.trigger === trigger) { setTabMenu(null); return; }
    const root = workspaceRef.current;
    if (!root) return;
    // Read both rects now, synchronously, while the event is being handled.
    const anchorRect = trigger.getBoundingClientRect();
    const containerRect = root.getBoundingClientRect();
    setTabMenu({
      connectionId: conn.connectionId,
      trigger,
      anchorRect: { left: anchorRect.left, bottom: anchorRect.bottom },
      containerRect: { left: containerRect.left, top: containerRect.top, width: containerRect.width, height: containerRect.height }
    });
  };
  const closeTabMenu = (returnFocus = false) => {
    if (returnFocus && tabMenu?.trigger?.isConnected) tabMenu.trigger.focus();
    setTabMenu(null);
  };
  useEffect(() => {
    if (tabMenu === null) return undefined;
    const dismiss = () => setTabMenu(null);
    // Only a scroll that MOVES the ⋯ key dismisses the menu: a busy terminal
    // fires scroll events constantly, and closing on any of them would shut
    // the menu the moment it opens beside a printing pane.
    const onScroll = () => {
      const rect = tabMenu.trigger?.getBoundingClientRect();
      if (!rect) return;
      if (Math.abs(rect.left - tabMenu.anchorRect.left) > 1 || Math.abs(rect.bottom - tabMenu.anchorRect.bottom) > 1) dismiss();
    };
    const onDocMouseDown = (event) => {
      if (tabMenuRef.current?.contains(event.target) || tabMenu.trigger?.contains(event.target)) return;
      dismiss();
    };
    document.addEventListener("mousedown", onDocMouseDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [tabMenu]);
  // The connection the open menu belongs to; null once it is gone.
  const tabMenuConn = tabMenu === null ? null
    : [...paneConnections, ...foreignConnections].find((conn) => conn.connectionId === tabMenu.connectionId) ?? null;
  useEffect(() => {
    if (tabMenu !== null && tabMenuConn === null) setTabMenu(null);
  }, [tabMenu, tabMenuConn]);

  return (
    <div ref={workspaceRef} style={panelStyles.workspace}>
      {tabMenu !== null && tabMenuConn !== null && (
        <TabActionsMenu
          conn={tabMenuConn}
          anchorRect={tabMenu.anchorRect}
          containerRect={tabMenu.containerRect}
          menuRef={tabMenuRef}
          onSetDefault={(connectionId) => { void setAsDefaultConnection(connectionId); }}
          onKeepToggle={(conn) => { void toggleConnectionKeep(conn); }}
          onTransfer={(connectionId) => { void startOwnershipTransfer(connectionId); }}
          onClose={closeTabMenu}
        />
      )}
      {/* v0.7.7 ARIA (plan §8.1): the server strip is a tablist; each row a tab. */}
      <div style={panelStyles.serverTabs} role="tablist" aria-label={t("服务器标签")}>
        {stripRows(
          ui.connections,
          paneConnections.map((conn) => conn.connectionId),
          foreignConnections.map((conn) => conn.connectionId)
        ).map(({ connection: conn, foreign }) => (
          <ServerTabRow
            key={conn.connectionId}
            conn={conn}
            isActive={conn.connectionId === resolvedActiveConnectionId}
            tone={ownershipTone(conn, chatSessionId)}
            ownerAction={ownerAction}
            foreign={foreign}
            onSelect={openConnectionInPane}
            onOwnerClick={openOwnerTab}
            onActionsOpen={openTabMenu}
            actionsOpen={tabMenu?.connectionId === conn.connectionId}
            onClose={closePaneTab}
            onAuxClose={foreign ? hideForeignTab : closePaneTab}
          />
        ))}
        {paneConnections.length === 0 && foreignConnections.length === 0 && <span style={panelStyles.connEmpty}>{t("还没有连接。")}</span>}
        {ownerBubble !== null && (
          <span role="status" style={panelStyles.ownerBubble} data-dsh-ssh-fleet-owner-bubble={ownerBubble.connectionId}>
            {ownerBubble.text}
          </span>
        )}
        <button
          type="button"
          className="dsh-ssh-fleet-add-btn"
          style={paneConnections.length === 0 ? panelStyles.serverTabAddLabeled : panelStyles.serverTabAdd}
          onClick={() => setDialogOpen(true)}
          title={t("连接服务器")}
          aria-label={t("连接新服务器")}
        >
          {paneConnections.length === 0 ? t("＋ 连接服务器") : t("＋")}
        </button>
        <TerminalAppearanceButton style={{ ...panelStyles.btnSmall, marginLeft: "auto", marginBottom: 4, flexShrink: 0,
          display: "inline-flex", alignItems: "center", justifyContent: "center", color: "var(--dsh-ssh-fleet-muted, #8b93a1)" }} />
      </div>

      {ui.error && <div style={panelStyles.error}>{ui.error}</div>}

      {/* v0.9.1: the key to the two marks, right where the confusion happened
          (the settings page carries the full legend, a page away). Shown only
          when this conversation owns a visible connection — that is when the
          blue fill and the selection rule sit side by side. */}
      {hasOwnToneTab && <TabMarkHint />}

      <OwnershipCard api={api} />

      {/* v0.9.1: the borrow bar follows the selection — it shows the live
          permissions of the connection being looked at (see BorrowCard). */}
      <BorrowCard api={api} viewedConnectionId={resolvedActiveConnectionId} />

      {defaultTargetPicker !== null && (
        <DefaultTargetPickerDialog
          agents={defaultTargetPicker.agents}
          onPick={(agent) => { void confirmDefaultTarget(agent); }}
          onCancel={() => setDefaultTargetPicker(null)}
        />
      )}

      {ownershipTransferPicker !== null && (
        <OwnershipTransferDialog
          agents={ownershipTransferPicker.agents}
          onPick={(agent) => { void confirmOwnershipTransfer(agent); }}
          onCancel={() => setOwnershipTransferPicker(null)}
        />
      )}

      <div style={panelStyles.tabs}>
        {[
          ["terminal", t("终端")],
          ["files", t("文件")],
          ["tunnels", t("转发")],
          ["snippets", t("快捷命令")]
        ].filter(([key]) => (key !== "tunnels" || showTunnels) && (key !== "snippets" || showSnippets)).map(([key, label]) => (
          <button
            key={key}
            onClick={() => {
              if (key === "snippets" && tab === "snippets") {
                setSnippetQuery("");
                setTab("terminal");
              } else setTab(key);
            }}
            disabled={!active && key !== "terminal" && key !== "snippets"}
            style={{
              ...panelStyles.tab,
              ...(tab === key ? panelStyles.tabActive : {})
            }}
          >
            {label}
          </button>
        ))}
        {showDatabase && <button
          onClick={() => setTab("database")}
          style={{
            ...panelStyles.tab,
            ...(tab === "database" ? panelStyles.tabActive : {})
          }}
          title={t("数据库连接与查询")}
        >
          {t("数据库")}
        </button>}
        {showLogs && <button
          onClick={() => setTab("logs")}
          style={{
            ...panelStyles.tab,
            ...(tab === "logs" ? panelStyles.tabActive : {})
          }}
          title={t("已录制的会话日志（可搜索、下载）")}
        >{t("日志")}</button>}
      </div>

      {!batchTask && pendingBatchCount > 0 && (
        <div style={panelStyles.batchNotice} onClick={openBatchTask}>{t(`⚡ ${pendingBatchCount} 个批量任务待处理，点击打开`)}</div>
      )}

      <div style={{ ...panelStyles.body, ...(tab === "terminal" ? { background: terminalColors.background, color: terminalColors.foreground } : {}) }}>
        <TabErrorBoundary key="terminal">
          <div style={{ ...panelStyles.tabPane, display: tab === "terminal" ? "flex" : "none", position: "relative" }}>
            {active && <ExecPolicyPill api={api} connectionId={active.connectionId} />}
            {paneConnections.length > 0 ? (
              paneConnections.map((conn) => {
                const sessionId = conn.sessions?.[0] ?? null;
                const isActive = conn.connectionId === resolvedActiveConnectionId;
                return (
                  <div
                    key={conn.connectionId}
                    id={serverTabPanelId(conn.connectionId)}
                    style={{ ...panelStyles.terminalPaneWrap, display: isActive ? "flex" : "none" }}
                    // Clicking into a pane is the operator saying "work here":
                    // a text-selection click hits this too, which is why
                    // bindAgent is idempotent for the already-bound pane.
                    onMouseDown={() => bindAgent(conn.connectionId)}
                  >
                    {sessionId ? (
                      <XtermView api={api} sessionId={sessionId} connectionId={conn.connectionId} />
                    ) : (
                      <div style={panelStyles.emptyState}>
                        {/* A connection an agent made with ssh_connect carries no
                            terminal by design; "closed" would read as a failure. */}
                        {conn.terminalOpened ? t("会话已关闭") : t("尚未打开终端")}
                        {isActive && (
                          <button onClick={openSession} disabled={ui.busy} style={{ ...panelStyles.btnTiny, marginTop: 8 }}>
                            {ui.busy ? t("忙…") : t("打开终端")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div style={panelStyles.emptyState}>{t("未连接")}</div>
            )}
          </div>
        </TabErrorBoundary>
        {active && (
          <>
            <TabErrorBoundary key="files">
              <div style={{ ...panelStyles.tabPane, display: tab === "files" ? "flex" : "none" }}>
                <SshFiles
                  api={api}
                  connectionId={active.connectionId}
                  onCd={cdFromFiles}
                  initialPath={ui.projectTarget?.connectionId === active.connectionId ? ui.projectTarget.path : "/"}
                />
              </div>
            </TabErrorBoundary>
            {showTunnels && <TabErrorBoundary key="tunnels">
              <div style={{ ...panelStyles.tabPane, display: tab === "tunnels" ? "flex" : "none" }}>
                <SshTunnels api={api} connectionId={active.connectionId} />
              </div>
            </TabErrorBoundary>}
          </>
        )}
        {showDatabase && <TabErrorBoundary key="database">
          <div style={{ ...panelStyles.tabPane, display: tab === "database" ? "flex" : "none" }}>
            <SshDatabase api={api} />
          </div>
        </TabErrorBoundary>}
        {showLogs && <TabErrorBoundary key="logs">
          <div style={{ ...panelStyles.tabPane, display: tab === "logs" ? "flex" : "none" }}>
            <SshLogs api={api} />
          </div>
        </TabErrorBoundary>}
        {showSnippets && <TabErrorBoundary key="snippets">
          <div style={{ ...panelStyles.tabPane, display: tab === "snippets" ? "flex" : "none" }}>
            <div style={panelStyles.snippetPage}>
              <div style={panelStyles.snippetPageHeading}>{t("快捷命令")}</div>
              <div style={panelStyles.snippetToolbar}>
                <div style={panelStyles.snippetHint}>{t("点击仅填入终端输入行，按 Enter 后才执行。")}</div>
                <button type="button" onClick={() => setSnippetEditorOpen((open) => !open)} style={panelStyles.snippetAdd}>{snippetEditorOpen ? t("收起") : t("＋ 自定义")}</button>
              </div>
              {snippetEditorOpen && <div style={panelStyles.snippetEditor}>
                <input value={snippetForm.name} onChange={(event) => setSnippetForm({ ...snippetForm, name: event.target.value })} placeholder={t("名称")} style={panelStyles.snippetEditorName} />
                <input value={snippetForm.command} onChange={(event) => setSnippetForm({ ...snippetForm, command: event.target.value })} placeholder={t("命令，例如：systemctl status {{service}}")} style={panelStyles.snippetEditorCommand} />
                <select value={snippetForm.scope} onChange={(event) => setSnippetForm({ ...snippetForm, scope: event.target.value, scopeId: "" })} style={panelStyles.snippetEditorScope}>
                  <option value="global">{t("所有服务器")}</option><option value="group">{t("指定分组")}</option><option value="profile">{t("指定服务器")}</option>
                </select>
                {snippetForm.scope === "group" && <select value={snippetForm.scopeId} onChange={(event) => setSnippetForm({ ...snippetForm, scopeId: event.target.value })} style={panelStyles.snippetEditorScope}><option value="">{t("选择分组")}</option>{groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}</select>}
                {snippetForm.scope === "profile" && <select value={snippetForm.scopeId} onChange={(event) => setSnippetForm({ ...snippetForm, scopeId: event.target.value })} style={panelStyles.snippetEditorScope}><option value="">{t("选择服务器")}</option>{profiles.map((profile) => <option key={profile.profileId} value={profile.profileId}>{profile.name || profile.host}</option>)}</select>}
                <button type="button" onClick={saveSnippet} style={panelStyles.snippetSave}>{t("保存")}</button>
              </div>}
              <input
                ref={snippetSearchRef}
                value={snippetQuery}
                onChange={(event) => setSnippetQuery(event.target.value)}
                placeholder={t("搜索名称或命令，例如：nginx、日志、docker…")}
                style={panelStyles.snippetSearch}
              />
              {!active && <div style={panelStyles.snippetEmpty}>{t("请先连接服务器；你仍可浏览和搜索内置命令。")}</div>}
              <div style={panelStyles.snippetList}>
                {snippetDraft && <SnippetParameterForm
                  key={snippetDraft.item.id}
                  draft={snippetDraft}
                  onCancel={() => setSnippetDraft(null)}
                  onFill={(command) => fillSnippet(command, snippetDraft.sessionId)}
                />}
                {visibleCommandSnippets.map((item) => (
                  <div key={item.id} style={panelStyles.snippetCard}>
                    <button type="button" onClick={() => chooseSnippet(item)} disabled={!active} style={panelStyles.snippetCardMain}>
                      <strong>{item.name}{!item.builtIn && <small style={panelStyles.snippetCustomBadge}>{t("自定义")}</small>}</strong><code>{item.command}</code>
                    </button>
                    {!item.builtIn && <button type="button" onClick={() => removeSnippet(item)} title={t(`删除 ${item.name}`)} aria-label={t(`删除 ${item.name}`)} style={panelStyles.snippetDelete}>×</button>}
                  </div>
                ))}
                {visibleCommandSnippets.length === 0 && (
                  <div style={panelStyles.snippetEmpty}>{t("没有匹配的快捷命令。点击右上角“＋ 自定义”即可添加。")}</div>
                )}
              </div>
            </div>
          </div>
        </TabErrorBoundary>}
      </div>

      {dialogOpen && <ConnectDialog api={api} credentials={credentials} onConnected={openConnectionInPane} onClose={() => setDialogOpen(false)} />}

      {batchTask && <BatchDialog api={api} task={batchTask} onDone={() => setBatchTask(null)} />}
    </div>
  );
}

function SnippetParameterForm({ draft, onCancel, onFill }) {
  const [values, setValues] = useState({});
  const [busy, setBusy] = useState(false);
  const preview = expandSnippet(draft.item.command, values);
  const complete = draft.parameters.every((name) => Object.hasOwn(values, name) && values[name].trim());
  const submit = async (event) => {
    event.preventDefault();
    if (preview === null || busy) return;
    setBusy(true);
    try { await onFill(preview); } finally { setBusy(false); }
  };
  return <form onSubmit={submit} style={panelStyles.snippetParameters} onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onCancel(); }
  }}>
    <strong>{draft.item.name}</strong>
    {draft.parameters.map((name, index) => <label key={name} style={panelStyles.field}>
      <span>{name}</span>
      <input value={Object.hasOwn(values, name) ? values[name] : ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })} style={panelStyles.input} autoFocus={index === 0} required />
    </label>)}
    {preview === null && complete && <span role="alert">{t("参数占位符必须放在引号外，命令和参数不能包含控制字符。")}</span>}
    {preview !== null && <label style={panelStyles.field}>
      <span>{t("命令预览")}</span>
      <output style={{ ...panelStyles.input, fontFamily: "monospace", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{preview}</output>
    </label>}
    <div style={{ display: "flex", gap: 6 }}>
      <button type="submit" disabled={preview === null || busy} style={panelStyles.snippetSave}>{t("填入终端")}</button>
      <button type="button" onClick={onCancel} style={panelStyles.snippetAdd}>{t("取消")}</button>
    </div>
  </form>;
}

/**
 * Execution-policy pill (operator-only): shows the tier in force for the
 * active connection and switches it for this session. Loosening asks for a
 * confirmation; tightening is instant. The switch lives in memory on the
 * connection record and never persists — a reconnect falls back to the
 * resource/global policy, so a forgotten session release cannot outlive its
 * terminal.
 */
function ExecPolicyPill({ api, connectionId }) {
  const [info, setInfo] = useState(null);
  const [open, setOpen] = useState(false);
  const [confirmTier, setConfirmTier] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setInfo(null);
    let alive = true;
    api.execPolicyGet(connectionId).then((value) => { if (alive) setInfo(value); }).catch(() => {});
    return () => { alive = false; };
  }, [api, connectionId]);

  const applyTier = async (tier) => {
    setBusy(true);
    try {
      const value = await api.execPolicySet(connectionId, tier);
      setInfo(value);
    } catch (error) {
      sshUiSetError(t(`无法切换执行策略：${error?.message ?? String(error)}`));
    } finally {
      setBusy(false);
    }
  };

  const choose = (tier) => {
    setOpen(false);
    if (!info || busy || tier === info.effective) return;
    // Loosening is the direction that can destroy data: confirm it. Tightening
    // (or the same tier) applies at once.
    if (TIER_ORDER[tier] > TIER_ORDER[info.effective]) setConfirmTier(tier);
    else applyTier(tier);
  };

  const menuRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const tier = info?.effective ?? "standard";
  const sessionScoped = info?.source === "session";
  const [hover, setHover] = useState(false);
  const expanded = hover || open;
  // Collapsed corner chip: by default ONLY a tier-colored dot hugging the
  // bottom-left edge — a translucent 15px circle that practically never covers
  // terminal output. Hovering (or an open menu) expands it to the full tier
  // name and restores opacity; moving away collapses it again. allowAll stays
  // a red dot even collapsed, so a released gate never fully disappears.

  return (
    <div
      ref={menuRef}
      style={{ position: "absolute", left: 14, bottom: 14, zIndex: 6 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        title={t("AI 命令执行策略（仅操作者可切换，本次会话内生效）")}
        className="dsh-ssh-fleet-policy-chip"
        style={{
          ...panelStyles.policyChip,
          ...(expanded ? panelStyles.policyChipExpanded : {}),
          ...(tier === "custom" ? panelStyles.policyChipCustom : {}),
          ...(tier === "allowAll" ? panelStyles.policyChipAllowAll : {})
        }}
      >
        <span style={{ ...panelStyles.policyDot, ...(tier === "custom" ? panelStyles.policyDotCustom : {}), ...(tier === "allowAll" ? panelStyles.policyDotAllowAll : {}) }} aria-hidden="true" />
        {expanded && (
          <span>{execPolicyLabel(tier)}{sessionScoped ? t("（会话）") : ""}</span>
        )}
      </button>
      {open && (
        <div style={panelStyles.policyMenu} role="menu">
          {["standard", "custom", "allowAll"].map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => choose(candidate)}
              style={{ ...panelStyles.policyMenuItem, ...(candidate === tier ? panelStyles.policyMenuItemActive : {}) }}
            >
              <div style={{ ...panelStyles.policyMenuItemTitle, ...(candidate === "allowAll" ? panelStyles.policyMenuItemAllowAll : {}) }}>{execPolicyLabel(candidate)}{candidate === tier ? t("（当前）") : ""}</div>
              <div style={panelStyles.policyMenuItemDesc}>
                {candidate === "standard" && t("破坏性命令一律拦截，由操作者在会话内审批后才执行")}
                {candidate === "custom" && t("放行勾选的类别及精确匹配的命令")}
                {candidate === "allowAll" && t("AI 可直接执行任何命令，含不可逆删除（不进回收站）")}
              </div>
            </button>
          ))}
          <div style={panelStyles.policyMenuHint}>{t("切换仅对本次会话生效；断开或重连后恢复资源/全局设置。")}</div>
        </div>
      )}
      {confirmTier !== null && (
        <div
          style={panelStyles.pendingModalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={t("放宽执行策略")}
          onClick={() => setConfirmTier(null)}
        >
          <div style={panelStyles.policyModal} onClick={(e) => e.stopPropagation()}>
            <div style={panelStyles.policyModalTitle}>{t(`确认放宽为「${execPolicyLabel(confirmTier)}」？`)}</div>
            {confirmTier !== null && (
              <div style={panelStyles.policyModalHint}>
                {execPolicyLooseningDetail(confirmTier, info?.allow?.length ?? 0)}
              </div>
            )}
            <div style={panelStyles.dialogActions}>
              <button type="button" style={panelStyles.btnSecondary} onClick={() => setConfirmTier(null)}>{t("取消")}</button>
              <button type="button" style={panelStyles.btnPrimary} disabled={busy} onClick={() => { const tier2 = confirmTier; setConfirmTier(null); applyTier(tier2); }}>{busy ? t("忙…") : t("确认放宽")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Width of the server-tab action menu (px). */
const TAB_ACTIONS_MENU_WIDTH = 240;

/**
 * v0.8.1: the server tab's action menu (设默认 / 保留 / 转交…). It renders in
 * the panel ROOT, never inside the tab: the tab is `overflow: hidden` and
 * would clip it. The caller passes the ⋯ key's viewport rect and the panel
 * root's viewport rect; the menu derives its absolute position from the two.
 * `menuRef` is the caller's ref (no forwardRef — the host React version is
 * not pinned) and is what the caller's outside-click check reads.
 */
export function TabActionsMenu({ conn, anchorRect, containerRect, menuRef, onSetDefault, onKeepToggle, onTransfer, onClose }) {
  const left = Math.max(8, Math.min(anchorRect.left - containerRect.left, containerRect.width - TAB_ACTIONS_MENU_WIDTH - 8));
  const top = anchorRect.bottom - containerRect.top + 4;
  const maxHeight = Math.max(96, containerRect.height - top - 8);
  const kept = conn.keep === true;

  const items = () => (menuRef.current ? [...menuRef.current.querySelectorAll('[role="menuitem"]')] : []);

  useEffect(() => {
    // preventScroll: a focus-induced scroll would trip the caller's
    // scroll-to-dismiss listener the moment the menu opens.
    items()[0]?.focus({ preventScroll: true });
  }, []);

  const choose = (action) => (event) => {
    event.stopPropagation();
    action();
    onClose(true);
  };

  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (event.key === "Tab") { onClose(false); return; }
    const list = items();
    if (list.length === 0) return;
    const index = list.indexOf(document.activeElement);
    let next = null;
    if (event.key === "ArrowDown") next = (index + 1) % list.length;
    else if (event.key === "ArrowUp") next = (index - 1 + list.length) % list.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = list.length - 1;
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("连接操作")}
      data-dsh-ssh-fleet-tab-menu={conn.connectionId}
      style={{ ...panelStyles.tabActionsMenu, left, top, maxHeight }}
      onKeyDown={onKeyDown}
      // A middle click inside the menu must never read as the tab's own
      // middle-click-to-close.
      onAuxClick={(event) => event.stopPropagation()}
    >
      {onSetDefault !== undefined && (
        <button
          type="button"
          role="menuitem"
          className="dsh-ssh-fleet-tab-menu-item"
          data-dsh-ssh-fleet-menu-item="set-default"
          style={panelStyles.policyMenuItem}
          aria-label={t(`把 ${conn.name || conn.host} 设为默认连接`)}
          onClick={choose(() => onSetDefault(conn.connectionId))}
        >
          <div style={panelStyles.policyMenuItemTitle}>{t("设默认")}</div>
          <div style={panelStyles.policyMenuItemDesc}>{t("把当前对话的默认连接指向此服务器；指向别人建立的连接时，Agent 后续调用会走借用流程（操作者批准后生效）。")}</div>
        </button>
      )}
      {onKeepToggle !== undefined && (
        <button
          type="button"
          role="menuitem"
          className="dsh-ssh-fleet-tab-menu-item"
          data-dsh-ssh-fleet-menu-item="keep"
          style={panelStyles.policyMenuItem}
          aria-label={kept ? t(`取消保留 ${conn.name || conn.host}`) : t(`保留 ${conn.name || conn.host}`)}
          onClick={choose(() => onKeepToggle(conn))}
        >
          <div style={panelStyles.policyMenuItemTitle}>{kept ? t("取消保留") : t("保留")}</div>
          <div style={panelStyles.policyMenuItemDesc}>
            {kept
              ? t("已保留：自动回收与自动转交都会跳过此连接。点击取消保留。")
              : t("保留此连接：自动回收与自动转交都会跳过它（保留随连接走，转交后仍有效）。仅内存标记，插件重启后清空。")}
          </div>
        </button>
      )}
      {onTransfer !== undefined && (
        <button
          type="button"
          role="menuitem"
          className="dsh-ssh-fleet-tab-menu-item"
          data-dsh-ssh-fleet-menu-item="transfer"
          data-dsh-ssh-fleet-transfer="true"
          style={panelStyles.policyMenuItem}
          aria-label={t(`转交 ${conn.name || conn.host} 的拥有权`)}
          onClick={choose(() => onTransfer(conn.connectionId))}
        >
          <div style={panelStyles.policyMenuItemTitle}>{t("转交…")}</div>
          <div style={panelStyles.policyMenuItemDesc}>{t("把此连接的拥有权转交给另一个对话。转交后新拥有者获得全部能力；无主连接（操作者自建）也可转交。")}</div>
        </button>
      )}
    </div>
  );
}

/**
 * One server tab in the strip (v0.7.3, named export so the render test can
 * mount it). The strip's member tabs and its read-only tabs share it: a
 * read-only tab is a live connection this pane is NOT a member of — another
 * conversation's, or this one's shown by a sibling pane — listed so that a
 * conversation which owns nothing still sees what exists. It has no close
 * button (it is not in this pane), and clicking it opens it here, which is
 * when it becomes a member.
 *
 * Marks: `tone` is "own" (this conversation opened it), "other" (another
 * conversation did) or null (the operator's own, or no session context —
 * the pre-0.7.3 look). Own tabs are deep blue from the
 * `--dsh-ssh-fleet-own-*` variables applyWorkspaceTheme writes per host
 * theme (see ownership-tone.js for the contrast arithmetic). Other tabs are
 * the native neutral tab plus two SHAPE marks (design G, the operator's
 * pick): a dashed edge and a hollow dashed badge — no fill colour at all.
 *
 * The owner badge: on an "other" tab it is a BUTTON and hollow (a 1.5px
 * dashed stroke in the muted colour; `data-dsh-ssh-fleet-owner-badge="hollow"`).
 * With the host's
 * navigation service it jumps to the owning conversation (`onOwnerClick`
 * → uiWorkspace.openSession); without one the click still names the
 * conversation in an on-screen note. On "own" tabs it stays a solid image —
 * the owning conversation is the one being looked at.
 *
 * v0.8.1: the three action buttons that used to sit in every tab (设默认 /
 * 保留 / 转交…) collapse into the ⋯ key — together they took ~136px of a tab
 * capped at 190px, squeezed the name to nothing and clipped the ×. The row's
 * width budget (maxWidth 224) is: name ≥52 + padding 16, owner badge 27,
 * borrower badge ≥38, queue badge ≥34, ⋯ 20, × 19.4, gaps 10, borders 2 →
 * 218.4 ≤ 224. The actions render in the panel root (TabActionsMenu), never
 * inside this `overflow: hidden` tab.
 */
export function ServerTabRow({ conn, isActive, tone = null, ownerAction = "note", foreign = false, onSelect, onOwnerClick, onActionsOpen, actionsOpen = false, onClose, onAuxClose }) {
  // Multi-agent scoping: every agent has its own default connection, so
  // there is no single "the agent's connection" any more. The badge
  // marks a connection an AGENT opened (its owner); which terminal the
  // operator is looking at is a separate thing and gets no badge.
  const ownedByAgent = typeof conn.owner === "string" && conn.owner.length > 0;
  // Step-two H: live borrow permissions show for their whole life
  // (decision 6①) — "被 XX 借用中" while active, "等待借用者程序退出"
  // while the gentle revocation drains. The exec FIFO shows the first
  // three waiters plus an "and N more" count (decision 6⑧).
  const borrowers = conn.borrowers ?? [];
  const borrowerLabel = borrowers.length === 0
    ? null
    : borrowers.length === 1
      ? (borrowers[0].title || borrowers[0].label)
      : `${borrowers[0].title || borrowers[0].label} +${borrowers.length - 1}`;
  const borrowerRevoking = borrowers.some((entry) => entry.revoking);
  const queue = conn.queue ?? null;
  // Tone styles come AFTER the active style so own's colour survives
  // selection. v0.9.1: a tone no longer paints the selection rule either —
  // the rule is one colour for every tab (see SELECTION_LINE).
  const toneStyle = tone === "own" ? panelStyles.serverTabOwn : tone === "other" ? panelStyles.serverTabOther : null;
  // v0.9.1: "own" has no active override any more — the selection rule is one
  // colour for every tab, so a tone only ever paints the fill.
  const toneActiveStyle = tone === "other" ? panelStyles.serverTabOtherActive : null;
  const badgeStyle = tone === "own" ? panelStyles.agentBadgeOwn : tone === "other" ? panelStyles.agentBadgeOther : null;
  // v0.7.6 top line: the connection row carries `agentActive` (host-computed
  // in-flight / borrowed / owner-running signal, see connectionAgentActive).
  // The ::before rule paints the 2px through-line; the class only toggles it.
  // v0.7.7 tri-state (plan §6.2): true → draw; false → host confirmed idle,
  // don't draw; undefined (older host / RPC miss / row absent from list) →
  // "unknown", DON'T draw either (never guessed) but keep the anchor so a
  // missed report stays traceable instead of masquerading as "idle".
  const agentActiveRaw = conn.agentActive;
  const agentActive = agentActiveRaw === true;
  const agentActiveAnchor = agentActiveRaw === true ? "true" : agentActiveRaw === false ? "false" : "unknown";
  // v0.7.3: the badge tooltip ends at "是其默认连接。" — the sentence about
  // every agent using its own default moved out (the operator asked for a
  // shorter tooltip; the "设默认" button keeps its own explanation).
  // v0.8.1: a connection opened by a conversation BELOW this one — a forked
  // session or a sub-agent — reads as "own" here (ownership follows the root
  // conversation, see ownershipTone). The old tooltip named that lower
  // conversation ("由对话「X」建立") and read as someone else's connection;
  // say what it is.
  const ownerBelowRoot = typeof conn.ownerRootKey === "string" && conn.ownerRootKey !== ""
    && typeof conn.ownerKey === "string" && conn.ownerKey !== "" && conn.ownerKey !== conn.ownerRootKey;
  const ownerTitle = tone === "own" && ownerBelowRoot
    ? (conn.ownerTitle
      ? t(`由本对话的分支「${conn.ownerTitle}」建立，是其默认连接。`)
      : t(`由本对话的子代理（${conn.owner}）建立，是其默认连接。`))
    : (conn.ownerTitle
      ? t(`由对话「${conn.ownerTitle}」建立，是其默认连接。`)
      : t(`由 Agent（${conn.owner}）建立，是其默认连接。`));
  // v0.9.1: what the two marks MEAN, in one sentence the operator can read
  // without the source. The fill says who owns the connection, the rule says
  // which one is on screen — the two were easy to mix up.
  const markHint = t("底色＝归属：蓝＝本对话建立，灰＝其他对话建立；下划线＝你正在查看的这一条（下方显示它的终端）");
  // The tooltip keeps everything it always showed (endpoint, agent-built,
  // single-session host, not-in-this-pane) and adds the mark explanation.
  const tabTitle = `${conn.username}@${conn.host}:${conn.port}${ownedByAgent ? t("（由 Agent 建立）") : ""}${conn.restrictedHost ? t("（单会话主机）") : ""}${foreign ? t("（未在此栏打开；点击在此栏查看）") : ""} · ${markHint}`;
  return (
    <div
      className={`dsh-ssh-fleet-tab${tone ? ` dsh-ssh-fleet-tab-${tone}` : ""}${foreign ? " dsh-ssh-fleet-tab-foreign" : ""}${isActive ? " dsh-ssh-fleet-tab-active" : ""}${agentActive ? " dsh-ssh-fleet-tab-active-line" : ""}`}
      // v0.7.7 ARIA (plan §8.1): role on the row keeps the host Sidebar's tab
      // semantics untouched; only the SELECTED tab carries aria-controls (the
      // pane area renders the active connection's pane alone). Risk R1: move
      // role to the inner button only if the host a11y tree objects.
      role="tab"
      aria-selected={isActive ? "true" : "false"}
      aria-controls={isActive ? serverTabPanelId(conn.connectionId) : undefined}
      aria-label={`${conn.name || `${conn.username}@${conn.host}`}${isActive ? t("，正在查看") : ""}${agentActive ? t("，Agent 正在操作") : ""}`}
      // `server-tab`, not `tab`: the conversation strip's injected SSH button
      // already owns `data-dsh-ssh-fleet-tab="true"` (index.jsx).
      data-dsh-ssh-fleet-server-tab={conn.connectionId}
      data-dsh-ssh-fleet-owner-tone={tone ?? undefined}
      data-dsh-ssh-fleet-agent-active={agentActiveAnchor}
      onAuxClick={(event) => {
        // v0.7.6 middle-click closes a server tab. Own tabs mirror the × (the
        // caller passes the same disconnect handler); foreign tabs only hide
        // from this view (the caller passes a viewer-local hide). button===1
        // keeps it to the middle button — auxclick also fires for other aux
        // buttons, and those must not close anything.
        if (event.button !== 1) return;
        event.preventDefault();
        onAuxClose?.(conn.connectionId);
      }}
      // v0.9.1: the WHOLE tab selects it — the name, the empty space, the
      // amber borrower badge and own's robot glyph all do the same thing now.
      // The resident controls keep their own behaviour and never turn into a
      // selection: the ⋯ key and the "other" robot badge already stop the
      // propagation, the × does it now, and the name button simply lets the
      // click bubble up to here (one call path, not two).
      onClick={(event) => {
        // Only the primary button selects — a middle click closes (onAuxClick).
        if (event.button !== 0) return;
        onSelect?.(conn.connectionId);
      }}
      title={tabTitle}
      style={{ ...panelStyles.serverTab, ...(isActive ? panelStyles.serverTabActive : {}), ...(ownedByAgent && tone === null ? panelStyles.serverTabAgent : {}), ...(toneStyle ?? {}), ...(isActive ? toneActiveStyle ?? {} : {}), ...(foreign ? panelStyles.serverTabForeign : {}), ...(isActive ? panelStyles.serverTabSelectedRule : panelStyles.serverTabUnselectedRule), ...(!isActive && tone === "own" ? panelStyles.serverTabOwnDim : {}) }}
    >
      <button
        type="button"
        style={panelStyles.serverTabLabel}
        title={tabTitle}
      >
        {conn.name || `${conn.username}@${conn.host}`}
      </button>
      {ownedByAgent && (
        tone === "other" ? (
          <button
            type="button"
            className="dsh-ssh-fleet-owner-badge"
            style={{ ...panelStyles.agentBadge, ...(badgeStyle ?? {}) }}
            data-dsh-ssh-fleet-agent-owner={conn.owner}
            data-dsh-ssh-fleet-owner-action={ownerAction}
            title={ownerTitle}
            aria-label={ownerAction === "jump" ? t("跳转到建立此连接的对话") : t("显示建立此连接的对话")}
            onClick={(event) => { event.stopPropagation(); onOwnerClick?.(conn); }}
          >
            <IconRobot16 size={15} />
            {/* v0.7.7 shape redundancy (D8): a "↗" corner mark so own/other
                differ by SHAPE, not colour alone. Decorative — the badge's
                aria-label carries the meaning. */}
            <span
              aria-hidden="true"
              className="dsh-ssh-fleet-owner-jump-mark"
              data-dsh-ssh-fleet-badge-jump="other"
              style={{ position: "absolute", top: -2, right: -2, fontSize: 9, lineHeight: 1, color: "var(--dsh-ssh-fleet-other-badge-fg, #374151)" }}
            >
              ↗
            </span>
          </button>
        ) : (
          <span
            style={{ ...panelStyles.agentBadge, ...(badgeStyle ?? {}) }}
            data-dsh-ssh-fleet-agent-owner={conn.owner}
            role="img"
            title={ownerTitle}
            aria-label={ownerTitle}
          >
            <IconRobot16 size={15} />
          </span>
        )
      )}
      {borrowerLabel !== null && (
        <span
          style={{ ...panelStyles.borrowerBadge, ...(borrowerRevoking ? panelStyles.borrowerBadgeRevoking : {}) }}
          data-dsh-ssh-fleet-borrowers={borrowers.map((entry) => entry.agentKey).join(",")}
          title={borrowerRevoking
            ? t(`已发起收回，等待借用者（${borrowers.map((entry) => entry.label).join(t("、"))}）的在途程序退出后交还。`)
            : t(`正在被 ${borrowers.map((entry) => entry.label).join(t("、"))} 借用；许可可在下方借用区收回。`)}
        >
          {borrowerRevoking ? t("收回中") : borrowerLabel}
        </span>
      )}
      {queue !== null && (
        <span
          style={panelStyles.queueBadge}
          // No nested t(): the inner "等 N 个" is appended after the
          // outer template so each entry anchors on its own literal
          // (a pre-translated tail would break the zh-template match).
          title={t(`等待写入/执行排队的 Agent（前 ${Math.min(3, queue.depth)} 个）：${queue.waiters.join(t("、"))}`) + (queue.depth > 3 ? t(`，等 ${queue.depth - 3} 个`) : "")}
        >
          {t(`排队 ${queue.depth}`)}
        </span>
      )}
      {onActionsOpen !== undefined && (
        <button
          type="button"
          className={`dsh-ssh-fleet-tab-more${conn.keep === true ? " dsh-ssh-fleet-tab-more-kept" : ""}`}
          style={panelStyles.tabMoreBtn}
          data-dsh-ssh-fleet-more="true"
          // v0.8.1: the keep anchor moves from the old text button to this
          // key; the value contract ("true" / "false") is unchanged.
          data-dsh-ssh-fleet-keep={conn.keep === true ? "true" : "false"}
          aria-haspopup="menu"
          aria-expanded={actionsOpen}
          aria-label={conn.keep === true ? t("连接操作，已保留") : t("连接操作")}
          title={t("连接操作")}
          onClick={(event) => { event.stopPropagation(); onActionsOpen(conn, event.currentTarget); }}
        >
          {/* Shape, not colour, says "kept": a pin replaces the three dots. */}
          {conn.keep === true ? (
            <svg data-dsh-ssh-fleet-keep-mark="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 2.5h4l-.8 4.2 2.5 2.3H4.3l2.5-2.3z" />
              <path d="M8 9v4.5" />
            </svg>
          ) : (
            <svg data-dsh-ssh-fleet-more-dots="true" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="8" r="1.4" />
              <circle cx="8" cy="8" r="1.4" />
              <circle cx="13" cy="8" r="1.4" />
            </svg>
          )}
        </button>
      )}
      {!foreign && (
        <button
          type="button"
          style={panelStyles.serverTabClose}
          // v0.9.1: the whole tab is clickable now — the × must not turn a
          // close into a selection, so it stops the click here.
          onClick={(event) => { event.stopPropagation(); onClose?.(conn.connectionId); }}
          title={t("关闭此栏标签（两栏都关闭后断开服务器）")}
          aria-label={t(`关闭此栏的 ${conn.name || conn.host} 标签`)}
        >
          ×
        </button>
      )}
    </div>
  );
}

const panelStyles = {
  /** The workspace fill: fits the official Sidebar's tab body (block parent
   * with a definite height). */
  workspace: {
    boxSizing: "border-box",
    flex: "1 1 auto",
    height: "100%",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    position: "relative",
    background: "var(--dsh-ssh-fleet-bg, #101418)",
    fontFamily: "var(--dsw-font-family, system-ui, sans-serif)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)"
  },
  btnSmall: {
    background: "transparent",
    border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)",
    borderRadius: 6,
    width: 26,
    height: 26,
    cursor: "pointer",
    fontSize: 14,
    lineHeight: 1
  },
  btnTiny: {
    background: "transparent",
    border: "1px solid #3a414b",
    color: "#d7dbe2",
    borderRadius: 6,
    padding: "2px 8px",
    fontSize: 12,
    cursor: "pointer"
  },
  serverTabs: {
    display: "flex",
    gap: 2,
    padding: "6px 8px 0",
    borderBottom: "1px solid var(--dsh-ssh-fleet-border, #1f242c)",
    flex: "none",
    alignItems: "center",
    flexWrap: "wrap",
    maxHeight: 120,
    overflowY: "auto"
  },
  /**
   * v0.9.1: the one-line key to the two tab marks (blue fill = this
   * conversation's connection, the rule = the tab being looked at). Quiet by
   * design: 11px muted text on the panel, no border of its own.
   */
  tabMarkHint: {
    flex: "none",
    padding: "3px 8px 4px",
    fontSize: 11,
    lineHeight: "14px",
    color: "var(--dsh-ssh-fleet-muted, #8b93a1)",
    background: "transparent"
  },
  serverTab: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    // v0.9.1: the selection rule gets its own 3px band on EVERY tab (only the
    // selected one paints it), so switching the selection moves nothing. The
    // band is drawn last in the style merge, so no tone colour can re-tint it.
    // Written as longhands, not a shorthand: a later border-bottom-color
    // would otherwise reset the shorthand's width in the DOM's style object.
    borderBottomWidth: "3px",
    borderBottomStyle: "solid",
    borderBottomColor: "transparent",
    borderRadius: "6px 6px 0 0",
    background: "var(--dsh-ssh-fleet-tab, #1a1f26)",
    color: "var(--dsh-ssh-fleet-muted, #8b93a1)",
    overflow: "hidden",
    flex: "none",
    maxWidth: 224,
    // v0.9.1: the whole tab is clickable — say so with the pointer.
    cursor: "pointer"
  },
  serverTabActive: {
    background: "var(--dsh-ssh-fleet-bg, #101418)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)"
  },
  /**
   * The connection the agent's connection-less tool calls resolve to.
   *
   * RoyalBlue3, picked by the operator. It sits close to the active-tab
   * underline (#2d6cdf), so the tab outline is only half the signal — the solid
   * chip with the robot glyph is what actually separates "the agent is here"
   * from "this tab is selected".
   *
   * Solid fill with white ink: royal blue is dark enough for a white glyph
   * (~5.8:1), and a chip that carries its own fill reads the same on both
   * Sidebar themes.
   */
  serverTabAgent: {
    borderColor: "#3a5fcd",
    boxShadow: "inset 0 0 0 1px rgba(58, 95, 205, .9)"
  },
  agentBadge: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    marginRight: 2,
    padding: "2px 4px",
    borderRadius: 999,
    background: "#3a5fcd",
    border: "1px solid #3a5fcd",
    color: "#ffffff",
    cursor: "default"
  },
  /**
   * v0.7.3 ownership marks (design G — the operator's pick after rejecting
   * the colour-coded cut). Own keeps its blue: the variables are written
   * per host theme by applyWorkspaceTheme from ownership-tone.js, where the
   * contrast of every pair is asserted, and merged AFTER serverTabActive so
   * the fill survives selection (only the active rule is swapped). Other is
   * the native neutral tab plus two SHAPE marks: a dashed edge and a hollow
   * dashed badge — no fill colour at all.
   */
  serverTabOwn: {
    background: "var(--dsh-ssh-fleet-own-bg)",
    color: "var(--dsh-ssh-fleet-own-fg)",
    borderColor: "var(--dsh-ssh-fleet-own-border)",
    boxShadow: "none"
  },
  /**
   * v0.9.1: an UNSELECTED own tab wears the stepped-back blue, so the
   * selected tab's blue reads brighter than the others. The ink and the badge
   * are untouched (see ownership-tone.js for the arithmetic).
   */
  serverTabOwnDim: {
    background: "var(--dsh-ssh-fleet-own-dim-bg)"
  },
  /**
   * v0.7.6: "other" is now a GREY fill (the operator's final semantics) with
   * matching ink and edge, replacing design G's neutral-plus-dashed cut. The
   * variables are written per theme by applyWorkspaceTheme (ownership-tone.js);
   * merged AFTER serverTabActive so the fill survives selection.
   */
  serverTabOther: {
    background: "var(--dsh-ssh-fleet-other-bg)",
    color: "var(--dsh-ssh-fleet-other-fg)",
    borderColor: "var(--dsh-ssh-fleet-other-border)",
    boxShadow: "none"
  },
  /** Selected "other": keep the native accent underline, add the faint brightening. */
  serverTabOtherActive: {
    boxShadow: "inset 0 0 0 100px rgba(255, 255, 255, 0.06)"
  },
  /**
   * v0.9.1: the SELECTION rule. One colour for every tab (a tone only paints
   * the fill), 3px instead of 2px, and a high-contrast value per theme — see
   * SELECTION_LINE in ownership-tone.js for why it cannot be a pale blue any
   * more: the rule is painted OVER the tab's own fill (own blue / other grey
   * / panel colour), so it has to clear all three.
   */
  serverTabSelectedRule: {
    borderBottomColor: "var(--dsh-ssh-fleet-select-line, #ffffff)"
  },
  /** v0.9.1: an unselected tab keeps the slot empty — the rule is the ONLY
   * thing that says "you are looking at this one". */
  serverTabUnselectedRule: {
    borderBottomColor: "transparent"
  },
  /** A read-only tab (not in this pane): dashed edge, same colours. */
  serverTabForeign: {
    borderStyle: "dashed"
  },
  agentBadgeOwn: {
    background: "var(--dsh-ssh-fleet-own-badge-bg)",
    borderColor: "var(--dsh-ssh-fleet-own-badge-bg)",
    color: "var(--dsh-ssh-fleet-own-badge-fg)"
  },
  /**
   * The "other" badge (v0.7.6, shape-marked in v0.7.7): still the jump/note
   * BUTTON, now a solid light-grey chip with dark ink; own's stays solid
   * white-on-blue. v0.7.7 adds a "↗" corner mark (D8) so the two also read
   * apart by SHAPE — position:relative anchors that mark.
   */
  agentBadgeOther: {
    background: "var(--dsh-ssh-fleet-other-badge-bg)",
    borderColor: "var(--dsh-ssh-fleet-other-badge-bg)",
    color: "var(--dsh-ssh-fleet-other-badge-fg)",
    cursor: "pointer",
    position: "relative"
  },
  /** The on-screen note a badge click shows when the host cannot navigate. */
  ownerBubble: {
    flex: "none",
    marginRight: 2,
    padding: "1px 6px",
    borderRadius: 999,
    fontSize: 11,
    lineHeight: "16px",
    background: "var(--dsh-ssh-fleet-surface, #161b21)",
    border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)",
    whiteSpace: "nowrap"
  },
  /** Live borrow permission chip (step two H): amber while active, grey while
   * the gentle revocation drains — the badge shows for the permission's whole
   * life so the operator always sees who is on their connection. */
  borrowerBadge: {
    display: "inline-block",
    flex: "0 1 auto",
    marginRight: 2,
    padding: "1px 5px",
    minWidth: 24,
    maxWidth: 96,
    overflow: "hidden",
    textOverflow: "ellipsis",
    borderRadius: 999,
    fontSize: 10,
    lineHeight: "14px",
    background: "rgba(255,184,107,.16)",
    border: "1px solid rgba(255,184,107,.55)",
    color: "#ffd9a0",
    cursor: "default",
    whiteSpace: "nowrap"
  },
  borrowerBadgeRevoking: {
    background: "rgba(139,147,161,.14)",
    border: "1px solid rgba(139,147,161,.5)",
    color: "#8b93a1"
  },
  queueBadge: {
    display: "inline-block",
    flex: "0 1 auto",
    marginRight: 2,
    padding: "1px 5px",
    minWidth: 20,
    maxWidth: 72,
    overflow: "hidden",
    textOverflow: "ellipsis",
    borderRadius: 999,
    fontSize: 10,
    lineHeight: "14px",
    background: "rgba(45,109,223,.14)",
    border: "1px solid rgba(45,109,223,.5)",
    color: "#9ec1ff",
    cursor: "default",
    whiteSpace: "nowrap"
  },
  /** v0.8.1: the ⋯ key of a server tab. Geometry only — the fill (including
   * the kept wash) lives in the .dsh-ssh-fleet-tab-more class so :hover can
   * override it; an inline background would win over the class. */
  tabMoreBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    width: 18,
    height: 18,
    marginRight: 2,
    padding: 0,
    borderRadius: 4,
    border: "1px solid transparent",
    color: "inherit",
    cursor: "pointer"
  },
  /** v0.8.1: the tab action menu. Position (left/top/maxHeight) is supplied
   * inline by TabActionsMenu; it follows the host theme via the same dsw
   * tokens as the policy menu. */
  tabActionsMenu: {
    position: "absolute",
    zIndex: 900,
    width: 240,
    overflowY: "auto",
    background: "var(--dsw-alias-bg-layer-3, #181c22)",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
    borderRadius: 8,
    boxShadow: "0 12px 32px rgba(0,0,0,.28)",
    padding: 6,
    display: "flex",
    flexDirection: "column",
    gap: 2
  },
  // 68px box = 52px of visible name + 16px padding (a <button> is border-box in every browser), so a squeezed tab still reads ~6 characters before the ellipsis.
  serverTabLabel: {
    background: "transparent",
    border: "none",
    color: "inherit",
    fontSize: 12,
    padding: "6px 8px",
    cursor: "pointer",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flex: 1,
    minWidth: 68,
    textAlign: "left"
  },
  serverTabClose: {
    background: "transparent",
    border: "none",
    color: "inherit",
    fontSize: 14,
    lineHeight: 1,
    padding: "0 7px 0 2px",
    flex: "none",
    cursor: "pointer",
    opacity: 0.8
  },
  // Add-server button. Colors/border/hover live in the injected
  // .dsh-ssh-fleet-add-btn class; these inline styles carry only geometry.
  serverTabAdd: {
    width: 24,
    height: 24,
    fontSize: 14,
    flex: "none"
  },
  serverTabAddLabeled: {
    height: 24,
    padding: "0 10px",
    fontSize: 12,
    flex: "none"
  },
  snippetPage: { display: "flex", flex: 1, minHeight: 0, flexDirection: "column", gap: 10, padding: 8, overflow: "hidden" },
  snippetPageHeading: { fontSize: 14, fontWeight: 650 },
  snippetToolbar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  snippetHint: { fontSize: 12, color: "#8b93a1" },
  snippetAdd: { padding: "4px 7px", background: "transparent", color: "#b9c7e8", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12, cursor: "pointer", flex: "none" },
  snippetEditor: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: 7, background: "#161b21", border: "1px solid #2d3540", borderRadius: 7 },
  snippetEditorName: { width: 100, minWidth: 0, padding: "6px 7px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetEditorCommand: { flex: "1 1 180px", minWidth: 0, padding: "6px 7px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetEditorScope: { maxWidth: 130, minWidth: 0, padding: "6px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 5, fontSize: 12 },
  snippetSave: { padding: "6px 8px", background: "#2d6cdf", color: "#fff", border: 0, borderRadius: 5, fontSize: 12, cursor: "pointer" },
  snippetSearch: { width: "100%", boxSizing: "border-box", padding: "8px 9px", background: "#101418", color: "#d7dbe2", border: "1px solid #3a414b", borderRadius: 6, fontSize: 13 },
  snippetList: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 8, overflowY: "auto", paddingRight: 2 },
  snippetParameters: { display: "grid", gridColumn: "1 / -1", gap: 8, padding: 10, border: "1px solid var(--dsh-ssh-fleet-border, #2d3540)", borderRadius: 7, minWidth: 0 },
  snippetCard: { display: "flex", minWidth: 0, background: "#161b21", color: "#d7dbe2", border: "1px solid #2d3540", borderRadius: 7, fontSize: 12 },
  snippetCardMain: { display: "flex", flex: 1, minWidth: 0, flexDirection: "column", gap: 5, padding: "9px 10px", background: "transparent", color: "#d7dbe2", border: 0, textAlign: "left", cursor: "pointer", fontSize: 12 },
  snippetCustomBadge: { marginLeft: 6, color: "#8b93a1", fontWeight: 400 },
  snippetDelete: { alignSelf: "flex-start", padding: "6px 8px", background: "transparent", color: "#8b93a1", border: 0, fontSize: 16, cursor: "pointer" },
  snippetEmpty: { padding: 12, color: "#8b93a1", fontSize: 12, textAlign: "center" },
  connEmpty: { fontSize: 12, color: "#8b93a1", flex: "none", alignSelf: "center" },
  error: {
    padding: "6px 12px",
    fontSize: 12,
    color: "#f85149",
    background: "rgba(248,81,73,.1)",
    borderBottom: "1px solid rgba(248,81,73,.3)",
    flex: "none"
  },
  body: { flex: 1, minHeight: 0, padding: 8, display: "flex", flexDirection: "column" },
  tabPane: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  terminalPaneWrap: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  tabs: {
    display: "flex", gap: 4, padding: "0 8px", borderBottom: "1px solid var(--dsh-ssh-fleet-border, #1f242c)",
    flex: "none", alignItems: "center"
  },
  tab: {
    background: "transparent", border: "none", color: "var(--dsh-ssh-fleet-muted, #8b93a1)",
    padding: "6px 12px", fontSize: 12, cursor: "pointer",
    borderBottom: "2px solid transparent"
  },
  tabActive: { color: "var(--dsh-ssh-fleet-text, #d7dbe2)", borderBottomColor: "#2d6cdf" },
  emptyState: { margin: "auto", fontSize: 12, color: "var(--dsh-ssh-fleet-muted, #8b93a1)", textAlign: "center" },
  xtermWrap: { flex: 1, minWidth: 0, overflow: "hidden" },
  xtermHost: { position: "relative", display: "flex", flex: 1, minWidth: 0, minHeight: 0 },
  searchOpenBtn: {
    position: "absolute", top: 6, right: 10, zIndex: 5, display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 22, height: 22, padding: 0, borderRadius: 4, cursor: "pointer",
    background: "var(--dsh-ssh-fleet-surface, #161b21)", border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    color: "var(--dsh-ssh-fleet-muted, #8b93a1)"
  },
  jumpFab: {
    position: "absolute", bottom: 14, right: 14, zIndex: 5, display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 34, height: 34, padding: 0, borderRadius: "50%", cursor: "pointer",
    background: "var(--dsh-ssh-fleet-surface, #2f353d)", border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)", boxShadow: "0 2px 8px rgba(0,0,0,.35)"
  },
  searchBar: {
    position: "absolute", top: 6, right: 10, zIndex: 5, display: "flex", alignItems: "center", gap: 4,
    padding: "3px 6px", borderRadius: 6,
    background: "var(--dsh-ssh-fleet-surface, #161b21)", border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)"
  },
  searchInput: {
    width: 150, background: "var(--dsh-ssh-fleet-input, #101418)", border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    borderRadius: 4, color: "var(--dsh-ssh-fleet-text, #d7dbe2)", padding: "2px 6px", fontSize: 12, outline: "none"
  },
  searchCount: { fontSize: 11, color: "var(--dsh-ssh-fleet-muted, #8b93a1)", minWidth: 34, textAlign: "center" },
  searchBtn: {
    background: "transparent", border: "none", color: "var(--dsh-ssh-fleet-muted, #8b93a1)",
    cursor: "pointer", fontSize: 13, padding: "0 3px", lineHeight: 1.2
  },
  dialogBackdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,.5)",
    zIndex: 1000,
    display: "flex",
    alignItems: "center",
    justifyContent: "center"
  },
  dialog: {
    width: 360,
    maxWidth: "90vw",
    background: "var(--dsh-ssh-fleet-surface, #181c22)",
    border: "1px solid var(--dsh-ssh-fleet-border, #2a303a)",
    borderRadius: 12,
    padding: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10,
    boxShadow: "0 12px 40px rgba(0,0,0,.5)"
  },
  dialogTitle: { fontSize: 14, fontWeight: 600, marginBottom: 2 },
  temporaryTitle: { fontSize: 12, color: "var(--dsh-ssh-fleet-muted, #9aa3af)", marginTop: 2 },
  field: { display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--dsh-ssh-fleet-muted, #9aa3af)", minWidth: 0 },
  formRow: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 },
  savedProfileRow: { display: "flex", alignItems: "flex-end", flexWrap: "wrap", gap: 8 },
  profilePickerWrap: { position: "relative" },
  profilePickerTrigger: { padding: "8px 10px", background: "var(--dsh-ssh-fleet-input, #101418)", border: "1px solid var(--dsh-ssh-fleet-border, #3a4352)", borderRadius: 6, cursor: "pointer", overflowWrap: "anywhere" },
  profilePicker: { position: "absolute", zIndex: 2, top: "calc(100% + 4px)", left: 0, right: 0, maxHeight: "min(300px, 45vh)", overflowY: "auto", background: "var(--dsh-ssh-fleet-surface, #181c22)", border: "1px solid var(--dsh-ssh-fleet-border, #3a4352)", borderRadius: 6, boxShadow: "0 8px 24px rgba(0,0,0,.4)" },
  profileGroup: { cursor: "pointer", padding: "7px 10px", fontWeight: 600 },
  profileChoice: { display: "block", width: "100%", padding: "7px 10px", border: 0, background: "transparent", color: "inherit", textAlign: "left", cursor: "pointer", overflowWrap: "anywhere" },
  reuseToggle: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    paddingBottom: 7,
    fontSize: 12,
    color: "var(--dsh-ssh-fleet-muted, #9aa3af)",
    cursor: "pointer",
    whiteSpace: "nowrap"
  },
  input: {
    background: "var(--dsh-ssh-fleet-input, #101418)",
    border: "1px solid var(--dsh-ssh-fleet-border, #2a303a)",
    borderRadius: 6,
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)",
    padding: "6px 8px",
    fontSize: 13,
    outline: "none"
  },
  dialogError: { fontSize: 12, color: "#f85149" },
  dialogStatus: {
    fontSize: 12,
    color: "#9cc8ff",
    background: "rgba(45,108,223,.12)",
    border: "1px solid rgba(45,108,223,.3)",
    borderRadius: 6,
    padding: "7px 8px"
  },
  keyImportRow: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
  proxyJumpSection: { display: "flex", flexDirection: "column", gap: 6 },
  proxyJumpToggle: { background: "transparent", border: "none", color: "var(--dsh-ssh-fleet-muted, #9aa3af)", fontSize: 12, cursor: "pointer", textAlign: "left", padding: 0 },
  proxyJumpList: { display: "flex", flexDirection: "column", gap: 4, padding: "6px 0" },
  proxyJumpRow: { display: "flex", gap: 4 },
  batchSection: { display: "flex", flexDirection: "column", gap: 6, padding: "8px 0", borderTop: "1px solid #262b33" },
  batchTitle: { fontSize: 12, color: "#9aa3af" },
  batchNotice: { padding: "6px 10px", fontSize: 12, color: "#ffb86b", background: "rgba(255,184,107,.1)", borderBottom: "1px solid #3a3420", cursor: "pointer", userSelect: "none" },
  borrowCard: { display: "flex", flexDirection: "column", borderBottom: "1px solid #262b33" },
  borrowRow: { display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", fontSize: 12, color: "#ffd9a0", background: "rgba(255,184,107,.08)" },
  borrowRowRevoking: { color: "#9aa3af", background: "transparent" },
  borrowDigest: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", userSelect: "none" },
  batchList: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 120, overflowY: "auto" },
  batchItem: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#d7dbe2", cursor: "pointer" },
  pendingModalBackdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,.6)",
    zIndex: 1100,
    display: "flex",
    alignItems: "center",
    justifyContent: "center"
  },
  pendingCommand: { margin: 0, padding: 8, borderRadius: 6, background: "#101418", color: "#f4f6f8", border: "1px solid #262b33", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: 'Menlo, Monaco, "Courier New", monospace' },
  // Execution-policy chip: by default a translucent tier dot hugging the
  // bottom-left edge (practically zero occlusion of terminal output); hover or
  // an open menu expands it to the tier name. Colors ride the host's dsw
  // tokens so the chip and its menu stay readable on both Sidebar themes —
  // the earlier hardcoded near-black fill was illegible on the light theme.
  policyChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    background: "var(--dsw-alias-bg-layer-3, rgba(127,127,127,.18))",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.4))",
    color: "var(--dsw-alias-label-secondary, #8b93a1)",
    borderRadius: 999,
    padding: 4,
    fontSize: 11,
    cursor: "pointer",
    whiteSpace: "nowrap",
    opacity: 0.45
  },
  policyChipExpanded: {
    padding: "3px 10px",
    opacity: 0.92
  },
  policyChipCustom: {
    borderColor: "rgba(183,121,31,.55)"
  },
  policyChipAllowAll: {
    borderColor: "rgba(208,80,72,.6)"
  },
  policyDot: {
    width: 7,
    height: 7,
    borderRadius: "50%",
    flex: "none",
    background: "var(--dsw-alias-label-secondary, #8b93a1)"
  },
  policyDotCustom: { background: "#b7791f" },
  policyDotAllowAll: { background: "#d64541" },
  policyMenu: {
    position: "absolute",
    bottom: "calc(100% + 6px)",
    left: 0,
    zIndex: 900,
    width: 300,
    background: "var(--dsw-alias-bg-layer-3, #181c22)",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
    borderRadius: 8,
    boxShadow: "0 12px 32px rgba(0,0,0,.28)",
    padding: 6,
    display: "flex",
    flexDirection: "column",
    gap: 2,
    opacity: 1
  },
  policyMenuItem: {
    background: "transparent",
    border: "none",
    borderRadius: 6,
    padding: "6px 8px",
    cursor: "pointer",
    textAlign: "left",
    color: "inherit"
  },
  policyMenuItemActive: {
    background: "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14))"
  },
  policyMenuItemTitle: { fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-primary, #d7dbe2)" },
  policyMenuItemAllowAll: { color: "#d64541" },
  policyMenuItemDesc: { fontSize: 11, color: "var(--dsw-alias-label-secondary, #8b93a1)", marginTop: 2 },
  policyMenuHint: { fontSize: 10, color: "var(--dsw-alias-label-tertiary, #8b93a1)", padding: "6px 8px 2px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))", marginTop: 4 },
  // The policy confirm dialog follows the host theme via dsw tokens (unlike
  // the dark dialog it borrows the backdrop from), so its
  // text stays readable on a light Sidebar theme.
  policyModal: {
    width: 480,
    maxWidth: "92vw",
    background: "var(--dsw-alias-bg-layer-3, #181c22)",
    border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.35))",
    borderRadius: 12,
    boxShadow: "0 16px 48px rgba(0,0,0,.3)",
    padding: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10
  },
  policyModalTitle: { fontSize: 15, fontWeight: 700, color: "var(--dsw-alias-label-primary, #d7dbe2)" },
  policyModalHint: { fontSize: 12, color: "var(--dsw-alias-label-secondary, #9aa3af)" },
  btnDanger: { background: "#c9372c", color: "#fff", border: "1px solid #e14b40", borderRadius: 6, padding: "6px 14px", fontSize: 13, cursor: "pointer" },
  hiddenFileInput: { display: "none" },
  keyImportHint: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, color: "var(--dsh-ssh-fleet-muted, #8b93a1)" },
  dialogActions: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 },
  btnPrimary: {
    background: "var(--dsw-alias-button-primary-fill, #2d6cdf)",
    color: "var(--dsw-alias-label-primary-foreground, #fff)",
    border: "none",
    borderRadius: 6,
    padding: "6px 14px",
    fontSize: 13,
    cursor: "pointer"
  },
  btnSecondary: {
    background: "var(--dsw-alias-bg-layer-1, transparent)",
    color: "var(--dsh-ssh-fleet-text, #d7dbe2)",
    border: "1px solid var(--dsh-ssh-fleet-border, #3a414b)",
    borderRadius: 6,
    padding: "6px 14px",
    fontSize: 13,
    cursor: "pointer"
  }
};
