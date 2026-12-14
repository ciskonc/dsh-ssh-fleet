<div align="center">

# dsh-ssh-fleet

**A DeepSeek Harness plugin for SSH operations where every agent session keeps its own connection.**

The right sidebar holds the terminal, files, tunnels, database and other pages; agents in the conversation operate servers through 51 tools.

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-ssh-fleet"></a>
  <img alt="version" src="https://img.shields.io/badge/version-0.7.1-blue">
  <img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-ssh-fleet">
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-ssh-fleet"></a>
</p>

English | [中文](README.md)

</div>

---

## Introduction

dsh-ssh-fleet is a DeepSeek Harness (DSH) plugin. Once installed, the right sidebar gains an "SSH Terminal" tab (called the panel below), which the **SSH** button at the top of the chat opens; agents in the conversation operate servers with tools such as `ssh_exec`, `sftp_*` and `db_*`, and the commands and their output appear in the terminal next to the chat.

When several agents share one "current connection", one agent switching targets sends every other agent's next command to a different machine. On a server that allows a single login session, agents that each open their own connection also squeeze one another's connections out.

Using another agent's connection first needs the approval of the operator (that is you) in the panel, and agents share one connection on a single-session host. Deletions initiated by an agent go to the operator for confirmation first, and simple deletions and `DROP TABLE` are turned into recoverable forms. A step-by-step guide and recipes are in the [product guide](docs/product-guide.en.md).

## Features

- **Per-session connection ownership**: every agent session has its own default connection and terminal read position, and a tool called without `connection_id` acts on the caller's own connection. A connection an agent opens joins the panel as a new tab without switching the one you are watching.
- **Borrowing needs the operator**: when an agent names another agent's connection, the call is suspended and the panel shows a borrow request card with a command digest. The call runs only after approval. The owner gets a reminder that does not interrupt what it is doing. `ssh_inspect` lets an agent check beforehand, read-only, who owns a connection and whether using it now is an automatic grant or needs the operator's approval.
- **One connection for single-session hosts**: on a server that allows one login session, ticking "Single-session host" makes the second agent reuse the existing connection (still approved as a borrow) instead of squeezing the first agent's connection out. The plugin also detects such hosts, but the detection takes effect only after the operator confirms it.
- **Dangerous commands go to the operator first**: when an agent command hits one of eight categories of irreversible operations, the whole call is suspended and handed to the operator for an in-session approval.
- **Deletions can be recovered**: an approved simple `rm` actually moves the files to `~/.dsh-trash/` on the server; `DROP TABLE` is backed up first, then quarantined by renaming it.
- **On-demand tool families**: six core tools stay visible; the Remote ops, Database and FTP file transfer families are released on demand, which keeps the tool list in each request small.
- **Operations panel**: six pages — Terminal, Files, Tunnels, Database, Logs (session logs) and Snippets; the terminal supports themes and semantic highlighting, and the files page supports SFTP browsing, editing, upload, download and transfer tasks.
- **Server resources**: groups, shared credentials, jump chains, host key verification, passphrase-encrypted export and import, and OpenSSH config import.
- **Databases**: MySQL, PostgreSQL, openGauss, SQLite, ClickHouse, Redis and MongoDB; loopback addresses are tunnelled through SSH by default, three SSL modes, `db_query` admits read-only SQL only, and transactions roll back after five idle minutes.
- **Batch execution**: `ssh_batch` only creates the task; you pick targets in the panel and confirm before anything runs in parallel.

## Screenshots

While an agent checks the server's memory in the main conversation, the "SSH Terminal" on the right shows the commands it runs and their output.

<p align="center"><img src="assets/screenshots/official-sidebar-terminal.png" alt="Agent checks server memory while the SSH Terminal on the right shows the output" width="720"></p>

This is the "AI command execution policy" tab under **Settings → SSH Resources**, which holds the policy tiers and the AI auto-connect switch. The screenshot is from an earlier UI version; the current release also has the borrowing settings under this tab.

<p align="center"><img src="assets/screenshots/ssh-resources-ai-policy.png" alt="AI command execution policy and auto-connect" width="720"></p>

## Installation

After `--profile`, use the name of the profile you actually run; for a Web Profile that is `web`.

<details>
<summary>Install from npm with dsh plugin</summary>

```sh
dsh plugin --profile web add dsh-ssh-fleet
```

</details>

<details>
<summary>Install the source from GitHub</summary>

```sh
dsh plugin --profile web add github:ciskonc/dsh-ssh-fleet#vX.Y.Z
```

