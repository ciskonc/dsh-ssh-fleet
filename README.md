<div align="center">

# dsh-ssh-fleet

**让每个 Agent 会话各用各的 SSH 连接的 DeepSeek Harness 运维插件。**

右侧边栏是终端、文件、转发、数据库等面板，对话里的 Agent 通过 51 个工具操作服务器。

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-ssh-fleet"></a>
  <img alt="version" src="https://img.shields.io/badge/version-0.7.1-blue">
  <img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-ssh-fleet">
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-ssh-fleet"></a>
</p>

[English](README.en.md) | 中文

</div>

---

## 简介

dsh-ssh-fleet 是一个 DeepSeek Harness（DSH）插件。打开后，右侧边栏多出一个「SSH 终端」标签（下文称面板），点顶部的 **SSH** 按钮可以打开它；对话里的 Agent 用 `ssh_exec`、`sftp_*`、`db_*` 这类工具操作服务器，命令和输出同步显示在旁边的终端里。

多个 Agent 共用一条「当前连接」时，一个 Agent 切换目标，其他 Agent 的下一条命令就会落到另一台机器；在只允许一个登录会话的服务器上，各建各的连接还会把对方的连接挤掉。

Agent 要用别人的连接，得先在面板上得到操作者（也就是你）的批准；单会话主机上的多个 Agent 共用同一条连接。Agent 发起的删除默认先转操作者确认，简单删除与 `DROP TABLE` 会改成可恢复的形式。逐步上手指引与场景配方见[产品指南](docs/product-guide.md)。

## 功能

- **按会话归属连接**：每个 Agent 会话有自己的默认连接与终端读取位置，省略 `connection_id` 的工具只作用于调用者自己的连接。Agent 新建的连接会作为新标签加进面板，不会切换你正在看的那个。
- **借用须经操作者批准**：Agent 指名他人的连接时调用挂起，面板出现一条附命令摘要的借用申请条，同意后才执行。拥有者会收到一条不打断当前操作的提醒。`ssh_inspect` 让 Agent 事先只读核对一条连接归谁、现在动用它是自动放行、还是要操作者批准。
- **单会话主机共用连接**：对只允许一个登录会话的服务器，勾选「单会话主机」后第二个 Agent 复用已有连接（仍按借用审批），不再互相挤掉连接。插件也会识别这类主机，但须操作者确认才生效。
- **危险命令先审批**：Agent 的命令命中 8 类不可逆操作时，整个调用挂起，先交给操作者在会话内审批。
- **删除可以找回**：批准的简单 `rm` 实际移入服务器 `~/.dsh-trash/`；`DROP TABLE` 先备份，再隔离改名。
- **工具按需加载**：6 个核心工具常驻，远程运维、数据库、FTP 三个工具族按需放行，缩小每轮请求里的工具清单。
- **运维面板**：终端、文件、转发、数据库、日志（会话日志）、快捷命令六个页签；终端支持主题与语义高亮，文件页支持 SFTP 浏览、编辑、上传下载与传输任务。
- **服务器资源管理**：分组、共享凭据、跳板链、主机指纹校验、口令加密的导入导出、OpenSSH 配置导入。
- **数据库**：MySQL、PostgreSQL、openGauss、SQLite、ClickHouse、Redis、MongoDB；回环地址自动经 SSH 隧道，SSL 三档，`db_query` 只放行只读 SQL，事务闲置 5 分钟自动回滚。
- **多机批量**：`ssh_batch` 只创建任务，由你在面板勾选目标并确认后才并发执行。

## 截图

主对话里让 Agent 查询服务器内存时，右侧的「SSH 终端」同步显示它执行的命令和输出。

<p align="center"><img src="assets/screenshots/official-sidebar-terminal.png" alt="主对话查询服务器内存，右侧 SSH 终端显示输出" width="720"></p>

