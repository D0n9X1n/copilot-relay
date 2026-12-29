# copilot-relay Wiki

> **Edit these pages in [`wiki/`](https://github.com/D0n9X1n/copilot-relay/tree/main/wiki) in the code repo, not here.**
> This tab is published automatically from that folder on every merge to `main`,
> so edits made in the browser editor are overwritten on the next publish.
> Keeping the source in the repo means a doc change is reviewed in the same pull
> request as the code it describes.
>
> **请在代码仓库的 [`wiki/`](https://github.com/D0n9X1n/copilot-relay/tree/main/wiki) 目录下修改，不要直接在这里编辑。**
> 本页面由该目录在每次合并到 `main` 时自动发布，浏览器里的改动会在下次发布时被覆盖。

This is the complete documentation for `copilot-relay` — using it, running it in
the background, and working on it. Every page exists in English and 中文.

这里是 `copilot-relay` 的全部文档 —— 如何使用、如何长期运行、以及如何参与开发。
每一页都有英文和中文两个版本。

## English

**Using it**

- [How copilot-relay works](EN-How-It-Works.md) — the short version
- [Configuration](EN-Configuration.md) — every key, the client key, proxy, token budgets, backup and restore
- [Choose models for each agent](EN-Models.md) — the ordered model list, its default, 1M detection, cost, and how each client’s picker shows the selection
- [Commands](EN-Commands.md) — every command, its options and exit codes
- [Prompt caching](EN-Prompt-Caching.md) — what Copilot caches, what the relay sends, measuring the hit rate
- [Codex CLI and the Codex app](EN-Codex.md) — point Codex at the relay, model choice, limits
- [GitHub Copilot app and Copilot CLI](EN-Copilot-App.md) — add the relay as a custom model provider
- [Logs and troubleshooting](EN-Logging-Troubleshooting.md) — one entry per symptom, the log format, captures and offline replay

**Running it all the time**

- [Run in the background](EN-Background.md) — one command starts the relay at every login and after a crash, on macOS, Linux and Windows

**Working on it**

- [Architecture](EN-Architecture.md) — the map: modules, request flow, boundaries
- [Internals](EN-Internals.md) — precise mechanics, invariants, and why they hold
- [Development](EN-Development.md) — setup, tests, CI matrix, workflow, releasing
- [Cloud agent](EN-Cloud-Agent.md) — turn issues into pull requests with GitHub Copilot, without a local machine

## 中文

```sh
npm install -g copilot-relay
copilot-relay launch claude          # 登录后运行一次会话，不改动 Claude Code 的设置

copilot-relay setup claude-code-cli  # 想继续使用：保存设置
copilot-relay start --background     # 登录时自动启动，崩溃后自动恢复
```

**使用**

- [运行原理](ZH-How-It-Works.md) —— 简版说明
- [配置说明](ZH-Configuration.md) —— 每个键、客户端密钥、代理、token 预算、备份与恢复
- [为每个客户端选择模型](ZH-Models.md) —— 模型列表的顺序与默认项、1M 检测、费用，以及各客户端选择器如何显示所选模型
- [命令](ZH-Commands.md) —— 每个命令、它的选项与退出码
- [Prompt 缓存](ZH-Prompt-Caching.md) —— Copilot 缓存什么、中继发送什么、如何测量命中率
- [Codex CLI 与 Codex app](ZH-Codex.md) —— 让 Codex 使用中继、选择模型、限制
- [GitHub Copilot app 与 Copilot CLI](ZH-Copilot-App.md) —— 把中继添加为自定义模型提供方
- [日志与问题排查](ZH-Logging-Troubleshooting.md) —— 每个症状一条说明、日志格式、捕获与离线重放

**一直运行**

- [在后台运行](ZH-Background.md) —— 一条命令，让中继在每次登录时和崩溃后启动，适用于 macOS、Linux 和 Windows

**开发**

- [架构](ZH-Architecture.md) —— 地图：模块、请求流程、边界
- [内部实现](ZH-Internals.md) —— 精确机制、不变量，以及它们成立的理由
- [开发指南](ZH-Development.md) —— 环境、测试、CI 矩阵、流程、发布
- [云端 agent](ZH-Cloud-Agent.md) —— 用 GitHub Copilot 把 issue 变成 PR，不需要本地机器
