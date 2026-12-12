# Gauge · 本地用量面板

Gauge 有两个独立安装的版本。

- **Codex Mac 版**在 Codex 侧边栏显示逐轮用量、账号统计和可选预算。安装方式见下文。
- **Claude Code Mod**在 Claude Mac App 的 Code 标签中提供原生面板，显示逐轮费用、账号用量和官方额度。[Claude Code 安装说明](https://github.com/DHCFE/gauge-codex-plugin/tree/main/claude-mod) · [下载 Claude Code Mod](https://github.com/DHCFE/gauge-codex-plugin/releases/latest/download/Gauge-Claude-Code-Mod.zip)

## Codex Mac 版 · Gauge 0.6.1

- **对话**按轮次列出未缓存输入、缓存读取、缓存写入和输出。点击「计价依据」可以核对请求数、模型、速度档位和费率。支持 GPT-6.3 Astra。
- **账号**可按日期、模型和项目筛选普通或归档对话，读取 Codex 官方用量和周额度，导出本机请求明细。历史索引可在后台逐步补齐。
- **云端**可记录当前登录账号在 Codex Cloud 中运行的任务。已记录的 tokens、API 等价费用和官方估算分列展示。
- **预算**可为本机对话设置金额或按整周估算容量换算金额。预算默认关闭，启用后只提醒，不会中断任务或调整模型。

已有完整的 **Gauge 0.6.1** 安装包时，请先解压。第一次使用请打开 `Install.command`，已有 Gauge 请打开 `Update.command`。更新后保存工作，重开客户端，在新聊天中发送「打开 Gauge 用量面板」。左上角显示 0.6.1 即为新版。

如果需要从 GitHub 获取公开发行版，可以按下文安装。公开最新版可能与本地安装包版本不同。

## 在云端对话右侧查看用量

在本机聊天打开「Gauge → 云端」，或从全局插件入口打开 Gauge Cloud，选择要查看的任务。新安装需先开启「记录用量」。可在本机面板直接查看该任务。

部分客户端打开云端聊天时会在加载本地插件之前报「未能显示 Gauge」或 `thread not found`。这时在上述任务旁点「独立侧栏」，回到云端聊天，点右栏的「+」打开浏览器，粘贴复制的本机地址。浏览器需要能访问这台 Mac 的 127.0.0.1。如果浏览器运行在远端，请改用本机浏览器。

独立侧栏只读，限所选任务。链接含临时访问凭据，请勿分享。保持本机 Gauge 服务运行。切换账号、重新生成同一任务链接、服务退出或页面停止读取 30 分钟后，旧链接会失效。链接失效或手动重载时，请重新生成。退出记录前未捕获的历史、短任务和缺少权限的官方估算可能显示「未记录」或「不可读」。

## 开始前

你需要一台搭载 Apple 芯片的 Mac（M1 或更新型号），以及已经安装、能正常使用的 Codex 桌面客户端。当前没有 Intel Mac、Windows 或 Linux 安装包。

安装 Gauge 不需要 GitHub 登录、API Key 或额外开发工具。

## 第一步　安装插件

复制整段话，发送到 Codex 的聊天里：

```text
我第一次使用 Gauge，还没有下载或安装这个插件。请按照下面的说明，帮我完成环境检查、下载、校验和安装，并确认插件已启用。安装后告诉我如何第一次打开它：
https://raw.githubusercontent.com/DHCFE/gauge-codex-plugin/main/INSTALL.md
```

Codex 会下载最新安装包并完成安装。若客户端弹出确认提示，按提示确认即可。

[完整的新用户安装说明](INSTALL.md) · [想手动安装？下载安装包](https://github.com/DHCFE/gauge-codex-plugin/releases/latest/download/Gauge-mac-arm64.zip)

## 第二步　打开面板

安装完成后，新开一个聊天，发送：

```text
打开 Gauge 用量面板
```

如果面板未出现，让 Codex 检查插件是否已启用；若客户端提示需要重新打开，保存工作后重新打开客户端再试。

## 查看每轮费用

新聊天会先显示「等待用量记录」。Codex 写入后会自动刷新。点「对话 → 轮次」查看某一轮，选择「对话累计」查看总量，或在「趋势」中切换费用和 tokens。点击图中某根柱子可直接打开对应轮次。

本机轮次可显示正文速度和首 token 延迟。正文速度只计入可见正文片段的输出时间。生成中的首输出估算带有 ≈，完成后优先使用 Codex 记录的时间。没有数据时显示横线。

Gauge 按每次请求的模型、档位和输入长度计算后再求和。以 [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) 的 Standard 短上下文为例，每百万 tokens 的未缓存输入为 8 美元，缓存读取为 0.4 美元，30 分钟缓存写入为 10 美元，12 小时写入为 20 美元，输出为 40 美元。单次输入超过 272,000 tokens 时，整次请求使用长上下文价。推理包含在输出里，缓存读写从总输入中扣除一次。

- **≈** 表示用了估算值。档位缺失时优先参考同一对话的相邻记录，否则按 Standard 估算。没有明确写入时长时按 30 分钟估算。
- **≥** 表示只统计可确认的部分。没有公开费率或缺少必要计数时保留 tokens 并标为「未计价」。部分费用同时含估算时会显示 ≈ 和范围说明。
- 金额按内置的 [API 价表](https://developers.openai.com/api/docs/pricing) 折算。Gauge 不会修改登录方式、发起付费模型请求或替你切换模型。订阅消耗和扣款以官方记录为准。

## 记录 Codex Cloud

进入「云端」，开启「记录用量」并选择任务。新安装默认关闭。Gauge 使用当前 Codex 登录，只连接已在运行的 Default Cloud 主任务。切换账号后需要单独启用。关闭开关可停止后续采集，已有记录仍可在原账号下查看。

1. 「已记录」只包含 Gauge 在服务运行时收到的请求，按任务和轮次分组。很短的任务、连接中断和开启前的请求可能没有记录。
2. 「最近上报的累计 tokens」可能含早于本次记录的用量。无法分配到请求的差额会单独标明，不会根据当前模型补价。已有本机记录时优先显示本机数据，独立的云端数据不会再加到本机费用上。
3. 「官方估算」只显示能与任务及轮次精确匹配的已结算值。账号无权访问或官方暂未返回时，会保留本机已记录的用量，并说明限制。
4. 云端任务不使用本机软预算。账号页的官方用量可能包含其他设备，不能据此分摊到各个 Cloud 轮次。

## 数据与权限

本机读取 Codex 的会话索引、JSONL 或 Zstandard 压缩日志和速度诊断。统计索引包含计数、归属标识、时间及项目路径。面板缓存还可能包含对话标题。「复制本轮搜索词」仅在点击后读取所选消息片段。导出的本机 CSV 或 JSON 含标识符和项目路径，分享前请检查。

云端连接由本机插件服务发起。登录凭据仅在内存中用于请求 Codex 和 ChatGPT 官方服务。云端用量库按工作区和用户分隔，保存任务与轮次标识、计数、模型、可用档位和时间，不写入聊天正文、服务凭据或工具输出。Gauge 服务退出时记录暂停，未安装常驻后台程序。

## 界面截图

下面是插件侧边栏界面的截图，使用演示数据。点击图片可以放大；预算图展示的是手动开启后的示例。

| 单轮费用与缓存读写 | Codex Cloud | 预算进度 |
| --- | --- | --- |
| <a href="docs/images/round-usage.png"><img src="docs/images/round-usage.png" width="270" alt="GPT-6.3 Astra 单轮 API 等价费用"></a> | <a href="docs/images/cloud-dark.png"><img src="docs/images/cloud-dark.png" width="270" alt="云端任务累计量和逐轮记录"></a> | <a href="docs/images/conversation-budget.png"><img src="docs/images/conversation-budget.png" width="270" alt="已启用的对话预算"></a> |

[趋势与历史](docs/images/trend-dark.png) · [预算设置](docs/images/budget-setup.png)

## 之后有新版怎么办

打开面板会自动检查新版，也可以随时点「检查更新」。发现新版后，点「一键更新」即可下载、校验并安装，保留本地统计和预算；完成后保存工作并重新打开客户端。0.5.7 及更旧版本需要先由 Codex 帮忙升级一次，之后即可使用新入口。[已有用户的更新说明](UPDATE.md) · [发行记录](https://github.com/DHCFE/gauge-codex-plugin/releases)

新版检查仅读取公开版本信息，不发送账号或对话数据。

第三方依赖和运行时许可见 [第三方声明](THIRD-PARTY-NOTICES.md)。

开发者可查看 [维护与构建说明](packaging/MAINTENANCE.md)、[变更记录](CHANGELOG.md)，以及仓库中的 `src/`、`web/`、`plugin/scripts/` 和测试。
