<div align="center">

# dsh-ssh-fleet

**A DeepSeek Harness plugin that lets several agents working at the same time each keep their own SSH connection to a server.**

Without it, agents share one connection: whoever switches servers drags everyone else's next command along to that machine. On a server that allows only one login at a time, each new connection also squeezes out the one that was there first.

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-ssh-fleet"></a>
 <img alt="version" src="https://img.shields.io/badge/version-0.9.1-blue">
  <a href="https://github.com/ciskonc/dsh-ssh-fleet"><img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-ssh-fleet"></a>
</p>

English | [中文](README.md)

</div>

---

## Introduction

Once installed, the DSH right sidebar gains an "SSH Terminal" tab with pages for the terminal, files, port forwarding, databases and more. You say in the chat what needs doing; the agent runs it on the server for you, and the commands and their output show up line by line in the terminal on the right.

Without it, an agent that wants to reach a server has to use the ssh on your own computer, and the password or private key often ends up written into the chat, where it stays in the record. With several chats working at once it gets messier: the connection is shared, and no agent can tell which connection is whose.

With it, you save the server under "SSH Resources" first. The password lives only in the DSH credential store, and the agent connects by name. Each agent has its own connection. It asks you before doing anything dangerous, and the files it deletes go to a trash folder, so you can get them back.

## Features

- **Each agent has its own connection**: run several agents at once and each one connects to its own server. Nobody's commands land on someone else's machine.
- **Using someone else's connection asks you first**: when an agent wants another chat's connection, that command stops and a borrow request appears on the right. It runs only after you approve.
- **Servers that allow only one login at a time stop squeezing each other out**: tick "Single-session host" on such a server and a later agent reuses the connection that is already open.
- **Dangerous commands stop and ask you**: eight kinds of operation that cannot be undone, such as deleting files, dropping a database, formatting a disk or rebooting, never run on their own.
- **Deleted things can be recovered**: a deletion you approve goes to a trash folder on the server, where it stays for 24 hours. A dropped table is renamed and kept first.
- **The agent only sees the tools it needs**: 6 everyday tools are visible by default; the other 45 show up when they are needed.
- **One panel for everyday work**: six pages for the terminal, files, port forwarding, databases, logs and snippets.
- **Server tab fills and top lines show ownership and activity**: a blue fill is this conversation's own connection, a grey fill another conversation's, and the 2px bright line across a tab's top means an agent is operating on it right now. Left-click switches terminals; **middle-click closes** — on your own connection that disconnects it, on another conversation's read-only tab it only hides it from this view and leaves the owner's connection alone.
- **The target picker boxes instead of labelling**: when picking a target conversation for "set as default connection", a working conversation gets a green box around the whole row and idle ones carry no mark; hovering shows the full state.
- **7 databases, connected directly**: MySQL, PostgreSQL, openGauss, SQLite, ClickHouse, Redis and MongoDB, including internal databases behind a jump server.
- **Run on several servers at once**: pick the targets and confirm, and up to 4 servers run in parallel.
- **Servers in one place**: groups, one shared credential, jump chains of up to 8 hops, host key checks and encrypted export and import.

## Screenshot

The agent checks the server's memory from the chat while the "SSH Terminal" on the right shows the commands it runs and their output.

<p align="center"><img src="assets/screenshots/official-sidebar-terminal.png" alt="The agent checks server memory from the chat while the SSH Terminal shows the commands and output" width="720"></p>

## Installation

```sh
dsh plugin --profile web add dsh-ssh-fleet
```

After `--profile`, put the name of the profile you run; on the web version that is `web`. When the command finishes without an error, the plugin is installed.

Then quit DSH completely and open it again. After the restart, an **SSH** button appears above the chat, an "SSH Terminal" tab appears in the right sidebar, and "SSH Resources" appears in settings. Your saved servers, host keys and passwords live in DSH's own data directory, so an upgrade does not remove them.

<details>
<summary>How to install from the GitHub source, for people who need a change that is not released yet</summary>

```sh
dsh plugin --profile web add github:ciskonc/dsh-ssh-fleet#vX.Y.Z
```