这是 **设置 → SSH 资源** 里「AI 命令执行策略」页签，放置执行策略档位与 AI 自动连接。截图来自较早的界面版本，当前版本在同一页签下还有借用设置。

<p align="center"><img src="assets/screenshots/ssh-resources-ai-policy.png" alt="AI 命令执行策略与自动连接" width="720"></p>

## 安装

`--profile` 后面填你实际使用的 profile 名，Web Profile 是 `web`。

<details>
<summary>通过 dsh plugin 从 npm 安装</summary>

```sh
dsh plugin --profile web add dsh-ssh-fleet
```

</details>

<details>
<summary>从 GitHub 安装源码</summary>

```sh
dsh plugin --profile web add github:ciskonc/dsh-ssh-fleet#vX.Y.Z
```

把 `X.Y.Z` 换成 [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases) 里的版本号。源码在安装期由 `prepare` 钩子自动构建出 `lib/`。pnpm 10 及以上默认拦截依赖包的构建脚本。重启后没有出现「SSH 终端」标签时，进入该包目录执行 `npm install && npm run build`，再重启一次。步骤见 [INSTALL.md](INSTALL.md)。

</details>

<details>
<summary>从发布压缩包安装</summary>

从 Releases 下载 `dsh-ssh-fleet-X.Y.Z.tgz` 后安装：

```sh
dsh plugin --profile web add /path/to/dsh-ssh-fleet-X.Y.Z.tgz
```

同页的 `.zip` 是完整源码包，解压后执行 `npm install`，构建自动完成。

</details>

安装或升级后完整退出并重启对应的 DSH 实例，插件的界面代码在启动时才会加载。服务器、已信任的主机指纹和凭据保存在 DSH 的本地存储里，不在插件包内，常规升级不会删除它们。

## 用法

用法分两部分：前面的折叠块是操作指引，「Agent 工具」起是工具速查。

<details>
<summary>第一次连接</summary>

1. 打开 **设置 → SSH 资源**，新建服务器。密码与私钥只写入 DSH 凭据库，面板与 Agent 都只看到引用。
2. 打开「AI 自动连接」后，在主对话里说出服务器名并让它查看内存使用情况。Agent 调 `ssh_connect_profile` 建立自己的连接，右侧终端同步打开。
3. 不开「AI 自动连接」时，在右侧面板点 `+` 手动连接，再点该连接上的「设默认」把它指派给一个对话，Agent 省略 `connection_id` 的调用就落在这条连接上。

第一次连接会记录服务器的主机指纹，之后指纹变化即拒绝连接。

</details>

<details>
<summary>多个 Agent 并发</summary>

- **各用各的**：普通服务器上，多个 Agent 连同一台机器会各建各的连接，互不共用。
- **借用他人的连接**：「允许借用」关闭（默认）时，Agent 指名他人连接的调用会挂起。面板出现借用申请条，上面写着「请求借用连接」；你点「同意」才执行。
- **自动获得许可**：由同一对话派生的 Agent，在根 Agent（发起该对话的那个）空闲时自动获得许可。打开「允许借用」后，所有借用都不再需要你逐条同意，拥有者仍会收到提醒。关闭开关会立即收回全部许可。
- **收回**：点「收回」后，发起借用的那个 Agent 手上正在跑的调用会跑完，新的调用立即被拒。
- **时长**：「借用申请等待」默认 5 分钟，「排队超时」与「租约最长持有」默认 10 分钟，各可设 1–60 分钟。同一条连接上，一个 Agent 的 `ssh_exec` 按先后排队，`ssh_write` 持有写租约，拥有者优先。
- **单会话主机**：编辑服务器，在高级选项里勾选「单会话主机」。之后第二个 Agent 复用已有连接，仍需你在面板批准借用；被挤掉的连接不再自动重连。借用申请条会列明对方能看到终端的全部输出、可执行危险命令、许可长期有效。
- **插件重载后**：重启前由 Agent 建立的连接变为无主，面板出现「归属待确认」，确认后 Agent 才能重新绑定该服务器。