Replace `X.Y.Z` with a version from [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases). The `prepare` hook builds `lib/` during installation. pnpm 10 and later block dependency build scripts by default. If the "SSH Terminal" tab is missing after a restart, run `npm install && npm run build` inside the package directory and restart again. Steps are in [INSTALL.md](INSTALL.md).

</details>

<details>
<summary>Install a release archive</summary>

Download `dsh-ssh-fleet-X.Y.Z.tgz` from Releases, then:

```sh
dsh plugin --profile web add /path/to/dsh-ssh-fleet-X.Y.Z.tgz
```

The `.zip` on the same page is the full source archive: unpack it and run `npm install`; the build runs on its own.

</details>

After installing or upgrading, quit and restart the DSH profile completely; the plugin's UI code is loaded at startup. Servers, trusted host keys and credentials live in DSH's local storage, not in the plugin package, and a regular upgrade does not remove them.

## Usage

Usage comes in two parts: the collapsible blocks are step-by-step guidance, and everything from "Agent tools" on is the tool reference.

<details>
<summary>First connection</summary>

1. Open **Settings → SSH Resources** and add a server. Passwords and private keys go to the DSH credential store only; the panel and the agents see references.
2. Turn on "AI auto-connect", then name the server in the main conversation and ask for its memory usage. The agent calls `ssh_connect_profile`, opens its own connection, and the terminal appears on the right.
3. With "AI auto-connect" off, connect by hand with `+` in the right panel, then click "Set default" on that connection to assign it to a conversation; calls that omit `connection_id` then land on it.

The first connection records the server's host key; a changed key is rejected from then on.

</details>

<details>
<summary>Several agents at once</summary>

- **Own connections**: on an ordinary server, agents connecting to the same machine each open their own connection and never share one.
- **Borrowing another agent's connection**: with "Allow borrowing" off (the default), a call that names another agent's connection is suspended. The panel shows a borrow request card, worded "Agent … requests to borrow connection …"; the call runs only after you click "Approve".
- **Automatic grants**: an agent derived from the same conversation is granted automatically while the root agent (the one that started the conversation) is idle. With "Allow borrowing" on, you are no longer asked in the panel for each request, and the owner is still reminded. Turning the switch off revokes every permission at once.
- **Revocation**: after you click "Revoke", the calls the borrowing agent has in flight finish, and new calls are refused immediately.
- **Durations**: "Borrow request wait" defaults to 5 minutes, "Queue timeout" and "Max lease hold" to 10 minutes, each settable from 1 to 60 minutes. On one connection, an agent's `ssh_exec` calls queue in order, `ssh_write` holds a write lease, and the owner has priority.
- **Single-session hosts**: edit the server and tick "Single-session host" under Advanced. The second agent then reuses the existing connection and still needs your approval in the panel; a connection that was squeezed out is not reconnected automatically. The borrow request card spells out that the other agent can read the terminal's full output and run dangerous commands, and that the permission lasts until revoked.
- **After a plugin reload**: connections an agent opened before the restart become unowned, the panel shows "Ownership pending confirmation", and the agent can bind that server again only after you confirm.

</details>

<details>
<summary>On-demand tool families</summary>

- Only six core tools stay visible: the group marked "always visible" under Agent tools.
- The three on-demand families: Remote ops (23 tools), Database (15 tools) and FTP file transfer (7 tools).
- There are four ways to release a family:
  - the session's first message hits a keyword;
  - you mention it in the chat, for example by asking to load the remote ops tools or by writing the name of a hidden tool;
  - the agent loads the `fleet-ops` skill, which releases all three;
  - you click "Release" or "Rehide" in the on-demand tool bar at the bottom of the panel.
- With "Auto-release on the first message" off, the first message only raises a "This session may need:" hint in that bar and you release by hand. With "On-demand tool families" off, every registered tool is visible directly.
- Once the database family is released, hosts that support step-wise offering (DSH 0.2.x) start a new conversation with `db_connect` and `db_list_connections` only and offer the other database tools on the next step after either succeeds; on DSH 0.3.0-rc.1 there is no such second on-demand layer and the whole family is visible at once.

</details>

<details>
<summary>Batch execution</summary>

Ask for a batch run in the main conversation and give the command. The agent calls `ssh_batch`, which creates the task and runs nothing itself; the right panel opens a checklist with every saved server, connected or not. After you confirm, up to four servers run at a time, each connecting with its saved credentials, executing and disconnecting, and results are grouped by server.