Replace `X.Y.Z` with a version from [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases). The source is built during installation. pnpm 10 and later block dependency build scripts by default. If the "SSH Terminal" tab is missing after a restart, run `npm install && npm run build` inside the package directory and restart again. See [INSTALL.md](INSTALL.md).

</details>

<details>
<summary>How to install a downloaded archive, for offline installs or pinning a version</summary>

Download `dsh-ssh-fleet-X.Y.Z.tgz` from [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases), then:

```sh
dsh plugin --profile web add /path/to/dsh-ssh-fleet-X.Y.Z.tgz
```

The `.zip` on the same page is the full source. Unpack it and run `npm install`; the build runs on its own.

</details>

## Usage

Each collapsed block below is one scenario. A longer step-by-step guide is in the [product guide](docs/product-guide.en.md).

<details>
<summary>First use: start from zero and watch it run one command on a server</summary>

1. Open **Settings → SSH Resources** and add a server. Fill in the address, the username and a password or private key, then save.
2. On the same page, open the "AI command execution policy" tab and turn on "AI auto-connect". While this switch is off, the agent cannot connect to the servers you saved.
3. Go back to the chat, say the server's name and then what you want, for example "Connect to web-1 and check memory usage".
4. Click **SSH** above the chat. The "SSH Terminal" opens on the right, the server appears in it, and the commands and output show up line by line. In the chat, the agent reports the result.

The first time it connects, the plugin records the server's host key. If that key changes later, the connection is refused.

</details>

<details>
<summary>The rules when several agents connect to one server</summary>

On an ordinary server, each agent opens its own connection and they leave each other alone.

When an agent wants to use another chat's connection, the panel calls this a borrow. A borrow means one agent wants to use a connection that belongs to another chat. That command stops, a borrow request appears in the right panel, and it runs only after you click "Approve". The agent the connection belongs to gets a reminder, which does not interrupt whatever it is doing.

An agent spawned inside the same chat does not need your approval while the agent that started the chat is idle. A request that sits unanswered for too long counts as rejected.

With "Allow borrowing" on, no borrow needs your approval and the reminder still goes out. Turn it off and every existing borrow is revoked at once: the commands that agent has in flight finish, and new commands are refused immediately.

On one connection, commands from several agents queue up, and the agent the connection belongs to goes first. An agent typing into the terminal may keep the connection to itself, but only until the time set under "Max lease hold" runs out.

Some servers allow only one login at a time, so each new login squeezes out the previous one. Edit that server under "SSH Resources" and, under Advanced, tick "Single-session host". The second agent then reuses the connection that is already open, still with your approval, and the two stop squeezing each other out. The plugin can also recognise such servers by itself, but that takes effect only after you confirm it.

</details>

<details>
<summary>When the agent cannot find a tool, how to make that group of tools show up</summary>

By default the agent sees only 6 always-visible tools: connect to a server, connect to a saved server by name, run a command, read terminal output, list connections, and check who a connection belongs to. The other 45 are hidden in three groups, split by permission rather than by protocol: 18 file-transfer tools covering every tool that moves files (SFTP, SCP and FTP alike); 12 remote ops tools for terminal interaction, tunnels, batch runs and session logs; and 15 database tools.

There are four ways to make a group show up. The chat's first message mentions something relevant. You say "load the file transfer tools" or "load the remote ops tools" in the chat, or name the tool you need. The agent loads the `fleet-ops` skill. You click "Release" in the row of switches at the bottom of the panel. In that same row, "Rehide" hides the group again, and turning off "On-demand tool families" shows the agent every tool at once.

To move files, release "File transfer"; you no longer need "Remote ops" for that. Before 0.7.3 SFTP and SCP sat in the remote ops group, so an older conversation that had already released "Remote ops" keeps its terminal and tunnel tools but has to release "File transfer" once from the panel.

With "Auto-release on the first message" off, the first message only raises a "This session may need:" hint at the bottom of the panel, and you click "Release" yourself.

Once the database group has shown up, agents on DSH 0.2.x first see only the two tools for connecting and listing connections; the rest appear after a connection succeeds. On DSH 0.3.0-rc.1 all 15 appear together.

</details>

<details>
<summary>Send one command to several servers at once</summary>

