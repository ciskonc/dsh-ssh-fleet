/**
 * Execution hints attached to ssh_exec results (0.6.4): same-host peer
 * activity and the remote shell identity. Pure helpers live here so the
 * service only wires them; the service-side halves are `decorateExecResult`
 * and `probeRemoteShell` in src/index.js.
 *
 * Why they exist — both come from one real session (2026-12-09):
 * - Two sessions worked on the same host at the same time without knowing
 *   about each other (one was probing the display stack, the other was
 *   reconfiguring a service), because ownership is tracked per CONNECTION and
 *   nothing said "somebody else just ran a command on this machine".
 * - The remote login shell turned out to be zsh only after two failed
 *   commands ("no matches found"): an unmatched glob is an error in zsh.
 * 
 * Two noise rules ride on the same hook (v0.7.2, borrow-reminder noise
 * reduction) — the hints must speak only when they say something new:
 * - D1: on a SHARED connection (an approved borrower holds a live permission
 *   on it) the peer-activity note stays off; see `shouldSuppressPeerActivity`.
 * - D2: the remote-shell note is shown once per agent per connection. The
 *   service remembers who was told on the connection record (`shellHintShownTo`),
 *   so a disconnect resets it while a self-healed transport keeps it.
 * 
 * Known limits, documented rather than hidden:
 * - The probe is POSIX sh. csh / tcsh / fish / PowerShell / cmd reject its
 *   syntax, so the command does not run, nothing is learned and NO hint is
 *   shown — a fish remote therefore gets no fish note.
 * - Every value derived here comes from the remote and is untrusted: before
 *   it can reach a hint line it is cut to one short token of [a-z0-9._+-].
 */

/** How long an earlier run by somebody else stays worth mentioning. */
export const PEER_ACTIVITY_WINDOW_MS = 120_000;

/** How long a connection waits before retrying a failed shell probe. */
export const REMOTE_PROBE_RETRY_MS = 600_000;

/** Longest label that may reach a hint line, in characters. */
const LABEL_MAX_CHARS = 32;

/**
 * Stable per-host key: the machine behind a connection, regardless of which
 * connection or profile reached it. DNS names are case-insensitive and are
 * folded; logins are case-sensitive on Linux and are kept as written. The
 * separators cannot occur in a login or host, so no two (login, host) pairs
 * can ever collide. An empty host is what ssh2 treats as localhost. A port
 * that is not a positive integer falls back to 22.
 *
 * Not folded on purpose (would need name resolution): an IP literal and a
 * DNS name for the same machine stay two keys, i.e. no cross-name reminder.
 * A port that is neither a positive integer nor "unset" keeps its raw text
 * in the key, so a malformed port is never silently merged with port 22.
 */
export function hostKeyOf({ host, port, username }) {
  const rawHost = String(host ?? "").trim().toLowerCase();
  const name = (rawHost === "" ? "localhost" : rawHost).replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const user = String(username ?? "").trim();
  const portNumber = Number(port);
  const effectivePort = port === undefined || port === null || port === "" || portNumber === 0 ? 22
    : Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? portNumber
      : `raw:${String(port)}`;
  return `${user}\u0000${name}\u0000${effectivePort}`;
}

/**
 * Second masking pass for a digest that is about to cross a session
 * boundary. The shared redactor covers `--password=…` style flags; command
 * lines also carry secrets as `mysql -pXXX`, `sshpass -p XXX`,
 * `curl -u user:pass` and `TOKEN=…`, none of which may reach another
 * session. Over-masking is accepted here: this text is only a hint.
 */