</details>

<details>
<summary>Bind a workspace to a server directory</summary>

Under Advanced in the server editor of **Settings → SSH Resources**, a DSH workspace can be bound to "this server plus one absolute remote path". In that workspace the agent's `sftp_*` calls land in that directory by default and use the bound server by default. The binding can enable "Connect automatically for file operations", which is still subject to the "AI auto-connect" master switch. This is not a remote mount: DSH's own `read`, `write`, `glob` and `grep` and the local shell still run on your machine. Remote reads and writes go through `sftp_*` or `ssh_exec`.

</details>

### Agent tools

With all feature switches on, 51 tools are registered. **Settings → SSH Resources → Features** can switch off the database, port forwarding and session log tool groups separately; the change takes effect after DSH restarts.

**SSH core (6, always visible)**

| Tool | Purpose |
| --- | --- |
| `ssh_connect` | Opens a connection with a password or private key and makes it your default connection; the terminal opens on the right. Stops after one authentication failure and does not retry with other passwords |
| `ssh_connect_profile` | Opens a saved server by name and makes it your default connection; requires "AI auto-connect". On a single-session host the existing connection is reused and the borrow needs panel approval |
| `ssh_exec` | Runs one non-interactive command; without `connection_id` it uses your default connection. On Linux it starts in the verified working directory of one idle terminal shell, or in the login directory when no shell is detected; a busy shell, or an ambiguous or inaccessible directory, makes the call fail. May carry a remote shell syntax hint and a same-host concurrency warning |
| `ssh_read` | Reads terminal output; the read position advances per agent. By default only output since the last read is returned, `mode: "tail"` reads the full capture |
| `ssh_list` | Lists connections without credentials, one row per agent default connection; `detail: "full"` lists every open connection and, with "AI auto-connect" on, the saved servers |
| `ssh_inspect` | Read-only diagnosis: who owns a connection, whether using it now is an automatic grant or needs the operator's approval, and the advised next step. Meant for any connection ID that came up in the conversation history, before it is used. Runs nothing and files no borrow request |