</details>

<details>
<summary>工具族按需加载</summary>

- 常驻的只有 6 个核心工具，即「Agent 工具」里标「常驻」的那一组。
- 按需放行的三个工具族：远程运维（23 个）、数据库（15 个）、FTP 文件传输（7 个）。
- 放行方式有四种：
  - 会话的首条消息命中关键词；
  - 在聊天里点名，如「帮我加载远程运维工具」，或直接写出被隐藏的工具名；
  - Agent 加载 `fleet-ops` 技能，一次放行三族；
  - 在面板底部的按需加载提示条里点「放行」或「重新隐藏」。
- 关掉「首条消息自动放行」后，首条消息只在按需加载提示条里提示「本次会话可能需要」，由你手动放行。关掉「工具族按需加载」则所有已注册的工具直接可见。
- 数据库族放行后，在支持按需提供的宿主（DSH 0.2.x）上，新对话先只有 `db_connect` 与 `db_list_connections`，任一调用成功后下一步才提供其余数据库工具；DSH 0.3.0-rc.1 上没有这层二次按需，整族一并可见。

</details>

<details>
<summary>批量执行</summary>

在主对话里说「批量执行」并给出命令。Agent 调 `ssh_batch` 创建任务，工具本身不执行；右侧面板弹出勾选窗口，列出全部已保存的服务器（含未连接的）。确认后最多 4 台同时执行，每台用保存的凭据连接、执行、断开，结果按服务器分节显示。

</details>

<details>
<summary>把工作区绑到服务器目录</summary>

在 **设置 → SSH 资源** 编辑服务器的「高级选项」里，可把一个 DSH 工作区绑定到「这台服务器 + 一个远端绝对路径」。之后该工作区里 Agent 的 `sftp_*` 默认落到这个目录，并默认使用绑定的服务器。绑定可选「文件操作时自动连接」，仍受「AI 自动连接」总开关约束。这不是远端挂载：DSH 原生的 `read`、`write`、`glob`、`grep` 与本地 shell 仍在你自己的机器上。远端读写要走 `sftp_*` 或 `ssh_exec`。

</details>

### Agent 工具

全部功能开关打开时注册 51 个工具。**设置 → SSH 资源 → 功能开关** 可分别关闭数据库、端口转发、会话日志三组工具，重启 DSH 后生效。

**SSH 核心（6，常驻）**

| 工具 | 用途 |
| --- | --- |
| `ssh_connect` | 用密码或私钥建立连接并设为自己的默认连接，右侧终端同步打开；认证失败一次即停，不换密码重试 |
| `ssh_connect_profile` | 按名称连接已保存的服务器并设为自己的默认连接，需开启「AI 自动连接」；单会话主机上复用已有连接，借用须面板批准 |
| `ssh_exec` | 执行一条非交互命令，省略 `connection_id` 时用自己的默认连接；Linux 上从一个空闲终端 shell 已核实的工作目录起步，未检测到 shell 时用登录目录，shell 忙、目录不唯一或不可访问时执行失败；可附远端 shell 语法提示与同主机并发提醒 |
| `ssh_read` | 读取终端输出，读取位置按 Agent 各自推进；默认只返回上次读取后的新增，`mode: "tail"` 读全量 |
| `ssh_list` | 列出连接（不含凭据），默认每个 Agent 的默认连接一行；`detail: "full"` 列出全部连接，开启「AI 自动连接」后附带已保存的服务器 |
| `ssh_inspect` | 只读诊断：一条连接归谁、现在动用它是自动放行、还是要操作者批准、建议怎么做。对话历史里出现过的连接 ID，用之前先查它。不执行命令，不产生借用申请 |

