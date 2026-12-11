# Quota Deck · GPUI 原生显示端

独立 Windows 分支，目标是替换显示端而不改变额度数据格式、样式和交互契约。首次切片不是完整替代版：Tauri 分支独立；本分支叠在 GPUI 层上。

```powershell
cd gpui-desktop
cargo test --locked
cargo run --locked
cargo run --locked -- --smoke-test
cargo run --locked -- --fixture-test
```

调试构建的 `--fixture-test` 用合成数据保持窗口打开，供手动交互验收；不查询或写入真实历史，也不保存界面偏好。发布构建不启用该模式。测试需要在副显示器打开时可加 `--test-secondary-display`。

使用已锁定的 GPUI Kit + Zed GPUI 渲染器，运行不需要 Electron、Node.js 或 WebView2。正常启动即使用与 Rust＋WebView 版共享的 Rust 服务查询真实额度和已归属的历史；缺少凭据或查询失败时显示相应状态。合成数据仅用于测试入口。请先退出其他版本，避免同时采样；未设置目录覆盖时沿用原版 Windows 漫游应用数据目录。

当前代码已接入无框窗口、Codex 和 GLM 卡片、已授权的额外供应商、余额历史与条件式预测、实测速率与推荐线、卡片折叠、主挂件快捷菜单和独立设置窗。两张图及其参考线分别控制，四档预测由本层加入。Windows 可切换置顶和锁定，关闭或点「隐藏」进入托盘。本机已确认关闭主挂件的 DWM 非客户区绘制后，卡片外的矩形底盘消失；拖动、菜单、新图表和布局仍需真实 Windows 桌面对照验收，当前功能尚不足以替代 Electron 版。

达到替换条件之前还需：

- 用同一份合成输入比对原版和 GPUI，逐项保留余额曲线、速率、重置/推荐线、预测、悬浮提示及断档语义，在 GPUI 共用计算结果而不是另立规则。
- 验证八向缩放、混合 DPI、位置和主题持久化，以及置顶／托盘的真机交互。
- 已复用 #1 的授权清单、定期刷新和供应商图表（额外供应商仅内存采样）。先在 #1 参考界面配置 Key 和授权，并退出 #1，再启动 GPUI；GPUI 不读取旧 Electron 凭据，也不读 .env。GPUI 内的凭据配置和完整供应商视图仍未移植；券到期明细已接入显示，尚需同原版验收。
- 比较原生 Windows 构建的分发体积、工作集和闲置 CPU，不能用 WebView 版尺寸代替。

## 堆叠开发

这个分支的 PR 以 `feat/gpui-rewrite` 为目标，只叠加四档 Codex 消耗预测。查询、认证、数据契约及历史写入先改下层 Rust PR；GPUI 合入下层分支的更新后，重新跑模型测试、Windows 编译和无凭据启动。GPUI 不维护第二套存储或接口。

下层合入后，把上层 PR 改到下层的合并目标，再核对 Files changed 只保留预测功能及已有的输入标签适配。若下层使用 squash，先让上层基于下层的实际合并结果重对齐。

具体功能清单、历史审计快照和验收步骤见 [GPUI 原版功能对照与验收](../docs/quota-deck-gpui-parity.md)。

### Codex 每日实耗和上周用量

- 右键「消耗速率图 → 每日消耗量」或打开设置，可选关闭、每日累计百分比、每小时速率。跨本地午夜的有效采样按时长拆分，断档与额度重置不计入消耗；速率除以实际观测时长，不用全天时长平摊。
- 右键「Codex → 显示上周用量」或打开设置，余额和消耗图同时切换到当前额度窗口起点以前的 168 小时。不会显示当前周期预测、推荐线或进度；两图关闭时仍有已记录消耗摘要。两个设置默认关闭，只保存显示偏好，不更改采样或历史格式。
- 本分支基于 #2，对应 [上游 #10](https://github.com/Moyf/quota-deck/pull/10)。#4 的每日用量应在后续整合时复用这一套汇总和上周范围，不并存两套；保留 #4 独立的视觉处理与对数轴。

## 四档消耗预测

右键菜单或独立设置的「Codex 消耗预测」里选择关闭、简单（默认，沿用原来略起伏的虚线）、均分或复杂。用同一份旧版计算源生成消耗图的折线，蓝色实测速率仍由 #2 的 Rust 计算，和金线共用纵轴；绿色余额预测、供应商推荐线、历史文件不变。历史不足或没有有效模式时退回均摊。显示线在运行中按分钟重算，不保存预测结果，不请求网络。仅取一个本地设置键 `rateForecastMode`（若 GPUI 未保存设置，先尝试沿用原版已有设置）；不写原版配置。

四档推荐线由 `../rust-forecast` 的纯 Rust 库计算，不内嵌 QuickJS，不需要 Node 或 WebView。只使用现有已按成员和工作区过滤的采样、计划标签及 5 小时封顶标记，不改 JSONL。蓝色实测与绿色余额逻辑独立，四档只控制当前周期的金线。独立算法测试：`cargo test --manifest-path ../rust-forecast/Cargo.toml --locked`。

## 集成分支

本分支的 Rust 路线只包含 `rust-core` 和原生 GPUI，参考界面另在 `reference/tauri`。独立的上游 Electron 源码保持不变。功能来源：核心 #1、GPUI #2、上周与每日实耗 #5、外观精修 #4、四档预测 #3。

## Windows x64 便携构建

在本目录执行 `cargo build --locked --release`，产物为 `target\release\quota-deck-gpui.exe`。可执行文件内嵌图标与 MIT 许可；分发不需要安装器或额外资源文件。GitHub Actions 上传该 EXE，不另做一层 ZIP；从 Actions 页面下载时，GitHub 仍可能把产物包成一层 ZIP。

## 单文件体积实验

Windows x64 上，对提交 `1a77967` 的静态 VC 运行库 release 做了一次本机对照：常规 `opt-level = "s"` 为 20,932,608 字节；临时启用 Thin LTO 和单代码生成单元后为 19,058,176 字节。优化版的隔离合成数据启动检查通过，尚未完成真实数据、不同设备或性能对比；不能以启动通过代替界面验收。该实验未修改默认发布配置：

```powershell
$env:RUSTFLAGS = '-C target-feature=+crt-static'
$env:CARGO_PROFILE_RELEASE_LTO = 'thin'
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '1'
cargo build --locked --release
```

这些环境变量只应在用于构建的独立 shell 进程中设置。更换编译配置会重新编译依赖并增加缓存；Windows 图形和系统 DLL 仍由操作系统提供。
