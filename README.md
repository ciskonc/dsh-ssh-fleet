<div align="center">

# dsh-ssh-fleet

**一个 DeepSeek Harness 插件，让同时干活的几个 Agent 在服务器上各用各的 SSH 连接。**

没有它，几个 Agent 共用一条连接：谁切了服务器，别人的下一条命令就跟到那台机器上。只允许同时登录一个的服务器，还会把先连上的那个挤掉。

<p align="center">
  <a href="LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/ciskonc/dsh-ssh-fleet"></a>
 <img alt="version" src="https://img.shields.io/badge/version-0.7.5-blue">
  <a href="https://github.com/ciskonc/dsh-ssh-fleet"><img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/ciskonc/dsh-ssh-fleet"></a>
  <a href="https://github.com/ciskonc/dsh-ssh-fleet/graphs/contributors"><img alt="GitHub contributors" src="https://img.shields.io/github/contributors/ciskonc/dsh-ssh-fleet"></a>
</p>

[English](README.en.md) | 中文

</div>

---

## 简介

装上以后，DSH 右侧边栏多一个「SSH 终端」标签，里面有终端、文件、端口转发、数据库等页签。你在对话里说要做什么，Agent 替你在服务器上执行，命令和输出一行行显示在右边的终端里。

不装它，Agent 想连服务器得靠你电脑上的 ssh，密码或私钥常常要直接写进对话，留在记录里。几个对话同时干活时更乱：连接是共用的，Agent 分不清哪条是谁的。

有了它，你先把服务器存进「SSH 资源」，密码只放在 DSH 的凭据库里，Agent 按名字去连。每个 Agent 有自己的连接。它要动危险的东西会先问你，删掉的文件进回收站，找得回来。

## 功能

- **每个 Agent 各有自己的连接**：同时开几个 Agent，各连各的服务器，谁也不会把命令发到别人的机器上。
- **用别人的连接要先问你**：一个 Agent 想用另一个对话的连接，那条命令先停下，右侧出现一条申请，你点同意才执行。
- **只允许同时登录一个的服务器不再互相挤掉**：给这种服务器勾上「单会话主机」后，后来的 Agent 直接共用已有的连接。
- **危险命令先停下来问你**：8 类收不回来的操作，比如删文件、删库、格式化、重启关机，不会直接执行。
- **删掉的东西找得回来**：你批准的删除先进服务器回收站，24 小时内能搬回去；删表时先改名留着。
- **Agent 一次只看到用得上的工具**：平时只有 6 个常用工具，其余 45 个用到时才出现。
- **一个面板管完日常操作**：终端、文件、端口转发、数据库、日志、快捷命令六个页签。
- **7 种数据库直连**：MySQL、PostgreSQL、openGauss、SQLite、ClickHouse、Redis、MongoDB，跳板机后面的内网库也能连。
- **多台服务器一起执行**：你勾选目标并确认后同时下发，最多 4 台并行。
- **服务器集中管理**：分组、共用一份凭据、最多 8 跳的跳板链、主机指纹校验、加密导出导入。

## 截图

在对话里让 Agent 查服务器的内存，右边的「SSH 终端」同步显示它执行的命令和输出。

<p align="center"><img src="assets/screenshots/official-sidebar-terminal.png" alt="对话里让 Agent 查服务器内存，右边的 SSH 终端显示命令和输出" width="720"></p>

## 安装

```sh
dsh plugin --profile web add dsh-ssh-fleet
```

`--profile` 后面填你在用的 profile 名，网页版是 `web`。命令正常跑完、没有报错，就装好了。

装完要完整退出再打开 DSH。重启后，对话上方多一个 **SSH** 按钮，右侧边栏多一个「SSH 终端」标签，设置里多一项「SSH 资源」。你保存的服务器、指纹和密码存在 DSH 自己的数据目录里，升级不会丢。

<details>
<summary>怎么用 GitHub 上的源码安装，适合要装还没发布的改动的人</summary>

```sh
dsh plugin --profile web add github:ciskonc/dsh-ssh-fleet#vX.Y.Z
```

把 `X.Y.Z` 换成 [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases) 里的版本号。源码在安装时自动构建。pnpm 10 及以上默认拦着依赖包的构建脚本。重启后没看到「SSH 终端」标签的话，进这个包的目录执行 `npm install && npm run build`，再重启一次。详见 [INSTALL.md](INSTALL.md)。