**终端交互与上下文（5，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `ssh_write` | 向终端写入交互输入，`press_enter` 默认补回车 |
| `ssh_disconnect` | 断开默认或指定的连接及其终端会话 |
| `ssh_shell_integration` | 在空闲的 bash / zsh 交互 shell 里启用 OSC 133 标记 |
| `ssh_terminal_sessions` | 列出操作者手动打开的终端，只含元数据与读取游标 |
| `ssh_terminal_context` | 经操作者确认后读取手动终端一段有界的脱敏历史；启用 shell 集成后含当前目录、上一条命令的退出码与提示符状态 |

**SFTP（9，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `sftp_list` | 列出远程目录条目，含大小与修改时间 |
| `sftp_read` | 读取远程文件，返回 base64，默认上限 4 MiB |
| `sftp_write` | 以文本创建或覆盖远程文件 |
| `sftp_mkdir` | 新建远程目录 |
| `sftp_delete` | 经操作者批准后删除远程文件或目录；简单字面路径移入服务器回收站，其余情况永久删除 |
| `sftp_rename` | 重命名或移动远程路径 |
| `sftp_upload_file` | 上传单个本地文件，完成前不替换目标文件；失败或取消后可在重新连接同一服务器后按任务 ID 校验续传 |
| `sftp_upload_dir` | 上传目录树，小文件并发、大文件独占，单个文件失败不中断整批 |
| `sftp_download_dir` | 下载目录树，调度方式同 `sftp_upload_dir` |

**SCP（2，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `scp_upload` | 经 SCP 上传单个文件，用于没有 SFTP 子系统的服务器 |
| `scp_download` | 经 SCP 下载单个文件，目录会被拒绝 |

**端口转发（3，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `tunnel_start` | 建立转发并返回 `tunnel_id`：`local`（默认）把服务器可达的目标映射到本机端口，`remote` 让服务器监听端口并转发到本机，`dynamic` 在本机开 SOCKS5 代理 |
| `tunnel_list` | 列出默认或指定连接上的转发 |
| `tunnel_stop` | 按 `tunnel_id` 停止转发 |

**批量执行（1，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `ssh_batch` | 为多台已保存的服务器准备一条命令；工具只创建任务并返回，目标由你在右侧面板勾选确认后才执行 |

**会话日志（3，远程运维族）**

| 工具 | 用途 |
| --- | --- |
| `ssh_session_log_list` | 列出已录制的 SSH 会话 |
| `ssh_session_log_search` | 在脱敏后的会话日志里按子串搜索 |
| `ssh_session_log_read` | 按偏移读取一段有界的脱敏会话日志 |

**数据库（15，数据库族）**

| 工具 | 用途 |
| --- | --- |
| `db_connect` | 连接数据库并返回连接 ID；回环地址默认经调用者的默认 SSH 连接隧道（`via_ssh`：`auto` / `yes` / `no`），`ssh_connection_id` 可指定隧道；SSL 为 `disabled`（默认）、`preferred`、`verify` |
| `db_list_connections` | 列出已打开的数据库连接 |
| `db_query` | 执行只读 SQL，只放行 SELECT、SHOW、DESCRIBE、EXPLAIN 与只读 WITH；默认最多返回 200 行 |
| `db_execute` | 执行写语句；`DROP TABLE` 先备份再隔离改名，`DROP DATABASE`、`TRUNCATE`、`SHUTDOWN` 备份后仍不执行 |
| `db_list_tables` | 列出当前 schema 的表 |
| `db_describe_table` | 列、索引、外键、估计行数与大小，MySQL 附建表 DDL |
| `db_preview` | 按表分页采样数据，附行数估计 |
| `db_explain` | 返回 SELECT / WITH 的 JSON 执行计划 |
| `db_export` | 把只读查询结果导出为 CSV 或 JSON；经 SSH 连接时写到服务器上的文件 |
| `db_tx_begin` | 开启一个独占连接的事务，闲置 5 分钟自动回滚 |
| `db_tx_execute` | 在开启的事务里执行一条语句 |
| `db_tx_commit` | 提交事务 |
| `db_tx_rollback` | 回滚事务 |
| `db_run` | 在 Redis 上执行命令，或在 MongoDB 上执行集合操作 |
| `db_disconnect` | 关闭数据库连接 |

