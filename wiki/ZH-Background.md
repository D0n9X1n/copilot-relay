# 在后台运行

[English](EN-Background.md)

```sh
copilot-relay start --background
```

中继从此不需要终端，登录时自动启动，崩溃后自动重新启动。不需要编写或配置任何东西。它只作用于你自己的用户，不需要管理员权限。

| 目的 | 命令 |
| --- | --- |
| 查看是否在运行 | `copilot-relay status` |
| 重启，例如升级之后 | `copilot-relay restart` |
| 结束，下次登录也不再启动 | `copilot-relay stop` |
| 重新启用 | `copilot-relay start --background` |

升级时运行 `npm install -g copilot-relay@latest`，再运行 `copilot-relay restart`。重启之前仍由旧版本提供服务，`status` 会显示 `version` 行。如果重启后中继无法启动，例如没有网络，任务会保留，并每分钟重试一次。

卸载之前先运行 `copilot-relay stop`。npm 不会删除这个任务。

## 它做了什么

`start --background` 在需要时先登录，检查端口是否空闲，再把一个名为 `copilot-relay-background` 的任务交给系统，然后等待中继响应。如果中继在 90 秒内没有启动，或在此之前就结束，命令会删除任务并打印原因。

| 系统 | 任务 | 崩溃之后 |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/copilot-relay-background.plist` | 重新启动，每分钟最多一次 |
| Linux | `~/.config/systemd/user/copilot-relay-background.service` | 一分钟后重新启动 |
| Windows | 任务计划程序中的一个任务，在你登录期间每分钟检查一次 | 一分钟内重新启动 |

系统会重新启动已经结束的中继。响应缓慢的中继不会被重启，因为那会切断所有正在进行的回答。如果 `status` 报告中继没有响应，请运行 `copilot-relay restart`。

重试不会停止，因此唤醒时没有网络的笔记本会自行恢复。在 macOS 和 Linux 上，`status` 的 `login job` 行显示上一次运行是如何结束的。

## 注意事项

- **代理：** 后台任务看不到终端中的变量。使用 `upstreamProxy: env` 时，请改为在 `config.yaml` 中写入代理的 URL。见[配置说明](ZH-Configuration.md)。
- **日志：** 使用 `copilot-relay logs`。在 macOS 和 Windows 上不保留任务自身的输出；在 Linux 上也可用 `journalctl --user -u copilot-relay-background` 查看。
- **Linux 未登录时运行：** 运行一次 `loginctl enable-linger`，中继在你注销后也会运行。
- **没有 systemd 的 Linux：** 命令会失败并说明原因。请用你自己的服务管理器运行 `copilot-relay start`。
- **Node 位置变化：** 如果 Node 版本管理器删除了任务所用的版本，`status` 会显示 `login job broken`。请运行 `copilot-relay restart`。
- **`npx`：** 任务需要全局安装，因为 `npx` 的副本可能消失。

## 从自己编写的任务迁移

该命令从不修改不是由它创建的任务。如果发现提到 copilot-relay 的其他任务，它会给出名称并停止。请先删除那个任务以及为它编写的健康检查，再运行 `copilot-relay start --background`。

```sh
# macOS：使用你自己的文件名
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.copilot-relay.plist
rm ~/Library/LaunchAgents/com.example.copilot-relay.plist

# Linux
systemctl --user disable --now copilot-relay.service
rm ~/.config/systemd/user/copilot-relay.service
```

```powershell
# Windows
Unregister-ScheduledTask -TaskName "copilot-relay"
```

然后运行一次 `copilot-relay stop`，确保没有旧的中继占用端口。