Say "batch run" in the chat and give the command. The agent only creates the task; nothing runs yet. A checklist opens in the right panel and lists every saved server, including the ones that are not connected.

After you pick the targets and confirm, up to 4 servers run at the same time. Each one disconnects when it finishes, and the results are grouped by server.

</details>

<details>
<summary>Pin a workspace to a directory on the server, so the agent drops files there by default</summary>

Edit the server under "SSH Resources" and open Advanced. There you can bind a DSH workspace to "this server plus one absolute path". In that workspace, files the agent transfers land in that directory by default, and the bound server is the one it uses.

You can tick "Connect automatically for file operations", but it only works while "AI auto-connect" is on.

This does not mount the remote directory on your machine. DSH's own file tools and local commands still run on your computer. To change files on the server, have the agent use file transfer or remote execution.

</details>

<details>
<summary>Look up all 51 tools: names, purposes and defaults</summary>

With every feature switch on, 51 tools are provided. Under **Settings → SSH Resources → Features** you can switch off the database, port forwarding and session log tools separately; the change takes effect after DSH restarts.

**SSH core (6, always visible)**

| Tool | Purpose |
| --- | --- |
| `ssh_connect` | Connects with a password or private key and makes it your default connection. Stops after one authentication failure; does not retry with other passwords |
| `ssh_connect_profile` | Connects to a saved server by name; needs "AI auto-connect". On a server that allows only one login at a time, the open connection is shared and the borrow needs your approval in the panel |
| `ssh_exec` | Runs one non-interactive command; without `connection_id` it uses your default connection. On Linux it starts in the verified working directory of one idle terminal shell, or in the login directory when no shell is detected; a busy shell, or an ambiguous or inaccessible directory, makes the call fail. The result may carry two notes: a remote shell syntax difference, and a warning that another session ran a command on this server seconds ago |
| `ssh_read` | Reads terminal output; each agent keeps its own place. By default only output since the last read is returned, `mode: "tail"` reads everything |
| `ssh_list` | Lists connections without passwords. By default one row per agent default connection, `detail: "full"` lists every open connection, and with "AI auto-connect" on the saved servers are included |
| `ssh_inspect` | Read-only look at who a connection belongs to, whether using it now needs your approval, and what to do next. Run it on any connection that came up in the chat history before you use it. Runs nothing and files no borrow request |

**Terminal interaction and context (5, remote ops group)**

| Tool | Purpose |
| --- | --- |
| `ssh_write` | Types into the terminal; `press_enter` adds Enter by default |
| `ssh_disconnect` | Closes your default or the named connection together with its terminal |
| `ssh_shell_integration` | Enables OSC 133 markers in an idle bash / zsh interactive shell |
| `ssh_terminal_sessions` | Lists the terminals you opened by hand, with basic information and how far each has been read |
| `ssh_terminal_context` | After your approval, reads a length-limited range of a terminal you opened by hand, with sensitive content masked. With shell integration on it also includes the current directory, the last command's exit code and the prompt state |

**SFTP (9, file transfer group)**

| Tool | Purpose |
| --- | --- |
| `sftp_list` | Lists a remote directory with sizes and modification times |
| `sftp_read` | Reads a remote file as base64, up to 4 MiB by default |
| `sftp_write` | Creates or overwrites a remote file with text |
| `sftp_mkdir` | Creates a remote directory |
| `sftp_delete` | Deletes a remote file or directory after your approval. A simple literal path is moved to the server trash; anything else is deleted permanently |
| `sftp_rename` | Renames or moves a remote path |
| `sftp_upload_file` | Uploads one local file and replaces the destination only when the upload is complete. After a failure or cancellation it can be resumed by task ID once you are reconnected to the same server |
| `sftp_upload_dir` | Uploads a directory tree; small files in parallel, large files one at a time, and one failed file does not stop the batch |
| `sftp_download_dir` | Downloads a directory tree with the same scheduling as `sftp_upload_dir` |

**SCP (2, file transfer group)**

| Tool | Purpose |
| --- | --- |
| `scp_upload` | Uploads one file over SCP, for servers without SFTP |
| `scp_download` | Downloads one file over SCP; directories are refused |

