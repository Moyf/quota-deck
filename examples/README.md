# 添加自定义额度来源

先跑 `node examples/provider.cjs`。这个示例把虚构的用量归一化成桌面卡片认识的 `planType` 和 `windows`，不访问网络、也不会出现在正式 UI 或构建产物里。

可以把下面这段交给你的 agent：

> 参考 `examples/provider.cjs` 添加一个可选的只读额度来源。先用我提供的公开文档和去标识化的响应结构写假数据测试。认证只从明确配置的环境变量读取；在主进程请求固定的 HTTPS 官方地址，不跟随重定向，不把凭据或原始响应用于日志、错误提示或渲染进程。接口失败时保留该来源上一份成功快照，且不要拖垮其他来源。

接线时按这个顺序：

1. 在 `src/quota.cjs` 添加读取与归一化函数，通过 `runProvider` 接入 `fetchQuota`。窗口时间统一用毫秒；拿不到的数据不要编造。
2. 在 `desktop/preferences.cjs` 注册供应商 ID 和默认折叠状态；在 `desktop/main.cjs` 补上标题、初始状态与托盘显示。
3. 在 `desktop/renderer.js` 补标题和默认偏好。示例数据复用现有 `windows` 卡片布局；只有额度字段不同才需要单独加展示。
4. 在 `desktop/demo.cjs` 和测试里补假数据，运行 `pnpm test` 和 `pnpm test:desktop`。