**Terminal interaction and context (5, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `ssh_write` | Sends interactive input to the terminal; `press_enter` appends Enter by default |
| `ssh_disconnect` | Closes your default or the named connection and its terminal sessions |
| `ssh_shell_integration` | Enables OSC 133 markers in an idle bash / zsh interactive shell |
| `ssh_terminal_sessions` | Lists terminals opened by the operator, with metadata and read cursors only |
| `ssh_terminal_context` | Reads a bounded, redacted range of an operator terminal after approval; with shell integration enabled it includes the current directory, the last command's exit code and the prompt state |

**SFTP (9, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `sftp_list` | Lists remote directory entries with sizes and modification times |
| `sftp_read` | Reads a remote file as base64, up to 4 MiB by default |
| `sftp_write` | Creates or overwrites a remote file with text |
| `sftp_mkdir` | Creates a remote directory |
| `sftp_delete` | Deletes a remote file or directory after operator approval; a simple literal path is moved to the server trash, anything else is deleted permanently |
| `sftp_rename` | Renames or moves a remote path |
| `sftp_upload_file` | Uploads one local file; the destination is replaced only on completion. A failed or cancelled upload can be resumed by task ID once reconnected to the same server |
| `sftp_upload_dir` | Uploads a directory tree; small files in parallel, large files one at a time, and one failed file does not stop the batch |
| `sftp_download_dir` | Downloads a directory tree with the same scheduling as `sftp_upload_dir` |

**SCP (2, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `scp_upload` | Uploads one file over SCP, for servers without an SFTP subsystem |
| `scp_download` | Downloads one file over SCP; directories are refused |

**Port forwarding (3, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `tunnel_start` | Starts a forward and returns a `tunnel_id`: `local` (default) maps a server-reachable target to a local port, `remote` makes the server listen on a port and forward to this machine, `dynamic` opens a local SOCKS5 proxy |
| `tunnel_list` | Lists the forwards on your default or the named connection |
| `tunnel_stop` | Stops a forward by `tunnel_id` |

**Batch execution (1, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `ssh_batch` | Prepares one command for several saved servers. The tool only creates the task and returns; it runs after you pick and confirm targets in the right panel |

**Session logs (3, Remote ops family)**

| Tool | Purpose |
| --- | --- |
| `ssh_session_log_list` | Lists recorded SSH sessions |
| `ssh_session_log_search` | Searches a redacted session log by substring |
| `ssh_session_log_read` | Reads a bounded range of a redacted session log |

**Database (15, Database family)**

| Tool | Purpose |
| --- | --- |
| `db_connect` | Connects to a database and returns its connection ID. Loopback addresses are tunnelled through the caller's default SSH connection by default (`via_ssh`: `auto` / `yes` / `no`), `ssh_connection_id` names the tunnel. SSL is `disabled` (default), `preferred` or `verify` |
| `db_list_connections` | Lists open database connections |
| `db_query` | Runs read-only SQL; admits SELECT, SHOW, DESCRIBE, EXPLAIN and read-only WITH only. Returns at most 200 rows by default |
| `db_execute` | Runs write statements. `DROP TABLE` backs up and then quarantines the table by renaming it; `DROP DATABASE`, `TRUNCATE` and `SHUTDOWN` are still not run after the backup |
| `db_list_tables` | Lists the tables of the current schema |
| `db_describe_table` | Columns, indexes, foreign keys, estimated rows and size, plus the MySQL `CREATE TABLE` DDL |
| `db_preview` | Samples table rows page by page, with a row-count estimate |
| `db_explain` | Returns the JSON execution plan for SELECT / WITH |
| `db_export` | Exports read-only query rows to CSV or JSON; over an SSH connection the file is written on the server |
| `db_tx_begin` | Starts a transaction on a dedicated connection; it rolls back after five idle minutes |
| `db_tx_execute` | Runs one statement inside the open transaction |
| `db_tx_commit` | Commits the transaction |
| `db_tx_rollback` | Rolls back the transaction |
| `db_run` | Runs Redis commands or MongoDB collection operations |
| `db_disconnect` | Closes a database connection |

**FTP (7, FTP family)**

| Tool | Purpose |
| --- | --- |
| `ftp_connect` | Opens an FTP or FTPS connection and returns its connection ID for the other `ftp_*` tools |
| `ftp_list` | Lists one directory |
| `ftp_upload` | Uploads one local file |
| `ftp_download` | Downloads one file to the local machine |
| `ftp_delete` | Deletes one regular file; directories are not accepted |
| `ftp_mkdir` | Creates a directory, including missing parents |
| `ftp_disconnect` | Closes the connection |

## Security model

DSH's own permission handling stays in effect; the plugin adds three layers on top, and they apply to agent-initiated calls. Commands you type into the right-side terminal yourself are not intercepted.

1. **Deny list as approval**. The deny list covers eight categories of irreversible operations:
   - deleting files or directories
   - bulk file deletion
   - deleting database data or objects
   - formatting or rewriting disks
   - deleting containers, images or volumes
   - destroying deployed resources
   - unrecoverably cleaning up the code workspace
   - rebooting or shutting down the server

   When an agent command hits one of them, the whole tool call is suspended and the host's approval channel asks you. While waiting, the agent can neither retry nor work around it, no answer counts as a rejection, and an approval covers that one command only.
2. **Deletion turned recoverable**. Approving a simple `rm`, `unlink` or `rmdir` actually moves the targets to `~/.dsh-trash/` on the server and records their original paths in that directory's `manifest.tsv`; entries older than 24 hours are purged the next time a new file lands in the trash. `sftp_delete` works the same way.
3. **Dangerous SQL turned recoverable**. `DROP TABLE` backs up the affected table, then renames it to `<table>_to_be_dropped_<date>`. `DROP DATABASE`, `TRUNCATE` and `SHUTDOWN` are still blocked after the backup. For a database reached over SSH the backup is written to `/tmp/` on the server; for a direct connection it goes to a temporary directory on the host. The final drop of a quarantined table can only be started by a person in the database panel.

The policy is chosen under **Settings → SSH Resources → AI command execution policy** and has three tiers. **Standard** is the default. **Custom release**: tick the categories to release, or list commands that must match exactly, up to 32. **Allow all**: agents may run any command and deletions skip the trash. The tier can only be changed in the panel; an agent cannot change it.

Output masks private keys, bearer tokens, common password and API key assignments, credentials in connection strings, and `sk-` keys before it goes back to the model.

## Configuration

Environment variables are set on the DSH host process and apply after a restart:

| Variable | Effect | Default |
| --- | --- | --- |
| `DSH_SSH_FLEET_MAX_DB_ROWS` | Maximum rows returned by `db_query`, from 1 to 5000 | 200 |
| `DSH_SSH_FLEET_DB_TOOLS_ON_DEMAND` | Offer database tools on demand: a new conversation starts with `db_connect` and `db_list_connections`, the rest follow after either succeeds. Applies only to hosts with this on-demand layer; on DSH 0.3.0-rc.1 the whole family is visible at once | On, `0` turns it off |
| `DSH_SSH_FLEET_REGISTER_DB_TOOLS` | Whether database tools are registered for agents | On, `0` turns it off |

The names from before the rename, `DSH_SSH_OPS_MAX_DB_ROWS`, `DSH_SSH_OPS_DB_TOOLS_ON_DEMAND` and `DSH_SSH_OPS_REGISTER_DB_TOOLS`, still work.

- **UI language**: follows DSH by default. When DSH runs a language the plugin does not ship, it falls back to Chinese; to pin one, stop DSH, edit `~/.dsh/storages/ssh_fleet_settings.json`, set `"autoApplySystemLanguage": false` and `"language": "zh"` or `"en"` under `tables.settings.main`, then restart.
- **Data locations**: servers, trusted host keys and settings are stored in the `ssh_fleet_*` domains of DSH's local storage; passwords and private keys are in the DSH credential store. Session recording is on by default and logs go to `~/.dsh/ssh-fleet-logs`.

## Compatibility

| Plugin version | DSH version tested | Notes |
| --- | --- | --- |
| 0.7.1 (2026-12-14) | 0.2.2-rc.5 (pinned in CI); 0.3.0-rc.1 (mechanical E2E passed: auth chain / live RPC / storage migration; browser UI regression not done) | Current version |
| 0.7.0 | 0.2.2-rc.5 | Previous version |
| 0.6.4 | 0.2.2-rc.5 | Earlier usable version |
| 0.6.0–0.6.3 | — | Superseded: `ssh_read` failed on every call, and `ssh_list` failed as a whole whenever a connection was being borrowed |

`engines.dsh` in `package.json` declares `>=0.2.0`; that is the declared floor, not a claim that every version was tested.

- **Right sidebar**: the host must provide `sidebarRightTabs` and `sidebarRight`. "SSH Terminal" runs as a tab of the official right sidebar, with split, resize and fullscreen. On a host without these two services the agent tools still work, but there is no terminal UI.
- **Runtime**: uses the Node.js bundled with DSH; no system `ssh`, `sftp` or Node is needed. The SQLite driver relies on the host's built-in `node:sqlite`.
- **Upload and download routes**: the browser upload and download routes are registered only when a Web Profile provides both `webServer` and a request-origin check service; directory archive downloads always return `501 archive-unavailable`.

## Known limitations

- There is no read isolation on a shared single-session host: both agents see the same terminal, and the sharing agent's first `ssh_read` returns the owner's earlier output.
- A borrow permission lasts until you click "Revoke". A sub-agent whose borrow was approved in the panel gets no second confirmation for dangerous commands, while a sub-agent holding an automatically granted borrow (switch on, or an idle root agent in the same conversation) has dangerous commands refused outright.
- Ownership is recorded per session: sessions produced by rewind, fork or resume do not inherit the connections named in their history, and an agent must run `ssh_inspect` first or its call enters the borrow flow.
- DSH 0.3.0-rc.1 no longer records a parent session for manually forked sessions, so "an agent derived from the same conversation is granted automatically" does not apply to them; they always go through the borrow request card.
- The deny list cannot be exhaustive; any script or pipeline can hide a deletion. The trash and the backups can only soften the consequences; they do not guarantee that a deletion is caught.
- Revoking a borrow does not close the borrowing agent's database connections; FTP and database connections are not owned per agent.
- The automatic decisions around ownership, borrowing and sharing rely on session headers and on error text returned by servers, so they can miss cases.
- The same-host concurrency hint and the squeeze detection compare the literal "user@host:port" form, so the IP form and the domain form of one machine are not recognised as the same host.

## Development

```sh
npm install
npm test
npm run build
npm run pack:release
```

`npm run build` produces `lib/` (the host and client bundles); `lib/` is not committed. Pushing a `vX.Y.Z` tag that matches the `package.json` version makes GitHub Actions test and build. The same tgz is published to npm and to a GitHub Release. The terminal appearance is documented in [terminal-display.md](docs/terminal-display.md) (in Chinese).

## Credits

Forked from [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops) v0.4.14 (MIT), with thanks to the original author. This project now evolves independently and neither accepts nor initiates upstream synchronization. Licenses of the third-party components shipped in the package are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
