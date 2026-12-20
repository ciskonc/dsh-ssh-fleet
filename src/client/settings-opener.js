/**
 * Best-effort opener for the fleet settings section (the v0.7.6 gear button).
 *
 * Host investigation (DSH 0.3.0): there is NO plugin-facing API to open
 * Settings on a section. The shell's openSettings / openSection (SettingsRoot)
 * are component-internal store actions handed only to its own slots
 * (settings.launcher / .notice / .onboarding); configForms owns configuration
 * FORMS, not dialog navigation. So this opener drives the DOM:
 *
 *   1. dialog already open  -> click the fleet nav row directly;
 *   2. otherwise click the settings trigger:
 *        - the shell's fallback button (aria-haspopup="dialog") opens the
 *          dialog directly;
 *        - when the account plugin renders the launcher
 *          (aria-haspopup="menu"), open its menu and click its "settings"
 *          item;
 *   3. wait for the dialog, then click the fleet nav row (the nav button whose
 *      text equals the localized section label — the same match the plugin's
 *      settings nav-icon uses to claim its row).
 *
 * Every dead end reports through onFail (the panel shows a spoken note) rather
 * than a silent no-op. `doc` and the timer are injectable for tests.
 */

const DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';
const NAV_ROW_SELECTOR = '[role="dialog"] nav button';

/** The settings dialog panel, or null. */
export function findSettingsDialog(doc) {
  return doc?.querySelector?.(DIALOG_SELECTOR) ?? null;
}

/** The fleet nav row inside an open settings dialog, or null. */
export function findFleetNavRow(doc, label) {
  const wanted = String(label ?? "").trim();
  if (wanted === "" || doc?.querySelectorAll == null) return null;
  for (const row of doc.querySelectorAll(NAV_ROW_SELECTOR)) {
    if (String(row.textContent ?? "").trim() === wanted) return row;
  }
  return null;
}

/** The shell's direct-open settings trigger button, or null. */
export function findDirectSettingsTrigger(doc) {
  return doc?.querySelector?.('button[aria-haspopup="dialog"]') ?? null;
}

/** The account menu's launcher trigger, or null. */
export function findAccountMenuTrigger(doc) {
  return doc?.querySelector?.('button[aria-haspopup="menu"]') ?? null;
}

/** A menuitem labelled like "settings" inside any open menu, or null. */
export function findSettingsMenuItem(doc) {
  const items = [...(doc?.querySelectorAll?.('[role="menuitem"]') ?? [])];
  return items.find((el) => /(设置|settings)/i.test(String(el.textContent ?? ""))) ?? null;
}

/**
 * Open the settings dialog on the fleet section. Returns true once a click
 * chain has been started (the dialog may still be settling); `onFail` fires
 * when no nav row can be reached within the wait window, so the caller can
 * tell the operator instead of pretending.
 */
export function openFleetSettingsSection(doc, label, options = {}) {
  const {
    waitMs = 2500,
    pollMs = 60,
    schedule = (fn, ms) => setTimeout(fn, ms),
    now = () => Date.now(),
    onFail = () => {}
  } = options;
  const clickNav = () => {
    const row = findFleetNavRow(doc, label);
    if (row === null) return false;
    row.click();
    return true;
  };
  // Dialog already open: go straight to the fleet row.
  if (clickNav()) return true;
  const waitForNav = () => {
    const startedAt = now();
    const tick = () => {
      if (clickNav()) return;
      if (now() - startedAt > waitMs) { onFail(); return; }
      schedule(tick, pollMs);
    };
    tick();
  };
  const direct = findDirectSettingsTrigger(doc);
  if (direct !== null) {
    direct.click();
    waitForNav();
    return true;
  }
  // No direct trigger: walk every menu launcher until one opens a menu that
  // carries the settings item. The account plugin renders the launcher, but
  // other plugins add menu buttons too, so a single first-match selector is
  // not enough — click each in turn and stop at the one whose menu has it.
  const triggers = [...(doc.querySelectorAll?.('button[aria-haspopup="menu"]') ?? [])];
  if (triggers.length === 0) { onFail(); return false; }
  let cursor = 0;
  const attempt = () => {
    if (cursor >= triggers.length) { onFail(); return; }
    triggers[cursor].click();
    cursor += 1;
    // The menu portal appears on its own tick; look for the settings item,
    // and when this trigger's menu has none, move to the next trigger.
    schedule(() => {
      const item = findSettingsMenuItem(doc);
      if (item !== null) { item.click(); waitForNav(); return; }
      attempt();
    }, pollMs);
  };
  attempt();
  return true;
}