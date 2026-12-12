# Gauge 开发与发行维护

面向维护者。第一次安装请看 [新用户安装说明](INSTALL.md)。

## GitHub 仓库 marketplace

官方最短注册方式：

```sh
codex plugin marketplace add DHCFE/gauge-codex-plugin --ref main
codex plugin add tokenlens-prototype@tokenlens-local
```

公开仓库包含 `.agents/plugins/marketplace.json`、完整 `plugin/`（含内置运行时）。安装目录路径全为相对路径，不用手动改配置。兼容旧版标识 `tokenlens-prototype@tokenlens-local`，显示名为 Gauge，避免升级产生第二个插件。

这条路径需要能运行官方 CLI，以及 Git marketplace 所需的 Git 环境。普通 Mac 用户优先使用下载包，安装器调用客户端内置 CLI 并使用本地 marketplace，无需额外 Git/开发工具。官方文档说明仓库市场与公共目录分开，且各客户端面的可用性可能不同；不能承诺只粘贴 GitHub URL 就能在所有 UI 完成安装。

更新 Git 安装：`codex plugin marketplace upgrade tokenlens-local`，再运行 `codex plugin add tokenlens-prototype@tokenlens-local` 并核对版本。固定 tag/ref 时需重新注册新版 ref 后再安装。卸载：`codex plugin remove tokenlens-prototype@tokenlens-local`，再运行 `codex plugin marketplace remove tokenlens-local`。这些命令只针对 Gauge。