export function maskPeerDigest(digest) {
  return String(digest ?? "")
    .replace(/(sshpass\s+-p\s*)(["']?)[^\s"']+\2/gi, "$1$2***$2")
    .replace(/((?:^|\s)-p)(?![\s=*])(["']?)[^\s"']+\2/g, "$1$2***$2")
    .replace(/((?:^|\s)(?:-u|--user(?:name)?)[=\s]*)(["']?)[^\s:"']+:[^\s"']+\2/gi, "$1$2***:***$2")
    .replace(/\b([A-Za-z_-]*(?:token|password|passwd|secret|api_?key|access_?key|private_?key)[A-Za-z_-]*)([=\s]+)(["']?)[^\s"']+\3/gi, "$1$2$3***$3");
}

/**
 * The probe. One POSIX-sh sentence, safe under sh / bash / zsh / dash /
 * BusyBox ash: `uname -s` for the OS, `$SHELL` for the login shell, and
 * `ps -p $$ -o comm=` for the shell that is actually running this command
 * (they can differ: a bash login shell may exec commands under sh). Only
 * line breaks are stripped from the `ps` output: a shell that reports itself
 * with flags ("zsh -l") keeps its word boundary, which the parser needs.
 */
export const REMOTE_PROBE_COMMAND = "printf 'FLEET_OS=%s\\nFLEET_SHELL=%s\\nFLEET_PS=%s\\n' \"$(uname -s 2>/dev/null)\" \"${SHELL:-}\" \"$(ps -p $$ -o comm= 2>/dev/null | tr -d '\\r\\n')\"";

/** One untrusted remote label reduced to a single short, inert token. */
function sanitizeLabel(value) {
  return String(value ?? "").split(/\s+/)[0].replace(/[^A-Za-z0-9._+-]/g, "").slice(0, LABEL_MAX_CHARS);
}

/**
 * One clean shell name from whatever `ps` or `$SHELL` reported. Real remotes
 * give any of `/bin/zsh`, `-zsh` (a login shell), `zsh -l`, `zsh.exe` or
 * `Zsh`; all of these are zsh. Steps: last path segment (either separator),
 * drop the login dash, keep the first token, drop a Windows suffix, fold
 * case, keep only inert characters, bound the length.
 */
export function normalizeShellName(value) {
  const lastSegment = String(value ?? "").split(/[\\/]/).filter((part) => part !== "").pop() ?? "";
  return sanitizeLabel(lastSegment.replace(/^-/, "")).replace(/\.exe$/i, "").toLowerCase();
}

/**
 * Parse the probe's output. Returns null when nothing could be learned, so
 * a host without `uname` or `ps` (or a probe that never ran) leaves no hint
 * instead of a wrong one.
 */
export function parseRemoteProbe(stdout) {
  const text = String(stdout ?? "");
  const pick = (name) => {
    const match = new RegExp(`^FLEET_${name}=(.*)$`, "m").exec(text);
    return match === null ? "" : match[1].trim();
  };
  const os = sanitizeLabel(pick("OS"));
  const loginShell = normalizeShellName(pick("SHELL"));
  // `ps` names the shell that runs the command; $SHELL is only the fallback.
  const shell = normalizeShellName(pick("PS")) || loginShell;
  if (os === "" && shell === "" && loginShell === "") return null;
  return { os: os === "" ? null : os, shell: shell === "" ? null : shell, loginShell: loginShell === "" ? null : loginShell };
}

/**
 * Which syntax note a shell needs. bash / sh / ash / dash / ksh follow the
 * POSIX rules an agent already assumes, and unknown shells get no note
 * rather than a guess — only the shells whose differences bit for real are
 * listed. The service maps these keys to wordings.
 */
export function shellSyntaxNoteKey(shell) {
  const name = normalizeShellName(shell);
  if (name === "zsh") return "zsh";
  if (name === "fish") return "fish";
  if (name === "csh" || name === "tcsh") return "csh";
  if (name === "pwsh" || name === "powershell") return "powershell";
  return null;
}

/**
 * Whether the same-host peer-activity note stays off one result (v0.7.2, D1).
 * `borrowerKeys` are the agents holding a live borrow permission on the very
 * connection the command ran on; the service reads them from the permission
 * table at decoration time (`agentScope().activeBorrowerKeysOf`). Such a
 * connection is SHARED: everybody on it knows about everybody else, so the
 * "another session ran a command here" line would fire on nearly every call
 * and carry no information.
 *
 * Only the note is suppressed. The host activity is still recorded, so a
 * third, unshared connection to the same machine keeps being told. An empty
 * list — no borrower, or one whose grant lapsed or is being revoked — leaves
 * the note exactly as it was.
 */
export function shouldSuppressPeerActivity(borrowerKeys) {
  return Array.isArray(borrowerKeys) && borrowerKeys.length > 0;
}