**FTP（7，FTP 族）**

| 工具 | 用途 |
| --- | --- |
| `ftp_connect` | 建立 FTP 或 FTPS 连接并返回连接 ID，供其余 `ftp_*` 工具引用 |
| `ftp_list` | 列出一个目录 |
| `ftp_upload` | 上传单个本地文件 |
| `ftp_download` | 下载单个文件到本机 |
| `ftp_delete` | 删除单个普通文件，不能删除目录 |
| `ftp_mkdir` | 新建目录，含缺失的父目录 |
| `ftp_disconnect` | 关闭连接 |

## 安全模型

DSH 自身的权限机制照常生效，插件在其上加三层，作用对象是 Agent 发起的调用；你在右侧终端亲手输入的命令不受拦截。

1. **黑名单转审批**。黑名单覆盖 8 类不可逆操作：
   - 删除文件或目录
   - 批量删除文件
   - 删除数据库数据或对象
   - 格式化或改写磁盘
   - 删除容器、镜像或卷
   - 销毁已部署资源
   - 不可恢复地清理代码工作区
   - 重启或关闭服务器

   Agent 的命令命中其中一类时，整个工具调用挂起，由宿主的审批通道向你确认。等待期间 Agent 不能重试或绕行，没人应答按拒绝处理，批准只对当次命令生效。
2. **删除转为可恢复**。批准简单的 `rm`、`unlink`、`rmdir` 时，实际执行的是移入服务器 `~/.dsh-trash/`，并在该目录的 `manifest.tsv` 里记录原路径；24 小时后的过期项在下一次有新文件进回收站时清理。`sftp_delete` 同理。
3. **危险 SQL 转为可恢复**。`DROP TABLE` 先备份受影响的表，再改名为 `<表名>_to_be_dropped_<日期>`。`DROP DATABASE`、`TRUNCATE`、`SHUTDOWN` 备份后仍然拦截。经 SSH 连接的库，备份写到服务器的 `/tmp/`；直连的库写到宿主临时目录。隔离表的最终删除只能在数据库面板由人发起。

执行策略在 **设置 → SSH 资源 → AI 命令执行策略** 里选，分三档。**标准**是默认档。**自定义放行**：勾选放行的类别，或逐条写出须完全匹配的命令，最多 32 条。**全部放行**：Agent 可直接执行任何命令，删除不进回收站。切换档位只能在面板里完成，Agent 做不到。

输出会把私钥、Bearer Token、常见的密码与 API key 赋值、连接串里的口令、`sk-` 开头的密钥打码后再返回给模型。

## 配置

环境变量在 DSH 宿主进程里设置，重启后生效：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `DSH_SSH_FLEET_MAX_DB_ROWS` | `db_query` 最多返回的行数，范围 1–5000 | 200 |
| `DSH_SSH_FLEET_DB_TOOLS_ON_DEMAND` | 数据库工具按需提供：新对话先有 `db_connect` 与 `db_list_connections`，任一成功后再提供其余。仅对支持这层按需的宿主生效，DSH 0.3.0-rc.1 上整族一并可见 | 开启，设为 `0` 关闭 |
| `DSH_SSH_FLEET_REGISTER_DB_TOOLS` | 是否向 Agent 注册数据库工具 | 开启，设为 `0` 关闭 |

改名前的旧名 `DSH_SSH_OPS_MAX_DB_ROWS`、`DSH_SSH_OPS_DB_TOOLS_ON_DEMAND`、`DSH_SSH_OPS_REGISTER_DB_TOOLS` 仍然兼容。

