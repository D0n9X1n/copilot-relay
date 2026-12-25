# 在后台运行

[English](EN-Background.md)

```sh
copilot-relay start --background
```

中继从此不需要终端，登录时自动启动，崩溃后重新启动。它不需要配置，也不需要管理员权限，
只作用于你自己的用户。

- `copilot-relay status` 显示它是否在运行。
- `copilot-relay restart` 重启它。运行 `npm install -g copilot-relay@latest` 之后请这样做：
  在此之前仍由旧版本提供服务。
- `copilot-relay stop` 结束它，下次登录也不再启动。**卸载之前请先运行它**，因为 npm
  不会删除这个任务。

## 它做了什么

该命令在需要时先登录，检查端口是否空闲，再把一个名为 `copilot-relay-background` 的任务交给系统。
如果中继结束，或在 90 秒内没有响应，命令会删除任务并打印原因。

| 系统 | 任务 | 崩溃之后 |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/copilot-relay-background.plist` | 重新启动，每分钟最多一次 |
| Linux | `~/.config/systemd/user/copilot-relay-background.service` | 一分钟后重新启动 |
| Windows | 任务计划程序中的一个任务，在你登录期间每分钟检查一次 | 一分钟内重新启动 |

重试不会停止，因此唤醒时没有网络的笔记本会自行恢复。仍在运行但没有响应的中继不会被重启，
因为那会切断所有正在进行的回答；请运行 `copilot-relay restart`。在 macOS 和 Linux 上，`status` 的
`login job` 行说明上一次运行如何结束。

## 它的名称

中继以 `copilot-relay` 而不是 `node` 的名称运行，所以你能在其他 Node 程序中认出它：

| 系统 | 显示 `copilot-relay` 的位置 | 不显示的位置 |
| --- | --- | --- |
| macOS | 活动监视器、`ps`，以及系统设置中的**登录项**，它可能列在 Node.js Foundation 之下 | `top` 显示 `node` |
| Linux | `ps`、`top`、`htop` | |
| Windows | 任务管理器的**详细信息**和 `tasklist`，名称为 `copilot-relay.exe` | 任务管理器的**进程**页显示 Node 自己的描述 "Node.js JavaScript Runtime" |

如果你的电脑禁止运行用户目录中的程序，中继会以 `node` 的名称运行。

任务通过 `~/.copilot-relay/background` 中的链接运行 Node。在 Windows 上，它可能是一份约 100 MB 的 Node 副本；
在那里升级 Node 后请运行 `copilot-relay restart`，否则任务继续使用旧的 Node。`copilot-relay stop` 会删除它。

## 注意事项

- **代理：** 任务看不到终端中的变量。请在 `upstreamProxy` 中写代理的 URL，不要用 `env`；
  见[配置说明](ZH-Configuration.md)。
- **日志：** 使用 `copilot-relay logs`。在 Linux 上，`journalctl --user -u copilot-relay-background`
  也有任务的输出；macOS 和 Windows 不保留它。
- **Linux 注销后继续运行：** 运行一次 `loginctl enable-linger`。
- **没有 systemd 的 Linux：** 命令会失败。请用你自己的服务管理器运行 `copilot-relay start`。
- **`status` 显示 `login job broken`：** 任务使用的 Node 版本已不存在。请运行
  `copilot-relay restart`。
- **`npx`：** 任务需要全局安装，因为 `npx` 的副本可能消失。

## 从自己编写的任务迁移

该命令从不修改不是由它创建的任务。如果发现提到 copilot-relay 的其他任务，它会给出名称并停止。
请删除那个任务，以及你为它编写的健康检查；下面的名称请换成你自己的：

```sh
# macOS
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.copilot-relay.plist
rm ~/Library/LaunchAgents/com.example.copilot-relay.plist
# Linux
systemctl --user disable --now copilot-relay.service
rm ~/.config/systemd/user/copilot-relay.service
# Windows，在 PowerShell 中
Unregister-ScheduledTask -TaskName "copilot-relay"
```

然后运行 `copilot-relay stop`，确保没有旧的中继占用端口，再运行 `copilot-relay start --background`。