**Port forwarding (3, remote ops group)**

| Tool | Purpose |
| --- | --- |
| `tunnel_start` | Starts a forward and returns a `tunnel_id`. `local` is the default and maps an address the server can reach to a local port; `remote` makes the server open a port that forwards to your machine; `dynamic` opens a local SOCKS5 proxy |
| `tunnel_list` | Lists the forwards on your default or the named connection |
| `tunnel_stop` | Stops a forward by `tunnel_id` |

**Batch execution (1, remote ops group)**

| Tool | Purpose |
| --- | --- |
| `ssh_batch` | Prepares one command for several saved servers. It only creates the task and returns; the command runs after you pick the targets and confirm |

**Session logs (3, remote ops group)**

| Tool | Purpose |
| --- | --- |
| `ssh_session_log_list` | Lists recorded SSH sessions |
| `ssh_session_log_search` | Searches a masked session log by substring |
| `ssh_session_log_read` | Reads a masked, length-limited range of a session log starting at an offset |

**Database (15, database group)**

| Tool | Purpose |
| --- | --- |
| `db_connect` | Connects to a database and returns its connection ID. Localhost-style addresses go through the agent's own default SSH connection by default; `via_ssh` can be `auto`, `yes` or `no`, and `ssh_connection_id` names the connection to use. SSL is `disabled` by default, or `preferred` or `verify` |
| `db_list_connections` | Lists open database connections |
| `db_query` | Runs read-only SQL and allows only SELECT, SHOW, DESCRIBE, EXPLAIN and read-only WITH. Returns at most 200 rows by default |
| `db_execute` | Runs write statements. A dropped table is backed up and renamed first; dropping a database, truncating a table and shutting down are still not run after the backup |
| `db_list_tables` | Lists the tables of the current schema |
| `db_describe_table` | Columns, indexes, foreign keys, estimated rows and size, plus the MySQL `CREATE TABLE` statement |
| `db_preview` | Shows table rows page by page, with a row-count estimate |
| `db_explain` | Returns the JSON execution plan for SELECT / WITH |
| `db_export` | Exports read-only query rows to CSV or JSON. Over an SSH connection the file is written on the server |
| `db_tx_begin` | Starts a transaction on a dedicated connection; it rolls back after five idle minutes |
| `db_tx_execute` | Runs one statement inside the open transaction |
| `db_tx_commit` | Commits the transaction |
| `db_tx_rollback` | Rolls back the transaction |
| `db_run` | Runs Redis commands or MongoDB collection operations |
| `db_disconnect` | Closes a database connection |

**FTP (7, file transfer group)**

| Tool | Purpose |
| --- | --- |
| `ftp_connect` | Opens an FTP or FTPS connection and returns its connection ID, which the other `ftp_*` tools use |
| `ftp_list` | Lists one directory |
| `ftp_upload` | Uploads one local file |
| `ftp_download` | Downloads one file to the local machine |
| `ftp_delete` | Deletes one regular file; directories are not allowed |
| `ftp_mkdir` | Creates a directory, including any missing parents |
| `ftp_disconnect` | Closes the connection |

</details>

## Security

When a command from an agent hits one of the eight kinds of operation below that cannot be undone, it does not run on its own. The whole command stops, the chat asks you, and it runs only if you approve, for that one time. If you are not there, it counts as rejected, and the agent does not try another way round.

- deleting files or directories
- bulk file deletion
- deleting database data or objects
- formatting or rewriting disks
- deleting containers, images or volumes
- destroying deployed resources
- unrecoverably cleaning up a code directory
- rebooting or shutting down the server

Commands you type into the right-side terminal yourself are not affected.

A simple deletion you approve does not really delete. For a single `rm`, `unlink` or `rmdir` with a literal path, the files are moved to `~/.dsh-trash/` on the server; the `manifest.tsv` there records where they came from, and for 24 hours you can move them back. Files older than 24 hours are cleared the next time something new lands in the trash. Dropping a table works the same way: it is backed up first, then renamed to `<table>_to_be_dropped_<date>` and kept, and you delete it from the database panel once you are sure. Dropping a database, truncating a table and shutting down are still not run after the backup.