- **界面语言**：默认跟随 DSH。DSH 使用插件未内置的语言时回退为中文；要固定语言，在 DSH 停止时编辑 `~/.dsh/storages/ssh_fleet_settings.json`，在 `tables.settings.main` 下设 `"autoApplySystemLanguage": false` 与 `"language": "zh"` 或 `"en"`，保存后重启。
- **数据位置**：服务器、已信任的主机指纹与设置保存在 DSH 本地存储的 `ssh_fleet_*` 域，密码与私钥在 DSH 凭据库。会话录制默认开启，日志写入 `~/.dsh/ssh-fleet-logs`。

## 兼容性

| 插件版本 | 实测 DSH 版本 | 说明 |
| --- | --- | --- |
| 0.7.1（2026-12-14） | 0.2.2-rc.5（CI 钉定）；0.3.0-rc.1（机械 E2E 实跑通过：认证链 / 实时 RPC / 存储迁移；浏览器界面回归未做） | 当前版本 |
| 0.7.0 | 0.2.2-rc.5 | 上一版本 |
| 0.6.4 | 0.2.2-rc.5 | 更早的可用版本 |
| 0.6.0–0.6.3 | — | 已被取代：`ssh_read` 每次调用都失败，连接处于借用状态时 `ssh_list` 整次失败 |

`package.json` 的 `engines.dsh` 声明为 `>=0.2.0`，这是声明的下限，不代表每个版本都实测过。

- **右侧边栏**：宿主须提供 `sidebarRightTabs` 与 `sidebarRight`，「SSH 终端」以官方右侧边栏标签运行，支持分栏、缩放、全屏。缺少这两个服务的宿主上 Agent 工具照常可用，但没有终端界面。
- **运行时**：使用 DSH 自带的 Node.js，不要求系统另装 `ssh`、`sftp` 或 Node。SQLite 驱动依赖宿主 Node 内置的 `node:sqlite`。
- **上传下载路由**：浏览器上传与下载的路由仅在 Web Profile 同时提供 `webServer` 与请求来源校验服务时注册；目录归档下载一律返回 `501 archive-unavailable`。

## 已知限制

- 共用单会话主机时没有读隔离：共用方与拥有者看同一块终端，共用方首次 `ssh_read` 会读到拥有者此前的输出。
- 借用许可长期有效，直到你点「收回」。子 Agent 经面板同意借用后，它发出的危险命令不再二次确认；子 Agent 自动获得的借用（开关开启或同对话根 Agent 空闲直授）则直接拒绝危险命令。
- 归属按会话记账：回退、分叉或恢复出来的会话不继承对话历史里的连接，Agent 须先用 `ssh_inspect` 核对，否则调用会进入借用流程。
- DSH 0.3.0-rc.1 不再为手动分叉出的会话记录父会话，「同一对话派生的 Agent 自动获得借用许可」对它们不生效，一律走借用申请条。
- 黑名单不可能穷尽，任何脚本或管道都可能藏住删除。回收站与备份只能减轻后果，不能保证拦住。
- 收回借用时不会关闭借用的 Agent 打开的数据库连接；FTP 与数据库连接不按 Agent 区分归属。
- 归属、借用与共用的自动判定依赖会话头部和服务器返回的错误文本，可能漏判。
- 同主机并发提醒与挤占识别按「用户@主机:端口」的字面写法比对，同一台机器的 IP 写法与域名写法不互认。

## 开发

```sh
npm install
npm test
npm run build
npm run pack:release
```

`npm run build` 生成 `lib/`（宿主与客户端 bundle），`lib/` 不入库。推送与 `package.json` 版本一致的 `vX.Y.Z` tag 时，GitHub Actions 会跑测试并构建。同一个 tgz 会发布到 npm 和 GitHub Release。终端外观的实现说明见[终端显示说明](docs/terminal-display.md)。

## 致谢

本项目由 [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops) v0.4.14（MIT）分叉而来，感谢原作者；此后独立演进，不接受也不发起上游同步。随包第三方组件的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

## 许可证

[MIT](LICENSE)