</details>

<details>
<summary>怎么用下载的压缩包安装，适合离线安装或固定某个版本的人</summary>

从 [Releases](https://github.com/ciskonc/dsh-ssh-fleet/releases) 下载 `dsh-ssh-fleet-X.Y.Z.tgz` 后：

```sh
dsh plugin --profile web add /path/to/dsh-ssh-fleet-X.Y.Z.tgz
```

同一页的 `.zip` 是完整源码，解压后执行 `npm install`，会自动构建。

</details>

## 用法

下面每个折叠块是一个场景。更详细的逐步指引见[产品指南](docs/product-guide.md)。

<details>
<summary>第一次使用：从零开始，看到它在服务器上跑起一条命令</summary>

1. 打开 **设置 → SSH 资源**，新建一台服务器，填地址、用户名和密码或私钥，保存。
2. 在同一页的「AI 命令执行策略」页签里打开「AI 自动连接」。这个开关关着时，Agent 不能去连你保存过的服务器。
3. 回到对话，说出这台服务器的名字，再说要做什么，比如「连上 web-1，看看内存用了多少」。
4. 点对话上方的 **SSH**，右侧打开「SSH 终端」。这台服务器出现在里面，命令和输出一行行显示；对话里，Agent 给出结果。

第一次连上时，插件记下服务器的主机指纹，以后指纹变了就拒绝连接。

</details>

<details>
<summary>多个 Agent 同时连一台服务器时的规则</summary>

普通服务器上，每个 Agent 各建各的连接，互不影响。

一个 Agent 要用另一个对话的连接时，界面上把这叫「借用」。借用就是：一个 Agent 要用另一个对话的连接。这时那条命令先停住，右侧面板出现一条借用申请，你点「同意」才执行。连接所属的那个 Agent 会收到一条提醒，但不会打断它手上的事。

同一个对话里派生出来的 Agent，在发起对话的那个 Agent 空闲时不用你点同意。申请放了太久没人理，算拒绝。

打开「允许借用」后，所有借用都不用你点同意，提醒照发。关掉它，已有的借用马上收回：那个 Agent 手上正在跑的命令跑完，新命令立刻被拒。

同一条连接上，几个 Agent 的命令排队执行，连接所属的 Agent 优先。一个 Agent 往终端里打字时可以独占连接，但到了「租约最长持有」设定的时间就得让出来。

有的服务器只允许同时登录一个，后连的会把先连的挤掉。到「SSH 资源」里编辑这台服务器，在高级选项里勾上「单会话主机」。之后第二个 Agent 直接共用已有的那条连接，仍要你点同意，两边不再互相挤掉。插件自己也能认出这种服务器，但要你确认才生效。

</details>

<details>
<summary>Agent 找不到某个工具时，怎么让那一组工具出现</summary>

平时 Agent 只看到 6 个始终可见的工具：连服务器、按名字连已保存的服务器、执行命令、读终端输出、列出连接、查看一条连接是谁的。其余 45 个分三组藏着，按权限分、不按协议分：文件传输 18 个，管一切传文件的工具（SFTP、SCP、FTP 都在内）；远程运维 12 个，管终端交互、开隧道、批量执行和会话日志；数据库 15 个。

让某一组出现有四种办法。对话的第一句话提到相关内容。在对话里说「帮我加载文件传输工具」或「帮我加载远程运维工具」，或直接说出那个工具的名字。Agent 自己加载 `fleet-ops` 这个 skill。你在面板底部那一行开关里点「放行」。同一行里点「重新隐藏」，可以把它再藏回去；关掉「工具族按需加载」，Agent 一次看到全部工具。

要传文件就放行「文件传输」，不用再放行「远程运维」。0.7.3 之前 SFTP 和 SCP 挂在「远程运维」组里，升级前已经放行过「远程运维」的老对话，终端和隧道工具照旧可用，传文件的工具要在面板上再放行一次「文件传输」。

「首条消息自动放行」关着时，对话的第一句话只会在面板底部提示「本次会话可能需要」，要你手动点「放行」。

数据库这一组出现以后，DSH 0.2.x 上 Agent 先只看到连接数据库和列出连接两个工具，连上以后其余的才出现；DSH 0.3.0-rc.1 上 15 个一起出现。

</details>

<details>
<summary>一次给多台服务器下发同一条命令</summary>

在对话里说「批量执行」并给出命令。Agent 只会建好任务，不会马上执行。右侧面板弹出勾选窗口，列出所有保存过的服务器，没连上的也在里面。

你勾选并确认后，最多 4 台同时执行，每台执行完就断开，结果按服务器分开显示。

</details>

<details>
<summary>把一个工作区固定到服务器的某个目录，让 Agent 默认在那里传文件</summary>

在「SSH 资源」里编辑服务器，打开高级选项，可以把一个 DSH 工作区绑到「这台服务器上的某个绝对路径」。之后在这个工作区里，Agent 传文件默认就落在这个目录，用的也是绑定的这台服务器。

可以勾上「文件操作时自动连接」，但它要「AI 自动连接」开着才起作用。

这不是把远程目录挂到本地。DSH 自带的读写文件工具和本地命令还在你自己的电脑上跑。要动服务器上的文件，让 Agent 用文件传输或远程执行。

</details>

<details>
<summary>查全部 51 个工具的名称、用途和默认值</summary>

功能开关全开时提供 51 个工具。**设置 → SSH 资源 → 功能开关** 里可以分别关掉数据库、端口转发、会话日志三组工具，重启 DSH 后生效。

**SSH 核心（6，始终可见）**

| 工具 | 用途 |
| --- | --- |
| `ssh_connect` | 用密码或私钥连上服务器，设为自己的默认连接；认证失败一次就停，不换密码重试 |
| `ssh_connect_profile` | 按名字连上已保存的服务器，需要打开「AI 自动连接」；只允许同时登录一个的服务器上共用已有连接，借用要你在面板批准 |
| `ssh_exec` | 执行一条非交互命令，不带 `connection_id` 时用自己的默认连接。Linux 上从一个空闲终端 shell 已核实的当前目录起步，没检测到 shell 就用登录目录，shell 忙、目录拿不准或进不去时执行失败。结果里可能带两条提示：远端 shell 的语法差异，以及几秒前有别的会话在这台服务器上执行过命令 |
| `ssh_read` | 读终端输出，每个 Agent 各记各的读到了哪里。默认只回上次之后的新增，`mode: "tail"` 读全部 |
| `ssh_list` | 列出连接，不含密码。默认每个 Agent 的默认连接一行，`detail: "full"` 列出全部连接，打开「AI 自动连接」后还会带上已保存的服务器 |
| `ssh_inspect` | 只读查看一条连接是谁的、现在用它要不要你点同意、建议怎么做。对话历史里出现过的连接，用之前先查它。不执行命令，不产生借用申请 |

**终端交互与上下文（5，远程运维组）**

| 工具 | 用途 |
| --- | --- |
| `ssh_write` | 往终端里输入，`press_enter` 默认自动补回车 |
| `ssh_disconnect` | 断开默认的或指定的连接，连同它的终端 |
| `ssh_shell_integration` | 在空闲的 bash / zsh 交互 shell 里启用 OSC 133 标记 |
| `ssh_terminal_sessions` | 列出你手动打开的终端，只含基本信息和读到了哪里 |
| `ssh_terminal_context` | 经你确认后，读一段你手动打开的终端的历史，敏感内容已打码，长度有上限。启用 shell 集成后还含当前目录、上一条命令的退出码和提示符状态 |

**SFTP（9，文件传输组）**

| 工具 | 用途 |
| --- | --- |
| `sftp_list` | 列出远程目录，含大小和修改时间 |
| `sftp_read` | 读远程文件，返回 base64，默认上限 4 MiB |
| `sftp_write` | 用文本新建或覆盖远程文件 |
| `sftp_mkdir` | 新建远程目录 |
| `sftp_delete` | 经你批准后删除远程文件或目录。路径是简单字面写法时移进服务器回收站，其余情况永久删除 |
| `sftp_rename` | 重命名或移动远程路径 |
| `sftp_upload_file` | 上传单个本地文件，传完才替换目标文件。失败或取消后，重新连上同一台服务器可以按任务 ID 校验续传 |
| `sftp_upload_dir` | 上传整个目录，小文件并行、大文件一个个传，单个文件失败不中断整批 |
| `sftp_download_dir` | 下载整个目录，调度方式同 `sftp_upload_dir` |

**SCP（2，文件传输组）**

| 工具 | 用途 |
| --- | --- |
| `scp_upload` | 用 SCP 上传单个文件，适合没有 SFTP 的服务器 |
| `scp_download` | 用 SCP 下载单个文件，目录会被拒绝 |

**端口转发（3，远程运维组）**

| 工具 | 用途 |
| --- | --- |
| `tunnel_start` | 开一条转发并返回 `tunnel_id`。`local` 是默认值，把服务器能访问的地址映射到本机端口；`remote` 让服务器开端口转发到本机；`dynamic` 在本机开一个 SOCKS5 代理 |
| `tunnel_list` | 列出默认连接或指定连接上的转发 |
| `tunnel_stop` | 按 `tunnel_id` 关掉转发 |

**批量执行（1，远程运维组）**

| 工具 | 用途 |
| --- | --- |
| `ssh_batch` | 给多台已保存的服务器准备一条命令。它只创建任务就返回，你勾选确认之后才执行 |

**会话日志（3，远程运维组）**

| 工具 | 用途 |
| --- | --- |
| `ssh_session_log_list` | 列出已录制的 SSH 会话 |
| `ssh_session_log_search` | 在打码后的会话日志里按子串搜索 |
| `ssh_session_log_read` | 按偏移读一段打码后的会话日志，长度有上限 |

**数据库（15，数据库组）**

| 工具 | 用途 |
| --- | --- |
| `db_connect` | 连接数据库并返回连接 ID。localhost 这类本机地址默认经这个 Agent 自己的默认 SSH 连接走隧道，`via_ssh` 可选 `auto`、`yes`、`no`，`ssh_connection_id` 可指定走哪条连接。SSL 默认 `disabled`，也可选 `preferred` 或 `verify` |
| `db_list_connections` | 列出已打开的数据库连接 |
| `db_query` | 执行只读 SQL，只允许 SELECT、SHOW、DESCRIBE、EXPLAIN 和只读的 WITH。默认最多返回 200 行 |
| `db_execute` | 执行写语句。删表时先备份再改名留着；删库、清空表、关库这三种备份后仍不执行 |
| `db_list_tables` | 列出当前 schema 的表 |
| `db_describe_table` | 列、索引、外键、估计行数和大小，MySQL 还带建表语句 |
| `db_preview` | 按表分页看数据，附行数估计 |
| `db_explain` | 返回 SELECT / WITH 的 JSON 执行计划 |
| `db_export` | 把只读查询结果导出成 CSV 或 JSON。经 SSH 连接时写到服务器上的文件 |
| `db_tx_begin` | 开一个事务，独占连接，闲置 5 分钟自动回滚 |
| `db_tx_execute` | 在开着的事务里执行一条语句 |
| `db_tx_commit` | 提交事务 |
| `db_tx_rollback` | 回滚事务 |
| `db_run` | 在 Redis 上执行命令，或在 MongoDB 上执行集合操作 |
| `db_disconnect` | 关闭数据库连接 |

**FTP（7，文件传输组）**

| 工具 | 用途 |
| --- | --- |
| `ftp_connect` | 建一个 FTP 或 FTPS 连接并返回连接 ID，其余 `ftp_*` 工具都用它 |
| `ftp_list` | 列出一个目录 |
| `ftp_upload` | 上传单个本地文件 |
| `ftp_download` | 下载单个文件到本机 |
| `ftp_delete` | 删除单个普通文件，不能删目录 |
| `ftp_mkdir` | 新建目录，缺的父目录一起建 |
| `ftp_disconnect` | 关闭连接 |

</details>

## 安全须知

Agent 发出的命令碰到下面 8 类收不回来的操作时不会直接跑。整条命令先停下，在对话里问你，你批准才执行，批准只管这一次。你不在，它就当被拒绝，也不会自己换写法再试。

- 删除文件或目录
- 批量删文件
- 删数据库里的数据或对象
- 格式化或改写磁盘
- 删容器、镜像或卷
- 销毁已部署的资源
- 不可恢复地清理代码目录
- 重启或关机

你在右侧终端里亲手敲的命令不受影响。

你批准的简单删除不会真删。单条 `rm`、`unlink`、`rmdir` 且路径写死时，文件被移到服务器的 `~/.dsh-trash/`，那里的 `manifest.tsv` 记着原来的位置，24 小时内都能搬回去。过了 24 小时的旧文件，等下一次有新文件进回收站时才清掉。删表也是同样思路：先备份，再把表改名成 `表名_to_be_dropped_日期` 留着，你确认不要了再到数据库面板里删。删库、清空表、关库这三种，备份之后照样不执行。

密码和私钥只存在 DSH 本机的凭据库里（`~/.dsh/.credentials.yaml`），不进浏览器，Agent 和面板只拿到一个引用，看不到内容。要连服务器，先把它们存进「SSH 资源」；在对话里直接写密码，它会留在对话记录里。会话录制默认开着，终端内容会写进 `~/.dsh/ssh-fleet-logs`。

「AI 命令执行策略」决定上面这些拦得多严，三选一。**标准**是默认值，全都先问你。**自定义放行**：你勾了哪一类，哪一类就不问你；也可以逐条写出须完全匹配的命令，最多 32 条。**全部放行**后 Agent 可直接执行任何命令，删除不进回收站。只有你能在面板里改它。

返回给 Agent 的输出会先打码：私钥、Bearer Token、常见的密码与 API key 赋值、连接串里的口令、`sk-` 开头的密钥。

## 常见问题

**装好重启了，没看到「SSH 终端」。**

先点对话上方的 **SSH** 按钮，它会打开右侧的「SSH 终端」。还没有的话，多半是用 GitHub 源码装的，pnpm 10 及以上拦了构建脚本：进这个包的目录执行 `npm install && npm run build`，再重启一次。

**Agent 说它没有连接，或者连不上我要的那台服务器。**

默认它不能动你保存过的服务器。到 **设置 → SSH 资源 → AI 命令执行策略** 打开「AI 自动连接」，再说出服务器名字让它连。不想开这个开关，就在右侧面板手动连上，点这条连接上的「设默认」，选一个对话，之后这个对话里的 Agent 都走这条连接。

**Agent 要用另一个对话的连接，停住不动了。**

看右侧面板，有一条借用申请等你点「同意」或「拒绝」。默认 5 分钟没人理就算拒绝，这个时间在「借用申请等待」里改。

**重启插件以后，Agent 不认原来的连接了。**

不会卡住：重启后所有连接都会断开，归属记录也自动清除——任何开了「AI 自动连接」的 Agent 可以直接重新绑定你保存过的服务器，不需要在面板确认。如果你不希望某个对话的 Agent 用这些服务器，关掉它的「AI 自动连接」开关，或删掉对应的已保存资源。

**批准删除以后想找回文件。**

文件在服务器的 `~/.dsh-trash/` 里，`manifest.tsv` 记着它原来的位置，用 `mv` 搬回去就行。要彻底删除，你自己登录服务器去删这个目录。

**数据库里的表被改名成了 `表名_to_be_dropped_日期`。**

这是删表前的保护。还要这张表就把名字改回去；确定不要了，在数据库面板里删。

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| 「AI 自动连接」 | 关 | 打开后，Agent 能按名字去连你保存过的服务器 |
| 「允许借用」 | 关 | 打开后，Agent 用别的对话的连接时不用你逐条点同意 |
| 「借用申请等待」 | 5 分钟 | 一条借用申请等你点同意的最长时间，过了算拒绝 |
| 「排队超时」 | 10 分钟 | 等别的 Agent 用完这条连接的最长时间 |
| 「租约最长持有」 | 10 分钟 | 一个 Agent 往终端里打字时，最多连续占着连接多久 |
| 「AI 命令执行策略」 | 标准 | 危险命令怎么处理，三选一：「标准」、「自定义放行」、「全部放行」 |
| 「工具族按需加载」 | 开 | 在面板底部那一行。关掉后 Agent 一次看到全部工具 |
| 「首条消息自动放行」 | 开 | 对话的第一句话提到相关内容时，自动让那一组工具出现 |
| `autoApplySystemLanguage`、`language` | 跟随 DSH | 想把界面固定成中文或英文，在 DSH 关闭时改 `~/.dsh/storages/ssh_fleet_settings.json` 里这两项 |

前六项在 **设置 → SSH 资源 → AI 命令执行策略** 页签里，三个时间都能设 1 到 60 分钟。

<details>
<summary>查看 3 个环境变量，控制数据库工具是否提供、怎么出现、最多返回多少行</summary>

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_SSH_FLEET_MAX_DB_ROWS` | `200` | 查询数据库最多返回多少行，可设 1 到 5000 |
| `DSH_SSH_FLEET_DB_TOOLS_ON_DEMAND` | 开 | 数据库工具分两步出现，先有连接和列出连接两个，连上以后再有其余。只在 DSH 0.2.x 上生效，设为 `0` 关闭 |
| `DSH_SSH_FLEET_REGISTER_DB_TOOLS` | 开 | 设为 `0` 就不向 Agent 提供数据库工具 |

环境变量设在 DSH 本体的进程里，重启后生效。改名前的旧名 `DSH_SSH_OPS_MAX_DB_ROWS`、`DSH_SSH_OPS_DB_TOOLS_ON_DEMAND`、`DSH_SSH_OPS_REGISTER_DB_TOOLS` 仍然认。

</details>

## 兼容性

| 插件版本 | 实测 DSH 版本 | 说明 |
| --- | --- | --- |
| 0.7.5 | 0.2.2-rc.5、0.3.0-rc.1 | 当前版本 |
| 0.7.4、0.7.3、0.7.2 | 0.2.2-rc.5、0.3.0-rc.1 | 上一版本 |
| 0.6.4、0.7.0 | 0.2.2-rc.5 | 更早的可用版本 |
| 0.6.0–0.6.3 | — | 别用：读终端输出每次都失败，连接被借用时列连接也整次失败 |

表里是自动化测试跑过的版本。插件声明支持 DSH 0.2.0 及以上（`package.json` 里的 `engines.dsh`），没列出的版本没有测过。

终端界面要用 DSH 的新版右侧边栏，也就是同时有 `sidebarRightTabs` 和 `sidebarRight` 这两个接口。缺的旧版上 Agent 的工具照常能用，只是看不到终端。插件用 DSH 自带的 Node 运行，电脑上不用另装 `ssh`、`sftp` 或 Node；SQLite 靠 Node 内置的 `node:sqlite`。界面语言跟随 DSH，内置中文和英文。

浏览器里上传、下载大文件的功能，只有网页版 DSH 同时带 `webServer` 和请求来源核对时才有。把整个目录打包下载一律不可用，返回 `501 archive-unavailable`。

## 已知限制

- 几个 Agent 共用一条连接时，大家看的是同一块终端屏幕。后来共用的 Agent 第一次读输出，会读到之前的主人留下的内容。
- 你批准过的借用一直有效，直到你点「收回」。
- 对话里派出去干活的 Agent，拿到你点「同意」的借用后，再发危险命令不会问你。它不用你点同意就拿到的借用，危险命令直接被拒。
- 连接记在对话名下。回退、分叉或重新打开出来的新对话，不认旧对话里的连接，Agent 得先核对连接是谁的，不然会走借用申请。
- DSH 0.3.0-rc.1 起，手动分叉出来的对话不再记录它从哪个对话分出来。「同一个对话派生的 Agent 不用你点同意」对它们不成立，一律走借用申请。
- 拦截清单列不全，任何脚本或管道里都可能藏着删除。回收站和备份只能减轻后果，不能保证拦得住。
- 收回借用时，不会关掉那个 Agent 打开的数据库连接。FTP 和数据库连接也不分是谁的。
- 自动判断连接是谁的、服务器是不是只允许同时登录一个，靠的是对话的记录和服务器返回的错误文字，可能判错。同一台服务器写成 IP 和写成域名时，不会被认成同一台。
- 不经对话发起的工具调用（宿主 API 层）不受会话放行约束；可以用「仅对话内可调用」开关限制按需工具族。设置页与全局工具清单会列出全部工具，那是目录口径；对话里实际能用哪些，以本会话的放行为准。

## 开发

<details>
<summary>怎么在本机构建、测试和打包，以及发版时 CI 做了什么</summary>

```sh
npm install
npm test
npm run build
npm run pack:release
```

`npm run build` 生成 `lib/`，里面是给 DSH 本体用的和给界面用的两份打包产物，`lib/` 不入库。推送与 `package.json` 版本一致的 `vX.Y.Z` tag 时，GitHub Actions 会跑测试并构建。同一个 tgz 会发布到 npm 和 GitHub Release。终端外观的实现说明见[终端显示说明](docs/terminal-display.md)。

</details>

## 致谢

本项目由 [caoyiwei850/dsh-ssh-ops](https://github.com/caoyiwei850/dsh-ssh-ops) v0.4.14（MIT）分叉而来，感谢原作者。此后独立演进，不接受也不发起上游同步。随包第三方组件的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

## 许可证

[MIT](LICENSE)