Passwords and private keys are stored only in DSH's credential file on your machine (`~/.dsh/.credentials.yaml`). They never reach the browser, and the agent and the panel only get a reference, never the content. Save servers under "SSH Resources" before you connect; a password typed straight into the chat stays in the chat record. Session recording is on by default, and terminal content is written to `~/.dsh/ssh-fleet-logs`.

"AI command execution policy" decides how strictly all of this is enforced, and it is one of three. **Standard** is the default: everything asks you first. **Custom release**: the categories you tick are no longer stopped, and neither are the commands you list, up to 32, as long as they match exactly. **Allow all** lets the agent run any command, and deletions skip the trash. Only you can change it, in the panel.

Output sent back to the agent is masked first: private keys, bearer tokens, common password and API key assignments, credentials in connection strings, and `sk-` keys.

## FAQ

**I restarted after installing and there is no "SSH Terminal".**

Click the **SSH** button above the chat first; it opens the "SSH Terminal" on the right. If it is still missing, you most likely installed from the GitHub source and pnpm 10 or later blocked the build scripts: run `npm install && npm run build` inside the package directory and restart again.

**The agent says it has no connection, or cannot reach the server I want.**

By default it cannot touch the servers you saved. Open **Settings → SSH Resources → AI command execution policy**, turn on "AI auto-connect", and say the server's name again. If you would rather not turn it on, connect by hand in the right panel, click the ⋯ key on that connection's tab, then "Set default" and pick a chat. From then on the agents in that chat use this connection.

**The agent wants another chat's connection and has stopped.**

Look at the right panel: a borrow request is waiting for you to click "Approve" or "Reject". By default it counts as rejected after 5 minutes; change that under "Borrow request wait".

**After a plugin restart the agent no longer recognises its old connection.**

Nothing gets stuck: after a restart every connection is gone and the ownership records are cleared automatically — any agent with "AI auto-connect" enabled can re-bind your saved servers right away, with no panel confirmation needed. If you would rather not let a chat's agent use these servers, turn off its "AI auto-connect" switch or delete the saved resource.

**I approved a deletion and now I want the file back.**

The file is in `~/.dsh-trash/` on the server. `manifest.tsv` records its original location, so `mv` it back. To delete for good, delete that folder yourself on the server.

**A table in my database was renamed to `<table>_to_be_dropped_<date>`.**

That is the protection before a drop. Rename it back if you still need it; if you are sure, delete it from the database panel.

## Configuration

| Field | Default | Description |
| --- | --- | --- |
| "AI auto-connect" | Off | When on, the agent can connect to your saved servers by name |
| "Allow borrowing" | Off | When on, an agent using another chat's connection does not need your approval each time |
| "Borrow request wait" | 5 minutes | How long a borrow request waits for your approval before it counts as rejected |
| "Queue timeout" | 10 minutes | How long a command waits for another agent to finish with the connection |
| "Max lease hold" | 10 minutes | How long one agent typing into the terminal may keep the connection to itself |
| "AI command execution policy" | Standard | How dangerous commands are handled, one of three: "Standard", "Custom release", "Allow all" |
| "On-demand tool families" | On | The row of switches at the bottom of the panel. When off, the agent sees every tool at once |
| "Auto-release on the first message" | On | When the chat's first message mentions something relevant, that group of tools shows up by itself |
| `autoApplySystemLanguage`, `language` | Follows DSH | To pin the UI to Chinese or English, change these two in `~/.dsh/storages/ssh_fleet_settings.json` while DSH is closed |

The first six are on the **Settings → SSH Resources → AI command execution policy** tab, and the three durations can each be set from 1 to 60 minutes.

<details>
<summary>See the 3 environment variables that control whether database tools are offered, how they show up, and how many rows come back</summary>

| Variable | Default | Description |
| --- | --- | --- |
| `DSH_SSH_FLEET_MAX_DB_ROWS` | `200` | Maximum rows a database query returns, from 1 to 5000 |
| `DSH_SSH_FLEET_DB_TOOLS_ON_DEMAND` | On | Database tools show up in two steps: connect and list first, the rest after a connection succeeds. Only on DSH 0.2.x; set `0` to turn off |
| `DSH_SSH_FLEET_REGISTER_DB_TOOLS` | On | Set `0` to stop offering database tools to the agent |