官网依据：[Package your plugin](https://developers.openai.com/plugins/build/plugins)。本次已核实 Mac 客户端内置 CLI 0.159.2 具备 add/list/upgrade/remove 命令。公开仓库为 DHCFE/gauge-codex-plugin。

## 0.6.1 的记录边界

本机账本扫描 `sessions` 和 `archived_sessions` 下的 `.jsonl`、`.jsonl.zst`。Python 3.11 的内置引擎随包带有 backports.zstd。只在身份、文件签名、账本版本和读取进度都满足条件时复用索引。普通文件追加时校验增量锚点，压缩文件变化后重新读取。原始日志始终只读。

云端记录只订阅当前用户已在运行的 Default Cloud 主任务。先从任务列表核对状态和当前轮次，再使用不带模型、工作目录或消息覆盖参数的 `thread/resume` 加入运行中的任务。只使用 `thread/tokenUsage/updated` 的 `last` 计价，`total` 用于去重和报告缺口。不会启动新轮次、主动向任务发送输入或处理审批。协议参考 [Codex App Server](https://learn.chatgpt.com/docs/app-server)。

当前每 10 秒检查最近一页，每分钟最多查看六页，每页最多 25 个任务，同时最多监听 12 个活跃主任务。带有有效后续游标的空页不会被当作列表终点。重连有退避。服务未运行、开启前的历史、极短任务或超出范围的任务可能缺失。记录开关只对启用时的工作区和用户生效。同一配置目录只允许一个监听进程。持锁进程正常退出时，其他面板监听锁释放，立即尝试接管。异常退出时，45 秒未更新的锁可由其他面板接管。

本地数据位置以 `TOKENLENS_DATA` 或插件宿主分配的目录为准。云端记录使用 `cloud-recording-v1.json` 和按账号摘要分开的 `cloud-usage-v1/*.sqlite3`。官方已结算估算另存。关闭记录会保留既有统计。不要将账号、缓存、聊天日志或登录文件加入发行包。

安装器读取 `codex plugin list --marketplace tokenlens-local --json`，核对本地来源与单插件清单，不依赖其他插件目录仍然存在。版本号以 `plugin/.codex-plugin/plugin.json` 为准，并在构建时比对 `package.json`。应用资源 URI、版本显示和更新服务共用该版本号。

## 维护者构建

在 Apple Silicon Mac 上使用 Python 3.11 和 Node 22+。如果默认 Python 版本不同，使用指定的 Python 3.11 执行 `packaging/build_mac.py`。

```sh
npm ci --ignore-scripts
npm run runtime:mac
npm run build
npm test
npm run release:mac
npm run test:release
```

`runtime:mac` 校验官方 Node 22.23.3 下载摘要，用锁定的 PyInstaller 6.22.3 构建只读计数引擎，收集许可证，并把打包器符号链接转换为普通文件以兼容客户端缓存。Node 压缩存放，插件第一次启动时校验并解压到自己的私有数据目录；不联网或搜索系统运行时。每次启动校验已解压 Node，损坏时从包内重建。所有运行时文件低于 GitHub 单文件 100 MiB 限制，无需 Git LFS。

`release:mac` 每次从当前 `web/` 和 `src/` 构建，校验内置引擎对应当前 Python 统计源码，仅打包明确清单与运行时。产物在 `dist/`，附 ZIP SHA-256 与内部逐文件 SHA-256。ZIP 的哈希用于完整性检查，不替代发布者签名。修改 Python 统计代码后必须重新执行 `runtime:mac`。`test:release` 在隔离用户目录测试实际安装器和随包运行时，不读取真实用户会话。

后续发布：构建并完成 [发行验收](../RELEASE-ACCEPTANCE.md) 后运行 `node packaging/prepare-public-release.mjs`，提交 `.build/public-repository` 的发行文件和版本 tag，再将 `dist/public-assets/` 中的发行资产（含首次安装与更新说明及独立的 Claude Code Mod）上传到同一正式 Release。保留固定资产名 Gauge-mac-arm64.zip 和 version.json，才能让安装链接与新版检查继续生效。第三方许可随包保留；本仓库未另行指定 Gauge 源代码许可证。若之后需要 Apple Developer ID 签名/公证，另需 Apple 的发布者账号。

运行时参考：[Node 22.23.3](https://nodejs.org/en/blog/release/v22.23.3)、[PyInstaller macOS 签名](https://pyinstaller.org/en/stable/feature-notes.html#macos-binary-code-signing)。

预算默认关闭。插件局部 Hook 需要宿主支持及用户信任；不改全局提示词或 Hook 配置。费用来自 Codex 原始本地记录，额度来自 Codex 官方接口。本地观测容量按范围和假设标示，不是官方美元余额。


## 计价与更新

`plugin/data/prices.json` 按模型记录支持的档位。GPT-6.3 Astra 只启用 Standard、Fast、Batch，单次输入大于 272,000 tokens 适用长上下文价。显式 12 小时写入用 30 分钟价格的两倍。保留时间缺失时标注 30 分钟假设。价格变更后，从请求账本重新计算费用，无需删除用户数据。

面板中的未知费用显示「未计价」，保留已知费用时显示下界；不能把未收录模型当作免费。增加新模型时必须核对官方单价并加入回归测试。顶部手动检查绕过缓存，一键更新绑定所选版本并重新验证最新 manifest，下载不可变 tag 下的 ZIP，校验 SHA-256 和包身份后调用原安装器。

发布前运行 `npm test`、隔离的 `npm run test:startup` 和 `npm run test:release`；`tests/update-actual.mjs` 使用发行 ZIP 在临时用户目录升级，验证安装和预算数据保留。发布 tag、Release 资产与源代码应保持同一版本；不要覆盖已发布的 tag，修复应发新版本。


## 本地 UI 验证

将 `TOKENLENS_PLAYWRIGHT_MODULE` 设为 Playwright 模块入口，将 `TOKENLENS_TEST_BROWSER` 设为浏览器可执行文件路径。构建后运行 `npm run test:startup` 和 `npm run test:gauge-ui`。后者在合成数据下验证 280 到 1000 像素的宽度、深浅色、宿主安全区、云端权限降级、1,952 行筛选和预算界限。演示截图只用合成数据。
