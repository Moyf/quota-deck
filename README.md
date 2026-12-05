# Quota Deck

透明置顶桌面挂件，显示 **GLM Coding Plan** 和 **OpenAI Codex** 的额度、重置倒计时和用量进度。当前界面为简体中文。

## 安装

从 [GitHub Releases](https://github.com/Moyf/quota-deck/releases) 下载对应安装包：

- Windows x64：运行 `.exe` 安装程序，然后在开始菜单打开 Quota Deck。安装程序未签名。
- macOS：Apple Silicon 选 `arm64`，Intel 选 `x64`。打开 `.dmg`，将 Quota Deck 拖入「应用程序」。应用仅使用临时签名（ad hoc），未使用开发者证书或公证；首次启动可能被 Gatekeeper 拦截，确认下载来源后可在「系统设置 → 隐私与安全性」选择「仍要打开」。

安装版在应用内配置 GLM Key，更新或重装无需将 `.env` 放入应用目录。普通构建可从 [Actions](https://github.com/Moyf/quota-deck/actions/workflows/desktop-packages.yml) 对应运行的 Artifacts 下载。

## 快速开始

需要 Node.js 22.12+ 和 pnpm。在仓库目录运行：

```powershell
pnpm install --frozen-lockfile
pnpm desktop:demo
```

演示使用虚构数据，不读取账号认证、不联网。要使用真实额度：

- **GLM**：运行 `pnpm desktop` 后，右键 → **配置 GLM API Key**，粘贴并保存。缺少 Key 或认证失败时，GLM 卡片上也有配置入口。保存后自动刷新，留空保存只清除应用内保存的 Key。配置优先级：环境变量 `GLM_API_KEY` → 应用内保存的 Key → 项目 `.env`。不读取其他工具的认证。
- **Codex**：先用 Codex CLI 完成 ChatGPT 登录。应用读取本机 `~/.codex/auth.json` 中已有的登录信息，不管理、刷新或写回登录文件；如果登录保存在系统凭据库里，当前版本无法读取。

运行 `pnpm desktop`。右键 → **主题**可切换浅色和深色（默认深色），选择会自动保存。右键还可调整字号、不透明度、刷新间隔和显示哪些卡片。右下角可快速锁定窗口或触发刷新。Codex 的重置券一行显示最近一张券的到期提示和可用总数，悬浮可查看各券到期日；本周期内有券到期时，进度条上会出现菱形标记。**Codex 按天显示** 默认开启：周窗口按本地自然日切块（首尾两天不满 24h，块间画分隔线）并标出日期，今天所在的一块高亮；右键可关闭。额度请求由 Electron 主进程发出，自动跟随系统代理。Windows 另提供绿色版压缩包（Release 页 `Quota-Deck-*-portable.zip`），解压出「Quota Deck」文件夹后直接运行其中的 exe，无需安装；本地打包命令 `pnpm pack:portable`。

## 数据与隐私

认证只由本机 Electron 主进程读取，用于向对应服务发送只读额度请求，不会发送给渲染进程。GLM 请求 `open.bigmodel.cn`；Codex 请求 `chatgpt.com`。Codex 的接口是非公开接口，上游变动可能影响可用性；应用不会兑换重置券。隐藏卡片只改变显示，不停止对应服务的查询。

布局和主题存放在 Electron 的用户数据目录 `quota-deck-community` 中。通过弹窗保存的 GLM Key 由系统加密，单独存放在同一用户数据目录，既不写入布局，也不回填到弹窗。系统加密不可用时不会降级为明文，请改用环境变量。`.env` 和构建产物不纳入 Git 或分发包；便携版也支持弹窗配置，或将 `.env` 放在 `resources/app/` 下。

## 开发

| 命令 | 用途 |
| --- | --- |
| `pnpm test` | 单元测试 |
| `pnpm test:desktop` | 使用隐藏 Electron 窗口和假数据跑回归测试，临时数据跑完自动清理 |
| `pnpm build:desktop` | 构建应用目录 |
| `pnpm pack:desktop` | 构建 Windows 便携版，运行 `dist/desktop/Quota Deck.exe` |
| `pnpm pack:installer` | 在原生 Windows 或 macOS 上构建当前架构的安装包，输出到 `dist/installers/` |

想让 agent 接入自己的额度来源？从 [虚构供应商示例](examples/README.md) 开始。

[MIT License](LICENSE)