Environment variables are set on the DSH process itself and apply after a restart. The names from before the rename, `DSH_SSH_OPS_MAX_DB_ROWS`, `DSH_SSH_OPS_DB_TOOLS_ON_DEMAND` and `DSH_SSH_OPS_REGISTER_DB_TOOLS`, still work.

</details>

## Compatibility

| Plugin version | Tested on DSH | Notes |
| --- | --- | --- |
| 0.9.1 | 0.2.2-rc.5 | Current version |
| 0.9.0 | 0.2.2-rc.5, 0.3.0-rc.1, 0.4.0-rc.1, 0.4.0-rc.2 | Previous version |
| 0.8.3, 0.8.2, 0.8.1, 0.8.0, 0.7.7, 0.7.6, 0.7.5, 0.7.4, 0.7.3, 0.7.2 | 0.2.2-rc.5, 0.3.0-rc.1 | Earlier usable versions |
| 0.6.4, 0.7.0 | 0.2.2-rc.5 | Earlier usable versions |
| 0.6.0–0.6.3 | — | Do not use: reading terminal output failed on every call, and listing connections failed as a whole while a connection was borrowed |

The table lists the versions the automated tests ran on. The plugin declares support for DSH 0.2.0 and later (`engines.dsh` in `package.json`); versions not listed were not tested.

The terminal UI needs the newer DSH right sidebar, which means both the `sidebarRightTabs` and the `sidebarRight` interfaces. On an older DSH without them the agent tools still work; there is just no terminal to look at. The plugin runs on the Node bundled with DSH, so you do not need `ssh`, `sftp` or Node on your computer; SQLite uses Node's built-in `node:sqlite`. The UI language follows DSH; Chinese and English are built in.

Uploading and downloading large files in the browser only works when the web version of DSH provides both `webServer` and a request-origin check. Downloading a whole directory as one archive is always unavailable and returns `501 archive-unavailable`.

## Known limitations

- When several agents share one connection, they all look at the same terminal screen. The agent that joined later reads what the earlier one left behind the first time it reads the output.
- A borrow you approved stays valid until you click "Revoke".
- An agent spawned from a chat to do a job is not asked again before running a dangerous command with a borrow you approved. With a borrow it got without your approval, its dangerous commands are refused outright.
- Connections are recorded under the chat that opened them. A chat produced by rewind, fork or reopen does not recognise the connections in the old chat's history, and the agent has to check who a connection belongs to first or it ends up in a borrow request.
- From DSH 0.3.0-rc.1 on, a manually forked chat no longer records which chat it was forked from. So "an agent spawned from the same chat does not need your approval" does not hold for them; they always go through a borrow request.
- The block list cannot be complete; any script or pipeline can hide a deletion. The trash and the backups can only soften the consequences, not guarantee that a deletion is caught.
- Revoking a borrow does not close the database connections that agent opened. FTP and database connections are not tied to an agent either.
- Deciding who a connection belongs to, and whether a server allows only one login at a time, relies on chat records and on the error text a server returns, so it can be wrong. A server written as an IP and the same server written as a domain name are not recognised as one machine.
- Tool calls that do not come from a conversation (the host API layer) are not bound by the session's released families; use the "Chat-only tool calls" switch to restrict the on-demand families. Settings pages and global tool lists show every tool as a catalogue; what a conversation can actually use follows the families released for that conversation.

## Development

<details>
<summary>How to build, test and package locally, and what CI does on a release</summary>

```sh
npm install
npm test
npm run build
npm run pack:release
```

`npm run build` produces `lib/`, the two bundles that DSH itself and the UI load; `lib/` is not committed. Pushing a `vX.Y.Z` tag that matches the `package.json` version makes GitHub Actions test and build. The same tgz is published to npm and to a GitHub Release. The terminal appearance is documented in [terminal-display.md](docs/terminal-display.md) (in Chinese).

</details>

## Credits

Forked from [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops) v0.4.14 (MIT), with thanks to the original author. This project now evolves independently and neither accepts nor initiates upstream synchronization. Licenses of the third-party components shipped in the package are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
