# Quota Deck 应用内更新

**首次安装**：v0.5.5 及之前没有更新器。先退出旧版，从 [Releases](https://github.com/Moyf/quota-deck/releases) 手动安装一次带更新器的正式版。Windows x64 用 setup.exe，Mac 按芯片选 DMG 并将应用放入可写的「应用程序」目录。不要从只读磁盘映像运行，也不需要手工解压 .app.tar.gz。既有 Tauri 用户不要删除原数据目录。

之后打开「设置 → 关于 → 检查更新」。自动检查只提醒，不会后台安装。选择「立即更新」前可先查看 Release；下载阶段可以取消，进入安装后请等重启。跳过某次更新不影响后续版本。失败时可以手动重试或回到 Releases 下载。首次带更新器的版本发布之前，旧的最新 Release 没有清单，无法通过它测试应用内更新。

检查只请求公开的 [latest.json](https://github.com/Moyf/quota-deck/releases/latest/download/latest.json)，不上传本机的额度历史、密钥、供应商设置。HTTPS 保护清单传输，签名校验的是**安装包、文件名和版本**，不是清单中的说明文字。Windows 的 Authenticode、macOS 的开发者签名和公证是独立事项；有更新签名不表示已通过系统认证。

## 正式启用前的必过项：Windows x64 实机升级

配置任何生产更新公钥、私钥或口令，或推送首个正式签名标签之前，必须在隔离 Windows x64 环境通过以下验收。使用非生产密钥和隔离测试渠道制作 N、N+1 两个真实 NSIS 安装包；两版使用同一测试公钥，N+1 必须通过正常应用内下载、验签和安装。不要把测试清单或测试密钥放进生产渠道。

1. 安装旧版，再验证手动覆盖到 N；确认 N 仍在旧版注册的安装目录（例如 `Quota Deck Rust Preview`）。准备可辨认的合成 Codex 历史、供应商配置、窗口位置和贴边设置，记录目录及各项初值。
2. 在 N 已发现 N+1 的情况下，修改一项由 WebView 保存的显示设置（例如图表高度），**不等待、不先重启**，立即点「立即更新」。用隔离渠道让下载尽快完成，覆盖写入后很快退出的情况。
3. N+1 重启后确认显示设置仍是刚修改的值，且只有一个实例；核对注册的旧安装目录、既有数据目录、合成历史、供应商配置、窗口位置和贴边设置都未被重置。记录 N/N+1 版本、平台及实测结果。

退出前的确认只表明界面的 `localStorage` 写入已返回成功，不能证明 WebView 已将数据实际写到磁盘。模拟测试、安装包验签和单版本启动都不能替代上述实测。**如果任一项未通过，或尚未实测，暂缓启用，不配置生产密钥、不推首个正式签名标签。**

## 维护者：通过 Windows 启用验收后，只需初始化一次

1. 在可信机器安装并核对 [Tauri CLI](https://v2.tauri.app/plugin/updater/)，在仓库之外生成**带强口令**的长期密钥。例如在安装好锁定依赖（仓库根目录运行 `npm ci --prefix scripts/updater --ignore-scripts`）后，从根目录交互运行：
   ```sh
   node scripts/updater/node_modules/@tauri-apps/cli/tauri.js signer generate -w ~/.tauri/quota-deck.key
   ```
   先创建私有目录。妥善离线备份密钥与口令，不要贴进聊天、日志、仓库或 Actions 参数。丢失密钥后不能直接给已安装用户更换公钥。
2. 在 GitHub 配置仓库变量 `QUOTA_DECK_UPDATER_PUBLIC_KEY` 为 .key.pub **文件内容**（单行 Base64，无换行）。此值由 Rust 在编译时固定，不得通过清单或本地设置更改。
3. 保护 `main` 和 `v*` 标签（仅维护者可创建，禁止修改、删除）。设置受保护的 GitHub Environment **quota-deck-release**，只允许正式标签部署，要求独立审批。仅在该环境中添加 `TAURI_SIGNING_PRIVATE_KEY`（.key 文件内容）及 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，不要使用仓库级或组织级私钥。审批前检查本次提交、工作流、签名工具锁文件与平台测试结果。
4. 发布前同步 package.json、Tauri 配置、Cargo 清单和锁文件版本，在 CHANGELOG.md 的唯一 `## [X.Y.Z] - YYYY-MM-DD` 小节写明更新内容。只给属于 main 的提交推送受保护的 `vX.Y.Z` 正式标签。普通分支和 PR 不依赖私钥，也不是自动更新的分发渠道。

## 发布验证与失败处理

**禁止把仅有安装包的备选构建设为 Latest，即使来自相同的提交。** 只有三份最终签名的更新包、两份 DMG 和完整的 latest.json 都经过验证才能发布为最新正式版。GitHub 的 releases/latest/download/latest.json 只找最新正式版的同名附件；文件缺失时不会回退到上一个仍有清单的版本。临时包应只保留为构建产物或草稿。

- 各平台先编译，再使用一次性密钥运行单独的 Tauri bundle 步骤。这样保留 Mac 临时签名，且不让编译器、应用或安装测试接触正式私钥。一次性签名不上传。Windows 检查 NSIS 升级和已安装程序的架构，Mac 对比 DMG 和更新包内的应用、架构与签名；正式构建还会检查二进制内嵌的公钥。
- 只有受保护发布任务按最终文件名调用 CLI **signer sign --app-version**。公钥必须能验证这三个签名和上版清单的签名信息（首次从 v0.5.5 引导除外）。清单使用固定版本 HTTPS 地址：windows-x86_64 对应 NSIS；darwin-aarch64、darwin-x86_64 对应各自的 .app.tar.gz。两个手动安装 DMG 仍保留。
- 三份更新包、两个 DMG 和 latest.json 先上传为草稿，逐个核对名称、字节数和 GitHub 返回的 SHA-256，再设为最新正式版。失败时不要手工发布不完整的草稿，不覆盖旧版附件；核对失败原因，清理本次未发布草稿后重试。若已公开，修复应发更高版本。
- 本地验证：`npm ci --prefix scripts/updater --ignore-scripts` 后运行 `node --test scripts/updater/release.test.mjs`。测试使用临时密钥和合成数据，不会发布或修改任何账号。

## 跨版本验收（不能用单版本启动测试代替）

在隔离的 Windows x64、Apple Silicon 和 Intel Mac 环境分别用实际安装包验证。使用合成历史、无真实凭据的供应商、非默认窗口位置和贴边设置，记录安装目录、版本、历史与配置快照。先验证手动覆盖 v0.5.5，再用已内置相同公钥的 N 版检查 N+1 版：

1. 检查版本、发布日期、更新说明和下载目标。验证离线、清单缺失、取消、断网和被篡改安装包都不退出旧版、不清空数据。使用隔离测试渠道做故障注入，禁止替换生产附件或绕过验签。
2. 正常下载安装，重启后应只有一个实例，仍使用原安装目录和数据目录。核对 Codex 历史、供应商配置、窗口位置、贴边模式，再次检查应提示已是最新版。
3. 记录平台、版本对和实测结果。至少需要两个支持更新的版本才能验收完整链路；CI 的安装、验签和启动检查本身不代表已实测跨版重启。
